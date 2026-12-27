# B50 手机渲染接入契约（server ↔ App WebView worker）

目标：复用 Mai预览节点 App（`moe.mai.preview.node`）里的常驻 WebView 工作页。服务器 HoshinoBot 收到群命令「生成B50视频」后，把一份 b50.json + 渲染档位排进手机任务队列；App 的 `worker.html` 照旧轮询 `GET {BRIDGE}/api/task?token=…`，识别 `task.kind === "b50"` 后启动 APK 内置的 `/b50/b50-worker.js` 在 Worker 内完成渲染、混音、WebCodecs 编码和 MP4 封装，把成品 ArrayBuffer 交给工作页，再由工作页 `POST {BRIDGE}/b50/upload?token=…&job_id=…` 上传给服务器。服务器发到 QQ 群。

## 1. 服务器 → 工作页（`GET /api/task` 返回）

```json
{
  "status": "ok",
  "task": {
    "kind": "b50",
    "job_id": "b50_ab12cd34ef56",
    "b50": { "schemaVersion": 2, "user": {}, "b15": [], "b35": [], "settings": {}, "theme": {}, "skin": {"id":"maigen-prism"} },
    "profile": { "name": "mobile", "width": 960, "height": 540, "fps": 30, "bitrate": 1500000, "audioBitrate": 128000, "clipDurationSec": 8, "transitionDurationSec": 0.4 },
    "name": "b50_ab12cd34ef56.mp4",
    "timeout_ms": 2400000
  },
  "server_time": 1798366000.0
}
```

- 旧的谱面任务格式完全不变（没有 `kind` 或 `kind:"chart"` 走原 `encoder-worker.js` 路径）。
- 同一时刻手机只跑一个任务：工作页在 B50 任务未结束前不会再次轮询 `/api/task`。

## 2. 工作页 → `/b50/report`（心跳/进度，POST JSON）

`POST {BRIDGE}/b50/report?token=…`，body：
`{"job_id":"…","phase":"preparing|audio|video|flushing|muxing|uploading|done|error","frames":123,"totalFrames":12000,"elapsed_ms":12345,"error":"可选"}`
- 工作中至少每 10 秒上报一次（刷新服务器租约，租约默认 120s）。
- `phase:"error"` 时服务器立刻结束等待；`phase:"done"` 仅作日志，成功以 `/b50/upload` 落盘为准。

## 3. 工作页 → `/b50/upload`（POST 原始 MP4 字节）

`POST {BRIDGE}/b50/upload?token=…&job_id=…`，Header `Content-Type: video/mp4`，body 为完整 MP4 二进制（≤200MB；mobile 档约 70–110MB）。
成功响应 `{"ok":true,"job_id":"…","bytes":123456,"path":"…"}`。

## 4. 工作页 ↔ Worker（`/b50/b50-worker.js`，classic Worker）

工作页创建：`new Worker('/b50/b50-worker.js')`，随后 `postMessage`：
```js
{ type:'init', jobId: task.job_id, name: task.name, b50: task.b50, profile: task.profile, origin: location.origin }
```

Worker → 工作页：
- `{type:'log', message}`
- `{type:'need-audio', reqId, kind:'sfx'}` → 工作页解码 11 个打点 wav，回 `{type:'audio',reqId,ok:true,buffers:{answer:Float32Array,tap:…,…}}`（键名：answer,tap,touch,break,slide,cheer,ex,firework,break_slide,break_slide_cheer,touch_hold；每个 Float32Array 为 48k 双声道交错 PCM；缺的键可省略/undefined）。源文件：`/b50/sfx/<文件名>.wav`（由 APK assets 提供，见 LocalServer）。
- `{type:'need-audio', reqId, kind:'song', lxnsMusicId:1823, seekSec:30.0, durationSec:8.1}` → 工作页请求同源 `/audio/<lxnsMusicId>.mp3?src=<encodeURIComponent('https://assets2.lxns.net/maimai/music/<id>.mp3')>`，`OfflineAudioContext(1,1,48000).decodeAudioData` 解码，取从 seekSec 起的 durationSec 秒（48k 双声道**交错** Float32Array，长度不足就按实际长度），回 `{type:'audio',reqId,ok:true,channels:Float32Array(交错)}`；失败回 `{ok:false,error}`，Worker 按无音乐（仅打点音）降级。
- `{type:'need-audio', reqId, kind:'slide', url:'/b50/skins/<skin>/assets/audio/opening.m4a'}` → 工作页同源 fetch+解码（48k 双声道交错 Float32Array，完整长度），回 `{type:'audio',reqId,ok:true,channels}`；失败回 `{ok:false,error}` 由 Worker 静音降级。
- `{type:'state', phase:'preparing|audio|video|flushing|muxing|done', frames, totalFrames, elapsedMs?, bytes?, error?}`，至少每 2 秒或每 15 帧一次。
- `{type:'blob', jobId, name, mime:'video/mp4', buffer:ArrayBuffer}`（transfer 零拷贝）——最终成品；发出前不再发 `state done` 也可，工作页以收到 blob 为准。
- `{type:'error', error, fatal:true}` ——不可恢复失败。

工作页 → Worker：`{type:'audio', reqId, ok:true, channels|buffers}` 或 `{ok:false,error}`；仅在 `init` 之后发送。

## 5. 手机本地资源与代理（LocalServer 127.0.0.1:8777）

- `GET /b50/<path>` → APK `assets/web/b50/<path>` 静态文件（含 `b50-worker.js`、`assets/sensor.webp`、`skins/<id>/skin.json` + 全部皮肤图片/音频、`sfx/*.wav`）。
- `GET /b50/chart/<chartId>.txt?src=<encoded https://assets2.lxns.net/maimai/chart/…>` → 代理远端谱面文本（UTF-8，成功缓存到 filesDir/b50cache/chart/）。
- `GET /b50/cover/<lxnsMusicId>.png?src=<encoded https://assets2.lxns.net/maimai/jacket/…>` → 代理远端曲绘（image/png，成功缓存到 filesDir/b50cache/cover/）。
- `GET /audio/<lxnsMusicId>.mp3?src=<encoded https://assets2.lxns.net/maimai/music/…>` → 复用现有 serveAudio（若现有实现只允许特定域名或路径，要兼容 lxns 域名与 b50-cdn 回退）。

## 6. Worker 模块接口（render-core.ts ↔ worker.ts）

`phone/b50-web/src/render-core.ts` 导出：
- `prepareShow(b50, profile, deps): Promise<PreparedShow>`：补全默认设置/OP-ED 幻灯片/时间线，读取内置皮肤（`origin + /b50/skins/<id>/…`），并行拉取曲绘，逐曲拉取并解析谱面、计算高潮窗口，生成 `scenes`。
- `class ShowRenderer { constructor(show); renderScene(sceneIndex, localSec, ctx): Promise<void>; dispose(): void }`：把指定场景在本地时间 `localSec` 的完整画面绘制到 `ctx`（画布尺寸=profile.width×height）。内部自己处理 OffscreenCanvas 静态背景缓存、MainRenderer、圆形/矩形裁剪、LED、前景与进度条。
- `activeScenesAt(show, tSec): Array<{sceneIndex, localSec, alpha}>`：返回 0→1 或 1→2 个活动场景；两个时按返回顺序绘制，第二个用 `globalAlpha=alpha` 叠加。
- `PreparedShow` 字段：`{ data, settings, theme, skinId, manifest, assets, scenes, totalDurationSec, transitionSec, totalFrames }`；`SceneRef = {kind:'slide', index,startSec,durationSec,slide,slideKind:'op'|'ed',bgm:'opening'|'ending'|'none'} | {kind:'song', index,startSec,durationSec,entry,orderIndex,totalSongs,chart,clipWindow}`。

`worker.ts` 负责：DOM/Image shim、消息循环、向页面要 PCM、逐场景混音（音乐+11 路打点，规则照 `src/audio.ts`）、AudioEncoder（AAC 优先，不支持退 Opus，均不可则无声）、VideoEncoder（H.264，照 `encoder-worker.js` 配置与背压）、`vendor_mp4_muxer.mjs` 封装、进度上报与输出 blob。

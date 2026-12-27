# 手机群 Bot：群里发「生成B50视频」，Mai预览节点 App 在手机上渲染并回传

> 2026-12-27 实装。**服务器只负责机器人、取成绩、排队与发群；渲染、混音、H.264/Opus 编码、MP4 封装全部在手机上的「Mai预览节点」App 里完成。**

## 1. 成品效果

- 群成员（或私聊）发送 **`生成B50视频`**（也支持 `生成b50视频`）。
- 机器人用发送者 QQ 在 **maimaiDX** 插件里的绑定（`lxbind` 落雪 或 `dfbind` 水鱼）在线获取 Best50；在线失败时尝试 maimaiDX 的本地上传成绩缓存兜底。未绑定且无缓存时会提示先绑定。
- 机器人回执「已收到…」→ 入队 → 下发任务给手机。
- 手机 App 的常驻 WebView 工作页轮询 `GET /api/task` 拿到 `kind:"b50"` 任务，启动内置的 `/b50/b50-worker.js`：加载内置皮肤、逐首拉谱面/曲绘/音乐、按模板算法混音（音乐 + 11 路打点音 + OP/ED BGM）、逐帧 Canvas 渲染（含谱面回放、LED 按键灯、背景、卡片、进度条与交叉淡化）、WebCodecs 编码并封装成一个 MP4。
- 成品上传回服务器，机器人把视频单独一条消息发到群里。
- 全程不需要 Termux、不需要电脑开机、不需要 GitHub Actions / 云端渲染。

## 2. 架构

```
QQ 群 ──「生成B50视频」──▶ HoshinoBot（云服务器）
                              │  mai_preview/b50_bridge.py
                              │    ├─ 取 B50：maimaiDX get_best50 / score_cache
                              │    ├─ 转成 B50Data JSON，入队（内存队列 + 租约）
                              ▼
手机 Mai预览节点 App（moe.mai.preview.node 1.5.0+）
  NodeService：前台服务 + 通知保活
  WebViewHost：1px 透明悬浮窗里的常驻 worker.html（后台不掉线）
    └─ 轮询 GET /api/task → 领到 B50 任务 → new Worker('/b50/b50-worker.js')
         worker（OffscreenCanvas + WebCodecs）：
           prepareShow（内置皮肤/曲绘/谱面/高潮窗口/场景时间线）
           → 页面解码音频（音乐 mp3、OP/ED m4a、11 个打点 wav）→ PCM
           → Worker 逐场景混音 + 采样级交叉淡化 → AudioEncoder
           → ShowRenderer 逐帧渲染 → VideoEncoder（H.264 硬件优先）
           → vendor_mp4_muxer 封装 → 回传 ArrayBuffer
    └─ POST {BRIDGE}/b50/upload → 服务器缓存 → 机器人发群
  本地服务 127.0.0.1:8777：工作页、/b50/* 静态资源、谱面/曲绘/音频同源代理与缓存
```

复用关系：
- 画面：直接复用模板的 `src/skin-renderer.ts`、`src/types.ts`、`src/highlight.ts` 和 `vendor/maimai-chart-engine`（MainRenderer），没有重写皮肤与谱面逻辑。
- 取数：直接复用 maimaiDX 的 `get_user` / `get_best50` / `score_cache` 与曲库单例。
- 手机通道：直接复用 mai_preview 原有的手机桥（同一 8778 端口、同一鉴权和 CORS、同一个工作页轮询循环）；原「谱面确认」链路完全保留。

## 3. 本次改动清单

### 服务端（HoshinoBot `hoshino/modules/mai_preview/`，留档在 `hoshino/mai_preview/`）

| 文件 | 说明 |
| --- | --- |
| `b50_bridge.py`（新增） | 档位、任务队列/租约/超时、`/b50/report`、`/b50/upload`、`/b50/status`、管理员联调 `/debug/b50`、maimaiDX→B50Data 转换、群命令处理 |
| `phone_bridge.py`（修改） | `handle_api_task` 优先派发 B50 任务；`make_app` 注册 B50 路由。基于线上最新版合并，原 se_pos_ms 正解音中转与补音轨逻辑保留 |
| `mai_preview.py`（修改） | 增加前缀命令 `生成B50视频` / `生成b50视频` 与帮助文案；原「谱面确认」不变 |
| `config.py` | 不需要改 |

接口细节见 [phone/b50-web/CONTRACT.md](b50-web/CONTRACT.md)。

### 手机 App「Mai预览节点」1.5.0（改动文件在 `phone/android/`，APK 见 `phone/apk/`）

- `LocalServer.java`：新增 `/b50/<path>` 静态资源；`/b50/chart/<chartId>.txt?src=` 与 `/b50/cover/<lxnsMusicId>.png?src=` 同源代理+落盘缓存；`/audio` 白名单加入 `assets2.lxns.net` / `assets.lxns.net` / `b50-cdn.bakapiano.com`，B50 音轨单独缓存避免与谱面曲号冲突；`src` 仅允许白名单域名（拒绝内网/元数据地址）。
- `worker.html`（生产工作页）：新增 `runOneB50Task`，识别 `task.kind === 'b50'`；负责音频解码/截取、`/b50/report` 4 秒心跳、上传成品、超时与错误处理。原 `runOneTask` 谱面路径未改。
- `AndroidManifest.xml`：`versionCode 19 / versionName 1.5.0`。
- `build.sh`：打包前把 `phone/b50-web/dist/b50-worker.js`、三套内置皮肤、`sensor.webp`、11 个打点 wav 组装进 APK 的 `assets/web/b50/`。

APK 构建产物：`phone/apk/mai-preview-node-1.5.0-b50.apk`（约 66.5 MiB，未入 git）。

### 手机端 B50 Worker（`phone/b50-web/`）

| 文件 | 说明 |
| --- | --- |
| `src/render-core.ts` | `prepareShow` / `ShowRenderer.renderScene` / `activeScenesAt`；浏览器 OffscreenCanvas 版 B50 画面渲染核心 |
| `src/skin-browser.ts` | fetch + createImageBitmap 的内置皮肤/曲绘加载器（三套皮肤、曲绘并发 6） |
| `src/audio-mix.ts` | 模板混音算法移植：音乐 + 11 路打点音 + OP/ED BGM、交叉淡化、软限幅 |
| `src/worker.ts` | classic Worker：DOM/Image shim、消息协议、AAC→Opus→无声降级、H.264 编码、MP4 封装 |
| `build.mjs` | esbuild 打包 → `dist/b50-worker.js`（约 600 KB，已入库，可直接用于构建 APK） |
| `vendor_mp4_muxer.mjs` | 复制的 MP4 muxer |
| `test/` | 单测、mock/真实浏览器 e2e 脚本与报告摘要 |

## 4. 使用

1. 确保手机上的「Mai预览节点」1.5.0 已启动并在线（App 内通知栏有常驻通知；原版 1.4.9 的谱面确认继续可用）。
2. 群成员先完成 maimaiDX 绑定（`lxbind` 落雪 或 `dfbind` 水鱼，至少成功上传/同步过一次）；或在机器人本地成绩缓存里有记录。
3. 在群里发送 **`生成B50视频`**。
4. 机器人会依次回复：已收到 → 排队第 N 位（预计耗时）→ 完成后「正在发送」→ 视频。
5. 默认每人同时只允许 1 个进行中任务，队列上限 8；默认总等待超时 2400 秒，手机端单任务上限 45 分钟。

### 档位（服务器决定，手机按任务 `profile` 执行）

| 档位 | 分辨率 / 帧率 | 视频码率 | 音频 | 每首时长 | 转场 | 适用 |
| --- | --- | --- | --- | --- | --- | --- |
| `mobile`（默认） | 960×540 @ 30fps | 1.5 Mbps | 128 kbps Opus | 8 秒 | 0.4 秒 | 群聊日常、流量小、最快 |
| `balanced` | 1280×720 @ 30fps | 2.6 Mbps | 128 kbps Opus | 10 秒 | 0.5 秒 | 想要更清晰（体积/耗时约 +60–80%） |

- 切换默认档位：在服务器启动环境里设置 `B50_VIDEO_PROFILE=balanced` 后重启机器人（重启后手机工作页自动重连）。
- 其他环境变量：`B50_VIDEO_TIMEOUT_SEC`(2400)、`B50_VIDEO_QUEUE_LIMIT`(8)、`B50_VIDEO_LEASE_SEC`(120)、`B50_VIDEO_ESTIMATE_SEC`(420，仅用于提示语估算)。
- 手机端对单个任务的上限由任务 `timeout_ms` 与工作页 `B50_TIMEOUT_DEFAULT_MS`(2700s) 取较小值；上传上限 200 MB。

## 5. 实测（Mi 10 Pro / 骁龙 865 / Android 13 / WebView 116）

| 用例 | 场景 | 手机用时 | 成品规格 | 体积 |
| --- | --- | --- | --- | --- |
| 2 首迷你 B50（OP+2 曲+ED） | 960×540@30 | 12.9 秒 | 744 帧 / 24.82 秒，H.264 High + Opus 48k 双声道 | 4.50 MiB |
| **完整 50 首 B50** | 960×540@30，8 秒/首 | **284 秒（约 4 分 44 秒）** | **11,688 帧 / 389.62 秒（6 分 30 秒）**，H.264 High + Opus 48k 双声道，无解码错误 | **81.9 MiB** |

- 完整 50 首中：音频阶段（拉谱面/曲绘/50 首音乐解码混音 + 2 段 BGM）约 160 秒，视频渲染+编码约 100 秒，上传约 15 秒。
- 音轨实测 mean_volume ≈ −12.9 dB、max ≈ −1.8 dB，有真实音乐、打点音、交叉淡化（详见 `phone/b50-web/test/reports/`）。
- 手机端音频编码：Android WebView 的 `AudioEncoder` 不支持 AAC，Worker 自动退到 **Opus-in-MP4**（与现有手机谱面视频同一策略）；若某些老播放器不认，可在服务器用 `ffmpeg -i in.mp4 -c:v copy -c:a aac -b:a 128k out.mp4` 无损重封装音轨后再发。

### 自动化测试

```bash
# 1) Worker 音频混音单测（112 项）
cd phone/b50-web
node ../../node_modules/tsx/dist/cli.mjs test/unit-audio-mix.test.ts
# 2) 编码/混音/封装 mock 链路（221 项，Chrome/Edge headless）
node test/run-browser-test.mjs
# 3) 真实 render-core 渲染测试（真 Worker + OffscreenCanvas）
node test/run-render-core-test.mjs
# 4) 真实 render-core 冒烟 MP4（真实谱面/皮肤）
node test/run-browser-test.mjs --no-build --worker=dist/b50-worker.js --real --cases=real-slide-smoke,real-song-smoke --out=test/out/real
# 5) 重新打包 Worker（改了 src 后）
node build.mjs
# 6) 服务端 32 项单测（在服务器插件目录，见 hoshino/mai_preview/test_b50_bridge.py）
py -3.10 -m unittest test_b50_bridge -v
```

报告摘要：`phone/b50-web/test/reports/`。

## 6. 线上部署记录（2026-12-27）

- 服务器：`HoshinoBot\hoshino\modules\mai_preview\` 覆盖 `b50_bridge.py`、`phone_bridge.py`、`mai_preview.py`；覆盖前原文件备份在插件目录 `_bak_before_b50_20261227_1843\`。重启方式：结束运行 `run.py` 的 python 进程 → `schtasks /run /tn HoshinoBot` → 约 30 秒后桥 `http://<服务器>:8778/healthz` 返回 online。
- 手机：`adb install -r phone/apk/mai-preview-node-1.5.0-b50.apk`，启动 `moe.mai.preview.node/.MainActivity`；桥 `/status` 确认 `online_phones=1`、`worker.alive=true`、工作页 `worker-4`。
- 线上验证：
  - `GET /b50/status` 正常；`/api/task` 先派发 B50、空队列时照旧返回原谱面任务；
  - 真实绑定用户的 `get_b50_for_qq` 在线取数成功（15 + 35 首，字段映射完整）；
  - 手机真机完成 2 首与 50 首两轮实际渲染并上传成功（数据见上表）；
  - 手机本地路由探测：`/b50/*` 静态资源、谱面/曲绘/音频代理与缓存全部 200；非法 `src`/路径穿越被 403/400 拒绝。

## 7. 调试与排障

- 看队列/进度：`GET http://<服务器>:8778/b50/status?token=<PHONE_BRIDGE_TOKEN>`（`queue.running.phase/frames/total_frames`；完成记录在 `recent_finished`）。
- 不经过 QQ 直接联调入队（管理员，需要 token）：
  ```bash
  curl -X POST "http://<服务器>:8778/debug/b50?token=<TOKEN>" -H "Content-Type: application/json" \
       --data-binary @b50.json
  # 可包一层 {"b50": {...b50.json...}, "qq":"debug_xxx", "profile":"mobile", "timeout_sec":900}
  ```
  只走队列/渲染/上传，不发任何 QQ 消息；产物落在服务器 `hoshino/modules/mai_preview/cache/b50/<job_id>.mp4`。
- 看手机日志：`adb logcat | grep -i "mai_preview\|B50"`（工作页 console 已转发到 logcat）。
- 常见提示：
  - 「还没有找到你的 maimaiDX 绑定或成绩缓存」→ 先发 `lxbind` 或 `dfbind` 绑定，并确认查分器有成绩。
  - 「你已有一个 B50 视频任务正在进行中」→ 等上一条完成。
  - 「当前 B50 视频排队人数已满」→ 稍后再试或调大 `B50_VIDEO_QUEUE_LIMIT`。
  - 超时/手机长时间无响应 → 检查 App 是否在线（`/status` 中 `worker.alive` 应为 true）、手机是否锁屏杀后台（把 Mai预览节点加入电池无限制/自启动）。
- 清理：服务器缓存 `cache/b50/` 已完成文件可手动删除；手机端音频/谱面/曲绘缓存位于 App 私有目录，不占对外存储。

## 8. 已知边界

- 群命令固定使用内置皮肤 `maigen-prism` 与纯默认配置；不支持群友自定义上传皮肤 zip / 逐曲剪辑（这些仍可在网页版/桌面版完成）。Worker 与三套内置皮肤（maigen-prism / maigen-circle / scorehub-card）的渲染已通过浏览器真 Worker 测试，后续可扩展命令参数选择皮肤。
- 依赖 Android WebView 的 OffscreenCanvas / WebCodecs（本机 WebView 116 实测通过）；系统需要 CJK 字体（Android 自带 Noto Sans CJK）。
- 手机端混音与渲染全部在 App 内完成；服务器只在发群时读取成品文件。
- 机器人必须保持在线；手机 App 必须保持后台运行（现有 Mai预览节点 的常驻通知/电池白名单策略沿用）。

# B50 Worker 浏览器端测试报告

- 生成时间：2026-12-27T10:38:16.942Z
- 浏览器：C:/Program Files/Google/Chrome/Application/chrome.exe
- User-Agent：Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36
- Worker bundle：dist/b50-worker.js（真实 render-core，真实 classic Worker 加载）
- WebCodecs AudioEncoder 支持：{"mp4a.40.2":true,"opus":true}
- WebCodecs VideoEncoder 支持：{"avc1.640028":false,"avc1.4D401F":true,"avc1.42E01E":true}
- 总结果：**全部通过**（55/55 项断言通过）

## 用例 real-slide-smoke

- 成品：`test/out/real/real-slide-smoke.mp4`（39484 bytes，墙钟 354 ms，结束原因 blob）
- 容器：duration=1.216000s，size=39484 bytes
  - video: h264/Main 640x360 duration=1.200000 nb_frames=18 fps=15/1
  - audio: aac/LC 48000Hz 2ch duration=1.216000 nb_frames=57 fps=0/0
- 阶段：preparing → audio → video → flushing → muxing → done；state 次数 10，最大间隔 153 ms
- need-audio：[{"kind":"sfx","reqId":1},{"kind":"slide","reqId":2,"url":"/b50/skins/maigen-circle/assets/audio/opening.m4a"}]
- slide 解码：{"url":"/b50/skins/maigen-circle/assets/audio/opening.m4a","frames":4320000,"channels":2,"sampleRate":48000}
- Worker 日志：
  - [init] job=test_real-slide-smoke 输出 640x360@15fps 视频 600000bps / 音频 128000bps origin=http://127.0.0.1:51297
  - [init] prepareShow 完成，用时 78ms；场景 1 个，时长 1.200s，过渡 0s，视频 18 帧
  - [scene 0] slide start=0.000s dur=1.200s bgm=opening title=Real Core Smoke
  - [init] 混音参数 musicVolume=0.78 sfxVolume=0.42 audioFadeSec=0.25 soundOffsetMs=0；skin=scorehub-card
  - [audio] AudioEncoder 选型 mp4a.40.2 → muxer 'aac'（48k 双声道 128000bps）
  - [audio] 打点音包就绪 11/11（answer,tap,touch,break,slide,cheer,ex,firework,break_slide,break_slide_cheer,touch_hold）
  - [audio] 时间线：输出 57600 采样帧（1.200s），过渡 0 采样帧
  - [audio] AAC 预置延迟自检：解码 24576 帧，互相关峰值 lag=0 采样（score=15.98）
  - [audio] slide #0 url=/b50/skins/maigen-circle/assets/audio/opening.m4a → 页面耗时 123ms，收到 90.000s（循环铺满 1.200s）；音量 0.78，淡入 0.35s / 淡出 0.55s
  - [audio] 场景 1/1（slide）PCM 1.200s，混音+取 BGM 总耗时 132ms
  - [audio] 音轨完成：57 帧 mp4a.40.2（muxer=aac），输入 57600 采样帧（1.200s），音频阶段耗时 0.16s
  - [muxer] 音轨已写入 57 帧（aac）
  - [video] 主配置不支持，降级 avc1.4D401F
  - [video] 编码配置 avc1.4D401F 640x360 @15fps 0.60Mbps hw=no-preference latency=realtime
  - [video] 编码完成 18 帧（输出 chunk 18 个），用时 0.03s（697.67 fps）
  - [done] real-slide-smoke.mp4：0.04 MB，视频 18 帧 1.200s，音频 aac 57 帧，封装耗时 1ms，总耗时 0.33s

## 用例 real-song-smoke

- 成品：`test/out/real/real-song-smoke.mp4`（181114 bytes，墙钟 343 ms，结束原因 blob）
- 容器：duration=2.005333s，size=181114 bytes
  - video: h264/Main 640x360 duration=2.000000 nb_frames=30 fps=15/1
  - audio: aac/LC 48000Hz 2ch duration=2.005333 nb_frames=94 fps=0/0
- 阶段：preparing → audio → video → flushing → muxing → done；state 次数 11，最大间隔 187 ms
- need-audio：[{"kind":"sfx","reqId":1},{"kind":"song","reqId":2,"lxnsMusicId":1001,"seekSec":33.6,"durationSec":2.1}]
- Worker 日志：
  - [init] job=test_real-song-smoke 输出 640x360@15fps 视频 800000bps / 音频 128000bps origin=http://127.0.0.1:51297
  - [init] prepareShow 完成，用时 175ms；场景 1 个，时长 2.000s，过渡 0s，视频 30 帧
  - [scene 0] song start=0.000s dur=2.000s lxnsMusicId=1001「Fixture Song」 notes=96 startChartMs=35200 endChartMs=37200 musicStartSec=33.600
  - [init] 混音参数 musicVolume=0.78 sfxVolume=0.42 audioFadeSec=0.25 soundOffsetMs=0；skin=maigen-prism
  - [audio] AudioEncoder 选型 mp4a.40.2 → muxer 'aac'（48k 双声道 128000bps）
  - [audio] 打点音包就绪 11/11（answer,tap,touch,break,slide,cheer,ex,firework,break_slide,break_slide_cheer,touch_hold）
  - [audio] 时间线：输出 96000 采样帧（2.000s），过渡 0 采样帧
  - [audio] AAC 预置延迟自检：解码 24576 帧，互相关峰值 lag=0 采样（score=15.98）
  - [audio] song #0「Fixture Song」请求音乐 seek=33.600s dur=2.100s → 页面耗时 29ms，收到 2.100s；混音 7ms（音符 96，musicStartSec=33.600s，fade=0.25s）
  - [audio] 场景 1/1（song）PCM 2.000s，混音+取音乐 总耗时 47ms
  - [audio] 音轨完成：94 帧 mp4a.40.2（muxer=aac），输入 96000 采样帧（2.000s），音频阶段耗时 0.07s
  - [muxer] 音轨已写入 94 帧（aac）
  - [video] 主配置不支持，降级 avc1.4D401F
  - [video] 编码配置 avc1.4D401F 640x360 @15fps 0.80Mbps hw=no-preference latency=realtime
  - [video] 编码完成 30 帧（输出 chunk 30 个），用时 0.07s（431.65 fps）
  - [done] real-song-smoke.mp4：0.17 MB，视频 30 帧 2.000s，音频 aac 94 帧，封装耗时 1ms，总耗时 0.33s

## 断言明细

| 用例 | 断言 | 结果 | 细节 |
|---|---|---|---|
| real-slide-smoke | worker endReason=blob | PASS | blob |
| real-slide-smoke | worker errors empty | PASS |  |
| real-slide-smoke | blob meta mime/name/jobId | PASS | {"jobId":"test_real-slide-smoke","name":"real-slide-smoke.mp4","mime":"video/mp4","bytes":39484} |
| real-slide-smoke | state phase seen: preparing | PASS | preparing→audio→video→flushing→muxing→done |
| real-slide-smoke | state phase seen: audio | PASS | preparing→audio→video→flushing→muxing→done |
| real-slide-smoke | state phase seen: video | PASS | preparing→audio→video→flushing→muxing→done |
| real-slide-smoke | state phase seen: flushing | PASS | preparing→audio→video→flushing→muxing→done |
| real-slide-smoke | state phase seen: muxing | PASS | preparing→audio→video→flushing→muxing→done |
| real-slide-smoke | state phase seen: done | PASS | preparing→audio→video→flushing→muxing→done |
| real-slide-smoke | state done seen after blob | PASS | done states=1 |
| real-slide-smoke | state heartbeat gap <= 2600ms | PASS | maxGap=153ms over 10 states |
| real-slide-smoke | video progress reached totalFrames | PASS | {"at":350,"phase":"video","frames":18,"totalFrames":18} |
| real-slide-smoke | has video stream h264 | PASS | h264 Main |
| real-slide-smoke | video size 640x360 | PASS | 640x360 |
| real-slide-smoke | video nb_frames=18 | PASS | 18 |
| real-slide-smoke | video duration ~1.2 | PASS | dur=1.2 |
| real-slide-smoke | video avg_frame_rate=15 | PASS | 15/1 |
| real-slide-smoke | container duration ~1.2 | PASS | format.duration=1.216 size=39484 |
| real-slide-smoke | has audio stream aac | PASS | aac / mp4a |
| real-slide-smoke | audio 48k stereo | PASS | sr=48000 ch=2 |
| real-slide-smoke | audio duration ~1.2 | PASS | dur=1.216 |
| real-slide-smoke | audio decoded nonzero | PASS | frames=58368 peak=0.5204 |
| real-slide-smoke | audio peak no clipping (<1.05) | PASS | peak=0.5204 |
| real-slide-smoke | audio decoded duration ~1.2 | PASS | decodedSec=1.216 |
| real-slide-smoke | 真实 render-core: prepareShow 完成 | PASS |  |
| real-slide-smoke | 真实 render-core: need-audio 含 sfx + slide(opening) | PASS | sfx,slide |
| real-slide-smoke | 真实 render-core: slide url 归一化到 /b50/skins/<id>/assets/audio/opening.m4a | PASS | /b50/skins/maigen-circle/assets/audio/opening.m4a |
| real-song-smoke | worker endReason=blob | PASS | blob |
| real-song-smoke | worker errors empty | PASS |  |
| real-song-smoke | blob meta mime/name/jobId | PASS | {"jobId":"test_real-song-smoke","name":"real-song-smoke.mp4","mime":"video/mp4","bytes":181114} |
| real-song-smoke | state phase seen: preparing | PASS | preparing→audio→video→flushing→muxing→done |
| real-song-smoke | state phase seen: audio | PASS | preparing→audio→video→flushing→muxing→done |
| real-song-smoke | state phase seen: video | PASS | preparing→audio→video→flushing→muxing→done |
| real-song-smoke | state phase seen: flushing | PASS | preparing→audio→video→flushing→muxing→done |
| real-song-smoke | state phase seen: muxing | PASS | preparing→audio→video→flushing→muxing→done |
| real-song-smoke | state phase seen: done | PASS | preparing→audio→video→flushing→muxing→done |
| real-song-smoke | state done seen after blob | PASS | done states=1 |
| real-song-smoke | state heartbeat gap <= 2600ms | PASS | maxGap=187ms over 11 states |
| real-song-smoke | video progress reached totalFrames | PASS | {"at":341,"phase":"video","frames":30,"totalFrames":30} |
| real-song-smoke | has video stream h264 | PASS | h264 Main |
| real-song-smoke | video size 640x360 | PASS | 640x360 |
| real-song-smoke | video nb_frames=30 | PASS | 30 |
| real-song-smoke | video duration ~2 | PASS | dur=2 |
| real-song-smoke | video avg_frame_rate=15 | PASS | 15/1 |
| real-song-smoke | container duration ~2 | PASS | format.duration=2.005333 size=181114 |
| real-song-smoke | has audio stream aac | PASS | aac / mp4a |
| real-song-smoke | audio 48k stereo | PASS | sr=48000 ch=2 |
| real-song-smoke | audio duration ~2 | PASS | dur=2.005333 |
| real-song-smoke | audio decoded nonzero | PASS | frames=96256 peak=0.4696 |
| real-song-smoke | audio peak no clipping (<1.05) | PASS | peak=0.4696 |
| real-song-smoke | audio decoded duration ~2 | PASS | decodedSec=2.0053 |
| real-song-smoke | 真实 render-core: need-audio 顺序 sfx → song | PASS | sfx,song |
| real-song-smoke | 真实 render-core: 谱面成功解析（日志 notes=96） | PASS |  |
| real-song-smoke | 真实 render-core: 歌曲音乐请求字段 (id=1001, dur=2.1, seek>=0) | PASS | {"kind":"song","reqId":2,"lxnsMusicId":1001,"seekSec":33.6,"durationSec":2.1} |
| real-song-smoke | 真实 render-core: 音乐 + 打点音混音完成 | PASS |  |

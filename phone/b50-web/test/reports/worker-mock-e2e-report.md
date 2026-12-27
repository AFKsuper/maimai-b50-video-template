# B50 Worker 浏览器端测试报告

- 生成时间：2026-12-27T10:38:09.138Z
- 浏览器：C:/Program Files/Google/Chrome/Application/chrome.exe
- User-Agent：Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36
- Worker bundle：test/out/b50-worker.mock.js（mock render-core，真实 classic Worker 加载）
- WebCodecs AudioEncoder 支持：{"mp4a.40.2":true,"opus":true}
- WebCodecs VideoEncoder 支持：{"avc1.640028":false,"avc1.4D401F":true,"avc1.42E01E":true}
- 总结果：**全部通过**（221/221 项断言通过）

## 用例 two-songs-aac

- 成品：`test/out/two-songs-aac.mp4`（140116 bytes，墙钟 211 ms，结束原因 blob）
- 容器：duration=3.605333s，size=140116 bytes
  - video: h264/Main 320x180 duration=3.600000 nb_frames=54 fps=15/1
  - audio: aac/LC 48000Hz 2ch duration=3.605333 nb_frames=169 fps=0/0
- 阶段：preparing → audio → video → flushing → muxing → done；state 次数 15，最大间隔 78 ms
- need-audio：[{"kind":"sfx","reqId":1},{"kind":"song","reqId":2,"lxnsMusicId":1001,"seekSec":30,"durationSec":2.1},{"kind":"song","reqId":3,"lxnsMusicId":1002,"seekSec":30,"durationSec":2.1}]
- 音频频谱（Goertzel 幅度）：`{"440@[1.00,1.10]":0.2276,"880@[1.00,1.10]":0,"440@[1.70,1.80]":0.1371,"880@[1.70,1.80]":0.0537,"440@[1.75,1.85]":0.0938,"880@[1.75,1.85]":0.0938,"440@[1.85,1.95]":0.025,"880@[1.85,1.95]":0.1717,"440@[2.40,2.50]":0,"880@[2.40,2.50]":0.2278}`
- 画面平均色：{"early":[205,66,66],"mid":[131,84,136],"late":[53,94,202]}
- Worker 日志：
  - [init] job=test_two-songs-aac 输出 320x180@15fps 视频 500000bps / 音频 128000bps origin=http://127.0.0.1:65063
  - [init] prepareShow 完成，用时 25ms；场景 2 个，时长 3.600s，过渡 0.4s，视频 54 帧
  - [scene 0] song start=0.000s dur=2.000s lxnsMusicId=1001「Mock Song A」 notes=0 startChartMs=10000 endChartMs=12000 musicStartSec=30.000
  - [scene 1] song start=1.600s dur=2.000s lxnsMusicId=1002「Mock Song B」 notes=0 startChartMs=10000 endChartMs=12000 musicStartSec=30.000
  - [init] 混音参数 musicVolume=0.78 sfxVolume=0.42 audioFadeSec=0.25 soundOffsetMs=0；skin=scorehub-card
  - [audio] AudioEncoder 选型 mp4a.40.2 → muxer 'aac'（48k 双声道 128000bps）
  - [audio] 打点音包就绪 11/11（answer,tap,touch,break,slide,cheer,ex,firework,break_slide,break_slide_cheer,touch_hold）
  - [audio] 时间线：输出 172800 采样帧（3.600s），过渡 19200 采样帧
  - [audio] AAC 预置延迟自检：解码 24576 帧，互相关峰值 lag=0 采样（score=15.98）
  - [audio] song #0「Mock Song A」请求音乐 seek=30.000s dur=2.100s → 页面耗时 29ms，收到 2.100s；混音 4ms（音符 0，musicStartSec=30.000s，fade=0.25s）
  - [audio] 场景 1/2（song）PCM 2.000s，混音+取音乐 总耗时 41ms
  - [audio] song #1「Mock Song B」请求音乐 seek=30.000s dur=2.100s → 页面耗时 28ms，收到 2.100s；混音 2ms（音符 0，musicStartSec=30.000s，fade=0.25s）
  - [audio] 场景 2/2（song）PCM 2.000s，混音+取音乐 总耗时 38ms
  - [audio] 音轨完成：169 帧 mp4a.40.2（muxer=aac），输入 172800 采样帧（3.600s），音频阶段耗时 0.10s
  - [muxer] 音轨已写入 169 帧（aac）
  - [video] 主配置不支持，降级 avc1.4D401F
  - [video] 编码配置 avc1.4D401F 320x180 @15fps 0.50Mbps hw=no-preference latency=realtime
  - [video] 编码完成 54 帧（输出 chunk 54 个），用时 0.02s（2168.67 fps）
  - [done] two-songs-aac.mp4：0.13 MB，视频 54 帧 3.600s，音频 aac 169 帧，封装耗时 1ms，总耗时 0.20s

## 用例 two-songs-opus

- 成品：`test/out/two-songs-opus.mp4`（140110 bytes，墙钟 142 ms，结束原因 blob）
- 容器：duration=3.620000s，size=140110 bytes
  - video: h264/Main 320x180 duration=3.600000 nb_frames=54 fps=15/1
  - audio: opus 48000Hz 2ch duration=3.620000 nb_frames=181 fps=0/0
- 阶段：preparing → audio → video → flushing → muxing → done；state 次数 15，最大间隔 39 ms
- need-audio：[{"kind":"sfx","reqId":1},{"kind":"song","reqId":2,"lxnsMusicId":1001,"seekSec":30,"durationSec":2.1},{"kind":"song","reqId":3,"lxnsMusicId":1002,"seekSec":30,"durationSec":2.1}]
- 音频频谱（Goertzel 幅度）：`{"440@[1.00,1.10]":0.2276,"880@[1.00,1.10]":0,"440@[1.70,1.80]":0.1374,"880@[1.70,1.80]":0.0538,"440@[1.75,1.85]":0.0941,"880@[1.75,1.85]":0.0942,"440@[1.85,1.95]":0.025,"880@[1.85,1.95]":0.172,"440@[2.40,2.50]":0,"880@[2.40,2.50]":0.2273}`
- 画面平均色：{"early":[205,66,66],"mid":[131,84,136],"late":[53,94,202]}
- Worker 日志：
  - [init] job=test_two-songs-opus 输出 320x180@15fps 视频 500000bps / 音频 128000bps origin=http://127.0.0.1:65063
  - [init] prepareShow 完成，用时 21ms；场景 2 个，时长 3.600s，过渡 0.4s，视频 54 帧
  - [scene 0] song start=0.000s dur=2.000s lxnsMusicId=1001「Mock Song A」 notes=0 startChartMs=10000 endChartMs=12000 musicStartSec=30.000
  - [scene 1] song start=1.600s dur=2.000s lxnsMusicId=1002「Mock Song B」 notes=0 startChartMs=10000 endChartMs=12000 musicStartSec=30.000
  - [init] 混音参数 musicVolume=0.78 sfxVolume=0.42 audioFadeSec=0.25 soundOffsetMs=0；skin=scorehub-card
  - [audio] AudioEncoder 选型 opus → muxer 'opus'（48k 双声道 128000bps）
  - [audio] 打点音包就绪 11/11（answer,tap,touch,break,slide,cheer,ex,firework,break_slide,break_slide_cheer,touch_hold）
  - [audio] 时间线：输出 172800 采样帧（3.600s），过渡 19200 采样帧
  - [audio] song #0「Mock Song A」请求音乐 seek=30.000s dur=2.100s → 页面耗时 27ms，收到 2.100s；混音 4ms（音符 0，musicStartSec=30.000s，fade=0.25s）
  - [audio] 场景 1/2（song）PCM 2.000s，混音+取音乐 总耗时 39ms
  - [audio] song #1「Mock Song B」请求音乐 seek=30.000s dur=2.100s → 页面耗时 27ms，收到 2.100s；混音 2ms（音符 0，musicStartSec=30.000s，fade=0.25s）
  - [audio] 场景 2/2（song）PCM 2.000s，混音+取音乐 总耗时 38ms
  - [audio] 音轨完成：181 帧 opus（muxer=opus），输入 172800 采样帧（3.600s），音频阶段耗时 0.08s
  - [muxer] 音轨已写入 181 帧（opus）
  - [video] 主配置不支持，降级 avc1.4D401F
  - [video] 编码配置 avc1.4D401F 320x180 @15fps 0.50Mbps hw=no-preference latency=realtime
  - [video] 编码完成 54 帧（输出 chunk 54 个），用时 0.02s（2511.63 fps）
  - [done] two-songs-opus.mp4：0.13 MB，视频 54 帧 3.600s，音频 opus 181 帧，封装耗时 1ms，总耗时 0.13s

## 用例 two-songs-aac-priming2048

- 成品：`test/out/two-songs-aac-priming2048.mp4`（139443 bytes，墙钟 141 ms，结束原因 blob）
- 容器：duration=3.605333s，size=139443 bytes
  - video: h264/Main 320x180 duration=3.600000 nb_frames=54 fps=15/1
  - audio: aac/LC 48000Hz 2ch duration=3.605333 nb_frames=169 fps=0/0
- 阶段：preparing → audio → video → flushing → muxing → done；state 次数 15，最大间隔 39 ms
- need-audio：[{"kind":"sfx","reqId":1},{"kind":"song","reqId":2,"lxnsMusicId":1001,"seekSec":30,"durationSec":2.1},{"kind":"song","reqId":3,"lxnsMusicId":1002,"seekSec":30,"durationSec":2.1}]
- 音频频谱（Goertzel 幅度）：`{"440@[1.00,1.10]":0.2276,"880@[1.00,1.10]":0,"440@[1.70,1.80]":0.1371,"880@[1.70,1.80]":0.0537,"440@[1.75,1.85]":0.0938,"880@[1.75,1.85]":0.0938,"440@[1.85,1.95]":0.025,"880@[1.85,1.95]":0.1717,"440@[2.40,2.50]":0,"880@[2.40,2.50]":0.2278}`
- 画面平均色：{"early":[205,66,66],"mid":[131,84,136],"late":[53,94,202]}
- Worker 日志：
  - [init] job=test_two-songs-aac-priming2048 输出 320x180@15fps 视频 500000bps / 音频 128000bps origin=http://127.0.0.1:65063
  - [init] prepareShow 完成，用时 23ms；场景 2 个，时长 3.600s，过渡 0.4s，视频 54 帧
  - [scene 0] song start=0.000s dur=2.000s lxnsMusicId=1001「Mock Song A」 notes=0 startChartMs=10000 endChartMs=12000 musicStartSec=30.000
  - [scene 1] song start=1.600s dur=2.000s lxnsMusicId=1002「Mock Song B」 notes=0 startChartMs=10000 endChartMs=12000 musicStartSec=30.000
  - [init] 混音参数 musicVolume=0.78 sfxVolume=0.42 audioFadeSec=0.25 soundOffsetMs=0；skin=scorehub-card
  - [audio] AudioEncoder 选型 mp4a.40.2 → muxer 'aac'（48k 双声道 128000bps）
  - [audio] 打点音包就绪 11/11（answer,tap,touch,break,slide,cheer,ex,firework,break_slide,break_slide_cheer,touch_hold）
  - [audio] 时间线：输出 172800 采样帧（3.600s），过渡 19200 采样帧
  - [audio] AAC 预置延迟 2048 采样（42.67ms）：混音输出整体提前相同帧数以对齐画面
  - [audio] song #0「Mock Song A」请求音乐 seek=30.000s dur=2.100s → 页面耗时 28ms，收到 2.100s；混音 4ms（音符 0，musicStartSec=30.000s，fade=0.25s）
  - [audio] 场景 1/2（song）PCM 2.000s，混音+取音乐 总耗时 39ms
  - [audio] song #1「Mock Song B」请求音乐 seek=30.000s dur=2.100s → 页面耗时 27ms，收到 2.100s；混音 2ms（音符 0，musicStartSec=30.000s，fade=0.25s）
  - [audio] 场景 2/2（song）PCM 2.000s，混音+取音乐 总耗时 38ms
  - [audio] 音轨完成：169 帧 mp4a.40.2（muxer=aac），输入 172800 采样帧（3.600s），音频阶段耗时 0.08s
  - [muxer] 音轨已写入 169 帧（aac）
  - [video] 主配置不支持，降级 avc1.4D401F
  - [video] 编码配置 avc1.4D401F 320x180 @15fps 0.50Mbps hw=no-preference latency=realtime
  - [video] 编码完成 54 帧（输出 chunk 54 个），用时 0.02s（2647.06 fps）
  - [done] two-songs-aac-priming2048.mp4：0.13 MB，视频 54 帧 3.600s，音频 aac 169 帧，封装耗时 1ms，总耗时 0.14s

## 用例 slide-song-fallback

- 成品：`test/out/slide-song-fallback.mp4`（109403 bytes，墙钟 224 ms，结束原因 blob）
- 容器：duration=2.816000s，size=109403 bytes
  - video: h264/Main 320x180 duration=2.800000 nb_frames=42 fps=15/1
  - audio: aac/LC 48000Hz 2ch duration=2.816000 nb_frames=132 fps=0/0
- 阶段：preparing → audio → video → flushing → muxing → done；state 次数 14，最大间隔 130 ms
- need-audio：[{"kind":"sfx","reqId":1},{"kind":"slide","reqId":2,"url":"/b50/skins/maigen-circle/assets/audio/opening.m4a"},{"kind":"song","reqId":3,"lxnsMusicId":1003,"seekSec":30,"durationSec":2.1}]
- slide 解码：{"url":"/b50/skins/maigen-circle/assets/audio/opening.m4a","frames":4320000,"channels":2,"sampleRate":48000}
- 音频 RMS：{"slideBgm_0_2_0_5":0.1411,"hits_1170_1290":0.0333,"hits_1620_1740":0.0466,"tone660_song":0.0016}
- 画面平均色：{"early":[207,68,68],"mid":[47,88,197],"late":[56,97,205]}
- Worker 日志：
  - [init] job=test_slide-song-fallback 输出 320x180@15fps 视频 500000bps / 音频 128000bps origin=http://127.0.0.1:65063
  - [init] prepareShow 完成，用时 21ms；场景 2 个，时长 2.800s，过渡 0.4s，视频 42 帧
  - [scene 0] slide start=0.000s dur=1.200s bgm=opening title=Mock OP
  - [scene 1] song start=0.800s dur=2.000s lxnsMusicId=1003「Mock Song C（音乐获取失败）」 notes=5 startChartMs=10000 endChartMs=12000 musicStartSec=30.000
  - [init] 混音参数 musicVolume=0.78 sfxVolume=0.42 audioFadeSec=0.8 soundOffsetMs=0；skin=scorehub-card
  - [audio] AudioEncoder 选型 mp4a.40.2 → muxer 'aac'（48k 双声道 128000bps）
  - [audio] 打点音包就绪 11/11（answer,tap,touch,break,slide,cheer,ex,firework,break_slide,break_slide_cheer,touch_hold）
  - [audio] 时间线：输出 134400 采样帧（2.800s），过渡 19200 采样帧
  - [audio] AAC 预置延迟自检：解码 24576 帧，互相关峰值 lag=0 采样（score=15.98）
  - [audio] slide #0 url=/b50/skins/maigen-circle/assets/audio/opening.m4a → 页面耗时 111ms，收到 90.000s（循环铺满 1.200s）；音量 0.78，淡入 0.35s / 淡出 0.55s
  - [audio] 场景 1/2（slide）PCM 1.200s，混音+取 BGM 总耗时 117ms
  - [audio] song #1 音乐获取失败（mock music failure），降级为仅打点音
  - [audio] song #1「Mock Song C（音乐获取失败）」请求音乐 seek=30.000s dur=2.100s → 页面耗时 20ms，收到 无；混音 6ms（音符 5，musicStartSec=30.000s，fade=0.8s）
  - [audio] 场景 2/2（song）PCM 2.000s，混音+取音乐 总耗时 35ms
  - [audio] 音轨完成：132 帧 mp4a.40.2（muxer=aac），输入 134400 采样帧（2.800s），音频阶段耗时 0.17s
  - [muxer] 音轨已写入 132 帧（aac）
  - [video] 主配置不支持，降级 avc1.4D401F
  - [video] 编码配置 avc1.4D401F 320x180 @15fps 0.50Mbps hw=no-preference latency=realtime
  - [video] 编码完成 42 帧（输出 chunk 42 个），用时 0.02s（2692.31 fps）
  - [done] slide-song-fallback.mp4：0.10 MB，视频 42 帧 2.800s，音频 aac 132 帧，封装耗时 1ms，总耗时 0.22s

## 用例 silent-video

- 成品：`test/out/silent-video.mp4`（21175 bytes，墙钟 39 ms，结束原因 blob）
- 容器：duration=1.000000s，size=21175 bytes
  - video: h264/Main 320x180 duration=1.000000 nb_frames=15 fps=15/1
- 阶段：preparing → video → flushing → muxing → done；state 次数 7，最大间隔 26 ms
- need-audio：[]
- 画面平均色：{"early":[207,68,68],"mid":[197,58,58],"late":[205,66,66]}
- Worker 日志：
  - [init] job=test_silent-video 输出 320x180@15fps 视频 500000bps / 音频 128000bps origin=http://127.0.0.1:65063
  - [init] prepareShow 完成，用时 21ms；场景 1 个，时长 1.000s，过渡 0.4s，视频 15 帧
  - [scene 0] song start=0.000s dur=1.000s lxnsMusicId=1004「Mock Silent」 notes=0 startChartMs=10000 endChartMs=11000 musicStartSec=30.000
  - [init] 混音参数 musicVolume=0.78 sfxVolume=0.42 audioFadeSec=0.8 soundOffsetMs=0；skin=scorehub-card
  - [audio] init.forceAudioCodec='none'，跳过音轨（测试用开关）
  - [video] 主配置不支持，降级 avc1.4D401F
  - [video] 编码配置 avc1.4D401F 320x180 @15fps 0.50Mbps hw=no-preference latency=realtime
  - [video] 编码完成 15 帧（输出 chunk 15 个），用时 0.01s（1530.61 fps）
  - [done] silent-video.mp4：0.02 MB，视频 15 帧 1.000s，音频 无，封装耗时 1ms，总耗时 0.03s

## 用例 song-timeout-sfx-only

- 成品：`test/out/song-timeout-sfx-only.mp4`（38154 bytes，墙钟 422 ms，结束原因 blob）
- 容器：duration=1.002667s，size=38154 bytes
  - video: h264/Main 320x180 duration=1.000000 nb_frames=15 fps=15/1
  - audio: aac/LC 48000Hz 2ch duration=1.002667 nb_frames=47 fps=0/0
- 阶段：preparing → audio → video → flushing → muxing → done；state 次数 9，最大间隔 373 ms
- need-audio：[{"kind":"sfx","reqId":1},{"kind":"song","reqId":2,"lxnsMusicId":1005,"seekSec":12.5,"durationSec":1.1}]
- 50ms RMS 包络：[0,0,0.0001,0.035,0.0195,0.0114,0.0141,0.0088,0.0065,0.0033,0.0797,0.0493,0.0523,0.0461,0.0371,0.029,0.0202,0.014,0.0209,0.0039]
- 画面平均色：{"early":[207,68,68],"mid":[197,58,58],"late":[205,66,66]}
- Worker 日志：
  - [init] job=test_song-timeout-sfx-only 输出 320x180@15fps 视频 500000bps / 音频 128000bps origin=http://127.0.0.1:65063
  - [init] prepareShow 完成，用时 21ms；场景 1 个，时长 1.000s，过渡 0.4s，视频 15 帧
  - [scene 0] song start=0.000s dur=1.000s lxnsMusicId=1005「Mock Timeout」 notes=3 startChartMs=5000 endChartMs=6000 musicStartSec=12.500
  - [init] 混音参数 musicVolume=0.78 sfxVolume=0.42 audioFadeSec=0.8 soundOffsetMs=0；skin=scorehub-card
  - [audio] AudioEncoder 选型 mp4a.40.2 → muxer 'aac'（48k 双声道 128000bps）
  - [audio] 打点音包就绪 11/11（answer,tap,touch,break,slide,cheer,ex,firework,break_slide,break_slide_cheer,touch_hold）
  - [audio] 时间线：输出 48000 采样帧（1.000s），过渡 19200 采样帧
  - [audio] AAC 预置延迟自检：解码 24576 帧，互相关峰值 lag=0 采样（score=15.98）
  - [audio] 等待 song 1005（场景 0） 超时（350ms），降级处理
  - [audio] song #0 音乐获取失败（timeout），降级为仅打点音
  - [audio] song #0「Mock Timeout」请求音乐 seek=12.500s dur=1.100s → 页面耗时 352ms，收到 无；混音 3ms（音符 3，musicStartSec=12.500s，fade=0.8s）
  - [audio] 场景 1/1（song）PCM 1.000s，混音+取音乐 总耗时 360ms
  - [audio] 音轨完成：47 帧 mp4a.40.2（muxer=aac），输入 48000 采样帧（1.000s），音频阶段耗时 0.38s
  - [muxer] 音轨已写入 47 帧（aac）
  - [video] 主配置不支持，降级 avc1.4D401F
  - [video] 编码配置 avc1.4D401F 320x180 @15fps 0.50Mbps hw=no-preference latency=realtime
  - [video] 编码完成 15 帧（输出 chunk 15 个），用时 0.01s（2238.81 fps）
  - [done] song-timeout-sfx-only.mp4：0.04 MB，视频 15 帧 1.000s，音频 aac 47 帧，封装耗时 1ms，总耗时 0.42s

## 用例 sfx-fail-opus

- 成品：`test/out/sfx-fail-opus.mp4`（38508 bytes，墙钟 89 ms，结束原因 blob）
- 容器：duration=1.020000s，size=38508 bytes
  - video: h264/Main 320x180 duration=1.000000 nb_frames=15 fps=15/1
  - audio: opus 48000Hz 2ch duration=1.020000 nb_frames=51 fps=0/0
- 阶段：preparing → audio → video → flushing → muxing → done；state 次数 9，最大间隔 36 ms
- need-audio：[{"kind":"sfx","reqId":1},{"kind":"song","reqId":2,"lxnsMusicId":1001,"seekSec":30,"durationSec":1.1}]
- 画面平均色：{"early":[207,68,68],"mid":[197,58,58],"late":[205,66,66]}
- Worker 日志：
  - [init] job=test_sfx-fail-opus 输出 320x180@15fps 视频 500000bps / 音频 128000bps origin=http://127.0.0.1:65063
  - [init] prepareShow 完成，用时 22ms；场景 1 个，时长 1.000s，过渡 0.4s，视频 15 帧
  - [scene 0] song start=0.000s dur=1.000s lxnsMusicId=1001「Mock Song No SFX」 notes=0 startChartMs=10000 endChartMs=11000 musicStartSec=30.000
  - [init] 混音参数 musicVolume=0.78 sfxVolume=0.42 audioFadeSec=0.8 soundOffsetMs=0；skin=scorehub-card
  - [audio] AudioEncoder 选型 opus → muxer 'opus'（48k 双声道 128000bps）
  - [audio] 打点音包不可用（mock sfx failure），打点音将静音，音乐照常
  - [audio] 时间线：输出 48000 采样帧（1.000s），过渡 19200 采样帧
  - [audio] song #0「Mock Song No SFX」请求音乐 seek=30.000s dur=1.100s → 页面耗时 29ms，收到 1.100s；混音 3ms（音符 0，musicStartSec=30.000s，fade=0.8s）
  - [audio] 场景 1/1（song）PCM 1.000s，混音+取音乐 总耗时 36ms
  - [audio] 音轨完成：51 帧 opus（muxer=opus），输入 48000 采样帧（1.000s），音频阶段耗时 0.04s
  - [muxer] 音轨已写入 51 帧（opus）
  - [video] 主配置不支持，降级 avc1.4D401F
  - [video] 编码配置 avc1.4D401F 320x180 @15fps 0.50Mbps hw=no-preference latency=realtime
  - [video] 编码完成 15 帧（输出 chunk 15 个），用时 0.01s（2054.79 fps）
  - [done] sfx-fail-opus.mp4：0.04 MB，视频 15 帧 1.000s，音频 opus 51 帧，封装耗时 1ms，总耗时 0.08s

## 断言明细

| 用例 | 断言 | 结果 | 细节 |
|---|---|---|---|
| two-songs-aac | worker endReason=blob | PASS | blob |
| two-songs-aac | worker errors empty | PASS |  |
| two-songs-aac | blob meta mime/name/jobId | PASS | {"jobId":"test_two-songs-aac","name":"two-songs-aac.mp4","mime":"video/mp4","bytes":140116} |
| two-songs-aac | state phase seen: preparing | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac | state phase seen: audio | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac | state phase seen: video | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac | state phase seen: flushing | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac | state phase seen: muxing | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac | state phase seen: done | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac | state done seen after blob | PASS | done states=1 |
| two-songs-aac | state heartbeat gap <= 2600ms | PASS | maxGap=78ms over 15 states |
| two-songs-aac | video progress reached totalFrames | PASS | {"at":209,"phase":"video","frames":54,"totalFrames":54} |
| two-songs-aac | has video stream h264 | PASS | h264 Main |
| two-songs-aac | video size 320x180 | PASS | 320x180 |
| two-songs-aac | video nb_frames=54 | PASS | 54 |
| two-songs-aac | video duration ~3.6 | PASS | dur=3.6 |
| two-songs-aac | video avg_frame_rate=15 | PASS | 15/1 |
| two-songs-aac | container duration ~3.6 | PASS | format.duration=3.605333 size=140116 |
| two-songs-aac | has audio stream aac | PASS | aac / mp4a |
| two-songs-aac | audio 48k stereo | PASS | sr=48000 ch=2 |
| two-songs-aac | audio duration ~3.6 | PASS | dur=3.605333 |
| two-songs-aac | frame@10% 首场景红底主导 | PASS | rgb=205,66,66 |
| two-songs-aac | frame@88% 末场景蓝底主导 | PASS | rgb=53,94,202 |
| two-songs-aac | frame@1.8s 交叉淡化中点红蓝混合 | PASS | rgb=131,84,136 |
| two-songs-aac | audio decoded nonzero | PASS | frames=173056 peak=0.2266 |
| two-songs-aac | audio peak no clipping (<1.05) | PASS | peak=0.2266 |
| two-songs-aac | audio decoded duration ~3.6 | PASS | decodedSec=3.6053 |
| two-songs-aac | scene A: 440Hz 强 / 880Hz 无 | PASS | 440=0.2276 880=0 |
| two-songs-aac | scene B: 880Hz 强 / 440Hz 无 | PASS | 880=0.2278 440=0 |
| two-songs-aac | crossfade 起点：440 衰减 (1.70>1.75>1.85) | PASS | 440: 0.1371 > 0.0938 > 0.025 |
| two-songs-aac | crossfade：880 渐入 (1.70<1.75<1.85) | PASS | 880: 0.0537 < 0.0938 < 0.1717 |
| two-songs-aac | crossfade 中点两音并存 (各自 0.05~0.2) | PASS | 440=0.0938 880=0.0938 |
| two-songs-aac | crossfade 中点两音幅度接近 | PASS | diff=0.0000 |
| two-songs-aac | 两首歌请求参数 (1001→seek30 dur2.1; 1002→seek30 dur2.1) | PASS | [{"kind":"song","reqId":2,"lxnsMusicId":1001,"seekSec":30,"durationSec":2.1},{"kind":"song","reqId":3,"lxnsMusicId":1002,"seekSec":30,"durationSec":2.1}] |
| two-songs-aac | 只请求一次 sfx | PASS | sfx,song,song |
| two-songs-aac | 日志记录每首耗时 | PASS |  |
| two-songs-opus | worker endReason=blob | PASS | blob |
| two-songs-opus | worker errors empty | PASS |  |
| two-songs-opus | blob meta mime/name/jobId | PASS | {"jobId":"test_two-songs-opus","name":"two-songs-opus.mp4","mime":"video/mp4","bytes":140110} |
| two-songs-opus | state phase seen: preparing | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-opus | state phase seen: audio | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-opus | state phase seen: video | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-opus | state phase seen: flushing | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-opus | state phase seen: muxing | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-opus | state phase seen: done | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-opus | state done seen after blob | PASS | done states=1 |
| two-songs-opus | state heartbeat gap <= 2600ms | PASS | maxGap=39ms over 15 states |
| two-songs-opus | video progress reached totalFrames | PASS | {"at":140,"phase":"video","frames":54,"totalFrames":54} |
| two-songs-opus | has video stream h264 | PASS | h264 Main |
| two-songs-opus | video size 320x180 | PASS | 320x180 |
| two-songs-opus | video nb_frames=54 | PASS | 54 |
| two-songs-opus | video duration ~3.6 | PASS | dur=3.6 |
| two-songs-opus | video avg_frame_rate=15 | PASS | 15/1 |
| two-songs-opus | container duration ~3.6 | PASS | format.duration=3.62 size=140110 |
| two-songs-opus | has audio stream opus | PASS | opus / Opus |
| two-songs-opus | audio 48k stereo | PASS | sr=48000 ch=2 |
| two-songs-opus | audio duration ~3.6 | PASS | dur=3.62 |
| two-songs-opus | frame@10% 首场景红底主导 | PASS | rgb=205,66,66 |
| two-songs-opus | frame@88% 末场景蓝底主导 | PASS | rgb=53,94,202 |
| two-songs-opus | frame@1.8s 交叉淡化中点红蓝混合 | PASS | rgb=131,84,136 |
| two-songs-opus | audio decoded nonzero | PASS | frames=173448 peak=0.2291 |
| two-songs-opus | audio peak no clipping (<1.05) | PASS | peak=0.2291 |
| two-songs-opus | audio decoded duration ~3.6 | PASS | decodedSec=3.6135 |
| two-songs-opus | scene A: 440Hz 强 / 880Hz 无 | PASS | 440=0.2276 880=0 |
| two-songs-opus | scene B: 880Hz 强 / 440Hz 无 | PASS | 880=0.2273 440=0 |
| two-songs-opus | crossfade 起点：440 衰减 (1.70>1.75>1.85) | PASS | 440: 0.1374 > 0.0941 > 0.025 |
| two-songs-opus | crossfade：880 渐入 (1.70<1.75<1.85) | PASS | 880: 0.0538 < 0.0942 < 0.172 |
| two-songs-opus | crossfade 中点两音并存 (各自 0.05~0.2) | PASS | 440=0.0941 880=0.0942 |
| two-songs-opus | crossfade 中点两音幅度接近 | PASS | diff=0.0001 |
| two-songs-opus | 两首歌请求参数 (1001→seek30 dur2.1; 1002→seek30 dur2.1) | PASS | [{"kind":"song","reqId":2,"lxnsMusicId":1001,"seekSec":30,"durationSec":2.1},{"kind":"song","reqId":3,"lxnsMusicId":1002,"seekSec":30,"durationSec":2.1}] |
| two-songs-opus | 只请求一次 sfx | PASS | sfx,song,song |
| two-songs-opus | 日志记录每首耗时 | PASS |  |
| two-songs-opus | Opus 回退路径生效（日志含 opus → muxer 'opus'） | PASS |  |
| two-songs-aac-priming2048 | worker endReason=blob | PASS | blob |
| two-songs-aac-priming2048 | worker errors empty | PASS |  |
| two-songs-aac-priming2048 | blob meta mime/name/jobId | PASS | {"jobId":"test_two-songs-aac-priming2048","name":"two-songs-aac-priming2048.mp4","mime":"video/mp4","bytes":139443} |
| two-songs-aac-priming2048 | state phase seen: preparing | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac-priming2048 | state phase seen: audio | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac-priming2048 | state phase seen: video | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac-priming2048 | state phase seen: flushing | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac-priming2048 | state phase seen: muxing | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac-priming2048 | state phase seen: done | PASS | preparing→audio→video→flushing→muxing→done |
| two-songs-aac-priming2048 | state done seen after blob | PASS | done states=1 |
| two-songs-aac-priming2048 | state heartbeat gap <= 2600ms | PASS | maxGap=39ms over 15 states |
| two-songs-aac-priming2048 | video progress reached totalFrames | PASS | {"at":140,"phase":"video","frames":54,"totalFrames":54} |
| two-songs-aac-priming2048 | has video stream h264 | PASS | h264 Main |
| two-songs-aac-priming2048 | video size 320x180 | PASS | 320x180 |
| two-songs-aac-priming2048 | video nb_frames=54 | PASS | 54 |
| two-songs-aac-priming2048 | video duration ~3.6 | PASS | dur=3.6 |
| two-songs-aac-priming2048 | video avg_frame_rate=15 | PASS | 15/1 |
| two-songs-aac-priming2048 | container duration ~3.6 | PASS | format.duration=3.605333 size=139443 |
| two-songs-aac-priming2048 | has audio stream aac | PASS | aac / mp4a |
| two-songs-aac-priming2048 | audio 48k stereo | PASS | sr=48000 ch=2 |
| two-songs-aac-priming2048 | audio duration ~3.6 | PASS | dur=3.605333 |
| two-songs-aac-priming2048 | frame@10% 首场景红底主导 | PASS | rgb=205,66,66 |
| two-songs-aac-priming2048 | frame@88% 末场景蓝底主导 | PASS | rgb=53,94,202 |
| two-songs-aac-priming2048 | frame@1.8s 交叉淡化中点红蓝混合 | PASS | rgb=131,84,136 |
| two-songs-aac-priming2048 | audio decoded nonzero | PASS | frames=173056 peak=0.2266 |
| two-songs-aac-priming2048 | audio peak no clipping (<1.05) | PASS | peak=0.2266 |
| two-songs-aac-priming2048 | audio decoded duration ~3.6 | PASS | decodedSec=3.6053 |
| two-songs-aac-priming2048 | scene A: 440Hz 强 / 880Hz 无 | PASS | 440=0.2276 880=0 |
| two-songs-aac-priming2048 | scene B: 880Hz 强 / 440Hz 无 | PASS | 880=0.2278 440=0 |
| two-songs-aac-priming2048 | crossfade 起点：440 衰减 (1.70>1.75>1.85) | PASS | 440: 0.1371 > 0.0938 > 0.025 |
| two-songs-aac-priming2048 | crossfade：880 渐入 (1.70<1.75<1.85) | PASS | 880: 0.0537 < 0.0938 < 0.1717 |
| two-songs-aac-priming2048 | crossfade 中点两音并存 (各自 0.05~0.2) | PASS | 440=0.0938 880=0.0938 |
| two-songs-aac-priming2048 | crossfade 中点两音幅度接近 | PASS | diff=0.0000 |
| two-songs-aac-priming2048 | 日志显示按 2048 采样提前输出 | PASS |  |
| two-songs-aac-priming2048 | 两首歌请求参数 (1001→seek30 dur2.1; 1002→seek30 dur2.1) | PASS | [{"kind":"song","reqId":2,"lxnsMusicId":1001,"seekSec":30,"durationSec":2.1},{"kind":"song","reqId":3,"lxnsMusicId":1002,"seekSec":30,"durationSec":2.1}] |
| two-songs-aac-priming2048 | 只请求一次 sfx | PASS | sfx,song,song |
| two-songs-aac-priming2048 | 日志记录每首耗时 | PASS |  |
| two-songs-aac-priming2048 | 强制预置补偿时未触发运行时自检（aacPrimingFrames 覆盖生效） | PASS |  |
| slide-song-fallback | worker endReason=blob | PASS | blob |
| slide-song-fallback | worker errors empty | PASS |  |
| slide-song-fallback | blob meta mime/name/jobId | PASS | {"jobId":"test_slide-song-fallback","name":"slide-song-fallback.mp4","mime":"video/mp4","bytes":109403} |
| slide-song-fallback | state phase seen: preparing | PASS | preparing→audio→video→flushing→muxing→done |
| slide-song-fallback | state phase seen: audio | PASS | preparing→audio→video→flushing→muxing→done |
| slide-song-fallback | state phase seen: video | PASS | preparing→audio→video→flushing→muxing→done |
| slide-song-fallback | state phase seen: flushing | PASS | preparing→audio→video→flushing→muxing→done |
| slide-song-fallback | state phase seen: muxing | PASS | preparing→audio→video→flushing→muxing→done |
| slide-song-fallback | state phase seen: done | PASS | preparing→audio→video→flushing→muxing→done |
| slide-song-fallback | state done seen after blob | PASS | done states=1 |
| slide-song-fallback | state heartbeat gap <= 2600ms | PASS | maxGap=130ms over 14 states |
| slide-song-fallback | video progress reached totalFrames | PASS | {"at":222,"phase":"video","frames":42,"totalFrames":42} |
| slide-song-fallback | has video stream h264 | PASS | h264 Main |
| slide-song-fallback | video size 320x180 | PASS | 320x180 |
| slide-song-fallback | video nb_frames=42 | PASS | 42 |
| slide-song-fallback | video duration ~2.8 | PASS | dur=2.8 |
| slide-song-fallback | video avg_frame_rate=15 | PASS | 15/1 |
| slide-song-fallback | container duration ~2.8 | PASS | format.duration=2.816 size=109403 |
| slide-song-fallback | has audio stream aac | PASS | aac / mp4a |
| slide-song-fallback | audio 48k stereo | PASS | sr=48000 ch=2 |
| slide-song-fallback | audio duration ~2.8 | PASS | dur=2.816 |
| slide-song-fallback | frame@10% 首场景红底主导 | PASS | rgb=207,68,68 |
| slide-song-fallback | frame@88% 末场景蓝底主导 | PASS | rgb=56,97,205 |
| slide-song-fallback | audio decoded nonzero | PASS | frames=135168 peak=0.5204 |
| slide-song-fallback | audio peak no clipping (<1.05) | PASS | peak=0.5204 |
| slide-song-fallback | audio decoded duration ~2.8 | PASS | decodedSec=2.816 |
| slide-song-fallback | slide 段 BGM 有声 | PASS | rms=0.1411 |
| slide-song-fallback | song 段音乐失败后打点音仍响 | PASS | rms1=0.0333 rms2=0.0466 |
| slide-song-fallback | song 段无 660Hz 音乐（确认音乐确实缺失） | PASS | amp660=0.0016 |
| slide-song-fallback | slide BGM url 归一化 ../maigen-circle → /b50/skins/maigen-circle/... | PASS | /b50/skins/maigen-circle/assets/audio/opening.m4a |
| slide-song-fallback | song need-audio 字段 (lxnsMusicId=1003, seekSec=30, durationSec=2.1) | PASS | {"kind":"song","reqId":3,"lxnsMusicId":1003,"seekSec":30,"durationSec":2.1} |
| slide-song-fallback | 日志记录音乐失败降级 | PASS |  |
| slide-song-fallback | 日志记录 slide BGM 请求 | PASS |  |
| slide-song-fallback | 请求顺序 sfx → slide → song | PASS | sfx,slide,song |
| silent-video | worker endReason=blob | PASS | blob |
| silent-video | worker errors empty | PASS |  |
| silent-video | blob meta mime/name/jobId | PASS | {"jobId":"test_silent-video","name":"silent-video.mp4","mime":"video/mp4","bytes":21175} |
| silent-video | state phase seen: preparing | PASS | preparing→video→flushing→muxing→done |
| silent-video | state phase seen: video | PASS | preparing→video→flushing→muxing→done |
| silent-video | state phase seen: flushing | PASS | preparing→video→flushing→muxing→done |
| silent-video | state phase seen: muxing | PASS | preparing→video→flushing→muxing→done |
| silent-video | state phase seen: done | PASS | preparing→video→flushing→muxing→done |
| silent-video | state done seen after blob | PASS | done states=1 |
| silent-video | state heartbeat gap <= 2600ms | PASS | maxGap=26ms over 7 states |
| silent-video | video progress reached totalFrames | PASS | {"at":37,"phase":"video","frames":15,"totalFrames":15} |
| silent-video | has video stream h264 | PASS | h264 Main |
| silent-video | video size 320x180 | PASS | 320x180 |
| silent-video | video nb_frames=15 | PASS | 15 |
| silent-video | video duration ~1 | PASS | dur=1 |
| silent-video | video avg_frame_rate=15 | PASS | 15/1 |
| silent-video | container duration ~1 | PASS | format.duration=1 size=21175 |
| silent-video | no audio stream (silent video) | PASS | none |
| silent-video | frame@10% 首场景红底主导 | PASS | rgb=207,68,68 |
| silent-video | forceAudioCodec=none 不请求 sfx/音频 | PASS | [] |
| song-timeout-sfx-only | worker endReason=blob | PASS | blob |
| song-timeout-sfx-only | worker errors empty | PASS |  |
| song-timeout-sfx-only | blob meta mime/name/jobId | PASS | {"jobId":"test_song-timeout-sfx-only","name":"song-timeout-sfx-only.mp4","mime":"video/mp4","bytes":38154} |
| song-timeout-sfx-only | state phase seen: preparing | PASS | preparing→audio→video→flushing→muxing→done |
| song-timeout-sfx-only | state phase seen: audio | PASS | preparing→audio→video→flushing→muxing→done |
| song-timeout-sfx-only | state phase seen: video | PASS | preparing→audio→video→flushing→muxing→done |
| song-timeout-sfx-only | state phase seen: flushing | PASS | preparing→audio→video→flushing→muxing→done |
| song-timeout-sfx-only | state phase seen: muxing | PASS | preparing→audio→video→flushing→muxing→done |
| song-timeout-sfx-only | state phase seen: done | PASS | preparing→audio→video→flushing→muxing→done |
| song-timeout-sfx-only | state done seen after blob | PASS | done states=1 |
| song-timeout-sfx-only | state heartbeat gap <= 2600ms | PASS | maxGap=373ms over 9 states |
| song-timeout-sfx-only | video progress reached totalFrames | PASS | {"at":420,"phase":"video","frames":15,"totalFrames":15} |
| song-timeout-sfx-only | has video stream h264 | PASS | h264 Main |
| song-timeout-sfx-only | video size 320x180 | PASS | 320x180 |
| song-timeout-sfx-only | video nb_frames=15 | PASS | 15 |
| song-timeout-sfx-only | video duration ~1 | PASS | dur=1 |
| song-timeout-sfx-only | video avg_frame_rate=15 | PASS | 15/1 |
| song-timeout-sfx-only | container duration ~1 | PASS | format.duration=1.002667 size=38154 |
| song-timeout-sfx-only | has audio stream aac | PASS | aac / mp4a |
| song-timeout-sfx-only | audio 48k stereo | PASS | sr=48000 ch=2 |
| song-timeout-sfx-only | audio duration ~1 | PASS | dur=1.002667 |
| song-timeout-sfx-only | frame@10% 首场景红底主导 | PASS | rgb=207,68,68 |
| song-timeout-sfx-only | audio decoded nonzero | PASS | frames=48128 peak=0.3315 |
| song-timeout-sfx-only | audio peak no clipping (<1.05) | PASS | peak=0.3315 |
| song-timeout-sfx-only | audio decoded duration ~1 | PASS | decodedSec=1.0027 |
| song-timeout-sfx-only | 超时后仍有打点音（非全静音） | PASS | maxRms50ms=0.0797 |
| song-timeout-sfx-only | 无 523Hz 音乐（超时降级生效） | PASS | amp523=0.0008 |
| song-timeout-sfx-only | song 请求 seekSec=12.5 durationSec=1.1 | PASS | {"kind":"song","reqId":2,"lxnsMusicId":1005,"seekSec":12.5,"durationSec":1.1} |
| song-timeout-sfx-only | 日志记录超时降级 | PASS |  |
| sfx-fail-opus | worker endReason=blob | PASS | blob |
| sfx-fail-opus | worker errors empty | PASS |  |
| sfx-fail-opus | blob meta mime/name/jobId | PASS | {"jobId":"test_sfx-fail-opus","name":"sfx-fail-opus.mp4","mime":"video/mp4","bytes":38508} |
| sfx-fail-opus | state phase seen: preparing | PASS | preparing→audio→video→flushing→muxing→done |
| sfx-fail-opus | state phase seen: audio | PASS | preparing→audio→video→flushing→muxing→done |
| sfx-fail-opus | state phase seen: video | PASS | preparing→audio→video→flushing→muxing→done |
| sfx-fail-opus | state phase seen: flushing | PASS | preparing→audio→video→flushing→muxing→done |
| sfx-fail-opus | state phase seen: muxing | PASS | preparing→audio→video→flushing→muxing→done |
| sfx-fail-opus | state phase seen: done | PASS | preparing→audio→video→flushing→muxing→done |
| sfx-fail-opus | state done seen after blob | PASS | done states=1 |
| sfx-fail-opus | state heartbeat gap <= 2600ms | PASS | maxGap=36ms over 9 states |
| sfx-fail-opus | video progress reached totalFrames | PASS | {"at":87,"phase":"video","frames":15,"totalFrames":15} |
| sfx-fail-opus | has video stream h264 | PASS | h264 Main |
| sfx-fail-opus | video size 320x180 | PASS | 320x180 |
| sfx-fail-opus | video nb_frames=15 | PASS | 15 |
| sfx-fail-opus | video duration ~1 | PASS | dur=1 |
| sfx-fail-opus | video avg_frame_rate=15 | PASS | 15/1 |
| sfx-fail-opus | container duration ~1 | PASS | format.duration=1.02 size=38508 |
| sfx-fail-opus | has audio stream opus | PASS | opus / Opus |
| sfx-fail-opus | audio 48k stereo | PASS | sr=48000 ch=2 |
| sfx-fail-opus | audio duration ~1 | PASS | dur=1.02 |
| sfx-fail-opus | frame@10% 首场景红底主导 | PASS | rgb=207,68,68 |
| sfx-fail-opus | audio decoded nonzero | PASS | frames=48648 peak=0.2288 |
| sfx-fail-opus | audio peak no clipping (<1.05) | PASS | peak=0.2288 |
| sfx-fail-opus | audio decoded duration ~1 | PASS | decodedSec=1.0135 |
| sfx-fail-opus | sfx 失败时音乐照常（440Hz 幅度正常） | PASS | amp440=0.2157 |
| sfx-fail-opus | 日志记录打点音包不可用 | PASS |  |

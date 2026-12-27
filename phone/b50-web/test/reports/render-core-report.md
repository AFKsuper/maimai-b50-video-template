# B50 render-core 真 Worker 渲染测试报告 — skins-png (png)

- 结果: **PASS**
- 断言: 218 项，失败 0 项；总耗时 1772 ms
- Worker bundle: /test/render-core-dist/render-core-test.worker.js (555.8 KB)
- 资源上游: {"chartHit":20,"chartFetched":0,"coverHit":20,"coverFetched":0,"failures":["cover https://assets2.lxns.net/maimai/jacket/999999.png HTTP 404","chart https://assets2.lxns.net/maimai/chart/999999.txt HTTP 404"]}

## 帧统计（PNG 路径相对 phone\b50-web\test\render-core-out\skins-png）

| PNG | 场景 | localSec | 大小(B) | 平均亮度 | 亮度范围 | 暗像素比 | 亮像素比 | 彩色像素比 | 纯黑比 | 纯白比 | 量化色数 | 谱面区亮彩像素 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| op_maigen-prism.png | 0 | 1.2 | 305641 | 208.89 | 0~255 | 0.0089 | 0.0547 | 0.3029 | 0.0042 | 0.0483 | 4671 | 0 |
| ed_maigen-prism.png | 5 | 1 | 295616 | 209.87 | 0~255 | 0.0089 | 0.0498 | 0.3041 | 0.0042 | 0.044 | 4668 | 0 |
| song1_mid_maigen-prism.png | 1 | 4 | 602189 | 133.89 | 0~255 | 0.132 | 0.0285 | 0.2758 | 0.1205 | 0.0163 | 6636 | 11071 |
| song1_hit_maigen-prism.png | 1 | 4.1376 | 599512 | 133.41 | 0~255 | 0.1358 | 0.0265 | 0.2825 | 0.1236 | 0.0163 | 6559 | 8842 |
| crossfade_maigen-prism.png | -1 | 12.4 | 666178 | 135.63 | 0~255 | 0.0757 | 0.0254 | 0.2735 | 0.0622 | 0.0151 | 7867 | 6114 |
| op_scorehub-card.png | 0 | 1.2 | 678588 | 233.63 | 21.7~255 | 0 | 0.06 | 0.0747 | 0 | 0.0078 | 405 | 0 |
| ed_scorehub-card.png | 5 | 1 | 672605 | 234.61 | 21.7~255 | 0 | 0.0565 | 0.0759 | 0 | 0.0035 | 328 | 0 |
| song1_mid_scorehub-card.png | 1 | 4 | 611766 | 131.97 | 0~255 | 0.1245 | 0.0194 | 0.047 | 0.1184 | 0.0016 | 4992 | 11071 |
| song1_hit_scorehub-card.png | 1 | 4.1376 | 607479 | 131.39 | 0~255 | 0.1285 | 0.0177 | 0.0572 | 0.1215 | 0.0018 | 4833 | 8842 |
| crossfade_scorehub-card.png | -1 | 12.4 | 679788 | 133.91 | 0~255 | 0.0694 | 0.0166 | 0.0407 | 0.0609 | 0.0008 | 6488 | 6114 |
| op_maigen-circle.png | 0 | 1.2 | 376925 | 168.1 | 0~255 | 0.0017 | 0.0428 | 0.7369 | 0.0006 | 0.0385 | 5076 | 0 |
| ed_maigen-circle.png | 5 | 1 | 366987 | 168.5 | 0~255 | 0.0017 | 0.038 | 0.7476 | 0.0006 | 0.0341 | 5040 | 0 |
| song1_mid_maigen-circle.png | 1 | 4 | 694346 | 124.24 | 0~255 | 0.1271 | 0.0285 | 0.426 | 0.1189 | 0.0162 | 8047 | 11071 |
| song1_hit_maigen-circle.png | 1 | 4.1376 | 689493 | 123.81 | 0~255 | 0.1311 | 0.0265 | 0.4342 | 0.122 | 0.0162 | 7930 | 8842 |
| crossfade_maigen-circle.png | -1 | 12.4 | 757088 | 126.05 | 0~255 | 0.0718 | 0.0253 | 0.4215 | 0.0614 | 0.015 | 8192 | 6114 |
| degraded_nochart.png | 1 | 2 | 573904 | 128.36 | 0~255 | 0.0609 | 0.0264 | 0.2488 | 0.0025 | 0.015 | 3355 | 0 |
| degraded_song_after.png | 2 | 4 | 606542 | 132.99 | 0~255 | 0.1375 | 0.0303 | 0.2869 | 0.1266 | 0.018 | 7504 | 10243 |
| edge_explicit_op.png | 0 | 0.5 | 274654 | 211.16 | 0~255 | 0.0089 | 0.0492 | 0.2983 | 0.0042 | 0.0435 | 4613 | 0 |
| edge_note_card.png | 2 | 0.5 | 276633 | 210.96 | 0~255 | 0.0089 | 0.0485 | 0.2999 | 0.0042 | 0.0429 | 4656 | 0 |
| edge_entry_clip5.png | 1 | 2.5 | 599545 | 132.43 | 0~255 | 0.1396 | 0.0295 | 0.2768 | 0.1287 | 0.0176 | 7357 | 41177 |
| portrait_540x960_song.png | 1 | 1.5 | 670324 | 121.45 | 0~255 | 0.075 | 0.0286 | 0.422 | 0.038 | 0.0172 | 6983 | 0 |

## 全部断言
- [x] maigen-prism: skinId=maigen-prism
- [x] maigen-prism: 皮肤清单来自 skin.json
- [x] maigen-prism: 尺寸/帧率/时长/过渡被 profile 覆盖
- [x] maigen-prism: 默认生成 6 场景(OP+4曲+ED)
- [x] maigen-prism: 场景类型序列
- [x] maigen-prism: OP/ED slideKind 与 bgm
- [x] maigen-prism: startSec 递推公式
- [x] maigen-prism: startSec 数值
- [x] maigen-prism: 总时长 = sum(dur) - T*(n-1)
- [x] maigen-prism: totalFrames = round(total*fps)
- [x] maigen-prism: 歌曲顺序 b35(rank降序) → b15(rank降序)
- [x] maigen-prism: orderIndex/totalSongs
- [x] maigen-prism: 4 首谱面均解析成功且 clipWindow 宽=8000ms
- [x] maigen-prism: assets.badges 覆盖 25 项
- [x] maigen-prism: 标量图片资产齐全(contentFrameImage,introBgImage,bgImage)
- [x] maigen-prism: assets.cardBgByDifficulty 覆盖 5 项
- [x] maigen-prism: assets.achievementDigits 覆盖 10 项
- [x] maigen-prism: assets.levelDigits 覆盖 55 项
- [x] maigen-prism: assets.dxStars(maigen) 覆盖 4 项
- [x] maigen-prism: 无缺失图片资产
- [x] maigen-prism: 曲绘 Map 覆盖所有歌曲 id
- [x] maigen-prism: activeScenesAt(-1) 钳制到首场景
- [x] maigen-prism: activeScenesAt(0) = OP 起点
- [x] maigen-prism: activeScenesAt(1.0) 单场景 alpha=1
- [x] maigen-prism: activeScenesAt(4.8) 两个活动场景且第二个 alpha=0.5
- [x] maigen-prism: activeScenesAt(12.4) 歌曲间交叉淡化 0.5
- [x] maigen-prism: activeScenesAt 淡化 alpha 线性(0.25)
- [x] maigen-prism: activeScenesAt(12.2) 边界=场景2起点 alpha=0
- [x] maigen-prism: activeScenesAt(末帧时间) 命中 ED 且 localSec 钳制
- [x] maigen-prism: activeScenesAt(45) 回退末场景并钳制 localSec=5
- [x] maigen-prism: activeScenesAt 极小 alpha 正确
- [x] maigen-prism OP 帧: 非纯黑背景
- [x] maigen-prism OP 帧: 非全白
- [x] maigen-prism OP 帧: 含彩色像素
- [x] maigen-prism OP 帧: 明暗动态范围
- [x] maigen-prism ED 帧: 非纯黑背景
- [x] maigen-prism ED 帧: 非全白
- [x] maigen-prism ED 帧: 含彩色像素
- [x] maigen-prism ED 帧: 明暗动态范围
- [x] maigen-prism 第一首歌中段: 非纯黑背景
- [x] maigen-prism 第一首歌中段: 非全白
- [x] maigen-prism 第一首歌中段: 含彩色像素
- [x] maigen-prism 第一首歌中段: 明暗动态范围
- [x] maigen-prism 第一首歌中段: 谱面区域已绘制(圆内亮/彩像素)
- [x] maigen-prism: 打点瞬间至少一盏 LED 点亮
- [x] maigen-prism 第一首歌打点帧: 非纯黑背景
- [x] maigen-prism 第一首歌打点帧: 非全白
- [x] maigen-prism 第一首歌打点帧: 含彩色像素
- [x] maigen-prism 第一首歌打点帧: 明暗动态范围
- [x] maigen-prism 第一首歌打点帧: 谱面区域已绘制(圆内亮/彩像素)
- [x] maigen-prism: 交叉淡化采样点返回 2 场景
- [x] maigen-prism 交叉淡化帧: 非纯黑背景
- [x] maigen-prism 交叉淡化帧: 非全白
- [x] maigen-prism 交叉淡化帧: 含彩色像素
- [x] maigen-prism 交叉淡化帧: 明暗动态范围
- [x] maigen-prism 交叉淡化帧: 谱面区域已绘制(圆内亮/彩像素)
- [x] maigen-prism: 交叉淡化 = 0.5*A + 0.5*B（整帧溶解）
- [x] maigen-prism: 交叉淡化帧与 A/B 单帧均不同
- [x] maigen-prism: A/B 两场景画面不同(时间轴推进)
- [x] maigen-prism: renderScene(globalAlpha=0.5) 整帧自叠加结果不变(alpha 路径正确)
- [x] maigen-prism: dispose() 后再渲染抛错（显式失效）
- [x] scorehub-card: skinId=scorehub-card
- [x] scorehub-card: 皮肤清单来自 skin.json
- [x] scorehub-card: 尺寸/帧率/时长/过渡被 profile 覆盖
- [x] scorehub-card: 默认生成 6 场景(OP+4曲+ED)
- [x] scorehub-card: 场景类型序列
- [x] scorehub-card: OP/ED slideKind 与 bgm
- [x] scorehub-card: startSec 递推公式
- [x] scorehub-card: startSec 数值
- [x] scorehub-card: 总时长 = sum(dur) - T*(n-1)
- [x] scorehub-card: totalFrames = round(total*fps)
- [x] scorehub-card: 歌曲顺序 b35(rank降序) → b15(rank降序)
- [x] scorehub-card: orderIndex/totalSongs
- [x] scorehub-card: 4 首谱面均解析成功且 clipWindow 宽=8000ms
- [x] scorehub-card: assets.badges 覆盖 24 项
- [x] scorehub-card: 标量图片资产齐全(plateImage,avatarPlaceholderImage,nameBgImage,shougouImage,classRankImage,designBarImage,brandLogoImage)
- [x] scorehub-card: assets.cardBgByDifficulty(scorehub 名牌卡底板) 覆盖 5 项
- [x] scorehub-card: assets.ratingBars 覆盖 11 项
- [x] scorehub-card: assets.ratingDigits 覆盖 10 项
- [x] scorehub-card: assets.dxStars(stars) 覆盖 5 项
- [x] scorehub-card: 无预期外缺失资产
- [x] scorehub-card: 曲绘 Map 覆盖所有歌曲 id
- [x] scorehub-card: activeScenesAt(-1) 钳制到首场景
- [x] scorehub-card: activeScenesAt(0) = OP 起点
- [x] scorehub-card: activeScenesAt(1.0) 单场景 alpha=1
- [x] scorehub-card: activeScenesAt(4.8) 两个活动场景且第二个 alpha=0.5
- [x] scorehub-card: activeScenesAt(12.4) 歌曲间交叉淡化 0.5
- [x] scorehub-card: activeScenesAt 淡化 alpha 线性(0.25)
- [x] scorehub-card: activeScenesAt(12.2) 边界=场景2起点 alpha=0
- [x] scorehub-card: activeScenesAt(末帧时间) 命中 ED 且 localSec 钳制
- [x] scorehub-card: activeScenesAt(45) 回退末场景并钳制 localSec=5
- [x] scorehub-card: activeScenesAt 极小 alpha 正确
- [x] scorehub-card OP 帧: 非纯黑背景
- [x] scorehub-card OP 帧: 非全白
- [x] scorehub-card OP 帧: 含彩色像素
- [x] scorehub-card OP 帧: 明暗动态范围
- [x] scorehub-card ED 帧: 非纯黑背景
- [x] scorehub-card ED 帧: 非全白
- [x] scorehub-card ED 帧: 含彩色像素
- [x] scorehub-card ED 帧: 明暗动态范围
- [x] scorehub-card 第一首歌中段: 非纯黑背景
- [x] scorehub-card 第一首歌中段: 非全白
- [x] scorehub-card 第一首歌中段: 含彩色像素
- [x] scorehub-card 第一首歌中段: 明暗动态范围
- [x] scorehub-card 第一首歌中段: 谱面区域已绘制(圆内亮/彩像素)
- [x] scorehub-card: 打点瞬间至少一盏 LED 点亮
- [x] scorehub-card 第一首歌打点帧: 非纯黑背景
- [x] scorehub-card 第一首歌打点帧: 非全白
- [x] scorehub-card 第一首歌打点帧: 含彩色像素
- [x] scorehub-card 第一首歌打点帧: 明暗动态范围
- [x] scorehub-card 第一首歌打点帧: 谱面区域已绘制(圆内亮/彩像素)
- [x] scorehub-card: 交叉淡化采样点返回 2 场景
- [x] scorehub-card 交叉淡化帧: 非纯黑背景
- [x] scorehub-card 交叉淡化帧: 非全白
- [x] scorehub-card 交叉淡化帧: 含彩色像素
- [x] scorehub-card 交叉淡化帧: 明暗动态范围
- [x] scorehub-card 交叉淡化帧: 谱面区域已绘制(圆内亮/彩像素)
- [x] scorehub-card: 交叉淡化 = 0.5*A + 0.5*B（整帧溶解）
- [x] scorehub-card: 交叉淡化帧与 A/B 单帧均不同
- [x] scorehub-card: A/B 两场景画面不同(时间轴推进)
- [x] scorehub-card: dispose() 后再渲染抛错（显式失效）
- [x] maigen-circle: skinId=maigen-circle
- [x] maigen-circle: 皮肤清单来自 skin.json
- [x] maigen-circle: 尺寸/帧率/时长/过渡被 profile 覆盖
- [x] maigen-circle: 默认生成 6 场景(OP+4曲+ED)
- [x] maigen-circle: 场景类型序列
- [x] maigen-circle: OP/ED slideKind 与 bgm
- [x] maigen-circle: startSec 递推公式
- [x] maigen-circle: startSec 数值
- [x] maigen-circle: 总时长 = sum(dur) - T*(n-1)
- [x] maigen-circle: totalFrames = round(total*fps)
- [x] maigen-circle: 歌曲顺序 b35(rank降序) → b15(rank降序)
- [x] maigen-circle: orderIndex/totalSongs
- [x] maigen-circle: 4 首谱面均解析成功且 clipWindow 宽=8000ms
- [x] maigen-circle: assets.badges 覆盖 25 项
- [x] maigen-circle: 标量图片资产齐全(contentFrameImage,introBgImage,bgImage)
- [x] maigen-circle: assets.cardBgByDifficulty 覆盖 5 项
- [x] maigen-circle: assets.achievementDigits 覆盖 10 项
- [x] maigen-circle: assets.levelDigits 覆盖 55 项
- [x] maigen-circle: assets.dxStars(maigen) 覆盖 4 项
- [x] maigen-circle: 无缺失图片资产
- [x] maigen-circle: 曲绘 Map 覆盖所有歌曲 id
- [x] maigen-circle: activeScenesAt(-1) 钳制到首场景
- [x] maigen-circle: activeScenesAt(0) = OP 起点
- [x] maigen-circle: activeScenesAt(1.0) 单场景 alpha=1
- [x] maigen-circle: activeScenesAt(4.8) 两个活动场景且第二个 alpha=0.5
- [x] maigen-circle: activeScenesAt(12.4) 歌曲间交叉淡化 0.5
- [x] maigen-circle: activeScenesAt 淡化 alpha 线性(0.25)
- [x] maigen-circle: activeScenesAt(12.2) 边界=场景2起点 alpha=0
- [x] maigen-circle: activeScenesAt(末帧时间) 命中 ED 且 localSec 钳制
- [x] maigen-circle: activeScenesAt(45) 回退末场景并钳制 localSec=5
- [x] maigen-circle: activeScenesAt 极小 alpha 正确
- [x] maigen-circle OP 帧: 非纯黑背景
- [x] maigen-circle OP 帧: 非全白
- [x] maigen-circle OP 帧: 含彩色像素
- [x] maigen-circle OP 帧: 明暗动态范围
- [x] maigen-circle ED 帧: 非纯黑背景
- [x] maigen-circle ED 帧: 非全白
- [x] maigen-circle ED 帧: 含彩色像素
- [x] maigen-circle ED 帧: 明暗动态范围
- [x] maigen-circle 第一首歌中段: 非纯黑背景
- [x] maigen-circle 第一首歌中段: 非全白
- [x] maigen-circle 第一首歌中段: 含彩色像素
- [x] maigen-circle 第一首歌中段: 明暗动态范围
- [x] maigen-circle 第一首歌中段: 谱面区域已绘制(圆内亮/彩像素)
- [x] maigen-circle: 打点瞬间至少一盏 LED 点亮
- [x] maigen-circle 第一首歌打点帧: 非纯黑背景
- [x] maigen-circle 第一首歌打点帧: 非全白
- [x] maigen-circle 第一首歌打点帧: 含彩色像素
- [x] maigen-circle 第一首歌打点帧: 明暗动态范围
- [x] maigen-circle 第一首歌打点帧: 谱面区域已绘制(圆内亮/彩像素)
- [x] maigen-circle: 交叉淡化采样点返回 2 场景
- [x] maigen-circle 交叉淡化帧: 非纯黑背景
- [x] maigen-circle 交叉淡化帧: 非全白
- [x] maigen-circle 交叉淡化帧: 含彩色像素
- [x] maigen-circle 交叉淡化帧: 明暗动态范围
- [x] maigen-circle 交叉淡化帧: 谱面区域已绘制(圆内亮/彩像素)
- [x] maigen-circle: 交叉淡化 = 0.5*A + 0.5*B（整帧溶解）
- [x] maigen-circle: 交叉淡化帧与 A/B 单帧均不同
- [x] maigen-circle: A/B 两场景画面不同(时间轴推进)
- [x] maigen-circle: dispose() 后再渲染抛错（显式失效）
- [x] degraded: 谱面/曲绘缺失时 prepareShow 不抛错
- [x] degraded: 无谱面场景 chart=null 且 clipWindow=null
- [x] degraded: 缺失曲绘为 null(仍保留在 Map 中)
- [x] degraded: 同场其余歌曲仍正常解析谱面
- [x] degraded 无谱面歌曲帧: 非纯黑背景
- [x] degraded 无谱面歌曲帧: 非全白
- [x] degraded 无谱面歌曲帧: 含彩色像素
- [x] degraded 无谱面歌曲帧: 明暗动态范围
- [x] degraded 同场有谱面歌曲帧: 非纯黑背景
- [x] degraded 同场有谱面歌曲帧: 非全白
- [x] degraded 同场有谱面歌曲帧: 含彩色像素
- [x] degraded 同场有谱面歌曲帧: 明暗动态范围
- [x] degraded 同场有谱面歌曲帧: 谱面区域已绘制(圆内亮/彩像素)
- [x] edge: 显式 timeline 顺序(op, song, slide, ed) + 未引用歌曲自动追加
- [x] edge: profile.clipDurationSec=7 覆盖默认; entry.clipDurationSec=5 (>1) 生效; entry 0.5 回退 7
- [x] edge: entry.clipStartSec=30 被 selectHighlightWindow 显式采用
- [x] edge: transition=0 硬切时间轴
- [x] edge: T=0 时边界时刻只返回下一场景 alpha=1
- [x] edge 显式 OP: 非纯黑背景
- [x] edge 显式 OP: 非全白
- [x] edge 显式 OP: 含彩色像素
- [x] edge 显式 OP: 明暗动态范围
- [x] edge 文字卡片: 非纯黑背景
- [x] edge 文字卡片: 非全白
- [x] edge 文字卡片: 含彩色像素
- [x] edge 文字卡片: 明暗动态范围
- [x] edge entry 裁剪 5s: 非纯黑背景
- [x] edge entry 裁剪 5s: 非全白
- [x] edge entry 裁剪 5s: 含彩色像素
- [x] edge entry 裁剪 5s: 明暗动态范围
- [x] edge entry 裁剪 5s: 谱面区域已绘制(圆内亮/彩像素)
- [x] portrait: 默认 3 场景(OP+1曲+ED) 540x960@24
- [x] portrait 540x960 歌曲帧: 非纯黑背景
- [x] portrait 540x960 歌曲帧: 非全白
- [x] portrait 540x960 歌曲帧: 含彩色像素
- [x] portrait 540x960 歌曲帧: 明暗动态范围
- [x] portrait: chartSize 随画布缩放(round(664*min(540/1920,960/1080)))

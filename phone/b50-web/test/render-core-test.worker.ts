/**
 * B50 render-core 真 Worker 测试入口（由 test/run-render-core-test.mjs 用 esbuild 打成 classic Worker IIFE）。
 *
 * 运行在真正没有 document / window / Image / HTMLCanvasElement 的 dedicated Worker 中：
 *   - 先安装与正式 worker.ts 语义一致的 DOM shim（document.createElement('canvas') → OffscreenCanvas；
 *     Image → 自带 fetch→createImageBitmap→drawImage→onload 的 OffscreenCanvas 子类；window.devicePixelRatio=1）；
 *   - 再动态 import ../src/render-core（确保模块初始化发生在 shim 之后）；
 *   - 真实走通 prepareShow（皮肤清单+全部图片、曲绘代理、谱面代理、解析/高潮窗口）与 ShowRenderer；
 *   - 把关键帧 PNG POST 给本地测试服务器落盘，把统计结果 POST 到 /__result。
 */
const G = globalThis as any;
let ORIGIN = "";

function postLog(message: string): void {
  if (!ORIGIN) return;
  try {
    void fetch(ORIGIN + "/__log", { method: "POST", body: message });
  } catch { /* ignore */ }
}

/* ===================== 1. Worker DOM shim（镜像正式 worker.ts 的做法） ===================== */
class TestWorkerImage extends OffscreenCanvas {
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  crossOrigin: string | null = null;
  decoding = "async";
  onload: ((this: TestWorkerImage, ev?: any) => any) | null = null;
  onerror: ((this: TestWorkerImage, ev?: any) => any) | null = null;
  private __src = "";
  private __seq = 0;

  constructor() {
    super(1, 1);
  }

  get src(): string {
    return this.__src;
  }

  set src(value: any) {
    const seq = ++this.__seq;
    this.complete = false;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this.__src = typeof value === "string" ? value : "";
    if (typeof value !== "string" || value.length === 0) {
      setTimeout(() => {
        if (seq === this.__seq) this.__fail();
      }, 0);
      return;
    }
    fetch(value)
      .then((resp) => {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.blob();
      })
      .then((blob) => createImageBitmap(blob))
      .then((bmp) => {
        if (seq !== this.__seq) {
          try { bmp.close(); } catch { /* ignore */ }
          return;
        }
        try {
          const w = bmp.width;
          const h = bmp.height;
          if (w > 0 && h > 0) {
            this.width = w;
            this.height = h;
            const c2d: any = this.getContext("2d");
            if (c2d) c2d.drawImage(bmp, 0, 0);
          }
          this.naturalWidth = w;
          this.naturalHeight = h;
          this.complete = true;
        } finally {
          try { bmp.close(); } catch { /* ignore */ }
        }
        try {
          if (typeof this.onload === "function") this.onload.call(this, { type: "load", target: this });
        } catch { /* ignore */ }
      })
      .catch(() => {
        if (seq === this.__seq) this.__fail();
      });
  }

  private __fail(): void {
    this.complete = true;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    try {
      if (typeof this.onerror === "function") this.onerror.call(this, { type: "error", target: this });
    } catch { /* ignore */ }
  }
}

const testDocument = {
  visibilityState: "hidden",
  createElement(tag: string) {
    if (String(tag).toLowerCase() === "canvas") return new OffscreenCanvas(1, 1);
    throw new Error("Unsupported document.createElement(" + tag + ") in test worker shim");
  },
  getElementById() { return null; },
  addEventListener() {},
  removeEventListener() {},
  querySelector() { return null; },
  body: { appendChild() {} },
};
const testWindow: any = {
  devicePixelRatio: 1,
  Image: TestWorkerImage,
  document: testDocument,
};
testWindow.window = testWindow;
testWindow.self = G;
G.window = testWindow;
G.document = testDocument;
G.Image = TestWorkerImage;

/* ===================== 2. 结果数据结构与断言工具 ===================== */
interface CheckRecord { name: string; ok: boolean; detail?: string; }
const checks: CheckRecord[] = [];
function check(name: string, ok: boolean, detail?: any): boolean {
  const text = detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ name, ok: !!ok, detail: text });
  if (!ok) postLog("[CHECK FAIL] " + name + (text ? " :: " + text : ""));
  return !!ok;
}
function near(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}

/* ===================== 3. 帧统计 / 像素工具 ===================== */
interface Region { x: number; y: number; size: number; circle: boolean; }
interface PixelAnalysis {
  meanLuma: number; minLuma: number; maxLuma: number;
  darkRatio: number; whiteRatio: number; coloredRatio: number;
  pureBlackRatio: number; pureWhiteRatio: number;
  distinctQuantColors: number; chartBrightPixels: number;
}
function analyzePixels(data: Uint8ClampedArray, width: number, height: number, chartRegion?: Region): PixelAnalysis {
  let sum = 0, dark = 0, white = 0, colored = 0, pureBlack = 0, pureWhite = 0, minL = 255, maxL = 0;
  const colors = new Set<number>();
  const total = width * height;
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += l;
    if (l < 8) dark++;
    if (l > 247) white++;
    if (l < minL) minL = l;
    if (l > maxL) maxL = l;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx - mn > 45 && mx > 60) colored++;
    if (r === 0 && g === 0 && b === 0) pureBlack++;
    if (r === 255 && g === 255 && b === 255) pureWhite++;
    if (colors.size < 8192) colors.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
  }
  let chartBrightPixels = 0;
  if (chartRegion) {
    const cx = chartRegion.x + chartRegion.size / 2;
    const cy = chartRegion.y + chartRegion.size / 2;
    const r2 = (chartRegion.size / 2) * (chartRegion.size / 2);
    const x0 = Math.max(0, Math.floor(chartRegion.x));
    const y0 = Math.max(0, Math.floor(chartRegion.y));
    const x1 = Math.min(width, Math.ceil(chartRegion.x + chartRegion.size));
    const y1 = Math.min(height, Math.ceil(chartRegion.y + chartRegion.size));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (chartRegion.circle) {
          const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
          if (dx * dx + dy * dy > r2) continue;
        }
        const i = (y * width + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if ((mx - mn > 40 && mx > 70) || l > 170) chartBrightPixels++;
      }
    }
  }
  return {
    meanLuma: +(sum / total).toFixed(2),
    minLuma: +minL.toFixed(1),
    maxLuma: +maxL.toFixed(1),
    darkRatio: +(dark / total).toFixed(4),
    whiteRatio: +(white / total).toFixed(4),
    coloredRatio: +(colored / total).toFixed(4),
    pureBlackRatio: +(pureBlack / total).toFixed(4),
    pureWhiteRatio: +(pureWhite / total).toFixed(4),
    distinctQuantColors: colors.size,
    chartBrightPixels,
  };
}
interface DiffStats { meanAbs: number; maxAbs: number; changedRatio: number; }
function diffStats(a: Uint8ClampedArray, b: Uint8ClampedArray): DiffStats {
  let sum = 0, max = 0, changed = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 4) {
    const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    sum += d;
    if (d > max) max = d;
    if (d > 12) changed++;
  }
  const px = Math.max(1, n / 4);
  return { meanAbs: +(sum / (px * 3)).toFixed(3), maxAbs: max, changedRatio: +(changed / px).toFixed(4) };
}
function expectedHalfMix(a: Uint8ClampedArray, b: Uint8ClampedArray, alpha: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(a.length);
  for (let i = 0; i < a.length; i += 4) {
    out[i] = Math.round(a[i] * (1 - alpha) + b[i] * alpha);
    out[i + 1] = Math.round(a[i + 1] * (1 - alpha) + b[i + 1] * alpha);
    out[i + 2] = Math.round(a[i + 2] * (1 - alpha) + b[i + 2] * alpha);
    out[i + 3] = 255;
  }
  return out;
}

/* ===================== 4. 主流程 ===================== */
async function main(): Promise<void> {
  ORIGIN = self.location.origin;
  const params = new URL(self.location.href).searchParams;
  const quick = params.get("quick") === "1";
  const ORIGIN_CONST = ORIGIN;
  const core: any = await import("../src/render-core");
  const skinRenderer: any = await import("../../../src/skin-renderer");
  if (typeof G.document === "undefined" || typeof G.Image !== "function") throw new Error("shim not installed");
  postLog("[test] render-core loaded in real Worker; OffscreenCanvas=" + (typeof OffscreenCanvas) + " Path2D=" + (typeof Path2D) + " createImageBitmap=" + (typeof createImageBitmap));

  // 读取仓库样例并裁剪：b15 2 首 + b35 2 首，移除显式 slides/timeline，让 prepareShow 生成默认 OP/ED。
  const rawResp = await fetch(ORIGIN + "/data/b50.json");
  if (!rawResp.ok) throw new Error("fetch /data/b50.json failed: " + rawResp.status);
  const rawB50: any = await rawResp.json();

  function makeB50(opts: { skinId: string; b15Count: number; b35Count: number }): any {
    const clone: any = JSON.parse(JSON.stringify(rawB50));
    clone.b15 = clone.b15.slice(0, opts.b15Count);
    clone.b35 = clone.b35.slice(0, opts.b35Count);
    delete clone.slides;
    delete clone.timeline;
    delete clone.opSlides;
    delete clone.edSlides;
    clone.skin = { id: opts.skinId };
    return clone;
  }

  function makeDeps(useInjectedFetchChart: boolean): any {
    const deps: any = {
      origin: ORIGIN_CONST,
      baseUrl: ORIGIN_CONST + "/b50", // 与 worker.ts 传入值完全一致
      fetch: (input: any, init?: any) =>
        fetch(typeof input === "string" && input.startsWith("/") ? ORIGIN_CONST + input : input, init),
    };
    if (useInjectedFetchChart) {
      deps.fetchChart = async (chartId: number) => {
        const r = await fetch(ORIGIN_CONST + "/b50/chart/" + chartId + ".txt");
        return r.ok ? r.text() : null;
      };
    }
    return deps;
  }

  const profile = { name: "test-960x540-30", width: 960, height: 540, fps: 30, bitrate: 1500000, audioBitrate: 128000, clipDurationSec: 8, transitionDurationSec: 0.4 };
  const allFrames: any[] = [];
  const allShows: any[] = [];

  async function saveCanvasPng(name: string, canvas: OffscreenCanvas): Promise<number> {
    const blob = await canvas.convertToBlob({ type: "image/png" });
    const buf = await blob.arrayBuffer();
    const res = await fetch(ORIGIN_CONST + "/__save?name=" + encodeURIComponent(name), { method: "POST", body: buf });
    if (!res.ok) throw new Error("save PNG failed " + name + ": HTTP " + res.status);
    return buf.byteLength;
  }

  async function renderToCanvas(renderer: any, sceneIndex: number, localSec: number): Promise<{ canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D }> {
    const canvas = new OffscreenCanvas(960, 540);
    const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    await renderer.renderScene(sceneIndex, localSec, ctx);
    return { canvas, ctx };
  }

  async function frameEvidence(renderer: any, name: string, sceneIndex: number, localSec: number, chartRegion?: Region): Promise<{ stats: any; pixels: Uint8ClampedArray }> {
    const { canvas, ctx } = await renderToCanvas(renderer, sceneIndex, localSec);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const px = img.data;
    const a = analyzePixels(px, canvas.width, canvas.height, chartRegion);
    const bytes = await saveCanvasPng(name, canvas);
    const entry = Object.assign({ name, sceneIndex, localSec: +localSec.toFixed(4), width: canvas.width, height: canvas.height, pngBytes: bytes }, a);
    allFrames.push(entry);
    return { stats: entry, pixels: px };
  }

  function assertHealthyFrame(prefix: string, stats: any, opts: { needChart?: boolean } = {}): void {
    check(prefix + ": 非纯黑背景", stats.meanLuma > 8 && stats.darkRatio < 0.92 && stats.pureBlackRatio < 0.85, { meanLuma: stats.meanLuma, darkRatio: stats.darkRatio, pureBlackRatio: stats.pureBlackRatio });
    check(prefix + ": 非全白", stats.meanLuma < 247 && stats.whiteRatio < 0.92 && stats.pureWhiteRatio < 0.85, { meanLuma: stats.meanLuma, whiteRatio: stats.whiteRatio, pureWhiteRatio: stats.pureWhiteRatio });
    check(prefix + ": 含彩色像素", stats.coloredRatio > 0.01 && stats.distinctQuantColors > 40, { coloredRatio: stats.coloredRatio, distinctQuantColors: stats.distinctQuantColors });
    check(prefix + ": 明暗动态范围", stats.maxLuma - stats.minLuma > 80, { minLuma: stats.minLuma, maxLuma: stats.maxLuma });
    if (opts.needChart) {
      check(prefix + ": 谱面区域已绘制(圆内亮/彩像素)", stats.chartBrightPixels > 200, { chartBrightPixels: stats.chartBrightPixels });
    }
  }

  function checkRequiredMap(prefix: string, map: any, keys: string[], what: string): void {
    const missing: string[] = [];
    if (!map) { check(prefix + ": assets." + what + " 存在", false, "undefined"); return; }
    for (const k of keys) {
      const img = map[k];
      if (!img || !(img.width > 0) || !(img.height > 0)) missing.push(k);
    }
    check(prefix + ": assets." + what + " 覆盖 " + keys.length + " 项", missing.length === 0, { missing });
  }
  function checkRequiredScalars(prefix: string, assets: any, keys: string[]): void {
    const missing = keys.filter((k) => { const img = assets?.[k]; return !img || !(img.width > 0) || !(img.height > 0); });
    check(prefix + ": 标量图片资产齐全(" + keys.join(",") + ")", missing.length === 0, { missing });
  }

  async function runSkin(skinId: string, deep: boolean, useInjectedFetchChart: boolean): Promise<any> {
    const prefix = skinId;
    const b50 = makeB50({ skinId, b15Count: 2, b35Count: 2 });
    const t0 = performance.now();
    const show = await core.prepareShow(b50, profile, makeDeps(useInjectedFetchChart));
    const prepareMs = Math.round(performance.now() - t0);
    const scenes: any[] = show.scenes;

    // ---- 元数据/时间轴断言 ----
    check(prefix + ": skinId=" + skinId, show.skinId === skinId, show.skinId);
    check(prefix + ": 皮肤清单来自 skin.json", show.skinLoad?.manifestFromRemote === true, show.skinLoad?.manifestFromRemote);
    check(prefix + ": 尺寸/帧率/时长/过渡被 profile 覆盖", show.settings.width === 960 && show.settings.height === 540 && show.settings.fps === 30 && near(show.settings.clipDurationSec, 8) && near(show.transitionSec, 0.4) && near(show.settings.transitionDurationSec, 0.4), { w: show.settings.width, h: show.settings.height, fps: show.settings.fps, clip: show.settings.clipDurationSec, transitionSec: show.transitionSec, settingsTransition: show.settings.transitionDurationSec });
    check(prefix + ": 默认生成 6 场景(OP+4曲+ED)", scenes.length === 6, scenes.map((s: any) => s.kind));
    check(prefix + ": 场景类型序列", scenes.map((s: any) => s.kind).join(",") === "slide,song,song,song,song,slide", scenes.map((s: any) => s.kind));
    check(prefix + ": OP/ED slideKind 与 bgm", scenes[0].slideKind === "op" && scenes[0].bgm === "opening" && scenes[5].slideKind === "ed" && scenes[5].bgm === "ending", { op: [scenes[0].slideKind, scenes[0].bgm], ed: [scenes[5].slideKind, scenes[5].bgm] });
    let cursor = 0;
    let startsOk = true;
    for (let i = 0; i < scenes.length; i++) {
      const exp = i === 0 ? 0 : cursor;
      if (scenes[i].index !== i || !near(scenes[i].startSec, exp, 1e-9)) startsOk = false;
      cursor = exp + scenes[i].durationSec - 0.4;
    }
    check(prefix + ": startSec 递推公式", startsOk, scenes.map((s: any) => +s.startSec.toFixed(4)));
    check(prefix + ": startSec 数值", near(scenes[0].startSec, 0) && near(scenes[1].startSec, 4.6) && near(scenes[2].startSec, 12.2) && near(scenes[3].startSec, 19.8) && near(scenes[4].startSec, 27.4) && near(scenes[5].startSec, 35.0), scenes.map((s: any) => +s.startSec.toFixed(3)));
    check(prefix + ": 总时长 = sum(dur) - T*(n-1)", near(show.totalDurationSec, 40.0, 1e-9), show.totalDurationSec);
    check(prefix + ": totalFrames = round(total*fps)", show.totalFrames === 1200, show.totalFrames);

    const songScenes = scenes.filter((s: any) => s.kind === "song");
    check(prefix + ": 歌曲顺序 b35(rank降序) → b15(rank降序)", songScenes.map((s: any) => s.entry.section + "#" + s.entry.rank).join(",") === "b35#2,b35#1,b15#2,b15#1", songScenes.map((s: any) => s.entry.section + "#" + s.entry.rank));
    check(prefix + ": orderIndex/totalSongs", songScenes.map((s: any) => s.orderIndex).join(",") === "1,2,3,4" && songScenes.every((s: any) => s.totalSongs === 4), songScenes.map((s: any) => [s.orderIndex, s.totalSongs]));
    let songsOk = true;
    for (const s of songScenes) {
      if (!s.chart || !Array.isArray(s.chart.notes) || s.chart.notes.length === 0) songsOk = false;
      if (!s.clipWindow || !near(s.clipWindow.endChartMs - s.clipWindow.startChartMs, 8000, 1e-6)) songsOk = false;
      if (!near(s.durationSec, 8)) songsOk = false;
    }
    check(prefix + ": 4 首谱面均解析成功且 clipWindow 宽=8000ms", songsOk, songScenes.map((s: any) => ({ notes: s.chart?.notes?.length ?? 0, cw: s.clipWindow ? [s.clipWindow.startChartMs, s.clipWindow.endChartMs, s.clipWindow.musicStartSec] : null, dur: s.durationSec })));

    // ---- 皮肤资产覆盖断言 ----
    const assets = show.assets;
    const manifest = show.manifest;
    const loadedSet = new Set<string>(show.skinLoad?.loadedKeys ?? []);
    const failedKeys: string[] = show.skinLoad?.failedKeys ?? [];
    const allBadges = ["A", "AA", "AAA", "AP", "APP", "B", "BB", "BBB", "C", "D", "DX", "FC", "FCP", "FDX", "FDXP", "FS", "FSP", "S", "SP", "SS", "SSP", "SSS", "SSSP", "STD", "SYNC"];
    const requiredBadges = skinId === "scorehub-card" ? allBadges.filter((c) => c !== "SYNC") : allBadges;
    checkRequiredMap(prefix, assets.badges, requiredBadges, "badges");
    if (skinId === "scorehub-card") {
      checkRequiredScalars(prefix, assets, ["plateImage", "avatarPlaceholderImage", "nameBgImage", "shougouImage", "classRankImage", "designBarImage", "brandLogoImage"]);
      checkRequiredMap(prefix, assets.cardBgByDifficulty, ["0", "1", "2", "3", "4"], "cardBgByDifficulty(scorehub 名牌卡底板)");
      checkRequiredMap(prefix, assets.ratingBars, ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11"], "ratingBars");
      checkRequiredMap(prefix, assets.ratingDigits, ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"], "ratingDigits");
      checkRequiredMap(prefix, assets.dxStars, ["1", "2", "3", "4", "5"], "dxStars(stars)");
      const unexpectedFailures = failedKeys.filter((k) => k !== "badges:SYNC");
      check(prefix + ": 无预期外缺失资产", unexpectedFailures.length === 0, { unexpectedFailures, failedKeys });
    } else {
      checkRequiredScalars(prefix, assets, ["contentFrameImage", "introBgImage", "bgImage"]);
      checkRequiredMap(prefix, assets.cardBgByDifficulty, ["0", "1", "2", "3", "4"], "cardBgByDifficulty");
      checkRequiredMap(prefix, assets.achievementDigits, ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"], "achievementDigits");
      const levelKeys: string[] = [];
      for (let d = 0; d <= 4; d++) for (const tok of ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "plus"]) levelKeys.push(d + "/" + tok);
      checkRequiredMap(prefix, assets.levelDigits, levelKeys, "levelDigits");
      const starKeys = Object.keys(manifest.maigenCard?.starImages ?? {});
      checkRequiredMap(prefix, assets.dxStars, starKeys.length ? starKeys : ["0", "1", "3", "5"], "dxStars(maigen)");
      check(prefix + ": 无缺失图片资产", failedKeys.length === 0, { failedKeys, total: show.skinLoad?.totalImageTasks, loaded: loadedSet.size });
    }

    // ---- 曲绘 ----
    const coverIds = songScenes.map((s: any) => s.entry.lxnsMusicId);
    const coversMap: Map<number, ImageBitmap | null> | undefined = show.covers;
    const coverDetail = coverIds.map((id: number) => ({ id, present: !!(coversMap && coversMap.has(id)), ok: !!(coversMap && coversMap.get(id)) }));
    check(prefix + ": 曲绘 Map 覆盖所有歌曲 id", coverDetail.every((c) => c.present), coverDetail);
    postLog(prefix + " covers: " + JSON.stringify(coverDetail));

    // ---- activeScenesAt 语义/边界 ----
    const act = (t: number) => core.activeScenesAt(show, t);
    const aNeg = act(-1);
    check(prefix + ": activeScenesAt(-1) 钳制到首场景", aNeg.length === 1 && aNeg[0].sceneIndex === 0 && aNeg[0].localSec === 0 && aNeg[0].alpha === 1, aNeg);
    const a0 = act(0);
    check(prefix + ": activeScenesAt(0) = OP 起点", a0.length === 1 && a0[0].sceneIndex === 0 && near(a0[0].localSec, 0) && a0[0].alpha === 1, a0);
    const aMid = act(1.0);
    check(prefix + ": activeScenesAt(1.0) 单场景 alpha=1", aMid.length === 1 && aMid[0].sceneIndex === 0 && near(aMid[0].localSec, 1.0) && aMid[0].alpha === 1, aMid);
    const aFade = act(4.8);
    check(prefix + ": activeScenesAt(4.8) 两个活动场景且第二个 alpha=0.5", aFade.length === 2 && aFade[0].sceneIndex === 0 && near(aFade[0].localSec, 4.8) && aFade[0].alpha === 1 && aFade[1].sceneIndex === 1 && near(aFade[1].localSec, 0.2, 1e-9) && near(aFade[1].alpha, 0.5, 1e-9), aFade);
    const aFade2 = act(12.4);
    check(prefix + ": activeScenesAt(12.4) 歌曲间交叉淡化 0.5", aFade2.length === 2 && aFade2[0].sceneIndex === 1 && near(aFade2[0].localSec, 7.8, 1e-9) && near(aFade2[1].sceneIndex, 2) && near(aFade2[1].localSec, 0.2, 1e-9) && near(aFade2[1].alpha, 0.5, 1e-9), aFade2);
    const a25 = act(12.2 + 0.4 * 0.25);
    check(prefix + ": activeScenesAt 淡化 alpha 线性(0.25)", a25.length === 2 && near(a25[1].alpha, 0.25, 1e-9), a25);
    const aBoundary = act(12.2);
    check(prefix + ": activeScenesAt(12.2) 边界=场景2起点 alpha=0", aBoundary.length === 2 && aBoundary[0].sceneIndex === 1 && near(aBoundary[1].localSec, 0) && near(aBoundary[1].alpha, 0), aBoundary);
    const aLastFrame = act((show.totalFrames - 1) / 30);
    check(prefix + ": activeScenesAt(末帧时间) 命中 ED 且 localSec 钳制", aLastFrame.length === 1 && aLastFrame[0].sceneIndex === 5 && aLastFrame[0].localSec >= 0 && aLastFrame[0].localSec <= scenes[5].durationSec + 1e-9 && aLastFrame[0].alpha === 1, aLastFrame);
    const aEnd = act(45);
    check(prefix + ": activeScenesAt(45) 回退末场景并钳制 localSec=5", aEnd.length === 1 && aEnd[0].sceneIndex === 5 && near(aEnd[0].localSec, 5, 1e-9) && aEnd[0].alpha === 1, aEnd);
    const aHard = act(12.2001);
    check(prefix + ": activeScenesAt 极小 alpha 正确", aHard.length === 2 && near(aHard[1].alpha, 0.00025, 1e-6), aHard);

    // ---- 渲染 ----
    const renderer = new core.ShowRenderer(show);
    const metricsB35 = skinRenderer.getSkinStageMetrics(manifest, 960, 540, "b35", show.theme);
    const chartRegion: Region = { x: metricsB35.chartX, y: metricsB35.chartY, size: metricsB35.chartSize, circle: !!metricsB35.clipCircle };
    const tRender0 = performance.now();

    // OP 幻灯片
    const opFrame = await frameEvidence(renderer, "op_" + skinId + ".png", 0, 1.2);
    assertHealthyFrame(prefix + " OP 帧", opFrame.stats);
    // ED 幻灯片
    const edFrame = await frameEvidence(renderer, "ed_" + skinId + ".png", 5, 1.0);
    assertHealthyFrame(prefix + " ED 帧", edFrame.stats);

    // 第一首歌中段
    const midFrame = await frameEvidence(renderer, "song1_mid_" + skinId + ".png", 1, 4.0, chartRegion);
    assertHealthyFrame(prefix + " 第一首歌中段", midFrame.stats, { needChart: true });

    // 第一首歌打点瞬间（LED 点亮 + 音符可见）
    const s1 = scenes[1];
    const cw1 = s1.clipWindow;
    let hitLocalSec = 4.2;
    let pickedNote: any = null;
    const candidates = (s1.chart?.notes ?? []).filter((n: any) => (n.type === "tap" || n.type === "simultaneous" || n.type === "hold-start" || n.type === "hold-start-simultaneous" || n.type === "touch") && n.timingMs >= cw1.startChartMs + 800 && n.timingMs <= cw1.startChartMs + 8000 - 450);
    if (candidates.length > 0) {
      const targetMs = cw1.startChartMs + 4000;
      candidates.sort((a: any, b: any) => Math.abs((a.timingMs + 40) - targetMs) - Math.abs((b.timingMs + 40) - targetMs));
      pickedNote = candidates[0];
      hitLocalSec = Math.max(0, Math.min(7.9, (pickedNote.timingMs + 40 - cw1.startChartMs) / 1000));
    }
    const hitMs = cw1.startChartMs + hitLocalSec * 1000;
    const leds = skinRenderer.computeActiveButtonLeds(s1.chart, hitMs, "none");
    const maxLed = Math.max(...leds);
    check(prefix + ": 打点瞬间至少一盏 LED 点亮", maxLed > 0.2, { hitLocalSec: +hitLocalSec.toFixed(3), maxLed: +maxLed.toFixed(3), leds: Array.from(leds).map((v: any) => +v.toFixed(3)), note: pickedNote ? { type: pickedNote.type, pos: pickedNote.position, timingMs: pickedNote.timingMs } : null });
    const hitFrame = await frameEvidence(renderer, "song1_hit_" + skinId + ".png", 1, hitLocalSec, chartRegion);
    assertHealthyFrame(prefix + " 第一首歌打点帧", hitFrame.stats, { needChart: true });

    // 交叉淡化（与 worker.ts 完全一致的合成方式：第二场景画到 blendCanvas，再按 alpha 叠到首场景上）
    const T = show.transitionSec;
    const tCross = scenes[2].startSec + T * 0.5;
    const activeCross = core.activeScenesAt(show, tCross);
    check(prefix + ": 交叉淡化采样点返回 2 场景", activeCross.length === 2 && activeCross[0].sceneIndex === 1 && activeCross[1].sceneIndex === 2, activeCross);
    const frameA = await renderToCanvas(renderer, activeCross[0].sceneIndex, activeCross[0].localSec);
    const pixA = frameA.ctx.getImageData(0, 0, 960, 540).data;
    const frameB = await renderToCanvas(renderer, activeCross[1].sceneIndex, activeCross[1].localSec);
    const pixB = frameB.ctx.getImageData(0, 0, 960, 540).data;
    // worker.ts 同款 blendCanvas 流程
    const compCanvas = new OffscreenCanvas(960, 540);
    const compCtx = compCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    const blendCanvas = new OffscreenCanvas(960, 540);
    const blendCtx = blendCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    await renderer.renderScene(activeCross[0].sceneIndex, activeCross[0].localSec, compCtx);
    blendCtx.save();
    blendCtx.setTransform(1, 0, 0, 1, 0, 0);
    blendCtx.globalAlpha = 1;
    blendCtx.globalCompositeOperation = "source-over";
    blendCtx.clearRect(0, 0, 960, 540);
    await renderer.renderScene(activeCross[1].sceneIndex, activeCross[1].localSec, blendCtx);
    blendCtx.restore();
    compCtx.save();
    compCtx.setTransform(1, 0, 0, 1, 0, 0);
    compCtx.globalCompositeOperation = "source-over";
    compCtx.globalAlpha = activeCross[1].alpha;
    compCtx.drawImage(blendCanvas, 0, 0);
    compCtx.restore();
    const pixComp = compCtx.getImageData(0, 0, 960, 540).data;
    const compStats = analyzePixels(pixComp, 960, 540, chartRegion);
    const compBytes = await saveCanvasPng("crossfade_" + skinId + ".png", compCanvas);
    const compEntry = Object.assign({ name: "crossfade_" + skinId + ".png", sceneIndex: -1, localSec: +tCross.toFixed(4), width: 960, height: 540, pngBytes: compBytes }, compStats);
    allFrames.push(compEntry);
    assertHealthyFrame(prefix + " 交叉淡化帧", compEntry, { needChart: true });
    const dA = diffStats(pixComp, pixA);
    const dB = diffStats(pixComp, pixB);
    const diffMix = diffStats(pixComp, expectedHalfMix(pixA, pixB, activeCross[1].alpha));
    check(prefix + ": 交叉淡化 = 0.5*A + 0.5*B（整帧溶解）", diffMix.meanAbs < 2.5 && diffMix.maxAbs <= 16, { diffMix, dA, dB });
    check(prefix + ": 交叉淡化帧与 A/B 单帧均不同", dA.changedRatio > 0.08 && dB.changedRatio > 0.08, { dA, dB });
    check(prefix + ": A/B 两场景画面不同(时间轴推进)", diffStats(pixA, pixB).changedRatio > 0.08, diffStats(pixA, pixB));

    // renderScene 对调用方 globalAlpha 的整帧叠加路径（worker 不用，但作为公开行为自测）
    if (deep) {
      const overCanvas = new OffscreenCanvas(960, 540);
      const overCtx = overCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
      await renderer.renderScene(1, 4.0, overCtx);
      const before = overCtx.getImageData(0, 0, 960, 540).data;
      overCtx.save();
      overCtx.globalAlpha = 0.5;
      await renderer.renderScene(1, 4.0, overCtx);
      overCtx.restore();
      const after = overCtx.getImageData(0, 0, 960, 540).data;
      const diffSelf = diffStats(before, after);
      check(prefix + ": renderScene(globalAlpha=0.5) 整帧自叠加结果不变(alpha 路径正确)", diffSelf.meanAbs < 1.5, diffSelf);
    }

    const renderMs = Math.round(performance.now() - tRender0);
    const elapsedAfterDispose = renderer.dispose();
    let disposedThrows = false;
    try { await renderer.renderScene(0, 0, new OffscreenCanvas(960, 540).getContext("2d") as any); } catch { disposedThrows = true; }
    check(prefix + ": dispose() 后再渲染抛错（显式失效）", disposedThrows, elapsedAfterDispose);

    const summary = { skinId, prepareMs, renderMs, sceneCount: scenes.length, totalDurationSec: show.totalDurationSec, transitionSec: show.transitionSec, totalFrames: show.totalFrames, coverDetail, assets: { loaded: loadedSet.size, total: show.skinLoad?.totalImageTasks, failedKeys }, songInfo: songScenes.map((s: any) => ({ title: s.entry.title, section: s.entry.section, rank: s.entry.rank, notes: s.chart?.notes?.length ?? 0, clipWindow: s.clipWindow, orderIndex: s.orderIndex })), metricChart: { chartX: metricsB35.chartX, chartY: metricsB35.chartY, chartSize: metricsB35.chartSize, clipCircle: metricsB35.clipCircle } };
    allShows.push(summary);
    postLog(prefix + " done: prepare=" + prepareMs + "ms render=" + renderMs + "ms assets=" + loadedSet.size + "/" + show.skinLoad?.totalImageTasks + " failed=" + JSON.stringify(failedKeys));
    return show;
  }

  async function runDegraded(): Promise<void> {
    const prefix = "degraded";
    const b50 = makeB50({ skinId: "maigen-prism", b15Count: 2, b35Count: 2 });
    // b35[1] 是默认时间线第一首（rank 2）：把谱面 id、曲绘 id 都改成不存在 → chart=null, clipWindow=null, cover=null
    b50.b35[1].lxnsChartId = 999999;
    b50.b35[1].lxnsMusicId = 999999;
    const t0 = performance.now();
    const show = await core.prepareShow(b50, profile, makeDeps(false));
    const prepareMs = Math.round(performance.now() - t0);
    const s1 = show.scenes[1];
    check(prefix + ": 谱面/曲绘缺失时 prepareShow 不抛错", Array.isArray(show.scenes) && show.scenes.length === 6, show.scenes?.length);
    check(prefix + ": 无谱面场景 chart=null 且 clipWindow=null", s1.kind === "song" && s1.chart === null && s1.clipWindow === null, { chart: s1.chart, clipWindow: s1.clipWindow });
    check(prefix + ": 缺失曲绘为 null(仍保留在 Map 中)", show.covers instanceof Map && show.covers.has(999999) && show.covers.get(999999) === null, { has: show.covers?.has(999999) });
    check(prefix + ": 同场其余歌曲仍正常解析谱面", show.scenes[2].chart !== null && show.scenes[3].chart !== null && show.scenes[4].chart !== null, [2, 3, 4].map((i) => show.scenes[i].chart?.notes?.length ?? 0));
    const renderer = new core.ShowRenderer(show);
    const f = await frameEvidence(renderer, "degraded_nochart.png", 1, 2.0);
    assertHealthyFrame(prefix + " 无谱面歌曲帧", f.stats);
    // 无谱面场景的圆内（舞台暗底）不应因缺谱面而出现异常；同时仍保留皮肤背景与右侧分数卡（整帧非黑校验已覆盖）
    const degMetrics = skinRenderer.getSkinStageMetrics(show.manifest, 960, 540, "b35", show.theme);
    const f2 = await frameEvidence(renderer, "degraded_song_after.png", 2, 4.0, { x: degMetrics.chartX, y: degMetrics.chartY, size: degMetrics.chartSize, circle: !!degMetrics.clipCircle });
    assertHealthyFrame(prefix + " 同场有谱面歌曲帧", f2.stats, { needChart: true });
    renderer.dispose();
    allShows.push({ skinId: "maigen-prism-degraded", prepareMs, totalDurationSec: show.totalDurationSec, totalFrames: show.totalFrames, songInfo: show.scenes.filter((s: any) => s.kind === "song").map((s: any) => ({ title: s.entry.title, lxnsMusicId: s.entry.lxnsMusicId, notes: s.chart?.notes?.length ?? 0, hasClipWindow: !!s.clipWindow })) });
  }

  // 主用例：png 资源结构（skins/，与 worker e2e 服务器一致）三套皮肤全部走通；网页版(webp)做 quick 回归
  const skinsToRun = quick ? ["maigen-prism"] : ["maigen-prism", "scorehub-card", "maigen-circle"];
  for (let i = 0; i < skinsToRun.length; i++) {
    const id = skinsToRun[i];
    const deep = i === 0;
    // maigen-circle 用注入的 fetchChart 分支，其余两套走 worker.ts 的 deps（仅 fetch + origin/baseUrl）
    await runSkin(id, deep, id === "maigen-circle");
  }
  if (!quick) await runDegraded();

  // 额外契约：显式 timeline/slides、自定义 entry clipDuration/start/hiSpeed、transition=0 等边界
  if (!quick) {
    const b50Edge: any = makeB50({ skinId: "maigen-prism", b15Count: 2, b35Count: 2 });
    // 显式 slides + timeline：OP、歌曲1（裁剪到 entry.clipDurationSec=5、clipStartSec 指定）、slide(bgm=none)、ED
    b50Edge.slides = [
      { id: "my_op", title: "边缘测试 OP", durationSec: 2, bgm: "auto", blocks: [{ id: "b1", text: "显式时间线", fontSize: 60, color: "#ffffff", bold: true, strokeColor: "#0f172a", strokeWidth: 6 }] },
      { id: "note_card", title: "小提示", subtitle: "BGM none", durationSec: 1.5, bgm: "none" },
      { id: "ed_custom", title: "结束", durationSec: 2.5, bgm: "auto" },
    ];
    b50Edge.timeline = [
      { type: "slide", slideId: "my_op" },
      { type: "song", section: "b35", musicId: b50Edge.b35[0].musicId, chartIndex: b50Edge.b35[0].chartIndex },
      { type: "slide", slideId: "note_card" },
      { type: "slide", slideId: "ed_custom" },
    ];
    b50Edge.b35[0].clipDurationSec = 5;
    b50Edge.b35[0].clipStartSec = 30;
    b50Edge.b35[0].hiSpeed = 6.5;
    b50Edge.b15[0].clipDurationSec = 0.5; // 不大于 1 → 应回退 settings 的 8 秒
    const edgeProfile = { width: 960, height: 540, fps: 30, clipDurationSec: 7, transitionDurationSec: 0 };
    const showEdge = await core.prepareShow(b50Edge, edgeProfile, makeDeps(false));
    const es: any[] = showEdge.scenes;
    check("edge: 显式 timeline 顺序(op, song, slide, ed) + 未引用歌曲自动追加", es.length === 7 && es[0].kind === "slide" && es[0].slideKind === "op" && es[0].bgm === "opening" && es[1].kind === "song" && es[1].entry.rank === 1 && es[2].kind === "slide" && es[2].bgm === "none" && es[2].slideKind === "op" && es[3].kind === "slide" && es[3].slideKind === "ed" && es[3].bgm === "ending" && es[4].kind === "song" && es[5].kind === "song" && es[6].kind === "song", es.map((s: any) => [s.kind, s.slideKind ?? null, s.bgm ?? null, s.entry?.rank ?? s.slide?.id]));
    check("edge: profile.clipDurationSec=7 覆盖默认; entry.clipDurationSec=5 (>1) 生效; entry 0.5 回退 7", near(es[1].durationSec, 5) && near(es[4].durationSec, 7) && near(es[5].durationSec, 7) && near(es[6].durationSec, 7), es.map((s: any) => s.durationSec));
    check("edge: entry.clipStartSec=30 被 selectHighlightWindow 显式采用", es[1].clipWindow && near(es[1].clipWindow.musicStartSec, 30, 1e-6), es[1].clipWindow);
    check("edge: transition=0 硬切时间轴", showEdge.transitionSec === 0 && near(es[1].startSec, 2) && near(es[2].startSec, 7) && near(es[3].startSec, 8.5) && near(es[4].startSec, 11) && near(es[6].startSec, 25) && near(showEdge.totalDurationSec, 32), { T: showEdge.transitionSec, starts: es.map((s: any) => s.startSec), total: showEdge.totalDurationSec });
    const actEdge = core.activeScenesAt(showEdge, 2.0);
    check("edge: T=0 时边界时刻只返回下一场景 alpha=1", actEdge.length === 1 && actEdge[0].sceneIndex === 1 && near(actEdge[0].localSec, 0) && actEdge[0].alpha === 1, actEdge);
    const rendererEdge = new core.ShowRenderer(showEdge);
    const fOp = await frameEvidence(rendererEdge, "edge_explicit_op.png", 0, 0.5);
    assertHealthyFrame("edge 显式 OP", fOp.stats);
    const fCard = await frameEvidence(rendererEdge, "edge_note_card.png", 2, 0.5);
    assertHealthyFrame("edge 文字卡片", fCard.stats);
    const fSong = await frameEvidence(rendererEdge, "edge_entry_clip5.png", 1, 2.5, { x: 136, y: 208, size: 332, circle: true });
    assertHealthyFrame("edge entry 裁剪 5s", fSong.stats, { needChart: true });
    rendererEdge.dispose();
    allShows.push({ skinId: "maigen-prism-edge", totalDurationSec: showEdge.totalDurationSec, totalFrames: showEdge.totalFrames, scenes: es.map((s: any) => ({ kind: s.kind, startSec: s.startSec, durationSec: s.durationSec, bgm: s.bgm, slideKind: s.slideKind, rank: s.entry?.rank })) });

    // 另一套 profile 尺寸（竖屏 540x960）确保 chartSize/宽高变化时仍正常渲染
    const vertProfile = { width: 540, height: 960, fps: 24, clipDurationSec: 3, transitionDurationSec: 0.25 };
    const b50v: any = makeB50({ skinId: "maigen-circle", b15Count: 1, b35Count: 0 });
    const showV = await core.prepareShow(b50v, vertProfile, makeDeps(true));
    check("portrait: 默认 3 场景(OP+1曲+ED) 540x960@24", showV.scenes.length === 3 && showV.settings.width === 540 && showV.settings.height === 960 && showV.settings.fps === 24, { n: showV.scenes.length, w: showV.settings.width, h: showV.settings.height, fps: showV.settings.fps });
    const rendererV = new core.ShowRenderer(showV);
    const vCanvas = new OffscreenCanvas(540, 960);
    const vCtx = vCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    const songV = showV.scenes.find((s: any) => s.kind === "song");
    await rendererV.renderScene(songV.index, 1.5, vCtx);
    const vData = vCtx.getImageData(0, 0, 540, 960).data;
    const vStats = Object.assign({ name: "portrait_540x960_song.png", sceneIndex: songV.index, localSec: 1.5, width: 540, height: 960, pngBytes: await saveCanvasPng("portrait_540x960_song.png", vCanvas) }, analyzePixels(vData, 540, 960));
    allFrames.push(vStats);
    assertHealthyFrame("portrait 540x960 歌曲帧", vStats);
    rendererV.dispose();
    const portraitMetrics = skinRenderer.getSkinStageMetrics(showV.manifest, 540, 960, "b15", showV.theme);
    check("portrait: chartSize 随画布缩放(round(664*min(540/1920,960/1080)))", portraitMetrics.chartSize === Math.round(664 * Math.min(540 / 1920, 960 / 1080)) && near(showV.totalDurationSec, 5 + 3 + 5 - 0.25 * 2, 1e-9), { chartSize: portraitMetrics.chartSize, total: showV.totalDurationSec });
    allShows.push({ skinId: "maigen-circle-portrait", totalDurationSec: showV.totalDurationSec, totalFrames: showV.totalFrames, chartSize: portraitMetrics.chartSize });
  }

  const failed = checks.filter((c) => !c.ok);
  const result = {
    ok: failed.length === 0,
    quick,
    checksTotal: checks.length,
    checksFailed: failed.length,
    failed,
    checks,
    frames: allFrames,
    shows: allShows,
    elapsedMs: Math.round(performance.now()),
  };
  const res = await fetch(ORIGIN_CONST + "/__result", { method: "POST", body: JSON.stringify(result) });
  if (!res.ok) throw new Error("post result failed: " + res.status);
}

main().catch(async (err: any) => {
  const text = String(err && err.stack ? err.stack : err);
  postLog("[fatal] " + text);
  try {
    if (ORIGIN) {
      await fetch(ORIGIN + "/__result", { method: "POST", body: JSON.stringify({ ok: false, fatal: text, checks: checks, frames: [] }) });
    }
  } catch { /* ignore */ }
});


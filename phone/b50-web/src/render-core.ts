/**
 * B50 画面渲染核心（Android WebView Worker / OffscreenCanvas 环境）。
 *
 * 导出契约（CONTRACT.md 第 6 节）：
 *   - prepareShow(b50, profile, deps): Promise<PreparedShow>
 *   - class ShowRenderer { constructor(show); renderScene(sceneIndex, localSec, ctx): Promise<void>; dispose(): void }
 *   - activeScenesAt(show, tSec): Array<{ sceneIndex, localSec, alpha }>
 *
 * 设计要点：
 *   1. 不重写任何皮肤逻辑：全部复用 src/skin-renderer.ts 的纯 Canvas2D 函数（renderClipBackdrop /
 *      renderSlideFrame / renderClipForeground / getSkinStageMetrics / computeActiveButtonLeds /
 *      renderCabinetButtonLeds），谱面由 vendor/maimai-chart-engine 的 MainRenderer 绘制；
 *      时间轴/默认幻灯片/高潮窗口直接复用 src/types.ts、src/highlight.ts。
 *   2. 不使用 Node API（无 fs/path/Buffer/process），不使用 HTMLImageElement / HTMLCanvasElement；
 *      所有离屏缓存画布用 new OffscreenCanvas(w, h)，皮肤图片用 fetch + createImageBitmap。
 *   3. prepareShow 尽最大努力把异步资源（皮肤清单/全部图片、曲绘、谱面文本、sensor）准备好；
 *      图片/谱面/字体缺失只降级不抛错，真正的编程错误（invalid index、取不到 2D 上下文等）照常抛出。
 *   4. renderScene 每帧最多一次 await（仅首次谱面场景等待 MainRenderer.waitForAssetsReady），
 *      静态幻灯片与歌曲背景按场景缓存（歌曲背景 LRU 上限 3，避免 50 首歌撑爆手机内存）。
 */
import {
  DEFAULT_SETTINGS,
  DEFAULT_THEME,
  buildUnifiedTimeline,
  createDefaultSlidesAndTimeline,
  resolveSlideBgmKind,
  type B50Data,
  type B50Entry,
  type B50RenderSettings,
  type B50ThemeConfig,
  type SlideCardConfig,
  type ThemePresetId,
} from "../../../src/types";
import {
  computeActiveButtonLeds,
  getSkinStageMetrics,
  renderCabinetButtonLeds,
  renderClipBackdrop,
  renderClipForeground,
  renderSlideFrame,
} from "../../../src/skin-renderer";
import type {
  LoadedSkin,
  SkinCanvasContext,
  SkinDrawableImage,
  SkinLoadedAssets,
  SkinManifest,
  SkinStageMetrics,
} from "../../../src/skin-types";
import { selectHighlightWindow, type ClipWindow } from "../../../src/highlight";
import {
  MainRenderer,
  TimingTimeline,
  parseSimaiChart,
  type Chart,
  type ChartDifficulty,
} from "../../../vendor/maimai-chart-engine/src/index";
import {
  joinResourceUrl,
  loadBuiltinSkinAssets,
  loadCoverBitmaps,
  resolveBuiltinSkinId,
  runWithConcurrency,
  type FetchLike,
  type ImageIoOptions,
} from "./skin-browser";

/* ================================================================== *
 * 1. 公共类型
 * ================================================================== */

/** 手机渲染档位（CONTRACT.md 第 1 节 task.profile） */
export interface B50Profile {
  name?: string;
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
  audioBitrate?: number;
  /** 覆盖 b50.settings.clipDurationSec（未指定单曲 clipDurationSec>1 时的曲目时长） */
  clipDurationSec?: number;
  /** 交叉淡化时长（秒）；缺省依次回退 b50.settings.transitionDurationSec、0.6 */
  transitionDurationSec?: number;
}

/** prepareShow 依赖注入。worker.ts 实际传入 { origin, baseUrl: origin + "/b50", fetch }。 */
export interface PrepareDeps {
  /** 资源 origin（如 http://127.0.0.1:8777，不带 /b50） */
  origin?: string;
  /** 资源根：可以传 origin，也可以传 origin + "/b50"（worker.ts 为后者），内部会归一化到 /b50 根 */
  baseUrl?: string;
  /** 可选：调用方提供的谱面文本拉取器；缺省时走 fetch → <root>/chart/<id>.txt?src=... */
  fetchChart?: (lxnsChartId: number) => Promise<string | null | undefined> | string | null | undefined;
  /** 可选：自定义 fetch（worker.ts 传入带 origin 归一化的包装函数） */
  fetch?: FetchLike;
  /** 可选：自定义 createImageBitmap（测试注入用） */
  createImageBitmap?: (blob: Blob) => Promise<ImageBitmap>;
  /** 单次图片/清单/谱面请求超时（ms），默认 12000 */
  timeoutMs?: number;
  /** 图片/曲绘/谱面并发数，默认 6 */
  concurrency?: number;
}

export interface SlideSceneRef {
  kind: "slide";
  index: number;
  startSec: number;
  durationSec: number;
  slide: SlideCardConfig;
  slideKind: "op" | "ed";
  bgm: "opening" | "ending" | "none";
}

export interface SongSceneRef {
  kind: "song";
  index: number;
  startSec: number;
  durationSec: number;
  entry: B50Entry;
  /** 1..totalSongs，视频内歌曲播放序号（跳过隐藏曲目；默认时间线按 rank 降序） */
  orderIndex: number;
  totalSongs: number;
  /** 谱面解析失败/未取到谱面文本/谱面损坏时为 null（对应 clipWindow 也为 null） */
  chart: Chart | null;
  /** 无谱面时为 null；有谱面时由 selectHighlightWindow 计算 */
  clipWindow: ClipWindow | null;
}

/** 统一时间线场景引用：slide 或 song */
export type SceneRef = SlideSceneRef | SongSceneRef;

export interface PreparedShow {
  data: B50Data;
  settings: B50RenderSettings;
  theme: B50ThemeConfig;
  skinId: ThemePresetId;
  manifest: SkinManifest;
  assets: SkinLoadedAssets;
  scenes: SceneRef[];
  totalDurationSec: number;
  transitionSec: number;
  totalFrames: number;
  /** 额外（非契约必需）：已加载曲绘（失败为 null，键为 lxnsMusicId），供 renderClipBackdrop 使用 */
  covers?: Map<number, ImageBitmap | null>;
  /** 额外（非契约必需）：归一化后的 /b50 资源根 */
  baseUrl?: string;
  /** 额外（非契约必需）：皮肤加载诊断（缺失键清单等） */
  skinLoad?: {
    loadedKeys: string[];
    failedKeys: string[];
    manifestFromRemote: boolean;
    totalImageTasks: number;
  };
}

export interface ActiveScene {
  sceneIndex: number;
  localSec: number;
  alpha: number;
}

/** renderScene 接受的 2D 上下文（OffscreenCanvas 的 ctx 与普通 canvas ctx 都兼容） */
export type RenderContext2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/* ================================================================== *
 * 2. 小工具
 * ================================================================== */

const DEFAULT_ASSET_TIMEOUT_MS = 12_000;
const DEFAULT_PREPARE_CONCURRENCY = 6;
const ZERO_LEDS: readonly number[] = [0, 0, 0, 0, 0, 0, 0, 0];
const BACKDROP_CACHE_LIMIT = 3;
const SLIDE_CACHE_LIMIT = 4;

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function finitePositive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * 把 deps.baseUrl / deps.origin 归一化成 /b50 资源根。
 * - worker.ts: baseUrl = origin + "/b50" → 原样使用
 * - 直接传 baseUrl = origin → 追加 "/b50"
 * - 只传 origin → 追加 "/b50"
 * - 都为空 → 同源绝对路径 "/b50"（Worker 内相对 worker origin 解析）
 */
export function resolveB50RootUrl(deps?: PrepareDeps | null): string {
  const d = deps ?? {};
  const rawBase =
    typeof d.baseUrl === "string" && d.baseUrl.trim()
      ? d.baseUrl.trim()
      : typeof d.origin === "string"
        ? d.origin.trim()
        : "";
  const base = rawBase.replace(/\/+$/, "");
  if (!base) return "/b50";
  if (/\/b50$/i.test(base)) return base;
  if (base === "/b50") return "/b50";
  return base + "/b50";
}

function resolveFetch(deps: PrepareDeps): FetchLike {
  const custom = deps.fetch;
  if (typeof custom === "function") return (input, init) => custom(input, init);
  return (input, init) => (globalThis as unknown as { fetch: FetchLike }).fetch(input, init);
}

async function fetchWithTimeout(f: FetchLike, url: string, timeoutMs: number): Promise<Response | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  try {
    if (typeof AbortController === "function") {
      controller = new AbortController();
      timer = setTimeout(() => {
        try { controller?.abort(); } catch { /* ignore */ }
      }, timeoutMs);
    }
    const res = await f(url, controller ? { signal: controller.signal } : undefined);
    return res || null;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/* ================================================================== *
 * 3. prepareShow
 * ================================================================== */

function resolveTransitionRaw(profile: B50Profile, b50: B50Data, settings: B50RenderSettings): number {
  const pVal = profile?.transitionDurationSec;
  if (typeof pVal === "number" && Number.isFinite(pVal)) return Math.max(0, pVal);
  const bVal = b50.settings?.transitionDurationSec;
  if (typeof bVal === "number" && Number.isFinite(bVal)) return Math.max(0, bVal);
  return 0.6;
}

function resolveSongDurationSec(entry: B50Entry, settings: B50RenderSettings): number {
  // 与模板 render-clip.ts 对齐：entry.clipDurationSec 仅在 >1 时覆盖 settings.clipDurationSec
  const entryDur = finitePositive(entry.clipDurationSec);
  if (entryDur !== null && entryDur > 1) return entryDur;
  const globalDur = finitePositive(settings.clipDurationSec) ?? DEFAULT_SETTINGS.clipDurationSec;
  return Math.max(0.05, globalDur);
}

function resolveSlideDurationSec(slide: SlideCardConfig | undefined | null): number {
  const d = finitePositive(slide?.durationSec);
  return Math.max(0.05, d ?? 5);
}

function parseChartTextOrNull(text: string | null | undefined, chartIndex: number): Chart | null {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  try {
    const safeIndex = Math.max(0, Math.min(4, Math.round(finiteOr(chartIndex, 3))));
    // chartIndex 0..4（BASIC..Re:MASTER）→ Simai ChartDifficulty 2..6
    const difficulty = (safeIndex + 2) as ChartDifficulty;
    return parseSimaiChart(text, difficulty);
  } catch {
    return null;
  }
}

async function loadChartText(
  entry: B50Entry,
  deps: PrepareDeps,
  f: FetchLike,
  rootUrl: string,
  timeoutMs: number,
): Promise<string | null> {
  // 1. 调用方注入的 fetchChart 优先（测试、页面代理或自定义缓存都走这里）
  if (typeof deps.fetchChart === "function") {
    try {
      const text = await deps.fetchChart(entry.lxnsChartId);
      return typeof text === "string" && text.trim().length > 0 ? text : null;
    } catch {
      return null;
    }
  }
  // 2. 缺省走同源 /b50/chart/<chartId>.txt?src=<encoded lxns txt>
  const id = entry.lxnsChartId;
  if (typeof id !== "number" || !Number.isFinite(id)) return null;
  const idStr = String(Math.round(id));
  const src = "https://assets2.lxns.net/maimai/chart/" + idStr + ".txt";
  const url = joinResourceUrl(rootUrl, "chart/" + encodeURIComponent(idStr) + ".txt?src=" + encodeURIComponent(src));
  const res = await fetchWithTimeout(f, url, timeoutMs);
  if (!res || !res.ok) return null;
  try {
    const text = await res.text();
    return text && text.trim().length > 0 ? text : null;
  } catch {
    return null;
  }
}

/**
 * 完整准备一场 B50 演出：合并设置/主题、补全默认 OP/ED 与时间线、加载内置皮肤与全部图片资产、
 * 拉取曲绘与谱面并解析高潮窗口、按交叉淡化公式排布场景时间。
 */
export async function prepareShow(
  b50: B50Data,
  profile: B50Profile = {},
  deps: PrepareDeps = {},
): Promise<PreparedShow> {
  if (!b50 || typeof b50 !== "object" || !b50.user || !Array.isArray(b50.b15) || !Array.isArray(b50.b35)) {
    throw new Error("prepareShow: invalid b50 data (missing user/b15/b35)");
  }
  const prof: B50Profile = profile && typeof profile === "object" ? profile : {};
  const dp: PrepareDeps = deps && typeof deps === "object" ? deps : {};

  // ---- 3.1 设置/主题合并（默认 < b50 < profile） ----
  const rawSettings: Partial<B50RenderSettings> = b50.settings && typeof b50.settings === "object" ? b50.settings : {};
  const settings: B50RenderSettings = { ...DEFAULT_SETTINGS, ...rawSettings };
  // 与 worker.ts 的 frameCanvas 尺寸取整保持一致：profile 缺省时同样回退 960x540@30，避免画布与 settings 不一致
  settings.width = Math.max(2, Math.round(finiteOr(prof.width, 960)));
  settings.height = Math.max(2, Math.round(finiteOr(prof.height, 540)));
  settings.fps = Math.max(1, finiteOr(prof.fps, 30));
  const profClipDur = finitePositive(prof.clipDurationSec);
  if (profClipDur !== null) settings.clipDurationSec = profClipDur;
  else if (finitePositive(settings.clipDurationSec) === null) settings.clipDurationSec = DEFAULT_SETTINGS.clipDurationSec;

  const theme: B50ThemeConfig = { ...DEFAULT_THEME, ...(b50.theme && typeof b50.theme === "object" ? b50.theme : {}) };
  const skinId: ThemePresetId = resolveBuiltinSkinId(b50.skin?.id, theme.preset);

  // ---- 3.2 数据补全（无显式 slides/timeline/opSlides/edSlides 时生成默认 OP/ED + 曲目顺序） ----
  const hasExplicitSlidesOrTimeline =
    Array.isArray(b50.slides) ||
    Array.isArray(b50.timeline) ||
    (Array.isArray(b50.opSlides) && b50.opSlides.length > 0) ||
    (Array.isArray(b50.edSlides) && b50.edSlides.length > 0);

  const defaultSlidesAndTimeline = hasExplicitSlidesOrTimeline
    ? null
    : createDefaultSlidesAndTimeline({ user: b50.user, b15: b50.b15, b35: b50.b35 });

  const data: B50Data = {
    ...b50,
    schemaVersion: b50.schemaVersion ?? 2,
    generatedAt: b50.generatedAt ?? "",
    user: b50.user,
    settings,
    theme,
    ...(b50.skin ? { skin: { ...b50.skin } } : {}),
    ...(Array.isArray(b50.slides)
      ? { slides: b50.slides }
      : defaultSlidesAndTimeline
        ? { slides: defaultSlidesAndTimeline.slides }
        : {}),
    ...(Array.isArray(b50.timeline)
      ? { timeline: b50.timeline }
      : defaultSlidesAndTimeline
        ? { timeline: defaultSlidesAndTimeline.timeline }
        : {}),
    opSlides: Array.isArray(b50.opSlides) ? b50.opSlides : [],
    edSlides: Array.isArray(b50.edSlides) ? b50.edSlides : [],
    b15: b50.b15,
    b35: b50.b35,
  };

  const unified = buildUnifiedTimeline(data);
  const songItems = unified.filter((item): item is Extract<(typeof unified)[number], { kind: "song" }> => item.kind === "song");

  // ---- 3.3 并行：皮肤 + 全部图片资产、曲绘、谱面 ----
  const rootUrl = resolveB50RootUrl(dp);
  const io: ImageIoOptions = {
    fetch: typeof dp.fetch === "function" ? dp.fetch : undefined,
    createImageBitmap: typeof dp.createImageBitmap === "function" ? dp.createImageBitmap : undefined,
    timeoutMs: finitePositive(dp.timeoutMs) ?? DEFAULT_ASSET_TIMEOUT_MS,
    concurrency: finitePositive(dp.concurrency) ?? DEFAULT_PREPARE_CONCURRENCY,
  };
  const timeoutMs = io.timeoutMs ?? DEFAULT_ASSET_TIMEOUT_MS;
  const concurrency = io.concurrency ?? DEFAULT_PREPARE_CONCURRENCY;
  const f = resolveFetch(dp);
  const musicOffsetMs = finiteOr(settings.musicOffsetMs, 0);
  const coverIds = songItems
    .map((item) => item.entry.lxnsMusicId)
    .filter((id): id is number => typeof id === "number" && Number.isFinite(id) && id > 0);

  interface SongPrepared {
    chart: Chart | null;
    clipWindow: ClipWindow | null;
    durationSec: number;
  }

  const [skinBundle, coverMap, songPrepared] = await Promise.all([
    loadBuiltinSkinAssets(skinId, rootUrl, io),
    loadCoverBitmaps(rootUrl, coverIds, io),
    runWithConcurrency<SongPrepared>(
      songItems.map((item) => async (): Promise<SongPrepared> => {
        const entry = item.entry;
        const durationSec = resolveSongDurationSec(entry, settings);
        let chart: Chart | null = null;
        let clipWindow: ClipWindow | null = null;
        try {
          const text = await loadChartText(entry, dp, f, rootUrl, timeoutMs);
          const parsed = parseChartTextOrNull(text, entry.chartIndex);
          if (parsed) {
            // 任何谱面异常（空 notes / 非法 bpm 等）都在这里降级为无谱面，而不是拖垮整场渲染
            const cw = selectHighlightWindow(parsed, durationSec, entry.clipStartSec, musicOffsetMs);
            chart = parsed;
            clipWindow = cw;
          }
        } catch {
          chart = null;
          clipWindow = null;
        }
        return { chart, clipWindow, durationSec };
      }),
      Math.max(1, Math.min(8, concurrency)),
    ),
  ]);

  const preparedBySong = new Map<Extract<(typeof unified)[number], { kind: "song" }>, SongPrepared>();
  for (let i = 0; i < songItems.length; i++) preparedBySong.set(songItems[i], songPrepared[i]);

  // ---- 3.4 场景顺序与交叉淡化时间轴 ----
  const rawTransition = resolveTransitionRaw(prof, b50, settings);
  const sceneCount = unified.length;
  const transitionSec = sceneCount >= 2 && rawTransition > 0 ? rawTransition : 0;

  const scenes: SceneRef[] = unified.map((item, index): SceneRef => {
    if (item.kind === "slide") {
      const slide = item.slide;
      const slideIdLower = String(item.slideId ?? slide.id ?? "").trim().toLowerCase();
      const bgm = resolveSlideBgmKind(slide, index, sceneCount);
      const looksLikeEd = slideIdLower === "slide_outro" || slideIdLower.startsWith("ed_");
      const slideKind: "op" | "ed" = bgm === "ending" ? "ed" : bgm === "opening" ? "op" : looksLikeEd ? "ed" : "op";
      return {
        kind: "slide",
        index,
        startSec: 0,
        durationSec: resolveSlideDurationSec(slide),
        slide,
        slideKind,
        bgm,
      };
    }
    const part = preparedBySong.get(item);
    if (!part) throw new Error("prepareShow: internal error — missing prepared song part");
    return {
      kind: "song",
      index,
      startSec: 0,
      durationSec: part.durationSec,
      entry: item.entry,
      orderIndex: item.clipIndex,
      totalSongs: item.totalSongs,
      chart: part.chart,
      clipWindow: part.clipWindow,
    };
  });

  let start = 0;
  let durationSum = 0;
  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    if (i === 0) start = 0;
    scene.startSec = start;
    durationSum += scene.durationSec;
    start = scene.startSec + scene.durationSec - transitionSec;
  }
  const totalDurationSec = scenes.length > 0 ? Math.max(0, durationSum - transitionSec * (scenes.length - 1)) : 0;
  const totalFrames = Math.max(1, Math.round(totalDurationSec * settings.fps));
  // settings 里记录生效的过渡时长（0 = 硬切；与 show.transitionSec、音频混音对齐）
  settings.transitionDurationSec = transitionSec;

  return {
    data,
    settings,
    theme,
    skinId,
    manifest: skinBundle.manifest,
    assets: skinBundle.assets,
    scenes,
    totalDurationSec,
    transitionSec,
    totalFrames,
    covers: coverMap,
    baseUrl: rootUrl,
    skinLoad: {
      loadedKeys: skinBundle.loadedKeys,
      failedKeys: skinBundle.failedKeys,
      manifestFromRemote: skinBundle.manifestFromRemote,
      totalImageTasks: skinBundle.totalImageTasks,
    },
  };
}

/* ================================================================== *
 * 4. activeScenesAt
 * ================================================================== */

/**
 * 返回 tSec 时刻所有活动场景（最多 2 个，按时间轴顺序绘制）：
 *   - 单场景：alpha = 1
 *   - 重叠（场景 i 与 i+1，T>0）：[{i, localSec:t-start_i, alpha:1}, {i+1, localSec:t-start_{i+1}, alpha:clamp((t-start_{i+1})/T,0,1)}]
 *   - 无匹配（t<0 / t≥末场景结束 / 空场景）：取最近场景并钳制 localSec ∈ [0, durationSec]、alpha=1
 * 边界：t 恰好等于场景 i 结束时间时该场景不再活动（半开区间 [start, start+duration)），由下一场景接管；
 * 最后一帧 t 接近总时长时仍返回末场景并钳制 localSec，绝不越界。
 */
export function activeScenesAt(show: PreparedShow, tSec: number): ActiveScene[] {
  const scenes = show?.scenes;
  if (!Array.isArray(scenes) || scenes.length === 0) return [];
  const n = scenes.length;
  const t = typeof tSec === "number" && Number.isFinite(tSec) ? tSec : 0;
  const transitionSec = typeof show.transitionSec === "number" && Number.isFinite(show.transitionSec) && show.transitionSec > 0
    ? show.transitionSec
    : 0;

  const active: ActiveScene[] = [];
  for (let i = 0; i < n; i++) {
    const scene = scenes[i];
    const s = finiteOr(scene.startSec, 0);
    const d = Math.max(0, finiteOr(scene.durationSec, 0));
    if (d <= 0) continue;
    if (t >= s && t < s + d) {
      const rawLocal = t - s;
      const localSec = Math.max(0, Math.min(d, rawLocal));
      let alpha = 1;
      if (active.length === 1 && transitionSec > 0) {
        alpha = clamp01(rawLocal / transitionSec);
      }
      active.push({ sceneIndex: i, localSec, alpha });
      if (active.length >= 2) break;
    }
  }
  if (active.length > 0) return active;

  // 无匹配：选最近场景并钳制 localSec
  let nearest = 0;
  if (t >= finiteOr(scenes[0].startSec, 0)) {
    for (let i = 0; i < n; i++) {
      if (t >= finiteOr(scenes[i].startSec, 0)) nearest = i;
      else break;
    }
  }
  // 更精确：比较 t 到各场景区间的距离（处理 startSec 非单调/零时长等退化情况）
  let bestDist = Infinity;
  for (let i = 0; i < n; i++) {
    const s = finiteOr(scenes[i].startSec, 0);
    const d = Math.max(0, finiteOr(scenes[i].durationSec, 0));
    const e = s + d;
    const dist = t < s ? s - t : t > e ? t - e : 0;
    if (dist < bestDist - 1e-9 || (Math.abs(dist - bestDist) <= 1e-9 && i === nearest)) {
      bestDist = dist;
      nearest = i;
    }
  }
  const scene = scenes[nearest];
  const s = finiteOr(scene.startSec, 0);
  const d = Math.max(0, finiteOr(scene.durationSec, 0));
  const localSec = Math.max(0, Math.min(d, t - s));
  return [{ sceneIndex: nearest, localSec, alpha: 1 }];
}

/* ================================================================== *
 * 5. ShowRenderer
 * ================================================================== */

/**
 * 逐场景/逐帧画面渲染器。
 * - 静态幻灯片：首次渲染时 renderSlideFrame 画到 OffscreenCanvas 缓存，之后每帧 1 次 drawImage。
 * - 歌曲场景：静态背景 renderClipBackdrop 缓存到 OffscreenCanvas（LRU 上限 3）；
 *   谱面由 MainRenderer 画到独立 OffscreenCanvas(chartSize×chartSize)，再裁剪贴到目标 ctx；
 *   按钮灯 = computeActiveButtonLeds + renderCabinetButtonLeds；最后 renderClipForeground。
 * - 所有 await 只在首次谱面场景（等待 sensor.webp 解码）发生，后续帧零 await 开销（仅 async 包装）。
 */
export class ShowRenderer {
  private readonly show: PreparedShow;
  private readonly width: number;
  private readonly height: number;
  private readonly loadedSkin: LoadedSkin;
  private readonly timelines = new Map<number, TimingTimeline>();
  private readonly metricsCache = new Map<string, SkinStageMetrics>();
  private readonly backdropCache = new Map<number, OffscreenCanvas>();
  private readonly slideCache = new Map<number, OffscreenCanvas>();
  private chartCanvas: OffscreenCanvas | null = null;
  private renderer: MainRenderer | null = null;
  private rendererReady: Promise<void> | null = null;
  private chartSize = 0;
  private scratchCanvas: OffscreenCanvas | null = null;
  private disposed = false;

  constructor(show: PreparedShow) {
    if (!show || typeof show !== "object" || !Array.isArray(show.scenes) || !show.settings) {
      throw new Error("ShowRenderer: invalid PreparedShow");
    }
    this.show = show;
    this.width = Math.max(2, Math.round(finiteOr(show.settings.width, 960)));
    this.height = Math.max(2, Math.round(finiteOr(show.settings.height, 540)));
    this.loadedSkin = {
      manifest: show.manifest,
      assets: show.assets ?? {},
    };
  }

  /**
   * 把 sceneIndex 场景在本地时间 localSec（秒，从本场景 startSec 起算）的整帧画到 ctx。
   * ctx 的画布尺寸应等于 show.settings.width × show.settings.height。
   * 若调用方把 ctx.globalAlpha 预先设为 α∈(0,1)，本方法会把整帧先画到内部暂存画布再以 α 整体叠加
   * （保证交叉淡化是“整帧溶解”而非逐元素半透明叠画）；α=1 时直接绘制，零拷贝。
   */
  async renderScene(sceneIndex: number, localSec: number, ctx: RenderContext2D): Promise<void> {
    if (this.disposed) throw new Error("ShowRenderer: renderScene called after dispose()");
    if (!ctx) throw new Error("ShowRenderer: ctx is required");
    const scene = this.show.scenes[sceneIndex];
    if (!scene) throw new Error("ShowRenderer: invalid sceneIndex " + String(sceneIndex));

    // 谱面渲染器懒初始化：仅第一次遇到带谱面的歌曲场景时等待 sensor.webp
    if (scene.kind === "song" && scene.chart && scene.clipWindow) {
      await this.ensureChartRenderer(scene);
    }

    const incomingAlpha = typeof ctx.globalAlpha === "number" && Number.isFinite(ctx.globalAlpha) ? ctx.globalAlpha : 1;
    if (incomingAlpha <= 0) return;
    if (incomingAlpha !== 1) {
      const scratch = this.getScratchCanvas();
      const scratchCtx = scratch.getContext("2d") as OffscreenCanvasRenderingContext2D | null;
      if (!scratchCtx) throw new Error("ShowRenderer: failed to get scratch 2d context");
      this.drawScene(scene, localSec, scratchCtx);
      ctx.save();
      try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = incomingAlpha;
        ctx.globalCompositeOperation = "source-over";
        ctx.filter = "none";
        ctx.drawImage(scratch, 0, 0, this.width, this.height);
      } finally {
        ctx.restore();
      }
      return;
    }

    this.drawScene(scene, localSec, ctx);
  }

  /** 释放内部离屏缓存（不关闭 show.assets / show.covers 的 ImageBitmap：它们归 show 所有，可复用） */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const free = (canvas: OffscreenCanvas | null | undefined): void => {
      if (!canvas) return;
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch { /* ignore */ }
    };
    for (const c of this.backdropCache.values()) free(c);
    for (const c of this.slideCache.values()) free(c);
    this.backdropCache.clear();
    this.slideCache.clear();
    free(this.chartCanvas);
    free(this.scratchCanvas);
    this.chartCanvas = null;
    this.scratchCanvas = null;
    this.renderer = null;
    this.rendererReady = null;
    this.timelines.clear();
    this.metricsCache.clear();
  }

  /* ---------------- 内部实现 ---------------- */

  private getMetrics(section: "b15" | "b35"): SkinStageMetrics {
    const key = section === "b15" ? "b15" : "b35";
    let m = this.metricsCache.get(key);
    if (!m) {
      m = getSkinStageMetrics(this.show.manifest, this.width, this.height, section, this.show.theme);
      this.metricsCache.set(key, m);
    }
    return m;
  }

  private getScratchCanvas(): OffscreenCanvas {
    if (!this.scratchCanvas) this.scratchCanvas = new OffscreenCanvas(this.width, this.height);
    return this.scratchCanvas;
  }

  private async ensureChartRenderer(scene: SongSceneRef): Promise<void> {
    const metrics = this.getMetrics(scene.entry.section);
    const chartSize = Math.max(2, Math.round(metrics.chartSize));
    if (!this.renderer || !this.chartCanvas || this.chartSize !== chartSize) {
      if (this.chartCanvas) {
        try {
          this.chartCanvas.width = 0;
          this.chartCanvas.height = 0;
        } catch { /* ignore */ }
      }
      this.renderer = null;
      this.rendererReady = null;
      this.chartSize = chartSize;
      this.chartCanvas = new OffscreenCanvas(chartSize, chartSize);
      const sensorImagePath = joinResourceUrl(this.getRootUrl(), "assets/sensor.webp");
      const renderer = new MainRenderer(this.chartCanvas as unknown as HTMLCanvasElement, {
        sensorImagePath,
        showStatistics: false,
      });
      renderer.resizeToSize(chartSize, 1);
      this.renderer = renderer;
      // waitForAssetsReady 默认 500ms；手机本地 server 偶尔抖动，给 4s 上限；失败/超时只降级 sensor 贴图
      this.rendererReady = renderer.waitForAssetsReady(4000).then(
        () => undefined,
        () => undefined,
      );
    }
    if (this.rendererReady) {
      const pending = this.rendererReady;
      this.rendererReady = null;
      await pending;
    }
  }

  private getRootUrl(): string {
    if (this.show.baseUrl) return this.show.baseUrl;
    return resolveB50RootUrl({ origin: "" });
  }

  private configureRenderer(renderer: MainRenderer, entry: B50Entry): void {
    const s = this.show.settings;
    const fallbackHiSpeed = finitePositive(s.hiSpeed) ?? DEFAULT_SETTINGS.hiSpeed;
    const entryHi = finitePositive(entry.hiSpeed);
    const hiSpeed = entryHi !== null ? entryHi : fallbackHiSpeed;
    renderer.setHiSpeed(hiSpeed);
    renderer.setAlwaysKeepHiSpeed(false);
    renderer.setSlideDelay(0);
    renderer.setPlaybackSpeed(1);
    renderer.setSlideRotation(true);
    renderer.setMirrorMode(s.mirrorMode ?? "none");
    renderer.setJudgmentLineDesign("sensor");
    renderer.setPinkSlideStart(s.pinkSlideStart ?? false);
    renderer.setHighlightExNotes(s.highlightExNotes ?? true);
    renderer.setNormalColorBreakSlide(false);
    renderer.setShowFireworks(s.showFireworks ?? true);
    renderer.setShowHitEffect(s.showHitEffect ?? true);
  }

  private drawScene(scene: SceneRef, localSec: number, ctx: RenderContext2D): void {
    if (scene.kind === "slide") {
      this.drawSlideScene(scene, ctx);
    } else {
      this.drawSongScene(scene, localSec, ctx);
    }
  }

  private drawSlideScene(scene: SlideSceneRef, ctx: RenderContext2D): void {
    const canvas = this.getSlideCanvas(scene);
    ctx.save();
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.filter = "none";
      ctx.drawImage(canvas, 0, 0, this.width, this.height);
    } finally {
      ctx.restore();
    }
  }

  private getSlideCanvas(scene: SlideSceneRef): OffscreenCanvas {
    const cached = this.slideCache.get(scene.index);
    if (cached) {
      // LRU touch
      this.slideCache.delete(scene.index);
      this.slideCache.set(scene.index, cached);
      return cached;
    }
    const canvas = new OffscreenCanvas(this.width, this.height);
    const sctx = canvas.getContext("2d");
    if (!sctx) throw new Error("ShowRenderer: failed to get slide 2d context");
    renderSlideFrame(sctx as unknown as SkinCanvasContext, {
      data: this.show.data,
      width: this.width,
      height: this.height,
      manifest: this.show.manifest,
      assets: this.show.assets,
      slide: scene.slide,
      kind: scene.slideKind,
    });
    this.slideCache.set(scene.index, canvas);
    while (this.slideCache.size > SLIDE_CACHE_LIMIT) {
      const oldestKey = this.slideCache.keys().next().value as number | undefined;
      if (oldestKey === undefined) break;
      const old = this.slideCache.get(oldestKey);
      this.slideCache.delete(oldestKey);
      if (old) {
        try {
          old.width = 0;
          old.height = 0;
        } catch { /* ignore */ }
      }
    }
    return canvas;
  }

  private getBackdropCanvas(scene: SongSceneRef): OffscreenCanvas {
    const cached = this.backdropCache.get(scene.index);
    if (cached) {
      // LRU touch：最近使用的排在 Map 末尾，淘汰时从头部删
      this.backdropCache.delete(scene.index);
      this.backdropCache.set(scene.index, cached);
      return cached;
    }
    const canvas = new OffscreenCanvas(this.width, this.height);
    const bctx = canvas.getContext("2d");
    if (!bctx) throw new Error("ShowRenderer: failed to get backdrop 2d context");
    const cover = this.show.covers?.get(scene.entry.lxnsMusicId) ?? null;
    renderClipBackdrop(bctx as unknown as SkinCanvasContext, {
      entry: scene.entry,
      user: this.show.data.user,
      orderIndex: scene.orderIndex,
      totalCount: scene.totalSongs,
      coverImg: (cover as unknown as SkinDrawableImage | null) ?? null,
      width: this.width,
      height: this.height,
      manifest: this.show.manifest,
      assets: this.show.assets,
      theme: this.show.theme,
    });
    this.backdropCache.set(scene.index, canvas);
    while (this.backdropCache.size > BACKDROP_CACHE_LIMIT) {
      const oldestKey = this.backdropCache.keys().next().value as number | undefined;
      if (oldestKey === undefined) break;
      const old = this.backdropCache.get(oldestKey);
      this.backdropCache.delete(oldestKey);
      if (old) {
        try {
          old.width = 0;
          old.height = 0;
        } catch { /* ignore */ }
      }
    }
    return canvas;
  }

  private drawSongScene(scene: SongSceneRef, localSec: number, ctx: RenderContext2D): void {
    const width = this.width;
    const height = this.height;
    const manifest = this.loadedSkin.manifest;
    const assets = this.loadedSkin.assets;
    const theme = this.show.theme;
    const settings = this.show.settings;
    const metrics = this.getMetrics(scene.entry.section);
    const d = Math.max(0, finiteOr(scene.durationSec, 0));
    const t = Number.isFinite(localSec) ? Math.max(0, Math.min(d, localSec)) : 0;

    const bgCanvas = this.getBackdropCanvas(scene);
    const chart = scene.chart;
    const clipWindow = scene.clipWindow;
    const renderer = this.renderer;
    const chartCanvas = this.chartCanvas;
    const mirrorMode = settings.mirrorMode ?? "none";
    const hasChart = Boolean(chart && clipWindow && renderer && chartCanvas);

    ctx.save();
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.filter = "none";

      // 1. 静态背景（皮肤背景 + 左侧分数卡 + 评论 + 脚注；已含曲绘模糊背景）
      ctx.drawImage(bgCanvas, 0, 0, width, height);

      let leds: readonly number[] = ZERO_LEDS;

      if (hasChart && chart && clipWindow && renderer && chartCanvas) {
        // 2. 谱面：独立 chartSize×chartSize OffscreenCanvas 渲染当前时刻
        const chartMs = clipWindow.startChartMs + t * 1000;
        let timeline = this.timelines.get(scene.index);
        if (!timeline) {
          timeline = new TimingTimeline(chart.bpm, chart.bpmEvents);
          this.timelines.set(scene.index, timeline);
        }
        const beats = timeline.beatFromMs(chartMs);
        this.configureRenderer(renderer, scene.entry);
        renderer.renderFrame(chart, beats, 4);

        // 3. 按 chartX/chartY/chartSize 贴图，并裁剪为内切圆（半径 0.495*chartSize）或矩形
        ctx.save();
        try {
          ctx.beginPath();
          if (metrics.clipCircle) {
            ctx.arc(
              metrics.chartX + metrics.chartSize / 2,
              metrics.chartY + metrics.chartSize / 2,
              metrics.chartSize * 0.495,
              0,
              Math.PI * 2,
            );
          } else {
            ctx.rect(metrics.chartX, metrics.chartY, metrics.chartSize, metrics.chartSize);
          }
          ctx.clip();
          ctx.drawImage(chartCanvas, metrics.chartX, metrics.chartY, metrics.chartSize, metrics.chartSize);
        } finally {
          ctx.restore();
        }

        leds = computeActiveButtonLeds(chart, chartMs, mirrorMode);
      }

      // 4. 机台 8 键 LED（无谱面时 leds 全 0，renderCabinetButtonLeds 内部直接返回）
      renderCabinetButtonLeds(ctx as unknown as SkinCanvasContext, metrics, this.loadedSkin, leds);

      // 5. 前景：舞台圆环/bezel/overlay + 进度条（有谱面才画舞台圆环）
      renderClipForeground(ctx as unknown as SkinCanvasContext, {
        manifest,
        assets,
        width,
        height,
        progress: clamp01(t / Math.max(1e-6, d)),
        section: scene.entry.section,
        theme,
        drawStageRing: Boolean(chart),
      });
    } finally {
      ctx.restore();
    }
  }
}

/**
 * 浏览器 / Worker 端皮肤资产加载器（fetch + createImageBitmap，无 HTMLImageElement / DOM 依赖）。
 *
 * 复用共享皮肤渲染器（src/skin-renderer.ts）的 manifest 归一化与内置 manifest 兜底，
 * 资产键名严格对齐 editor/src/skin-pack.ts（maigenCard / scorehub / badges / 数字 / 星级）。
 *
 * 路径约定：
 *   - rootUrl 是 /b50 资源根（例如 "http://127.0.0.1:8777/b50" 或同源 "/b50"）。
 *   - skin.json 位于 rootUrl + "/skins/<id>/skin.json"；资产相对路径按 skin.json 所在目录解析。
 *   - 同时兼容 skins/（png/jpg 清单）与 editor/public/skins/（webp 清单）两套内置资源结构，
 *     对清单里没有显式写扩展名/字段的推导资产按扩展名探测（命中即停，失败容忍）。
 */
import {
  BUILTIN_SKIN_IDS,
  getBuiltinSkinManifest,
  normalizeSkinManifest,
} from "../../../src/skin-renderer";
import type { SkinDrawableImage, SkinLoadedAssets, SkinManifest } from "../../../src/skin-types";
import type { ThemePresetId } from "../../../src/types";

export type FetchLike = (input: string, init?: { signal?: AbortSignal }) => Promise<Response>;
export type CreateBitmapLike = (source: Blob) => Promise<ImageBitmap>;

export interface ImageIoOptions {
  /** 自定义 fetch（worker.ts 传入的是带 origin 归一化的包装函数）；缺省用 globalThis.fetch */
  fetch?: FetchLike;
  /** 自定义 createImageBitmap（测试可注入）；缺省用 globalThis.createImageBitmap */
  createImageBitmap?: CreateBitmapLike;
  /** 单次图片/清单请求超时（ms），默认 12000 */
  timeoutMs?: number;
  /** 资产并发数，默认 6 */
  concurrency?: number;
}

export interface BuiltinSkinBundle {
  manifest: SkinManifest;
  assets: SkinLoadedAssets;
  loadedKeys: string[];
  failedKeys: string[];
  /** 从 skin.json 读取成功 = true；网络/解析失败回退内嵌 manifest = false */
  manifestFromRemote: boolean;
  totalImageTasks: number;
}

export const RATING_BAR_KEYS: readonly string[] = [
  "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11",
];
export const LEVEL_TOKENS: readonly string[] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "plus"];
/** 内置皮肤目录里实际存在的徽章文件（大写文件名即 badges 映射键） */
export const BADGE_CODES: readonly string[] = [
  "A", "AA", "AAA", "AP", "APP", "B", "BB", "BBB", "C", "D", "DX",
  "FC", "FCP", "FDX", "FDXP", "FS", "FSP", "S", "SP", "SS", "SSP", "SSS", "SSSP", "STD", "SYNC",
];

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_CONCURRENCY = 6;

/** 仅内置三套皮肤受支持；未知 id 回退到 fallback（主题预设），再回退 maigen-prism。 */
export function resolveBuiltinSkinId(rawId?: string | null, fallback?: string | null): ThemePresetId {
  const isBuiltin = (v: unknown): v is ThemePresetId =>
    typeof v === "string" && (BUILTIN_SKIN_IDS as readonly string[]).includes(v);
  if (isBuiltin(rawId)) return rawId;
  if (isBuiltin(fallback)) return fallback;
  return "maigen-prism";
}

/** 拼接 rootUrl 与相对路径；rootUrl 允许带/不带结尾斜杠。 */
export function joinResourceUrl(rootUrl: string, relPath: string): string {
  const root = rootUrl.replace(/\/+$/, "");
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return root + "/" + clean;
}

function normalizeRelPath(p: string): string {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/g, "")
    .replace(/^\/+/, "");
}

function trimSlash(p: string): string {
  return normalizeRelPath(p).replace(/\/+$/, "");
}

/**
 * 把清单路径展开成候选路径列表：
 * - 无扩展名（目录推导键，如 numbers/achievement/3）：按扩展名偏好顺序依次探测；
 * - 带扩展名：先原路径，再尝试同名的其它图片扩展名（webp/png/jpg 互备）。
 */
export function buildAssetCandidates(relPath: string | undefined | null, extOrder: readonly string[]): string[] {
  if (!relPath) return [];
  const clean = normalizeRelPath(relPath);
  if (!clean) return [];
  const orders = extOrder.length > 0 ? extOrder : ["webp", "png", "jpg", "jpeg"];
  const m = /^(.*)\.([A-Za-z0-9]+)$/.exec(clean);
  if (!m) {
    const out: string[] = [];
    for (const ext of orders) out.push(clean + "." + ext);
    return out;
  }
  const base = m[1];
  const origExt = m[2].toLowerCase();
  const out: string[] = [clean];
  for (const ext of [origExt, ...orders]) {
    const c = base + "." + ext;
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

/** 从 manifest 已声明的图片路径推断首选扩展名，减少 404 探测请求。 */
function inferExtOrder(manifest: SkinManifest): string[] {
  const refs: Array<string | undefined> = [
    manifest.background?.image,
    manifest.background?.contentFrameImage,
    manifest.background?.introBgImage,
    manifest.background?.overlayImage,
    manifest.chartStage?.bezelImage,
    manifest.slots?.scoreCard?.bgImage,
    manifest.slots?.commentBox?.bgImage,
    manifest.slots?.jacket?.frameImage,
    manifest.slots?.jacket?.imageDir,
  ];
  const mg = manifest.maigenCard;
  if (mg?.cardBgByDifficulty) refs.push(...Object.values(mg.cardBgByDifficulty));
  if (mg?.starImages) refs.push(...Object.values(mg.starImages));
  for (const r of refs) {
    if (!r) continue;
    const m = /\.([A-Za-z0-9]+)$/.exec(String(r));
    if (!m) continue;
    const e = m[1].toLowerCase();
    if (e === "webp") return ["webp", "png", "jpg", "jpeg"];
    if (e === "png") return ["png", "jpg", "jpeg", "webp"];
    if (e === "jpg" || e === "jpeg") return ["jpg", "jpeg", "png", "webp"];
  }
  return ["webp", "png", "jpg", "jpeg"];
}

function resolveFetch(io: ImageIoOptions): FetchLike {
  const custom = io.fetch;
  if (typeof custom === "function") return (input, init) => custom(input, init);
  return (input, init) => (globalThis as unknown as { fetch: FetchLike }).fetch(input, init);
}

function resolveCreateBitmap(io: ImageIoOptions): CreateBitmapLike {
  const custom = io.createImageBitmap;
  if (typeof custom === "function") return (blob) => custom(blob);
  const native = (globalThis as unknown as { createImageBitmap?: (source: Blob) => Promise<ImageBitmap> }).createImageBitmap;
  if (typeof native === "function") return (blob) => native.call(globalThis, blob);
  return () => Promise.reject(new Error("createImageBitmap unavailable"));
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

/** 并发顺序无关的任务池：按索引返回结果，单项异常会向上抛（调用方自行吞掉可容忍错误）。 */
export async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number,
  onItemDone?: () => void,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  if (tasks.length === 0) return results;
  const width = Math.max(1, Math.min(Math.floor(concurrency) || 1, tasks.length));
  let cursor = 0;
  const runner = async (): Promise<void> => {
    for (;;) {
      const idx = cursor;
      cursor += 1;
      if (idx >= tasks.length) return;
      results[idx] = await tasks[idx]();
      if (onItemDone) onItemDone();
    }
  };
  await Promise.all(Array.from({ length: width }, () => runner()));
  return results;
}

async function loadFirstBitmap(
  f: FetchLike,
  createBitmap: CreateBitmapLike,
  rootUrl: string,
  candidates: string[],
  timeoutMs: number,
): Promise<ImageBitmap | null> {
  for (const rel of candidates) {
    const url = joinResourceUrl(rootUrl, rel);
    const res = await fetchWithTimeout(f, url, timeoutMs);
    if (!res || !res.ok) continue;
    try {
      const blob = await res.blob();
      if (!blob || blob.size === 0) continue;
      const bmp = await createBitmap(blob);
      if (bmp && bmp.width > 0 && bmp.height > 0) return bmp;
      try { (bmp as unknown as { close?: () => void })?.close?.(); } catch { /* ignore */ }
    } catch {
      /* 解码失败：继续尝试下一个候选扩展名 */
    }
  }
  return null;
}

type MapField =
  | "cardBgByDifficulty"
  | "achievementDigits"
  | "levelDigits"
  | "dxStars"
  | "badges"
  | "ratingBars"
  | "ratingDigits";

interface AssetTask {
  key: string;
  candidates: string[];
  assign: (img: ImageBitmap) => void;
}

/**
 * 读取内置皮肤（/b50/skins/<id>/skin.json → normalizeSkinManifest 合并内嵌清单）并加载全部图片资产。
 * 任何单张图片/清单失败只记录到 failedKeys，不向上抛出；仅编程错误会传播。
 */
export async function loadBuiltinSkinAssets(
  skinId: ThemePresetId,
  rootUrl: string,
  io: ImageIoOptions = {},
): Promise<BuiltinSkinBundle> {
  const f = resolveFetch(io);
  const createBitmap = resolveCreateBitmap(io);
  const timeoutMs = Math.max(500, Math.round(io.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const concurrency = Math.max(1, Math.min(16, Math.round(io.concurrency ?? DEFAULT_CONCURRENCY)));

  const skinBase = joinResourceUrl(rootUrl, "skins/" + encodeURIComponent(skinId));
  let manifest = getBuiltinSkinManifest(skinId);
  let manifestFromRemote = false;
  try {
    const res = await fetchWithTimeout(f, skinBase + "/skin.json", Math.min(timeoutMs, 8000));
    if (res && res.ok) {
      const raw = (await res.json()) as Partial<SkinManifest>;
      manifest = normalizeSkinManifest(raw, skinId);
      manifestFromRemote = true;
    }
  } catch {
    manifest = getBuiltinSkinManifest(skinId);
    manifestFromRemote = false;
  }

  const extOrder = inferExtOrder(manifest);
  const assets: SkinLoadedAssets = {};
  const tasks: AssetTask[] = [];
  const maps: Partial<Record<MapField, Record<string, SkinDrawableImage>>> = {};

  const ensureMap = (field: MapField): Record<string, SkinDrawableImage> => {
    let m = maps[field];
    if (!m) {
      m = {};
      maps[field] = m;
      (assets as unknown as Record<string, unknown>)[field] = m;
    }
    return m;
  };

  const addScalar = (key: string, rel: string | undefined, assign: (img: SkinDrawableImage) => void): void => {
    if (!rel) return;
    const candidates = buildAssetCandidates(rel, extOrder);
    if (candidates.length === 0) return;
    tasks.push({ key, candidates, assign: (img) => assign(img) });
  };

  const addMap = (key: string, field: MapField, mapKey: string, rel: string | undefined): void => {
    if (!rel) return;
    const candidates = buildAssetCandidates(rel, extOrder);
    if (candidates.length === 0) return;
    const m = ensureMap(field);
    tasks.push({ key, candidates, assign: (img) => { m[mapKey] = img; } });
  };

  // ---- 1. 通用图片层 ----
  const bg = manifest.background ?? ({} as SkinManifest["background"]);
  addScalar("bgImage", bg.image, (img) => { assets.bgImage = img; });
  addScalar("contentFrameImage", bg.contentFrameImage, (img) => { assets.contentFrameImage = img; });
  addScalar("introBgImage", bg.introBgImage, (img) => { assets.introBgImage = img; });
  addScalar("overlayImage", bg.overlayImage, (img) => { assets.overlayImage = img; });
  addScalar("cardBgImage", manifest.slots?.scoreCard?.bgImage, (img) => { assets.cardBgImage = img; });
  addScalar("commentBgImage", manifest.slots?.commentBox?.bgImage, (img) => { assets.commentBgImage = img; });
  addScalar("jacketFrameImage", manifest.slots?.jacket?.frameImage, (img) => { assets.jacketFrameImage = img; });
  addScalar("stageBezelImage", manifest.chartStage?.bezelImage, (img) => { assets.stageBezelImage = img; });

  // ---- 2. maigen 布局：难度底板、成就数字 0..9、定数数字 diff/token、DX 星 ----
  const mg = manifest.maigenCard;
  if (mg) {
    for (const [k, rel] of Object.entries(mg.cardBgByDifficulty ?? {})) {
      addMap("cardBgByDifficulty:" + k, "cardBgByDifficulty", k, rel);
    }
    for (const [k, rel] of Object.entries(mg.starImages ?? {})) {
      addMap("dxStars:" + k, "dxStars", k, rel);
    }
    if (mg.achievementNumberDir) {
      const dir = trimSlash(mg.achievementNumberDir);
      for (let d = 0; d <= 9; d++) {
        addMap("achievementDigits:" + d, "achievementDigits", String(d), dir + "/" + d);
      }
    }
    if (mg.levelNumberDir) {
      const dir = trimSlash(mg.levelNumberDir);
      for (let diff = 0; diff <= 4; diff++) {
        for (const tok of LEVEL_TOKENS) {
          addMap("levelDigits:" + diff + "/" + tok, "levelDigits", diff + "/" + tok, dir + "/" + diff + "/" + tok);
        }
      }
    }
  }

  // ---- 3. scorehub 布局：名牌/头像/称号/段位/底栏/Logo/评级条/评级数字/DX 星 ----
  const sh = manifest.scorehub;
  if (sh || manifest.layoutPreset === "scorehub") {
    const s = sh ?? {};
    addScalar("plateImage", s.plateImage || "assets/plate", (img) => { assets.plateImage = img; });
    addScalar("avatarPlaceholderImage", s.avatarPlaceholderImage || "assets/avatar_placeholder", (img) => {
      assets.avatarPlaceholderImage = img;
    });
    addScalar("nameBgImage", s.nameBgImage || "assets/name_bg", (img) => { assets.nameBgImage = img; });
    addScalar("shougouImage", s.shougouImage || "assets/shougou", (img) => { assets.shougouImage = img; });
    addScalar("classRankImage", s.classRankImage || "assets/class_rank", (img) => { assets.classRankImage = img; });
    addScalar("designBarImage", s.designBarImage || "assets/design_bar", (img) => { assets.designBarImage = img; });
    addScalar("brandLogoImage", s.brandLogoImage || "assets/brand_logo", (img) => { assets.brandLogoImage = img; });

    // scorehub 的名牌卡底板（264x109）：skin.json 未显式声明时回退到内置目录 assets/cards/0..4
    // （与 maigen 的 1609x504 难度卡不同，但渲染器共用 cardBgByDifficulty 键）
    for (let k = 0; k <= 4; k++) {
      const explicit = s.cardBgByDifficulty?.[String(k)];
      addMap("cardBgByDifficulty:" + k, "cardBgByDifficulty", String(k), explicit || "assets/cards/" + k);
    }
    const ratingBarDir = trimSlash(s.ratingBarDir || "assets/rating_bars");
    for (const k of RATING_BAR_KEYS) {
      addMap("ratingBars:" + k, "ratingBars", k, ratingBarDir + "/" + k);
    }
    const ratingDigitDir = trimSlash(s.ratingDigitDir || "assets/rating_digits");
    for (let d = 0; d <= 9; d++) {
      addMap("ratingDigits:" + d, "ratingDigits", String(d), ratingDigitDir + "/" + d);
    }
    const dxStarDirRaw = s.dxStarDir || (manifest.layoutPreset === "scorehub" ? "assets/dx_stars" : undefined);
    if (dxStarDirRaw) {
      const dir = trimSlash(dxStarDirRaw);
      for (let k = 1; k <= 5; k++) {
        addMap("dxStars:" + k, "dxStars", String(k), dir + "/" + k);
      }
    }
  }

  // ---- 4. 徽章：从 rankBadge/statusBadges 的 imageDir 读取已知 25 个文件名 ----
  const badgeDirs: string[] = [];
  const pushDir = (d: string | undefined): void => {
    if (!d) return;
    const clean = trimSlash(d);
    if (clean && !badgeDirs.includes(clean)) badgeDirs.push(clean);
  };
  pushDir(manifest.slots?.statusBadges?.imageDir);
  pushDir(manifest.slots?.rankBadge?.imageDir);
  pushDir("assets/badges");
  for (const code of BADGE_CODES) {
    const candidates: string[] = [];
    for (const dir of badgeDirs) {
      for (const c of buildAssetCandidates(dir + "/" + code, extOrder)) {
        if (!candidates.includes(c)) candidates.push(c);
      }
    }
    if (candidates.length === 0) continue;
    const m = ensureMap("badges");
    tasks.push({ key: "badges:" + code, candidates, assign: (img) => { m[code] = img; } });
  }

  // 确保映射字段总是存在（即便全部加载失败），渲染器会按 isDrawableReady 逐项降级
  if (mg?.cardBgByDifficulty) ensureMap("cardBgByDifficulty");
  if (mg?.starImages) ensureMap("dxStars");
  if (mg?.achievementNumberDir) ensureMap("achievementDigits");
  if (mg?.levelNumberDir) ensureMap("levelDigits");
  if (badgeDirs.length > 0) ensureMap("badges");

  const loadedFlags = new Array<boolean>(tasks.length).fill(false);
  await runWithConcurrency(
    tasks.map((task, idx) => async () => {
      try {
        const img = await loadFirstBitmap(f, createBitmap, skinBase, task.candidates, timeoutMs);
        if (img) {
          task.assign(img);
          loadedFlags[idx] = true;
        }
      } catch {
        /* 可容忍失败 */
      }
    }),
    concurrency,
  );

  const loadedKeys: string[] = [];
  const failedKeys: string[] = [];
  for (let i = 0; i < tasks.length; i++) {
    if (loadedFlags[i]) loadedKeys.push(tasks[i].key);
    else failedKeys.push(tasks[i].key);
  }

  return {
    manifest,
    assets,
    loadedKeys,
    failedKeys,
    manifestFromRemote,
    totalImageTasks: tasks.length,
  };
}

/**
 * 拉取曲绘（ImageBitmap）：rootUrl + /cover/<lxnsMusicId>.png?src=<encoded lxns jacket url>，并发 6，失败为 null。
 * 返回的 Map 包含所有请求的 id（失败项值为 null）。
 */
export async function loadCoverBitmaps(
  rootUrl: string,
  lxnsMusicIds: readonly number[],
  io: ImageIoOptions = {},
): Promise<Map<number, ImageBitmap | null>> {
  const f = resolveFetch(io);
  const createBitmap = resolveCreateBitmap(io);
  const timeoutMs = Math.max(500, Math.round(io.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const concurrency = Math.max(1, Math.min(16, Math.round(io.concurrency ?? DEFAULT_CONCURRENCY)));
  const uniqueIds: number[] = [];
  for (const id of lxnsMusicIds) {
    if (typeof id === "number" && Number.isFinite(id) && id > 0 && !uniqueIds.includes(id)) uniqueIds.push(id);
  }
  const out = new Map<number, ImageBitmap | null>();
  for (const id of uniqueIds) out.set(id, null);
  if (uniqueIds.length === 0) return out;

  await runWithConcurrency(
    uniqueIds.map((id) => async () => {
      const src = "https://assets2.lxns.net/maimai/jacket/" + id + ".png";
      const url = joinResourceUrl(rootUrl, "cover/" + encodeURIComponent(String(id)) + ".png?src=" + encodeURIComponent(src));
      const res = await fetchWithTimeout(f, url, timeoutMs);
      if (!res || !res.ok) return;
      try {
        const blob = await res.blob();
        if (!blob || blob.size === 0) return;
        const bmp = await createBitmap(blob);
        if (bmp && bmp.width > 0 && bmp.height > 0) out.set(id, bmp);
        else try { (bmp as unknown as { close?: () => void })?.close?.(); } catch { /* ignore */ }
      } catch {
        /* 缺曲绘可容忍 */
      }
    }),
    concurrency,
  );
  return out;
}

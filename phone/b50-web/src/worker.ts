/**
 * B50 视频编码 Worker（classic Worker，/b50/b50-worker.js）
 *
 * 由页面 new Worker('/b50/b50-worker.js') 启动，postMessage({type:'init', jobId, name, b50, profile, origin})。
 * 整个流程：DOM shim → prepareShow（render-core）→ 向页面要打点音/音乐/Slide BGM 的 PCM →
 * 逐场景混音 + 采样级交叉淡化 → AudioEncoder（AAC 优先，退 Opus，均不可用则无声）→
 * ShowRenderer 逐帧渲染 + VideoEncoder（H.264，配置/背压沿用 encoder-worker.js）→
 * vendor_mp4_muxer 封装 → postMessage({type:'blob', buffer}, [buffer])。
 *
 * 消息协议严格按 phone/b50-web/CONTRACT.md 第 4 节；不直接操作页面 DOM，
 * 所有解码/下载都在页面线程完成，Worker 只处理 PCM、画布与编码。
 */
import { Muxer, ArrayBufferTarget } from "../vendor_mp4_muxer.mjs";
import { prepareShow, ShowRenderer, activeScenesAt } from "./render-core";
import {
  SAMPLE_RATE,
  SOUND_KEYS,
  prepareSoundBank,
  buildSongPcm,
  buildSlidePcm,
  computeSceneLayout,
  StreamingSceneMixer,
} from "./audio-mix";
import type { PreparedSoundBank } from "./audio-mix";

/* ================================================================== *
 * 1. Worker DOM shim —— 必须在任何 render-core / 谱面引擎调用之前安装
 * ================================================================== */
const G: any = globalThis as any;
const _setTimeout: typeof setTimeout = (G.setTimeout as any).bind(G);
const _clearTimeout: typeof clearTimeout = (G.clearTimeout as any).bind(G);
const sleep = (ms: number) => new Promise<void>((r) => _setTimeout(r, ms));
const nowMs = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());

/**
 * 谱面引擎 sensor.webp 用的 Image 垫片：本身是一块 OffscreenCanvas（可直接被
 * ctx.drawImage 接受），src setter 走 fetch → createImageBitmap → 画到自身并同步
 * width/height/naturalWidth/naturalHeight/complete，然后回调 onload；失败回调 onerror。
 * vendor 的 MainRenderer 只在 complete &&（sensorImageLoaded || naturalWidth>0）时才画图。
 */
class WorkerImage extends OffscreenCanvas {
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  crossOrigin: string | null = null;
  decoding = "async";
  onload: ((this: WorkerImage, ev?: any) => any) | null = null;
  onerror: ((this: WorkerImage, ev?: any) => any) | null = null;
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
      _setTimeout(() => {
        if (seq === this.__seq) this.__fail(new Error("WorkerImage: 非字符串 src"));
      }, 0);
      return;
    }
    fetch(value)
      .then((resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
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
        this.__emit("load");
      })
      .catch((err) => {
        if (seq !== this.__seq) return;
        this.__fail(err);
      });
  }

  private __fail(err?: any) {
    this.complete = true;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this.__emit("error", err);
  }

  private __emit(type: "load" | "error", extra?: any) {
    const cb: any = type === "load" ? this.onload : this.onerror;
    try {
      if (typeof cb === "function") {
        cb.call(this, Object.assign({ type, target: this }, extra ? { error: extra } : {}));
      } else if (typeof (this as any).dispatchEvent === "function" && typeof Event === "function") {
        (this as any).dispatchEvent(new Event(type));
      }
    } catch {
      /* 回调异常不能反向打断加载流程 */
    }
  }
}

function installWorkerDomShim(): void {
  const doc = {
    visibilityState: "hidden",
    createElement(tag: string) {
      if (String(tag).toLowerCase() === "canvas") return new OffscreenCanvas(1, 1);
      throw new Error(`Unsupported document.createElement(${tag}) in B50 worker shim`);
    },
    getElementById() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector() {
      return null;
    },
    body: { appendChild() {} },
  };
  const raf = (cb: (t: number) => void) => _setTimeout(() => cb(nowMs()), 16);
  if (typeof G.requestAnimationFrame !== "function") G.requestAnimationFrame = raf;
  if (typeof G.cancelAnimationFrame !== "function") G.cancelAnimationFrame = (id: any) => _clearTimeout(id);

  const win: any = {
    devicePixelRatio: 1,
    setTimeout: _setTimeout,
    clearTimeout: _clearTimeout,
    requestAnimationFrame: G.requestAnimationFrame,
    cancelAnimationFrame: G.cancelAnimationFrame,
    Image: WorkerImage,
    document: doc,
  };
  win.window = win;
  win.self = G;
  G.window = win;
  G.document = doc;
  G.Image = WorkerImage;
}
installWorkerDomShim();

/* ================================================================== *
 * 2. 与页面的消息通道
 * ================================================================== */
const WORKER_SELF: any = G;
const AUDIO_BLOCK_FRAMES = 2048;
const DEFAULT_AUDIO_TIMEOUT_MS = 60_000;
const MAX_VIDEO_QUEUE = 8;
const MAX_AUDIO_QUEUE = 16;

function errorText(e: any): string {
  return String((e && (e.stack || e.message)) || e);
}

function log(message: string): void {
  try {
    WORKER_SELF.postMessage({ type: "log", message });
  } catch {
    /* ignore */
  }
}

let jobStarted = false;
let jobFinished = false;
let fatalPosted = false;
let jobT0 = nowMs();
let statePhase = "idle";
let stateFrames = 0;
let stateTotalFrames = 0;
let lastStatePostedAt = 0;

function emitState(phase: string, patch: { frames?: number; totalFrames?: number; bytes?: number; error?: string } = {}): void {
  statePhase = phase;
  if (typeof patch.frames === "number") stateFrames = patch.frames;
  if (typeof patch.totalFrames === "number") stateTotalFrames = patch.totalFrames;
  lastStatePostedAt = nowMs();
  const msg: any = {
    type: "state",
    phase,
    frames: stateFrames,
    totalFrames: stateTotalFrames,
    elapsedMs: Math.round(nowMs() - jobT0),
  };
  if (typeof patch.bytes === "number") msg.bytes = patch.bytes;
  if (typeof patch.error === "string") msg.error = patch.error;
  try {
    WORKER_SELF.postMessage(msg);
  } catch {
    /* ignore */
  }
}

function postFatal(err: any): void {
  if (fatalPosted || jobFinished) return;
  fatalPosted = true;
  const message = errorText(err);
  log("[fatal] " + message);
  try {
    WORKER_SELF.postMessage({ type: "error", error: message, fatal: true });
  } catch {
    /* ignore */
  }
  try {
    WORKER_SELF.postMessage({
      type: "state",
      phase: "error",
      frames: stateFrames,
      totalFrames: stateTotalFrames,
      elapsedMs: Math.round(nowMs() - jobT0),
      error: message,
    });
  } catch {
    /* ignore */
  }
}

// 心跳：等待页面解码 PCM 或单帧渲染较慢时，也至少每 ~1.5s 重报当前 state（页面据此刷新 /b50/report 租约）
_setIntervalSafe(() => {
  if (!jobStarted || jobFinished || fatalPosted || statePhase === "idle") return;
  if (nowMs() - lastStatePostedAt < 1500) return;
  emitState(statePhase, {});
}, 500);

function _setIntervalSafe(fn: () => void, ms: number): void {
  if (typeof G.setInterval === "function") G.setInterval(fn, ms);
}

if (typeof WORKER_SELF.addEventListener === "function") {
  WORKER_SELF.addEventListener("error", (ev: any) => {
    postFatal((ev && (ev.error || ev.message)) || "Worker error");
  });
  WORKER_SELF.addEventListener("unhandledrejection", (ev: any) => {
    postFatal((ev && ev.reason) || "Worker unhandledrejection");
  });
  WORKER_SELF.addEventListener("message", onMessage);
}

/* ---------------- 音频请求（reqId Promise） ---------------- */
const pendingAudio = new Map<number, (msg: any) => void>();
let nextReqId = 1;

function requestAudioMessage(payload: Record<string, unknown>, timeoutMs: number, label: string): Promise<any> {
  return new Promise((resolve) => {
    const reqId = nextReqId++;
    let settled = false;
    const timer = _setTimeout(() => {
      if (settled) return;
      settled = true;
      pendingAudio.delete(reqId);
      log(`[audio] 等待 ${label} 超时（${timeoutMs}ms），降级处理`);
      resolve({ type: "audio", reqId, ok: false, error: "timeout" });
    }, timeoutMs);
    pendingAudio.set(reqId, (msg: any) => {
      if (settled) return;
      settled = true;
      _clearTimeout(timer);
      resolve(msg);
    });
    try {
      WORKER_SELF.postMessage(Object.assign({ type: "need-audio", reqId }, payload));
    } catch (e) {
      if (!settled) {
        settled = true;
        _clearTimeout(timer);
        pendingAudio.delete(reqId);
        resolve({ type: "audio", reqId, ok: false, error: errorText(e) });
      }
    }
  });
}

function asFloat32(v: any): Float32Array | null {
  if (!v) return null;
  if (v instanceof Float32Array) return v;
  if (ArrayBuffer.isView(v)) return new Float32Array(v.buffer, v.byteOffset, Math.floor(v.byteLength / 4));
  if (v instanceof ArrayBuffer) return new Float32Array(v);
  return null;
}

function onMessage(ev: any): void {
  const m = ev && ev.data;
  if (!m || typeof m !== "object") return;
  if (m.type === "audio") {
    const cb = pendingAudio.get(m.reqId);
    if (cb) cb(m);
    return;
  }
  if (m.type === "init") {
    if (jobStarted) {
      log("[init] 忽略重复的 init 消息");
      return;
    }
    jobStarted = true;
    runJob(m).catch((err) => postFatal(err));
  }
}

/* ================================================================== *
 * 3. 工具函数
 * ================================================================== */
function finiteOr(v: any, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * manifest.slideAudio 里的相对路径 → 同源绝对路径（保留为 pathname）。
 * 例：skinId=scorehub-card, rel="../maigen-circle/assets/audio/opening.m4a"
 *  → /b50/skins/maigen-circle/assets/audio/opening.m4a
 */
function normalizeSlideAudioUrl(origin: string, skinId: string, rel: string): string {
  const raw = String(rel || "").trim();
  if (!raw) return "";
  try {
    if (/^https?:\/\//i.test(raw)) return raw;
    const originStr = origin || (WORKER_SELF.location && WORKER_SELF.location.origin) || "";
    const base = (originStr || "http://localhost") + "/b50/skins/" + encodeURIComponent(String(skinId || "")) + "/";
    const u = new URL(raw, base);
    if (!originStr) return u.pathname + u.search + u.hash;
    try {
      if (u.origin === new URL(originStr).origin) return u.pathname + u.search + u.hash;
    } catch {
      /* ignore */
    }
    return u.href;
  } catch {
    return raw;
  }
}

function resolveOriginUrl(origin: string, input: any): any {
  if (typeof input !== "string" || !origin) return input;
  if (input.startsWith("/") && !input.startsWith("//")) return origin + input;
  return input;
}

/* ================================================================== *
 * 4. 编码器选型
 * ================================================================== */
interface AudioPick {
  enc: any;
  codec: string;
  muxer: "aac" | "opus";
  config: any;
}

async function openAudioEncoder(
  bitrate: number,
  force: string,
  onChunk: (chunk: any, meta: any) => void,
  onError: (e: any) => void,
): Promise<AudioPick | null> {
  const AE = G.AudioEncoder;
  if (typeof AE !== "function") {
    log("[audio] 本机无 AudioEncoder，成片将无声");
    return null;
  }
  const all: { codec: string; muxer: "aac" | "opus" }[] = [
    { codec: "mp4a.40.2", muxer: "aac" },
    { codec: "opus", muxer: "opus" },
  ];
  const cands = force === "none" ? [] : force === "opus" ? [all[1]] : force === "aac" ? [all[0]] : all;
  if (!cands.length) {
    log("[audio] init.forceAudioCodec='none'，跳过音轨（测试用开关）");
    return null;
  }
  for (const cand of cands) {
    let enc: any = null;
    try {
      const base = { codec: cand.codec, sampleRate: SAMPLE_RATE, numberOfChannels: 2, bitrate };
      const sup = await AE.isConfigSupported(base);
      if (!sup || !sup.supported) {
        log(`[audio] AudioEncoder 不支持 ${cand.codec}，尝试下一个`);
        continue;
      }
      const config = Object.assign({}, base, sup.config || {});
      enc = new AE({ output: onChunk, error: onError });
      enc.configure(config);
      log(`[audio] AudioEncoder 选型 ${cand.codec} → muxer '${cand.muxer}'（${SR_LABEL(SAMPLE_RATE)} 双声道 ${bitrate}bps）`);
      return { enc, codec: cand.codec, muxer: cand.muxer, config };
    } catch (e) {
      log(`[audio] ${cand.codec} 探测/配置失败：${errorText(e)}`);
      try {
        if (enc) enc.close();
      } catch {
        /* ignore */
      }
    }
  }
  log("[audio] 本机 AudioEncoder 既不支持 AAC 也不支持 Opus，成片将无声");
  return null;
}

function SR_LABEL(sr: number): string {
  return sr % 1000 === 0 ? `${sr / 1000}k` : `${sr}Hz`;
}

async function pickVideoConfig(width: number, height: number, fps: number, bitrate: number): Promise<any> {
  const VE = G.VideoEncoder;
  const primary = {
    codec: "avc1.640028", // H.264 High 4.0
    width,
    height,
    bitrate,
    framerate: fps,
    hardwareAcceleration: "prefer-hardware",
    // Android 硬件编码器（MediaCodec）在 quality 模式下会无视 bitrate，realtime 打开实时码率控制贴合目标码率
    latencyMode: "realtime",
  };
  const tries = [
    { cfg: primary, note: "" },
    { cfg: Object.assign({}, primary, { codec: "avc1.4D401F", hardwareAcceleration: "no-preference" }), note: "主配置不支持，降级 avc1.4D401F" },
    { cfg: Object.assign({}, primary, { codec: "avc1.42E01E", hardwareAcceleration: "no-preference" }), note: "再降级 avc1.42E01E" },
  ];
  for (const t of tries) {
    try {
      const sup = await VE.isConfigSupported(t.cfg);
      if (sup && sup.supported) {
        if (t.note) log("[video] " + t.note);
        return Object.assign({}, t.cfg, sup.config || {});
      }
    } catch (e) {
      log(`[video] 探测 ${t.cfg.codec} 异常：${errorText(e)}`);
    }
    if (t.note) log("[video] " + t.note);
  }
  throw new Error("本机不支持任何可用的 H.264 编码配置（avc1.640028 / avc1.4D401F / avc1.42E01E）");
}

/**
 * AAC 编码器预置延迟自检（仅 AAC 路径，启动时做一次，几十毫秒）：
 * 用同一 AAC 配置编码一段“0.5s 静音 + 中点 10ms 确定性噪声脉冲串”，再用 AudioDecoder 解回来，
 * 对解码 PCM 与原始脉冲做互相关，峰值位置与标称位置的差即 delta（采样帧）。桌面 Chrome 实测 delta=0（已对齐）；
 * 部分 Android WebView 版本 AAC 输出会整体后移 2048 采样（mp4-muxer 不写 edit list 跳不过去），
 * 此时把混音输出整体提前 delta 帧即可对齐画面。AudioDecoder 不可用/失败一律按 0。
 */
async function calibrateAacPriming(bitrate: number): Promise<number> {
  const AE = G.AudioEncoder;
  const AD = G.AudioDecoder;
  if (typeof AE !== "function" || typeof AD !== "function") return 0;
  let enc: any = null;
  let dec: any = null;
  try {
    const total = Math.round(SAMPLE_RATE * 0.5);
    const expected = Math.round(SAMPLE_RATE * 0.25);
    const burst = 480;
    const ref = new Float32Array(burst);
    let seed = 0x1234567;
    for (let i = 0; i < burst; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      ref[i] = ((seed >>> 8) / 16777216 - 0.5) * 0.8;
    }
    const L = new Float32Array(total);
    const R = new Float32Array(total);
    L.set(ref, expected);
    R.set(ref, expected);
    const chunks: any[] = [];
    let desc: any = null;
    let encErr: any = null;
    enc = new AE({
      output: (chunk: any, meta: any) => {
        chunks.push(chunk);
        if (!desc && meta && meta.decoderConfig && meta.decoderConfig.description) desc = meta.decoderConfig.description;
      },
      error: (e: any) => {
        encErr = encErr || e;
      },
    });
    enc.configure({ codec: "mp4a.40.2", sampleRate: SAMPLE_RATE, numberOfChannels: 2, bitrate });
    for (let off = 0; off < total; off += AUDIO_BLOCK_FRAMES) {
      const n = Math.min(AUDIO_BLOCK_FRAMES, total - off);
      const planar = new Float32Array(n * 2);
      planar.set(L.subarray(off, off + n), 0);
      planar.set(R.subarray(off, off + n), n);
      const ad = new G.AudioData({
        format: "f32-planar",
        sampleRate: SAMPLE_RATE,
        numberOfFrames: n,
        numberOfChannels: 2,
        timestamp: Math.round((off / SAMPLE_RATE) * 1e6),
        data: planar,
      });
      enc.encode(ad);
      ad.close();
    }
    await enc.flush();
    enc.close();
    enc = null;
    if (encErr) throw encErr;
    if (!chunks.length) return 0;

    let decErr: any = null;
    const planes: Float32Array[] = [];
    dec = new AD({
      output: (adata: any) => {
        try {
          const f = adata.numberOfFrames;
          const tmp = new Float32Array(f);
          adata.copyTo(tmp, { planeIndex: 0, format: "f32-planar" });
          planes.push(tmp);
        } catch (e) {
          decErr = decErr || e;
        } finally {
          try { adata.close(); } catch { /* ignore */ }
        }
      },
      error: (e: any) => {
        decErr = decErr || e;
      },
    });
    const dconf: any = { codec: "mp4a.40.2", sampleRate: SAMPLE_RATE, numberOfChannels: 2 };
    if (desc) dconf.description = desc;
    dec.configure(dconf);
    for (const c of chunks) dec.decode(c);
    await dec.flush();
    dec.close();
    dec = null;
    if (decErr) throw decErr;

    let decLen = 0;
    for (const plane of planes) decLen += plane.length;
    if (decLen <= expected + burst) return 0;
    const decoded = new Float32Array(decLen);
    let offset = 0;
    for (const plane of planes) {
      decoded.set(plane, offset);
      offset += plane.length;
    }
    // 互相关找噪声脉冲串的实际位置（对 AAC 有损重建与滤波振铃稳健；乱序噪声自相关尖锐无周期歧义）
    let bestLag = 0;
    let bestScore = -Infinity;
    const maxLag = 4800;
    for (let lag = -maxLag; lag <= maxLag; lag++) {
      const baseIdx = expected + lag;
      if (baseIdx < 0 || baseIdx + burst > decLen) continue;
      let sum = 0;
      for (let i = 0; i < burst; i++) sum += decoded[baseIdx + i] * ref[i];
      if (sum > bestScore) {
        bestScore = sum;
        bestLag = lag;
      }
    }
    log(`[audio] AAC 预置延迟自检：解码 ${decLen} 帧，互相关峰值 lag=${bestLag} 采样（score=${bestScore.toFixed(2)}）`);
    if (bestLag > 0 && bestLag <= maxLag) return bestLag;
    return 0;
  } catch (e) {
    log(`[audio] AAC 预置延迟自检失败（按 0 处理）：${errorText(e)}`);
    return 0;
  } finally {
    try { if (enc) enc.close(); } catch { /* ignore */ }
    try { if (dec) dec.close(); } catch { /* ignore */ }
  }
}

/* ================================================================== *
 * 5. 主流程
 * ================================================================== */
async function runJob(init: any): Promise<void> {
  jobT0 = nowMs();
  const jobId = String(init.jobId ?? "");
  const name = String(init.name || (jobId ? `${jobId}.mp4` : "b50.mp4"));
  const b50 = init.b50 || {};
  const profile = init.profile || {};
  const width = Math.max(2, Math.round(finiteOr(profile.width, 960)));
  const height = Math.max(2, Math.round(finiteOr(profile.height, 540)));
  const fps = Math.max(1, finiteOr(profile.fps, 30));
  const bitrate = Math.max(50_000, Math.round(finiteOr(profile.bitrate, 1_500_000)));
  const audioBitrate = Math.max(16_000, Math.round(finiteOr(profile.audioBitrate, 128_000)));
  const origin = String(init.origin || "").replace(/\/+$/, "") ||
    (WORKER_SELF.location && WORKER_SELF.location.origin) || "";
  const audioTimeoutMs = Math.max(50, finiteOr(init.audioTimeoutMs, DEFAULT_AUDIO_TIMEOUT_MS));
  const forceAudioCodec = typeof init.forceAudioCodec === "string" ? init.forceAudioCodec : "";
  const primingOverride = typeof init.aacPrimingFrames === "number" && Number.isFinite(init.aacPrimingFrames)
    ? Math.max(0, Math.round(init.aacPrimingFrames))
    : null;

  emitState("preparing", { frames: 0, totalFrames: 0 });
  log(`[init] job=${jobId} 输出 ${width}x${height}@${fps}fps 视频 ${bitrate}bps / 音频 ${audioBitrate}bps origin=${origin || "(空)"}`);

  if (typeof OffscreenCanvas !== "function") throw new Error("本机不支持 OffscreenCanvas");
  if (typeof G.VideoEncoder !== "function") {
    throw new Error("VideoEncoder 不可用：页面必须处于安全上下文（https 或 127.0.0.1）");
  }

  /* ---------- 5.1 prepareShow ---------- */
  const tPrepare = nowMs();
  // deps：render-core 用 origin / rootUrl 拼 /b50 资源（skin-browser.ts 的 loadBuiltinSkinAssets /
  // loadCoverBitmaps 接收 rootUrl + { fetch, createImageBitmap }）；这里把别名字段一次给全，兼容实现差异
  const deps: any = {
    origin,
    rootUrl: origin + "/b50",
    baseUrl: origin + "/b50",
    resourceRoot: origin + "/b50",
    fetch: (input: any, initOpt?: any) => fetch(resolveOriginUrl(origin, input), initOpt),
    createImageBitmap: (source: any) => createImageBitmap(source),
  };
  let show: any;
  try {
    show = await prepareShow(b50, profile, deps);
  } catch (e) {
    throw new Error("prepareShow 失败：" + errorText(e));
  }
  if (!show || !Array.isArray(show.scenes) || show.scenes.length === 0) {
    throw new Error("prepareShow 返回的 show.scenes 为空，无法渲染");
  }
  const scenes: any[] = show.scenes;
  const sceneCount = scenes.length;
  const transitionSec = Math.max(0, finiteOr(show.transitionSec, 0));
  let totalDurationSec = finiteOr(show.totalDurationSec, 0);
  if (!(totalDurationSec > 0)) {
    let sum = 0;
    for (const s of scenes) sum += Math.max(0, finiteOr(s.durationSec, 0));
    totalDurationSec = Math.max(0, sum - transitionSec * (sceneCount - 1));
  }
  const totalFrames = Math.max(1, Math.round(finiteOr(show.totalFrames, Math.round(totalDurationSec * fps))));
  const settings = show.settings || b50.settings || {};
  const musicVolume = finiteOr(settings.musicVolume, 0.78);
  const sfxVolume = finiteOr(settings.sfxVolume, 0.42);
  const fadeSec = Math.max(0, finiteOr(settings.audioFadeSec, 0.8));
  const soundOffsetMs = finiteOr(settings.soundOffsetMs, 0);

  log(`[init] prepareShow 完成，用时 ${(nowMs() - tPrepare).toFixed(0)}ms；场景 ${sceneCount} 个，时长 ${totalDurationSec.toFixed(3)}s，过渡 ${transitionSec}s，视频 ${totalFrames} 帧`);
  for (let i = 0; i < sceneCount; i++) {
    const s: any = scenes[i];
    if (s.kind === "song") {
      const e: any = s.entry || {};
      const cw: any = s.clipWindow || {};
      log(`[scene ${i}] song start=${finiteOr(s.startSec, 0).toFixed(3)}s dur=${finiteOr(s.durationSec, 0).toFixed(3)}s lxnsMusicId=${e.lxnsMusicId ?? "?"}「${e.title ?? ""}」 notes=${s.chart && Array.isArray(s.chart.notes) ? s.chart.notes.length : 0} startChartMs=${finiteOr(cw.startChartMs, 0).toFixed(0)} endChartMs=${finiteOr(cw.endChartMs, 0).toFixed(0)} musicStartSec=${finiteOr(cw.musicStartSec, 0).toFixed(3)}`);
    } else {
      log(`[scene ${i}] slide start=${finiteOr(s.startSec, 0).toFixed(3)}s dur=${finiteOr(s.durationSec, 0).toFixed(3)}s bgm=${s.bgm} title=${(s.slide && (s.slide.title || s.slide.id)) || ""}`);
    }
  }
  log(`[init] 混音参数 musicVolume=${musicVolume} sfxVolume=${sfxVolume} audioFadeSec=${fadeSec} soundOffsetMs=${soundOffsetMs}；skin=${show.skinId}`);

  /* ---------- 5.2 选择音频编码器 + 取打点音包 ---------- */
  const audioChunks: { chunk: any; meta?: any }[] = [];
  let audioErr: any = null;
  let audioPick: AudioPick | null = await openAudioEncoder(
    audioBitrate,
    forceAudioCodec,
    (chunk: any, meta: any) => {
      audioChunks.push(meta ? { chunk, meta } : { chunk });
    },
    (e: any) => {
      audioErr = audioErr || e;
    },
  );
  let aenc: any = audioPick ? audioPick.enc : null;
  let bank: PreparedSoundBank | null = null;
  if (aenc) {
    const reply = await requestAudioMessage({ kind: "sfx" }, audioTimeoutMs, "sfx");
    if (reply && reply.ok && reply.buffers && typeof reply.buffers === "object") {
      bank = prepareSoundBank(reply.buffers);
      const got = SOUND_KEYS.filter((k) => !!bank!.buffers[k]);
      const missing = SOUND_KEYS.filter((k) => !bank!.buffers[k]);
      log(`[audio] 打点音包就绪 ${got.length}/${SOUND_KEYS.length}（${got.join(",") || "空"}）` + (missing.length ? `；缺少 ${missing.join(",")}` : ""));
    } else {
      log(`[audio] 打点音包不可用（${(reply && reply.error) || "unknown"}），打点音将静音，音乐照常`);
    }
  }

  /* ---------- 5.3 音频阶段：逐场景混音 + 流式交叉淡化 + AudioEncoder ---------- */
  interface AudioTrackResult {
    muxerCodec: "aac" | "opus";
    chunks: { chunk: any; meta?: any }[];
    codec: string;
  }
  let audioResult: AudioTrackResult | null = null;
  let audioEncodeMs = 0;

  if (aenc && audioPick) {
    const tAudio = nowMs();
    try {
      emitState("audio", { frames: 0, totalFrames: sceneCount });
      const layout = computeSceneLayout(
        scenes.map((s: any) => ({ startSec: finiteOr(s.startSec, 0), durationSec: Math.max(0, finiteOr(s.durationSec, 0)) })),
        transitionSec,
        totalDurationSec,
      );
      log(`[audio] 时间线：输出 ${layout.totalSamples} 采样帧（${(layout.totalSamples / SAMPLE_RATE).toFixed(3)}s），过渡 ${layout.transitionFrames} 采样帧`);

      // AAC 预置延迟（见 calibrateAacPriming）；Opus 的 pre-skip 写在 dOps/OpusHead 里由解码器处理，无需补偿
      let primingFrames = 0;
      if (audioPick.muxer === "aac") {
        primingFrames = primingOverride !== null ? primingOverride : await calibrateAacPriming(audioBitrate);
        if (primingFrames > 0) {
          log(`[audio] AAC 预置延迟 ${primingFrames} 采样（${((primingFrames / SAMPLE_RATE) * 1000).toFixed(2)}ms）：混音输出整体提前相同帧数以对齐画面`);
        }
      }
      const mixer = new StreamingSceneMixer(layout, { blockFrames: AUDIO_BLOCK_FRAMES, contentOffsetFrames: primingFrames });
      const interleaved = new Float32Array(AUDIO_BLOCK_FRAMES * 2);
      const planar = new Float32Array(AUDIO_BLOCK_FRAMES * 2);
      let inputFramesFed = 0;
      const enc = aenc;

      const encodeBlock = async (n: number): Promise<void> => {
        if (audioErr) throw audioErr;
        for (let i = 0; i < n; i++) {
          planar[i] = interleaved[i * 2];
          planar[n + i] = interleaved[i * 2 + 1];
        }
        const ad = new G.AudioData({
          format: "f32-planar",
          sampleRate: SAMPLE_RATE,
          numberOfFrames: n,
          numberOfChannels: 2,
          timestamp: Math.round((inputFramesFed / SAMPLE_RATE) * 1e6),
          data: planar.subarray(0, n * 2),
        });
        try {
          enc.encode(ad);
        } finally {
          try { ad.close(); } catch { /* ignore */ }
        }
        inputFramesFed += n;
        // 背压：不要 flush（Chrome AAC 每次 flush 后重新 priming，会在音频里造出周期性静音塌陷）
        while (enc.encodeQueueSize > MAX_AUDIO_QUEUE) {
          await sleep(2);
          if (audioErr) throw audioErr;
        }
      };
      const drain = async (): Promise<void> => {
        let n = 0;
        while ((n = mixer.pullBlock(interleaved)) > 0) await encodeBlock(n);
      };

      for (let i = 0; i < sceneCount; i++) {
        if (audioErr) throw audioErr;
        const scene: any = scenes[i];
        const tScene = nowMs();
        const pcm = await prepareScenePcm(scene, i, show, origin, audioTimeoutMs, settings, bank, { musicVolume, sfxVolume, fadeSec, soundOffsetMs });
        mixer.pushScene(i, pcm);
        await drain();
        log(`[audio] 场景 ${i + 1}/${sceneCount}（${scene.kind}）PCM ${(pcm.length / 2 / SAMPLE_RATE).toFixed(3)}s，混音+${scene.kind === "song" ? "取音乐" : "取 BGM"} 总耗时 ${(nowMs() - tScene).toFixed(0)}ms`);
        emitState("audio", { frames: i + 1, totalFrames: sceneCount });
        await sleep(0);
      }
      await drain();
      if (!mixer.finished) {
        throw new Error(`音频输出未完成：${mixer.emittedFrames}/${layout.totalSamples}`);
      }
      await enc.flush();
      if (audioErr) throw audioErr;
      enc.close();
      if (!audioChunks.length) throw new Error("AudioEncoder 没有输出任何音频帧");
      audioResult = {
        muxerCodec: audioPick.muxer,
        chunks: audioChunks.slice(),
        codec: audioPick.codec,
      };
      audioEncodeMs = nowMs() - tAudio;
      log(`[audio] 音轨完成：${audioChunks.length} 帧 ${audioPick.codec}（muxer=${audioPick.muxer}），输入 ${inputFramesFed} 采样帧（${(inputFramesFed / SAMPLE_RATE).toFixed(3)}s），音频阶段耗时 ${(audioEncodeMs / 1000).toFixed(2)}s`);
    } catch (e) {
      log(`[audio] 音轨编码失败，成片将无声：${errorText(e)}`);
      audioResult = null;
      try { aenc.close(); } catch { /* ignore */ }
      for (const c of audioChunks) {
        try { c.chunk && c.chunk.close && c.chunk.close(); } catch { /* ignore */ }
      }
      audioChunks.length = 0;
    }
  }
  aenc = null;
  bank = null;

  /* ---------- 5.4 Muxer + 先塞入音轨 ---------- */
  interface MuxerLike {
    addAudioChunk(chunk: any, meta?: any): void;
    addVideoChunk(chunk: any, meta?: any): void;
    finalize(): void;
    target: any;
  }
  const buildMuxer = (withAudio: boolean): MuxerLike => {
    const opt: any = {
      target: new ArrayBufferTarget(),
      video: { codec: "avc", width, height, frameRate: fps },
      fastStart: "in-memory",
    };
    // audio 段必须在任何 addAudioChunk 之前声明
    if (withAudio && audioResult) {
      opt.audio = { codec: audioResult.muxerCodec, numberOfChannels: 2, sampleRate: SAMPLE_RATE };
    }
    return new Muxer(opt) as unknown as MuxerLike;
  };
  let muxer: MuxerLike = buildMuxer(!!audioResult);
  let audioChunkMetaFrames = 0;
  let audioTrackCodec: string | null = null;
  if (audioResult) {
    try {
      for (const item of audioResult.chunks) {
        muxer.addAudioChunk(item.chunk, item.meta);
      }
      audioChunkMetaFrames = audioResult.chunks.length;
      audioTrackCodec = audioResult.muxerCodec;
      log(`[muxer] 音轨已写入 ${audioChunkMetaFrames} 帧（${audioTrackCodec}）`);
      audioResult.chunks.length = 0;
    } catch (e) {
      log(`[muxer] 音轨写入失败，改为纯视频输出：${errorText(e)}`);
      for (const item of audioResult.chunks) {
        try { item.chunk && item.chunk.close && item.chunk.close(); } catch { /* ignore */ }
      }
      audioResult = null;
      audioChunkMetaFrames = 0;
      audioTrackCodec = null;
      muxer = buildMuxer(false);
    }
  }

  /* ---------- 5.5 视频编码 ---------- */
  const tVideo = nowMs();
  const vcfg = await pickVideoConfig(width, height, fps, bitrate);
  log(`[video] 编码配置 ${vcfg.codec} ${vcfg.width}x${vcfg.height} @${vcfg.framerate || fps}fps ${(((vcfg.bitrate || bitrate) as number) / 1e6).toFixed(2)}Mbps hw=${vcfg.hardwareAcceleration} latency=${vcfg.latencyMode}`);

  let encErr: any = null;
  let videoChunkCount = 0;
  const encoder = new G.VideoEncoder({
    output: (chunk: any, meta: any) => {
      try {
        muxer.addVideoChunk(chunk, meta);
        videoChunkCount++;
      } catch (e) {
        encErr = encErr || e;
      }
    },
    error: (e: any) => {
      encErr = encErr || e;
    },
  });
  encoder.configure(vcfg);

  const renderer: any = new ShowRenderer(show);
  const frameCanvas = new OffscreenCanvas(width, height);
  const ctx: any = frameCanvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 frameCanvas 的 2D 上下文");
  const blendCanvas = new OffscreenCanvas(width, height);
  const blendCtx: any = blendCanvas.getContext("2d");
  if (!blendCtx) throw new Error("无法创建 blendCanvas 的 2D 上下文");

  emitState("video", { frames: 0, totalFrames });
  const stateEvery = Math.max(1, Math.min(15, Math.round(fps / 2)));
  const keyEvery = Math.max(1, Math.round(fps)); // 每秒一个关键帧（同 encoder-worker.js；利于 QQ 边下边播）
  let lastPostAt = nowMs();
  let lastPostFrame = 0;

  for (let f = 0; f < totalFrames; f++) {
    if (encErr) throw encErr;
    const t = f / fps;
    const active: any[] = activeScenesAt(show, t) || [];
    if (active.length >= 2) {
      const a0 = active[0];
      const a1 = active[1];
      ctx.save();
      try {
        await renderer.renderScene(a0.sceneIndex, a0.localSec, ctx);
      } finally {
        ctx.restore();
      }
      blendCtx.save();
      try {
        blendCtx.setTransform(1, 0, 0, 1, 0, 0);
        blendCtx.globalAlpha = 1;
        blendCtx.globalCompositeOperation = "source-over";
        blendCtx.clearRect(0, 0, width, height);
        await renderer.renderScene(a1.sceneIndex, a1.localSec, blendCtx);
      } finally {
        blendCtx.restore();
      }
      ctx.save();
      try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = Math.max(0, Math.min(1, finiteOr(a1.alpha, 0)));
        ctx.drawImage(blendCanvas, 0, 0);
      } finally {
        ctx.restore();
      }
    } else if (active.length === 1) {
      const a0 = active[0];
      ctx.save();
      try {
        await renderer.renderScene(a0.sceneIndex, a0.localSec, ctx);
      } finally {
        ctx.restore();
      }
    } else {
      ctx.save();
      ctx.fillStyle = "#080c17";
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
    }
    if (encErr) throw encErr;

    const frame = new G.VideoFrame(frameCanvas, {
      timestamp: Math.round((f * 1e6) / fps),
      duration: Math.round(1e6 / fps),
    });
    try {
      encoder.encode(frame, { keyFrame: f % keyEvery === 0 });
    } finally {
      frame.close();
    }

    // 流式背压：队列积压超过 8 帧时微等待，不打断硬件编码流水线
    while (encoder.encodeQueueSize > MAX_VIDEO_QUEUE) {
      await sleep(3);
      if (encErr) throw encErr;
    }

    const done = f + 1;
    const tNow = nowMs();
    if (done === totalFrames || done - lastPostFrame >= stateEvery || tNow - lastPostAt >= 1500) {
      lastPostFrame = done;
      lastPostAt = tNow;
      emitState("video", { frames: done, totalFrames });
    }
  }
  if (encErr) throw encErr;

  emitState("flushing", { frames: totalFrames, totalFrames });
  await encoder.flush();
  encoder.close();
  if (encErr) throw encErr;
  try { if (typeof renderer.dispose === "function") renderer.dispose(); } catch { /* ignore */ }
  const videoMs = nowMs() - tVideo;
  log(`[video] 编码完成 ${totalFrames} 帧（输出 chunk ${videoChunkCount} 个），用时 ${(videoMs / 1000).toFixed(2)}s（${(totalFrames / (videoMs / 1000)).toFixed(2)} fps）`);
  if (videoChunkCount !== totalFrames) log(`[video] 注意：VideoEncoder 输出 ${videoChunkCount} 个 chunk，与输入帧数 ${totalFrames} 不同`);

  /* ---------- 5.6 finalize + 交付 ---------- */
  emitState("muxing", { frames: totalFrames, totalFrames });
  const tMux = nowMs();
  muxer.finalize();
  const buffer: ArrayBuffer = muxer.target.buffer;
  const bytes = buffer.byteLength;
  if (!bytes) throw new Error("muxer 输出为空");
  const muxMs = nowMs() - tMux;
  const totalMs = nowMs() - jobT0;
  log(`[done] ${name}：${(bytes / 1048576).toFixed(2)} MB，视频 ${totalFrames} 帧 ${(totalFrames / fps).toFixed(3)}s，音频 ${audioTrackCodec ? `${audioTrackCodec} ${audioChunkMetaFrames} 帧` : "无"}，封装耗时 ${muxMs.toFixed(0)}ms，总耗时 ${(totalMs / 1000).toFixed(2)}s`);

  try {
    WORKER_SELF.postMessage({ type: "blob", jobId, name, mime: "video/mp4", buffer }, [buffer]);
  } catch (e) {
    throw new Error("发送成品 MP4 失败：" + errorText(e));
  }
  jobFinished = true;
  emitState("done", { frames: totalFrames, totalFrames, bytes });
}

/* ================================================================== *
 * 6. 每个场景的 PCM 准备（音乐/打点音 / Slide BGM）
 * ================================================================== */
async function prepareScenePcm(
  scene: any,
  index: number,
  show: any,
  origin: string,
  audioTimeoutMs: number,
  settings: any,
  bank: PreparedSoundBank | null,
  mix: { musicVolume: number; sfxVolume: number; fadeSec: number; soundOffsetMs: number },
): Promise<Float32Array> {
  const durationSec = Math.max(0, finiteOr(scene.durationSec, 0));

  if (scene.kind === "song") {
    const entry: any = scene.entry || {};
    // 谱面解析失败时 render-core 会给 chart=null、clipWindow=null；按模板 render-clip.ts 的回退：
    // musicStartSec = entry.clipStartSec ?? 30，startChartMs=0，endChartMs=durationSec*1000（无打点音）
    const hasWindow = !!scene.clipWindow && typeof scene.clipWindow === "object";
    const cw: any = hasWindow ? scene.clipWindow : {};
    const musicStartSec = hasWindow ? finiteOr(cw.musicStartSec, 0) : finiteOr(entry.clipStartSec, 30);
    const seekSec = Math.max(0, musicStartSec);
    // 与模板 renderMixedClipAudio 的 ffmpeg 解码参数对齐：从 max(0, musicStartSec) 起取
    // durationSec - max(0, -musicStartSec) + 0.1 秒；musicStartSec<0 时片头先补静音再放音乐
    const requestDurationSec = durationSec + Math.max(0, -musicStartSec) + 0.1;
    const t0 = nowMs();
    let musicPcm: Float32Array | null = null;
    const reply = await requestAudioMessage(
      { kind: "song", lxnsMusicId: entry.lxnsMusicId, seekSec, durationSec: requestDurationSec },
      audioTimeoutMs,
      `song ${entry.lxnsMusicId}（场景 ${index}）`,
    );
    const reqMs = nowMs() - t0;
    if (reply && reply.ok) {
      musicPcm = asFloat32(reply.channels);
      if (!musicPcm || !musicPcm.length) {
        musicPcm = null;
        log(`[audio] song #${index} 页面返回空 PCM（channels 缺失），仅混打点音`);
      } else if (musicPcm.length % 2 === 1) {
        log(`[audio] song #${index} 返回的 PCM 长度为奇数（${musicPcm.length}），末位采样忽略`);
      }
    } else {
      log(`[audio] song #${index} 音乐获取失败（${(reply && reply.error) || "unknown"}），降级为仅打点音`);
    }
    const tMix = nowMs();
    const pcm = buildSongPcm({
      musicPcm,
      chart: scene.chart || null,
      clipWindow: {
        startChartMs: finiteOr(cw.startChartMs, 0),
        endChartMs: finiteOr(cw.endChartMs, finiteOr(cw.startChartMs, 0) + durationSec * 1000),
        musicStartSec,
      },
      durationSec,
      musicVolume: mix.musicVolume,
      sfxVolume: mix.sfxVolume,
      fadeSec: mix.fadeSec,
      soundOffsetMs: mix.soundOffsetMs,
      bank,
    });
    const noteCount = scene.chart && Array.isArray(scene.chart.notes) ? scene.chart.notes.length : 0;
    log(`[audio] song #${index}「${entry.title || entry.lxnsMusicId || "?"}」请求音乐 seek=${seekSec.toFixed(3)}s dur=${requestDurationSec.toFixed(3)}s → 页面耗时 ${reqMs.toFixed(0)}ms，收到 ${musicPcm ? (musicPcm.length / 2 / SAMPLE_RATE).toFixed(3) + "s" : "无"}；混音 ${(nowMs() - tMix).toFixed(0)}ms（音符 ${noteCount}，musicStartSec=${musicStartSec.toFixed(3)}s，fade=${mix.fadeSec}s${hasWindow ? "" : "，无谱面窗口→回退 clipStartSec/30"}）`);
    return pcm;
  }

  // ---- slide ----
  let bgmPcm: Float32Array | null = null;
  const bgm = scene.bgm;
  const slideAudio = (show.manifest && show.manifest.slideAudio) || {};
  const rel = bgm && bgm !== "none" ? slideAudio[bgm] : null;
  const url = rel ? normalizeSlideAudioUrl(origin, show.skinId, String(rel)) : "";
  if (bgm && bgm !== "none") {
    if (!url) {
      log(`[audio] slide #${index} 无可用 BGM 路径（bgm=${bgm}，skin=${show.skinId}），静音`);
    } else if (mix.musicVolume > 0) {
      const t0 = nowMs();
      const reply = await requestAudioMessage({ kind: "slide", url }, audioTimeoutMs, `slide ${url}（场景 ${index}）`);
      const reqMs = nowMs() - t0;
      if (reply && reply.ok) {
        bgmPcm = asFloat32(reply.channels);
        if (!bgmPcm || !bgmPcm.length) {
          bgmPcm = null;
          log(`[audio] slide #${index} 页面返回空 PCM，静音降级`);
        }
      } else {
        log(`[audio] slide #${index} BGM 获取失败（${(reply && reply.error) || "unknown"}），静音降级`);
      }
      log(`[audio] slide #${index} url=${url} → 页面耗时 ${reqMs.toFixed(0)}ms，收到 ${bgmPcm ? (bgmPcm.length / 2 / SAMPLE_RATE).toFixed(3) + "s（循环铺满 " + durationSec.toFixed(3) + "s）" : "无"}；音量 ${mix.musicVolume}，淡入 0.35s / 淡出 0.55s`);
    } else {
      log(`[audio] slide #${index} musicVolume=0，跳过 BGM 请求，静音`);
    }
  }
  return buildSlidePcm({ pcm: bgmPcm, durationSec, volume: mix.musicVolume, fadeInSec: 0.35, fadeOutSec: 0.55 });
}

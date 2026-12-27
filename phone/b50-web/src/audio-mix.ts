/**
 * B50 Worker 纯音频混音模块（无 Node / DOM 依赖，浏览器 Worker 与 Node 单测复用）。
 *
 * 算法逐行对齐模板 src/audio.ts：
 *  - renderMixedClipAudio：音乐按 clipWindow.musicStartSec 放置 + 11 路打点音（AudioManager.ts 对等实现）
 *    + 头尾淡入淡出 + tanh 软限幅；
 *  - renderSlideBgmPcm：Slide BGM 循环 + 淡入 0.35s / 淡出 0.55s + 音量 + tanh。
 * 差别只在解码来源：模板用 ffmpeg 解 mp3/wav/m4a；Worker 里 PCM 由页面解码后以
 * 48kHz 双声道**交错** Float32Array 传入（打点音包同理，每键一个交错 Float32Array）。
 *
 * 另外提供 StreamingSceneMixer：按输出时间线把各场景 PCM 按采样级权重交叉淡化、
 * 逐块吐给 AudioEncoder，内存里最多保留当前/前一个场景的 PCM（几十 MB 以内）。
 */
import { prepareAudioEvents } from "../../../vendor/maimai-chart-engine/src/core/audio/AudioManager";
import type { PreparedAudioEvent } from "../../../vendor/maimai-chart-engine/src/core/audio/AudioManager";
import { ANSWER_SOUND_BASE_OFFSET_MS } from "../../../vendor/maimai-chart-engine/src/utils/constants";

export const SAMPLE_RATE = 48_000;
export const CHANNELS = 2;
/** 所有 11 个 wav 素材自带的起始静音（= -ANSWER_SOUND_BASE_OFFSET_MS）。 */
export const SOUND_LEAD_MS = -ANSWER_SOUND_BASE_OFFSET_MS;
const MONOPHONIC_RELEASE_MS = 8;
const DENSE_GAP_MS = 40;
const MIN_TICK_TAIL_MS = 30;

export const SOUND_KEYS = [
  "answer",
  "tap",
  "touch",
  "break",
  "slide",
  "cheer",
  "ex",
  "firework",
  "break_slide",
  "break_slide_cheer",
  "touch_hold",
] as const;
export type SoundKey = (typeof SOUND_KEYS)[number];

/** 页面回传的打点音包：交错 48k 双声道 Float32Array，缺失的键可省略。 */
export type RawSoundBuffers = Partial<Record<SoundKey, Float32Array | ArrayBufferView | null | undefined>>;

export interface PreparedSoundBank {
  buffers: Partial<Record<SoundKey, Float32Array>>;
  /** touch_hold.wav 循环回绕起点（采样帧） */
  touchHoldLoopStartFrame: number;
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function asFloat32(v: unknown): Float32Array | null {
  if (!v) return null;
  if (v instanceof Float32Array) return v;
  if (ArrayBuffer.isView(v)) {
    const anyV = v as ArrayBufferView;
    return new Float32Array(anyV.buffer, anyV.byteOffset, Math.floor(anyV.byteLength / 4));
  }
  if (typeof ArrayBuffer !== "undefined" && v instanceof ArrayBuffer) return new Float32Array(v);
  return null;
}

/**
 * 把页面给的交错 Float32Array 打点音整理成 SoundBank。
 * touch_hold 的循环尾部交叉淡化与模板 loadSoundBank 一致（此处复制一份，不改页面传入的缓冲）。
 */
export function prepareSoundBank(raw: RawSoundBuffers | Record<string, unknown> | null | undefined): PreparedSoundBank {
  const buffers: Partial<Record<SoundKey, Float32Array>> = {};
  const src = (raw ?? {}) as Record<string, unknown>;
  for (const key of SOUND_KEYS) {
    const buf = asFloat32(src[key]);
    if (buf && buf.length >= CHANNELS) buffers[key] = buf;
  }

  // Crossfade touch_hold.wav loop tail with leading audible frames (matches AudioManager.ts:379-394)
  let touchHoldLoopStartFrame = 0;
  const orig = buffers.touch_hold;
  if (orig) {
    const touchHold = orig.slice();
    buffers.touch_hold = touchHold;
    const totalFrames = Math.floor(touchHold.length / CHANNELS);
    const leadFrames = Math.round((SOUND_LEAD_MS / 1000) * SAMPLE_RATE);
    const fadeFrames = Math.min(
      Math.round((MONOPHONIC_RELEASE_MS / 1000) * SAMPLE_RATE),
      Math.max(0, Math.floor((totalFrames - leadFrames) / 2)),
    );
    for (let i = 0; i < fadeFrames; i++) {
      const gain = (i + 1) / fadeFrames;
      const tailFrame = totalFrames - fadeFrames + i;
      const headFrame = leadFrames + i;
      for (let ch = 0; ch < CHANNELS; ch++) {
        const tIdx = tailFrame * CHANNELS + ch;
        const hIdx = headFrame * CHANNELS + ch;
        touchHold[tIdx] = touchHold[tIdx] * (1 - gain) + touchHold[hIdx] * gain;
      }
    }
    touchHoldLoopStartFrame = leadFrames + fadeFrames;
  }
  return { buffers, touchHoldLoopStartFrame };
}

/**
 * 把 src（交错双声道）混入 dest 的 startFrame 处。startFrame 可为负（片头前溢出的尾音），
 * maxFrames 实为“保留的源帧数上限”，超出的部分丢弃并对末尾 releaseFrames 帧线性淡出（防爆音）。
 * 与模板 mixInto 完全一致。
 */
export function mixInto(
  dest: Float32Array,
  src: Float32Array,
  startFrame: number,
  gain: number,
  maxFrames?: number,
  releaseFrames = 0,
): void {
  const totalDestFrames = Math.floor(dest.length / CHANNELS);
  const fullSrcFrames = Math.floor(src.length / CHANNELS);
  const truncated = typeof maxFrames === "number" && maxFrames < fullSrcFrames;
  const srcFrames = truncated ? Math.max(0, maxFrames as number) : fullSrcFrames;
  if (srcFrames <= 0) return;

  const actualRelease = truncated ? Math.min(srcFrames, Math.max(0, releaseFrames)) : 0;
  const fadeStart = srcFrames - actualRelease;

  const firstFrame = Math.max(0, -startFrame);
  const endFrame = Math.min(srcFrames, totalDestFrames - startFrame);
  for (let f = firstFrame; f < endFrame; f++) {
    let env = 1;
    if (actualRelease > 0 && f >= fadeStart) {
      env = (srcFrames - f) / actualRelease;
    }
    const dIdx = (startFrame + f) * CHANNELS;
    const sIdx = f * CHANNELS;
    const g = gain * env;
    dest[dIdx] += src[sIdx] * g;
    dest[dIdx + 1] += src[sIdx + 1] * g;
  }
}

/**
 * touch_hold.wav 循环持续音（与模板 mixTouchHold / AudioManager.ts:662-726 一致）。
 */
export function mixTouchHold(
  dest: Float32Array,
  buf: Float32Array,
  loopStartFrame: number,
  startFrame: number,
  audibleDurationMs: number,
  gain: number,
): void {
  const totalDestFrames = Math.floor(dest.length / CHANNELS);
  const bufFrames = Math.floor(buf.length / CHANNELS);
  if (bufFrames <= 0 || audibleDurationMs <= 0) return;

  const leadFrames = Math.round((SOUND_LEAD_MS / 1000) * SAMPLE_RATE);
  const totalPlayFrames = leadFrames + Math.round((audibleDurationMs / 1000) * SAMPLE_RATE);
  const releaseFrames = Math.round((MONOPHONIC_RELEASE_MS / 1000) * SAMPLE_RATE);
  const attackEnd = leadFrames + Math.min(releaseFrames, Math.floor((totalPlayFrames - leadFrames) / 2));
  const releaseStart = Math.max(attackEnd, totalPlayFrames - releaseFrames);
  const safeLoopStart = Math.max(0, Math.min(loopStartFrame, bufFrames - 1));
  const loopLen = Math.max(1, bufFrames - safeLoopStart);

  const firstFrame = Math.max(0, -startFrame);
  const endFrame = Math.min(totalPlayFrames, totalDestFrames - startFrame);

  for (let f = firstFrame; f < endFrame; f++) {
    let env = 1;
    if (f < leadFrames) {
      env = 1; // buffer itself holds leading silence
    } else if (f < attackEnd && attackEnd > leadFrames) {
      env = (f - leadFrames) / (attackEnd - leadFrames);
    } else if (f >= releaseStart && totalPlayFrames > releaseStart) {
      env = (totalPlayFrames - f) / (totalPlayFrames - releaseStart);
    }

    const srcFrame = f < bufFrames ? f : safeLoopStart + ((f - bufFrames) % loopLen);
    const dIdx = (startFrame + f) * CHANNELS;
    const sIdx = srcFrame * CHANNELS;
    const g = gain * env;
    dest[dIdx] += buf[sIdx] * g;
    dest[dIdx + 1] += buf[sIdx + 1] * g;
  }
}

export interface ClipWindowLike {
  startChartMs: number;
  endChartMs: number;
  musicStartSec: number;
}

/**
 * 打点音混音（模板 renderMixedClipAudio 第 2 步的 1:1 移植）。
 * 输入 events 为 vendor prepareAudioEvents(chart.notes) 的结果（按 timeMs 升序）。
 */
export function mixPreparedEvents(
  mix: Float32Array,
  totalFrames: number,
  events: readonly PreparedAudioEvent[],
  window: ClipWindowLike,
  sfxVolume: number,
  soundOffsetMs: number,
  bank: PreparedSoundBank | null | undefined,
): void {
  if (!bank || !events.length || !(sfxVolume > 0) || totalFrames <= 0) return;
  const startChartMs = finiteOr(window.startChartMs, 0);
  const endChartMs = finiteOr(window.endChartMs, startChartMs + (totalFrames / SAMPLE_RATE) * 1000);
  const answerGain = sfxVolume * 0.65;
  const judgeGain = sfxVolume * 0.95;
  const timingOffsetMs = ANSWER_SOUND_BASE_OFFSET_MS + (Number.isFinite(soundOffsetMs) ? soundOffsetMs : 0);

  const addSound = (
    key: SoundKey,
    eventMs: number,
    gain: number,
    maxDurationMs?: number,
    releaseMs = 0,
  ) => {
    const buf = bank.buffers[key];
    if (!buf) return;
    const clipOffsetMs = eventMs - startChartMs + timingOffsetMs;
    const startFrame = Math.round((clipOffsetMs / 1000) * SAMPLE_RATE);
    if (startFrame >= totalFrames) return;
    const maxFrames =
      typeof maxDurationMs === "number" && Number.isFinite(maxDurationMs)
        ? Math.max(1, Math.round(((SOUND_LEAD_MS + maxDurationMs) / 1000) * SAMPLE_RATE))
        : undefined;
    const relFrames = releaseMs > 0 ? Math.round((releaseMs / 1000) * SAMPLE_RATE) : 0;
    mixInto(mix, buf, startFrame, gain, maxFrames, relFrames);
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    // Include touch_holds that started before the window and extend into it
    if (ev.hasTouchHoldSound && ev.touchHoldDurationMs > 0) {
      const holdDurMs = Math.min(ev.touchHoldDurationMs, ev.touchHoldGapMs);
      if (ev.timeMs + holdDurMs >= startChartMs - 100 && ev.timeMs <= endChartMs + 150) {
        const thBuf = bank.buffers.touch_hold;
        if (thBuf) {
          const clipOffsetMs = ev.timeMs - startChartMs + timingOffsetMs;
          const startFrame = Math.round((clipOffsetMs / 1000) * SAMPLE_RATE);
          mixTouchHold(mix, thBuf, bank.touchHoldLoopStartFrame, startFrame, holdDurMs, judgeGain * 0.85);
        }
      }
    }

    if (ev.timeMs < startChartMs - 400) continue;
    if (ev.timeMs > endChartMs + 150) break;

    const nextGapMs = i + 1 < events.length ? events[i + 1].timeMs - ev.timeMs : Infinity;
    const denseLimitMs = nextGapMs < DENSE_GAP_MS ? Math.max(nextGapMs * 3, MIN_TICK_TAIL_MS) : Infinity;

    // Answer sound layer (exact AudioManager.shouldPlaySound parity)
    const playAnswer =
      ev.hasBaseSound ||
      ev.hasTouchSound ||
      ev.hasFireworkSound ||
      ev.hasHoldEndSound ||
      ev.hasTouchHoldEndSound ||
      ev.hasTouchHoldEndFireworkSound;
    if (playAnswer) {
      addSound("answer", ev.timeMs, answerGain, denseLimitMs, 0);
    }

    // Judge sound layer (exact AudioManager.layerVoicesOf parity — independent layers!)
    if (ev.hasTapJudgeSound || ev.hasHoldEndSound) {
      addSound("tap", ev.timeMs, judgeGain, denseLimitMs, 0);
    }
    if (ev.hasExJudgeSound) {
      addSound("ex", ev.timeMs, judgeGain, Math.min(ev.exGapMs, denseLimitMs), MONOPHONIC_RELEASE_MS);
    }
    if (ev.hasBreakJudgeSound) {
      addSound("break", ev.timeMs, judgeGain, ev.breakGapMs, MONOPHONIC_RELEASE_MS);
      addSound("cheer", ev.timeMs, judgeGain * 0.75, ev.breakGapMs, MONOPHONIC_RELEASE_MS);
    }
    if (ev.hasTouchSound || ev.hasTouchHoldEndSound) {
      addSound("touch", ev.timeMs, judgeGain * 0.85, denseLimitMs, 0);
    }
    if (ev.hasFireworkSound || ev.hasTouchHoldEndFireworkSound) {
      addSound("firework", ev.timeMs, judgeGain * 0.85, ev.fireworkGapMs, MONOPHONIC_RELEASE_MS);
    }
    if (ev.hasSlideSound) {
      addSound("slide", ev.timeMs, judgeGain * 0.9, ev.slideGapMs, MONOPHONIC_RELEASE_MS);
    }
    if (ev.hasBreakSlideSound) {
      addSound("break_slide", ev.timeMs, judgeGain * 0.9, ev.breakSlideGapMs, MONOPHONIC_RELEASE_MS);
    }
    if (ev.hasBreakSlideCheerSound) {
      addSound("break_slide_cheer", ev.timeMs, judgeGain * 0.8, ev.breakSlideCheerGapMs, MONOPHONIC_RELEASE_MS);
    }
  }
}

/**
 * 头尾淡入淡出 + tanh 软限幅（模板 renderMixedClipAudio 第 3 步）。
 * 原地修改 mix（交错双声道）。
 */
export function applyFadeAndLimit(mix: Float32Array, totalFrames: number, fadeSec: number): void {
  const fadeFrames = Math.min(Math.floor(totalFrames / 3), Math.round(Math.max(0, finiteOr(fadeSec, 0)) * SAMPLE_RATE));
  for (let f = 0; f < totalFrames; f++) {
    let env = 1;
    if (f < fadeFrames) {
      env = f / Math.max(1, fadeFrames);
    } else if (f >= totalFrames - fadeFrames) {
      env = (totalFrames - 1 - f) / Math.max(1, fadeFrames);
    }
    const idx = f * CHANNELS;
    mix[idx] = Math.tanh(mix[idx] * env);
    mix[idx + 1] = Math.tanh(mix[idx + 1] * env);
  }
}

export interface SongMixOptions {
  /** 页面回传的音乐 PCM（交错双声道 48k，从 max(0, musicStartSec) 起），失败/无音乐传 null */
  musicPcm?: Float32Array | null;
  /** 谱面 Chart（只用 .notes 给 prepareAudioEvents）；解析失败传 null */
  chart?: { notes?: readonly unknown[] } | null;
  clipWindow: ClipWindowLike;
  durationSec: number;
  musicVolume: number;
  sfxVolume: number;
  fadeSec: number;
  /** 音效相对 ANSWER_SOUND_BASE_OFFSET_MS(-50ms) 的额外偏移（模板 settings.soundOffsetMs ?? 0） */
  soundOffsetMs?: number;
  bank?: PreparedSoundBank | null;
}

/**
 * 歌曲场景整段混音（等价模板 renderMixedClipAudio）：返回交错双声道 Float32Array，
 * 长度 = round(durationSec * 48000) * 2。无论有无音乐/打点音都过一遍淡入淡出 + tanh。
 */
export function buildSongPcm(opts: SongMixOptions): Float32Array {
  const durationSec = Math.max(0, finiteOr(opts.durationSec, 0));
  const totalFrames = Math.round(durationSec * SAMPLE_RATE);
  const mix = new Float32Array(totalFrames * CHANNELS);
  if (totalFrames <= 0) return mix;

  const musicVolume = finiteOr(opts.musicVolume, 0);

  // 1. 音乐按 musicStartSec 放置（<0 时片头补静音）
  const musicPcm = opts.musicPcm ? asFloat32(opts.musicPcm) : null;
  if (musicPcm && musicPcm.length >= CHANNELS && musicVolume !== 0) {
    const musicStartSec = finiteOr(opts.clipWindow?.musicStartSec, 0);
    const destStartFrame = musicStartSec < 0 ? Math.round(-musicStartSec * SAMPLE_RATE) : 0;
    if (destStartFrame < totalFrames) {
      mixInto(mix, musicPcm, destStartFrame, musicVolume);
    }
  }

  // 2. 11 路打点音
  const sfxVolume = finiteOr(opts.sfxVolume, 0);
  if (opts.chart && Array.isArray(opts.chart.notes) && opts.chart.notes.length > 0 && sfxVolume > 0 && opts.bank) {
    const events = prepareAudioEvents(opts.chart.notes as never);
    mixPreparedEvents(mix, totalFrames, events, opts.clipWindow, sfxVolume, finiteOr(opts.soundOffsetMs, 0), opts.bank);
  }

  // 3. fades + tanh limiter
  applyFadeAndLimit(mix, totalFrames, finiteOr(opts.fadeSec, 0));
  return mix;
}

export interface SlideMixOptions {
  /** 页面回传的完整 Slide BGM PCM（交错双声道 48k）；失败/无 BGM 传 null */
  pcm?: Float32Array | null;
  durationSec: number;
  volume: number;
  fadeInSec?: number;
  fadeOutSec?: number;
}

/**
 * 幻灯片 BGM 整段混音（等价模板 renderSlideBgmPcm）：循环铺满 + 淡入 0.35s / 淡出 0.55s
 * + 音量 + tanh。返回交错双声道 PCM，帧数 = max(1, round(durationSec*48000))（与模板一致）。
 * 无音频/音量<=0 时返回全 0。
 */
export function buildSlidePcm(opts: SlideMixOptions): Float32Array {
  const durationSec = Math.max(0, finiteOr(opts.durationSec, 0));
  const totalFrames = Math.max(1, Math.round(durationSec * SAMPLE_RATE));
  const mix = new Float32Array(totalFrames * CHANNELS);
  const src = opts.pcm ? asFloat32(opts.pcm) : null;
  const volume = finiteOr(opts.volume, 0);
  if (!src) return mix;
  const srcFrames = Math.floor(src.length / CHANNELS);
  if (srcFrames <= 0 || volume <= 0) return mix;

  const fadeInFrames = Math.min(
    Math.floor(totalFrames / 2),
    Math.round(finiteOr(opts.fadeInSec, 0.35) * SAMPLE_RATE),
  );
  const fadeOutFrames = Math.min(
    Math.floor(totalFrames / 2),
    Math.round(finiteOr(opts.fadeOutSec, 0.55) * SAMPLE_RATE),
  );
  const gain = Math.max(0, Math.min(2, volume));

  for (let f = 0; f < totalFrames; f++) {
    let env = 1;
    if (fadeInFrames > 0 && f < fadeInFrames) {
      env *= f / fadeInFrames;
    }
    if (fadeOutFrames > 0 && f >= totalFrames - fadeOutFrames) {
      env *= (totalFrames - 1 - f) / fadeOutFrames;
    }
    const sFrame = f % srcFrames;
    const sIdx = sFrame * CHANNELS;
    const dIdx = f * CHANNELS;
    const g = gain * env;
    mix[dIdx] = Math.tanh(src[sIdx] * g);
    mix[dIdx + 1] = Math.tanh(src[sIdx + 1] * g);
  }
  return mix;
}

/* ------------------------------------------------------------------ *
 * 输出时间线：采样级交叉淡化 + 流式分块
 * ------------------------------------------------------------------ */

export interface SceneTiming {
  startSec: number;
  durationSec: number;
}

export interface SceneSpan {
  /** 输出时间线上的起始采样（含），= round(startSec * 48000) */
  startSample: number;
  /** 该场景 PCM 总帧数，= round(durationSec * 48000) */
  totalFrames: number;
}

export interface SceneLayout {
  spans: SceneSpan[];
  /** 交叉淡化时长（采样），= round(transitionSec * 48000) */
  transitionFrames: number;
  /** 输出总采样数（= round(totalDurationSec * 48000)） */
  totalSamples: number;
}

export function computeSceneLayout(
  scenes: readonly SceneTiming[],
  transitionSec: number,
  totalDurationSec?: number,
): SceneLayout {
  const spans: SceneSpan[] = scenes.map((s) => ({
    startSample: Math.round(finiteOr(s.startSec, 0) * SAMPLE_RATE),
    totalFrames: Math.max(0, Math.round(Math.max(0, finiteOr(s.durationSec, 0)) * SAMPLE_RATE)),
  }));
  const tRaw = Math.max(0, finiteOr(transitionSec, 0));
  const transitionFrames = Math.round(tRaw * SAMPLE_RATE);
  let totalSamples: number;
  if (typeof totalDurationSec === "number" && Number.isFinite(totalDurationSec) && totalDurationSec > 0) {
    totalSamples = Math.round(totalDurationSec * SAMPLE_RATE);
  } else {
    let last = 0;
    for (const sp of spans) last = Math.max(last, sp.startSample + sp.totalFrames);
    totalSamples = last;
  }
  return { spans, transitionFrames, totalSamples };
}

export interface ActiveScene {
  index: number;
  span: SceneSpan;
  pcm: Float32Array;
}

/**
 * 把 active 中各场景 PCM 按权重叠加进交错输出块（dest 长度 frames*2，调用方保证已清零）。
 * 权重：场景 i>0 头部 local/T 线性淡入；场景 i<n-1 尾部 (total-local)/T 线性淡出；
 * 接缝处两场景权重和恒为 1（当 startSample[i+1] == end_i - T 时）。越界/非活跃帧为 0。
 */
export function accumulateBlock(
  dest: Float32Array,
  outStartFrame: number,
  frames: number,
  active: readonly ActiveScene[],
  transitionFrames: number,
  sceneCount: number,
): void {
  for (let a = 0; a < active.length; a++) {
    const scene = active[a];
    const start = scene.span.startSample;
    const total = scene.span.totalFrames;
    const end = start + total;
    const from = Math.max(outStartFrame, start);
    const to = Math.min(outStartFrame + frames, end);
    if (from >= to) continue;
    const isFirst = scene.index <= 0;
    const isLast = scene.index >= sceneCount - 1;
    const pcm = scene.pcm;
    const pcmLen = pcm.length - 1;
    for (let of = from; of < to; of++) {
      const local = of - start;
      let w = 1;
      if (transitionFrames > 0) {
        if (!isFirst) {
          const h = local / transitionFrames;
          if (h < 1) w *= h > 0 ? h : 0;
        }
        if (!isLast) {
          const tl = (total - local) / transitionFrames;
          if (tl < 1) w *= tl > 0 ? tl : 0;
        }
      }
      if (w === 0) continue;
      const di = (of - outStartFrame) * CHANNELS;
      const si = local * CHANNELS;
      if (si + 1 > pcmLen) continue;
      dest[di] += pcm[si] * w;
      dest[di + 1] += pcm[si + 1] * w;
    }
  }
}

/**
 * 流式场景混音器：场景 PCM 按顺序 pushScene 进来，pullBlock 拉取下一个输出块（交错，
 * 已做 tanh 软限幅）。内部只在需要时保留尚未播完的场景 PCM（通常≤2 个），其余立即释放。
 *
 * contentOffsetFrames 用于编码器预置延迟补偿：编码器输入第 k 帧对应内容第 k+offset 帧，
 * 输出总输入帧数仍为 totalSamples；内容尾部超出部分自然为静音（调用方把 offset 设为 0 即不补偿）。
 */
export class StreamingSceneMixer {
  readonly layout: SceneLayout;
  readonly blockFrames: number;
  readonly contentOffsetFrames: number;
  private readonly sceneCount: number;
  private active: ActiveScene[] = [];
  private pushed = 0;
  private cursor: number;
  private readonly endCursor: number;

  constructor(layout: SceneLayout, opts: { blockFrames?: number; contentOffsetFrames?: number } = {}) {
    this.layout = layout;
    this.blockFrames = Math.max(1, Math.floor(opts.blockFrames ?? 2048));
    this.sceneCount = layout.spans.length;
    this.contentOffsetFrames = Math.max(0, Math.floor(opts.contentOffsetFrames ?? 0));
    this.cursor = this.contentOffsetFrames;
    this.endCursor = this.contentOffsetFrames + layout.totalSamples;
  }

  get scenesPushed(): number {
    return this.pushed;
  }

  /** 编码器输入已产出的帧数（0..totalSamples） */
  get emittedFrames(): number {
    return Math.min(this.layout.totalSamples, Math.max(0, this.cursor - this.contentOffsetFrames));
  }

  get finished(): boolean {
    return this.cursor >= this.endCursor;
  }

  /** 已 push 但还没释放的场景数（调试/测试用） */
  get activeSceneCount(): number {
    return this.active.length;
  }

  /** 场景 PCM 就绪。index 必须按 0,1,2... 顺序；pcm 为交错双声道，长度 = totalFrames*2。 */
  pushScene(index: number, pcm: Float32Array): void {
    if (index !== this.pushed) throw new Error(`StreamingSceneMixer: 场景顺序错误，期望 ${this.pushed} 收到 ${index}`);
    const span = this.layout.spans[index];
    if (!span) throw new Error(`StreamingSceneMixer: 无场景 ${index}`);
    if (pcm.length < span.totalFrames * CHANNELS) {
      throw new Error(
        `StreamingSceneMixer: 场景 ${index} PCM 长度不足 ${pcm.length} < ${span.totalFrames * CHANNELS}`,
      );
    }
    this.active.push({ index, span, pcm });
    this.pushed = index + 1;
  }

  private safeEnd(): number {
    // 尚未 push 的下一场景起点之前，输出已经确定（未来场景不会覆盖更早的帧）。
    // 全部场景都 push 之后一直产到 endCursor：contentOffset>0 时尾部多出的 offset 帧为静音（编码器预置补偿）。
    if (this.pushed >= this.sceneCount) return this.endCursor;
    return Math.min(this.layout.spans[this.pushed].startSample, this.endCursor);
  }

  private prune(): void {
    if (!this.active.length) return;
    const c = this.cursor;
    this.active = this.active.filter((s) => s.span.startSample + s.span.totalFrames > c);
  }

  /**
   * 拉取下一个输出块到 out（交错，长度至少 blockFrames*2）。返回帧数；
   * 0 表示当前没有足够数据，需要继续 pushScene（或已 finished）。
   * 除最后一块外总是满 blockFrames 帧；最后一块可能不足。
   */
  pullBlock(out: Float32Array): number {
    if (this.cursor >= this.endCursor) return 0;
    const safe = this.safeEnd();
    if (this.cursor >= safe) return 0;
    let n = Math.min(this.blockFrames, safe - this.cursor);
    // 还有场景没 push 且当前只够半块时先等下一个场景，保持除最后一块外都是满块
    if (n < this.blockFrames && this.pushed < this.sceneCount) return 0;
    if (out.length < n * CHANNELS) throw new Error("StreamingSceneMixer: 输出缓冲太小");
    this.prune();
    out.fill(0, 0, n * CHANNELS);
    accumulateBlock(out, this.cursor, n, this.active, this.layout.transitionFrames, this.sceneCount);
    for (let i = 0; i < n * CHANNELS; i++) out[i] = Math.tanh(out[i]);
    this.cursor += n;
    this.prune(); // 已播完的场景 PCM 立即释放
    return n;
  }
}

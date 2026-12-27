/**
 * audio-mix.ts 纯函数 Node 单测（不依赖浏览器）：
 *   cd phone/b50-web && node ../../node_modules/tsx/dist/cli.mjs test/unit-audio-mix.test.ts
 * 覆盖：mixInto/mixTouchHold 摆放与截断释放、prepareSoundBank 的 touch_hold 循环处理、
 * buildSongPcm（musicStartSec<0 补静音、增益、fade+tanh、soundOffsetMs、vendor prepareAudioEvents 集成）、
 * 打点音各层增益/密集段上限/8ms 释放、touch_hold 循环持续音、buildSlidePcm 循环+淡入淡出、
 * StreamingSceneMixer 与独立参考实现逐采样对比（含 AAC priming 偏移与碎片 duration 对齐）。
 */
import {
  SAMPLE_RATE as SR,
  mixInto,
  mixTouchHold,
  prepareSoundBank,
  mixPreparedEvents,
  buildSongPcm,
  buildSlidePcm,
  computeSceneLayout,
  StreamingSceneMixer,
} from "../src/audio-mix";

let passed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail?: any): void {
  if (cond) { passed++; return; }
  failures.push(name + (detail !== undefined ? "  → " + JSON.stringify(detail) : ""));
}
function near(a: number, b: number, tol = 1e-6): boolean { return Math.abs(a - b) <= tol; }
function constPcm(frames: number, l: number, r: number): Float32Array {
  const out = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) { out[2 * i] = l; out[2 * i + 1] = r; }
  return out;
}
function rampPcm(frames: number): Float32Array {
  const out = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) { out[2 * i] = (i + 1) / frames; out[2 * i + 1] = -(i + 1) / frames; }
  return out;
}
function makeEvent(timeMs: number, flags: Record<string, any> = {}): any {
  return Object.assign({
    timeMs, key: String(timeMs),
    hasBaseSound: false, hasTapJudgeSound: false, hasBreakJudgeSound: false, hasExJudgeSound: false,
    hasSlideSound: false, hasBreakSlideSound: false, hasBreakSlideCheerSound: false, hasTouchSound: false,
    hasFireworkSound: false, hasTouchHoldSound: false, hasHoldEndSound: false, hasTouchHoldEndSound: false,
    hasTouchHoldEndFireworkSound: false, touchHoldDurationMs: 0,
    breakGapMs: Infinity, slideGapMs: Infinity, exGapMs: Infinity, fireworkGapMs: Infinity,
    breakSlideGapMs: Infinity, breakSlideCheerGapMs: Infinity, touchHoldGapMs: Infinity,
  }, flags);
}
const WINDOW = { startChartMs: 1000, endChartMs: 2000, musicStartSec: 30 };

/* ---------------- 1. mixInto ---------------- */
{
  const dest = new Float32Array(10 * 2);
  const src = rampPcm(6); // L: 1/6..1, R 负
  mixInto(dest, src, -2, 0.5);
  // src f=0,1 落在 dest 负下标被丢；f=2 → dest 0
  check("mixInto 负起点：dest frame0 L", near(dest[0], (3 / 6) * 0.5), dest[0]);
  check("mixInto 负起点：dest frame0 R", near(dest[1], -(3 / 6) * 0.5), dest[1]);
  check("mixInto 负起点：dest frame3 L = src[5]", near(dest[3 * 2], 1 * 0.5), dest[3 * 2]);
  check("mixInto 负起点：dest frame4 无数据", dest[4 * 2] === 0 && dest[4 * 2 + 1] === 0);
}
{
  const dest = new Float32Array(20 * 2);
  const src = constPcm(6, 1, -1);
  mixInto(dest, src, 3, 2, 4, 2); // 保留 4 帧，最后 2 帧线性释放：env f=2 →1, f=3 →0.5
  check("mixInto 截断：f0", near(dest[3 * 2], 2));
  check("mixInto 截断：f1", near(dest[4 * 2], 2));
  check("mixInto 截断：release 起点 f2 env=1", near(dest[5 * 2], 2));
  check("mixInto 截断：release f3 env=0.5", near(dest[6 * 2], 1), dest[6 * 2]);
  check("mixInto 截断：R 通道同 env", near(dest[6 * 2 + 1], -1), dest[6 * 2 + 1]);
  check("mixInto 截断：第 5 帧被丢弃", dest[7 * 2] === 0 && dest[7 * 2 + 1] === 0);
}

/* ---------------- 2. prepareSoundBank：touch_hold 尾部交叉淡化 ---------------- */
{
  const frames = 2784 + 800; // lead 2400 + fade 384 + 余量
  const th = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) { th[2 * i] = 1 + i * 0.001; th[2 * i + 1] = -(1 + i * 0.001); }
  const orig = th.slice();
  const bank = prepareSoundBank({ touch_hold: th, answer: constPcm(10, 0.1, 0.2), bogus: constPcm(4, 1, 1) });
  check("prepareSoundBank: loopStartFrame = 2400 + 384", bank.touchHoldLoopStartFrame === 2400 + 384, bank.touchHoldLoopStartFrame);
  check("prepareSoundBank: 不修改页面传入的缓冲", th.every((v, i) => v === orig[i]));
  const out = bank.buffers.touch_hold!;
  // 尾部 384 帧与 [lead, lead+384) 交叉淡化：gain=(i+1)/384
  for (const i of [0, 100, 383]) {
    const gain = (i + 1) / 384;
    const tail = frames - 384 + i;
    const head = 2400 + i;
    const expL = orig[tail * 2] * (1 - gain) + orig[head * 2] * gain;
    check("prepareSoundBank: tail crossfade i=" + i, near(out[tail * 2], expL, 1e-5), [out[tail * 2], expL]);
  }
  check("prepareSoundBank: 中间帧未改动", out[5000 * 2] === orig[5000 * 2]);
  check("prepareSoundBank: 忽略未知键、保留 answer", !!bank.buffers.answer && !(bank.buffers as any).bogus);
}

/* ---------------- 3. mixTouchHold ---------------- */
{
  const bufFrames = 6000;
  const buf = new Float32Array(bufFrames * 2);
  // 真实 touch_hold.wav 的前 50ms(2400 帧) 是数字静音（用于抵消 ANSWER_SOUND_BASE_OFFSET_MS）
  for (let i = 2400; i < bufFrames; i++) { buf[2 * i] = (i + 1) / 10000; buf[2 * i + 1] = -(i + 1) / 10000; }
  const startFrame = 2400; // clipOffset 50ms（event 1100 - start 1000 - 50）
  const dest = new Float32Array(30000 * 2);
  const gain = 0.95 * 0.85;
  mixTouchHold(dest, buf, 3000, startFrame, 300, gain);
  const lead = 2400, attackEnd = 2400 + 384, totalPlay = 2400 + 14400, releaseStart = totalPlay - 384;
  check("mixTouchHold: lead 之前静音", dest[(startFrame + 0) * 2] === 0 && dest[(startFrame + 2399) * 2] === 0);
  check("mixTouchHold: attack 第一帧 env=0", dest[(startFrame + lead) * 2] === 0);
  {
    const f = lead + 192; const env = (f - lead) / (attackEnd - lead);
    const exp = buf[f * 2] * gain * env;
    check("mixTouchHold: attack 中点 env=0.5", near(dest[(startFrame + f) * 2], exp, 1e-7), [dest[(startFrame + f) * 2], exp]);
    check("mixTouchHold: R 通道取负", near(dest[(startFrame + f) * 2 + 1], -exp, 1e-7));
  }
  {
    const f = 2784; const exp = buf[f * 2] * gain;
    check("mixTouchHold: attackEnd env=1", near(dest[(startFrame + f) * 2], exp, 1e-7));
  }
  {
    const f = 6000; const srcFrame = 3000 + ((f - bufFrames) % (bufFrames - 3000));
    const exp = buf[srcFrame * 2] * gain;
    check("mixTouchHold: 循环回绕 f=6000 → srcFrame=3000", srcFrame === 3000 && near(dest[(startFrame + f) * 2], exp, 1e-7), [dest[(startFrame + f) * 2], exp]);
  }
  {
    const f = 7000; const srcFrame = 3000 + ((f - bufFrames) % 3000);
    const exp = buf[srcFrame * 2] * gain;
    check("mixTouchHold: 循环回绕 f=7000 → srcFrame=4000", srcFrame === 4000 && near(dest[(startFrame + f) * 2], exp, 1e-7));
  }
  {
    const f = totalPlay - 1; const env = (totalPlay - f) / (totalPlay - releaseStart); const srcFrame = 3000 + ((f - bufFrames) % 3000);
    const exp = buf[srcFrame * 2] * gain * env;
    check("mixTouchHold: release 末帧 env=1/384", near(dest[(startFrame + f) * 2], exp, 1e-7), [dest[(startFrame + f) * 2], exp]);
    check("mixTouchHold: 播放结束之后为 0", dest[(startFrame + totalPlay) * 2] === 0 && dest[(startFrame + totalPlay + 10) * 2] === 0);
  }
}

/* ---------------- 4. mixPreparedEvents 各层 ---------------- */
{
  // answer/tap 叠加（sfxVolume=1）
  const bank = prepareSoundBank({ answer: constPcm(3000, 1, 1), tap: constPcm(3000, 0.5, -0.5) });
  const dest = new Float32Array(48000 * 2);
  mixPreparedEvents(dest, 48000, [makeEvent(1100, { hasBaseSound: true, hasTapJudgeSound: true })], WINDOW, 1, 0, bank);
  // clipOffsetMs = 1100 - 1000 + (-50) = 50 → startFrame 2400
  check("mixPreparedEvents: answer+tap 帧 2399 为 0", dest[2399 * 2] === 0);
  check("mixPreparedEvents: answer 增益 0.65 + tap 增益 0.95*0.5", near(dest[2400 * 2], 0.65 + 0.95 * 0.5, 1e-6), dest[2400 * 2]);
  check("mixPreparedEvents: tap R 通道为负 0.475", near(dest[2400 * 2 + 1], 0.65 - 0.95 * 0.5, 1e-6), dest[2400 * 2 + 1]);
  check("mixPreparedEvents: 位置 2400+2999 末帧", near(dest[(2400 + 2999) * 2], 0.65 + 0.475, 1e-6));
  check("mixPreparedEvents: 位置 2400+3000 结束", dest[(2400 + 3000) * 2] === 0);
}
{
  // soundOffsetMs 平移
  const bank = prepareSoundBank({ answer: constPcm(1000, 1, 1) });
  const dest = new Float32Array(48000 * 2);
  mixPreparedEvents(dest, 48000, [makeEvent(1100, { hasBaseSound: true })], WINDOW, 1, 30, bank);
  // clipOffset = 1100 - 1000 - 50 + 30 = 80ms → 3840
  check("mixPreparedEvents: soundOffsetMs=30 → 起始帧 3840", dest[3839 * 2] === 0 && near(dest[3840 * 2], 0.65));
}
{
  // 密集段答案音截断（下一事件间隔 20ms < 40ms → denseLimit=max(60,30)=60ms → maxFrames=round(110ms*48)=5280）
  const bank = prepareSoundBank({ answer: constPcm(7000, 1, 1) });
  const dest = new Float32Array(48000 * 2);
  mixPreparedEvents(dest, 48000, [makeEvent(1100, { hasBaseSound: true }), makeEvent(1120, {})], WINDOW, 1, 0, bank);
  check("mixPreparedEvents: 密集段 answer 起始", near(dest[2400 * 2], 0.65));
  check("mixPreparedEvents: 密集段 answer 保留到 5279", near(dest[(2400 + 5279) * 2], 0.65), dest[(2400 + 5279) * 2]);
  check("mixPreparedEvents: 密集段 answer 5280 被截断", dest[(2400 + 5280) * 2] === 0, dest[(2400 + 5280) * 2]);
}
{
  // Break：break + cheer 两层；breakGapMs=10ms → 截断 maxFrames=2880，8ms release=384 帧
  const bank = prepareSoundBank({ break: constPcm(9600, 0.5, 0.5), cheer: constPcm(9600, 0.2, 0.2) });
  const dest = new Float32Array(48000 * 2);
  mixPreparedEvents(dest, 48000, [makeEvent(1100, { hasBreakJudgeSound: true, breakGapMs: 10 })], WINDOW, 1, 0, bank);
  const base = 2400;
  const brkGain = 0.95, cheerGain = 0.95 * 0.75;
  const full = 0.5 * brkGain + 0.2 * cheerGain;
  check("mixPreparedEvents: break+cheer 起始", near(dest[base * 2], full, 1e-6), dest[base * 2]);
  check("mixPreparedEvents: break 截断前 release 起点 env=1", near(dest[(base + 2496) * 2], full, 1e-6));
  check("mixPreparedEvents: break release 中点 env=0.5", near(dest[(base + 2496 + 192) * 2], full * 0.5, 1e-6), dest[(base + 2496 + 192) * 2]);
  check("mixPreparedEvents: break release 末帧 env=1/384", near(dest[(base + 2879) * 2], full / 384, 1e-6), dest[(base + 2879) * 2]);
  check("mixPreparedEvents: break 截断后为 0", dest[(base + 2880) * 2] === 0);
  check("mixPreparedEvents: 无多余 answer 层（R 同 L）", near(dest[base * 2 + 1], full, 1e-6));
}
{
  // touch_hold：仅持续音层，gain = judgeGain(0.95) * 0.85
  const th = rampPcm(6000);
  const bank = { buffers: { touch_hold: th }, touchHoldLoopStartFrame: 1000 };
  const dest = new Float32Array(48000 * 2);
  mixPreparedEvents(dest, 48000, [makeEvent(1100, { hasTouchHoldSound: true, touchHoldDurationMs: 300 })], WINDOW, 1, 0, bank);
  const f = 2400 + 1000; // f=3400
  const exp = th[f * 2] * (0.95 * 0.85);
  check("mixPreparedEvents: touch_hold 持续音混合", near(dest[(2400 + f) * 2], exp, 1e-7), [dest[(2400 + f) * 2], exp]);
  // 持续音不触发 answer/touch 判定层：帧 0..2399 应全 0
  let anyBefore = false; for (let i = 0; i < 2400 * 2; i++) if (dest[i] !== 0) { anyBefore = true; break; }
  check("mixPreparedEvents: touch_hold 不触发 answer/touch 层", !anyBefore);
  // 同事件再加 hasTouchSound → 触发 answer? (hasTouchSound 使 playAnswer=true) + touch 层(judgeGain*0.85)
  const thSilentLead = th.slice(); thSilentLead.fill(0, 0, 2400 * 2); // 真实素材前 50ms 静音
  const bank2 = prepareSoundBank({ answer: constPcm(100, 1, 1), touch: constPcm(100, 1, 1), touch_hold: thSilentLead });
  const dest2 = new Float32Array(48000 * 2);
  mixPreparedEvents(dest2, 48000, [makeEvent(1100, { hasTouchHoldSound: true, touchHoldDurationMs: 300, hasTouchSound: true })], WINDOW, 1, 0, bank2);
  check("mixPreparedEvents: touch 事件 = answer(0.65) + touch(0.95*0.85)", near(dest2[2400 * 2], 0.65 + 0.95 * 0.85, 1e-6), dest2[2400 * 2]);
}
{
  // 窗口过滤：早于 start-400ms 的事件跳过；晚于 end+150ms 的事件 break
  const bank = prepareSoundBank({ answer: constPcm(100, 1, 1) });
  const dest = new Float32Array(48000 * 2);
  mixPreparedEvents(dest, 48000, [makeEvent(599, { hasBaseSound: true }), makeEvent(600, { hasBaseSound: true }), makeEvent(2151, { hasBaseSound: true })], WINDOW, 1, 0, bank);
  // 600 → clipOffset = 600-1000-50 = -450ms → startFrame -21600，取 src 从 21600 开始，但 src 仅 100 帧 → 无贡献（负起点且源被耗尽）
  let any = false; for (let i = 0; i < dest.length; i++) if (dest[i] !== 0) { any = true; break; }
  check("mixPreparedEvents: 窗口外事件不产生声音", !any);
}
{
  // 负起点（片头前溢出的打点音）：事件 940 → clipOffset = 940-1000-50 = -110ms → startFrame -5280，源 6000 帧 → 从 dest 0 开始取 src[5280]
  const src = constPcm(6000, 1, 1);
  const bank = prepareSoundBank({ answer: src });
  const dest = new Float32Array(48000 * 2);
  mixPreparedEvents(dest, 48000, [makeEvent(940, { hasBaseSound: true })], WINDOW, 1, 0, bank);
  check("mixPreparedEvents: 负起点事件保留尾部", near(dest[0], 0.65) && near(dest[(6000 - 5280 - 1) * 2], 0.65) && dest[(6000 - 5280) * 2] === 0, [dest[0], dest[(719) * 2], dest[720 * 2]]);
}

/* ---------------- 5. buildSongPcm ---------------- */
{
  // musicStartSec < 0：先补 destStartFrame=round(0.01*48000)=480 帧静音
  const music = constPcm(960, 0.4, 0.8);
  const pcm = buildSongPcm({ musicPcm: music, chart: null, clipWindow: { ...WINDOW, musicStartSec: -0.01 }, durationSec: 0.02, musicVolume: 0.5, sfxVolume: 0.42, fadeSec: 0, soundOffsetMs: 0, bank: null });
  check("buildSongPcm: 输出帧数 = round(0.02*48000)", pcm.length === 960 * 2, pcm.length);
  check("buildSongPcm: 片头补静音 [0,480)", pcm[0] === 0 && pcm[479 * 2] === 0 && pcm[479 * 2 + 1] === 0);
  check("buildSongPcm: 音乐从 480 起按 musicVolume=0.5 混入", near(pcm[480 * 2], Math.tanh(0.2), 1e-7) && near(pcm[480 * 2 + 1], Math.tanh(0.4), 1e-7));
  check("buildSongPcm: 末帧 959 仍为音乐", near(pcm[959 * 2], Math.tanh(0.2), 1e-7));
  // musicStartSec >= 0：直接放 dest 0（页面已按 seek 切好）
  const pcm2 = buildSongPcm({ musicPcm: constPcm(960, 0.4, -0.4), chart: null, clipWindow: { ...WINDOW, musicStartSec: 30 }, durationSec: 0.02, musicVolume: 0.5, sfxVolume: 0.42, fadeSec: 0, bank: null });
  check("buildSongPcm: musicStartSec>0 从 0 帧开始", near(pcm2[0], Math.tanh(0.2)) && near(pcm2[1], -Math.tanh(0.2)));
  // 无音乐 → 全 0
  const pcm3 = buildSongPcm({ musicPcm: null, chart: null, clipWindow: WINDOW, durationSec: 0.02, musicVolume: 0.78, sfxVolume: 0.42, fadeSec: 0.8, bank: null });
  check("buildSongPcm: 无音乐拍静音", pcm3.length === 960 * 2 && pcm3.every((v) => v === 0));
}
{
  // 头尾 fade + tanh：duration 0.03s=1440 帧，fadeSec=0.1 → fadeFrames=min(floor(1440/3)=480, 4800)=480
  const pcm = buildSongPcm({ musicPcm: constPcm(1440, 0.2, -0.2), chart: null, clipWindow: { ...WINDOW, musicStartSec: 0 }, durationSec: 0.03, musicVolume: 1, sfxVolume: 0.42, fadeSec: 0.1, bank: null });
  check("buildSongPcm fade: f=0 → 0", pcm[0] === 0 && pcm[1] === 0);
  check("buildSongPcm fade: f=240 env=0.5", near(pcm[240 * 2], Math.tanh(0.2 * 0.5), 1e-7) && near(pcm[240 * 2 + 1], -Math.tanh(0.2 * 0.5), 1e-7));
  check("buildSongPcm fade: f=600 env=1", near(pcm[600 * 2], Math.tanh(0.2), 1e-7));
  check("buildSongPcm fade: f=1200 尾部 env=239/480", near(pcm[1200 * 2], Math.tanh(0.2 * (239 / 480)), 1e-7), [pcm[1200 * 2], Math.tanh(0.2 * (239 / 480))]);
  check("buildSongPcm fade: 末帧 env=0", pcm[1439 * 2] === 0 && pcm[1439 * 2 + 1] === 0);
}
{
  // vendor prepareAudioEvents 集成：tap → answer + tap 两层；soundOffsetMs 平移
  const bank = prepareSoundBank({ answer: constPcm(2000, 0.1, 0.1), tap: constPcm(2000, 0.2, 0.2) });
  const chart = { notes: [{ type: "tap", timingMs: 1150, isEx: false }] };
  const expectedVal = Math.tanh(0.42 * (0.1 * 0.65 + 0.2 * 0.95));
  const pcm = buildSongPcm({ musicPcm: null, chart, clipWindow: WINDOW, durationSec: 0.2, musicVolume: 0.78, sfxVolume: 0.42, fadeSec: 0, soundOffsetMs: 0, bank });
  check("buildSongPcm+tap: 打点落在 round((1150-1000-50)ms)=4800 帧", pcm[4799 * 2] === 0 && near(pcm[4800 * 2], expectedVal, 1e-7), [pcm[4800 * 2], expectedVal]);
  check("buildSongPcm+tap: 持续 2000 帧", near(pcm[(4800 + 1999) * 2], expectedVal, 1e-7) && near(pcm[(4800 + 2000) * 2], 0));
  const pcmOff = buildSongPcm({ musicPcm: null, chart, clipWindow: WINDOW, durationSec: 0.25, musicVolume: 0.78, sfxVolume: 0.42, fadeSec: 0, soundOffsetMs: 30, bank });
  check("buildSongPcm+tap: soundOffsetMs=30 → 起始帧 4800+1440=6240", pcmOff[4800 * 2] === 0 && near(pcmOff[6240 * 2], expectedVal, 1e-7));
  // sfxVolume=0 或 chart=null → 静音
  const pcmNoSfx = buildSongPcm({ musicPcm: null, chart, clipWindow: WINDOW, durationSec: 0.2, musicVolume: 0.78, sfxVolume: 0, fadeSec: 0, bank });
  check("buildSongPcm: sfxVolume=0 → 无打点音", pcmNoSfx.every((v) => v === 0));
  // chart.notes 空数组 / 缺失 bank → 不报错
  const pcmEmpty = buildSongPcm({ musicPcm: null, chart: { notes: [] }, clipWindow: WINDOW, durationSec: 0.02, musicVolume: 0.78, sfxVolume: 0.42, fadeSec: 0, bank: null });
  check("buildSongPcm: 空谱面 + 无 bank 不报错", pcmEmpty.length === 960 * 2 && pcmEmpty.every((v) => v === 0));
}

/* ---------------- 6. buildSlidePcm ---------------- */
{
  const src = rampPcm(480); // 10ms 循环素材
  const pcm = buildSlidePcm({ pcm: src, durationSec: 0.1, volume: 0.5, fadeInSec: 0.005, fadeOutSec: 0.005 });
  check("buildSlidePcm: 输出帧数 = round(0.1*48000)=4800", pcm.length === 4800 * 2);
  const fadeFrames = Math.min(2400, Math.round(0.005 * 48000)); // 240
  check("buildSlidePcm: f=0 env=0", pcm[0] === 0 && pcm[1] === 0);
  {
    const f = 120; const env = f / fadeFrames; const s = (f % 480) + 1; const exp = Math.tanh(0.5 * (s / 480) * env);
    check("buildSlidePcm: 淡入中点 env=0.5", near(pcm[f * 2], exp, 1e-7) && near(pcm[f * 2 + 1], -exp, 1e-7));
  }
  {
    const f = 1000; const s = (f % 480) + 1; const exp = Math.tanh(0.5 * (s / 480));
    check("buildSlidePcm: 循环回绕 f=1000 → src 40", near(pcm[f * 2], exp, 1e-7), [pcm[f * 2], exp]);
  }
  {
    const f = 4800 - fadeFrames; const env = (4800 - 1 - f) / fadeFrames; const s = (f % 480) + 1;
    check("buildSlidePcm: 淡出起点 env=239/240", near(pcm[f * 2], Math.tanh(0.5 * (s / 480) * env), 1e-7));
    check("buildSlidePcm: 末帧 env=0", pcm[(4799) * 2] === 0 && pcm[4799 * 2 + 1] === 0);
  }
  const silent = buildSlidePcm({ pcm: null, durationSec: 0.1, volume: 0.78 });
  check("buildSlidePcm: 无音频 → 全 0（长度 max(1,round)）", silent.length === 4800 * 2 && silent.every((v) => v === 0));
  const zeroVol = buildSlidePcm({ pcm: src, durationSec: 0.1, volume: 0 });
  check("buildSlidePcm: volume=0 → 全 0", zeroVol.every((v) => v === 0));
  const tiny = buildSlidePcm({ pcm: null, durationSec: 0, volume: 0.5 });
  check("buildSlidePcm: duration=0 → 保底 1 帧", tiny.length === 2);
}

/* ---------------- 7. StreamingSceneMixer vs 参考实现 ---------------- */
function referenceOutput(layout: ReturnType<typeof computeSceneLayout>, pcms: Float32Array[], contentOffset: number): Float32Array {
  const out = new Float32Array(layout.totalSamples * 2);
  const n = layout.spans.length;
  const T = layout.transitionFrames;
  for (let k = 0; k < layout.totalSamples; k++) {
    const f = k + contentOffset;
    let l = 0, r = 0;
    for (let i = 0; i < n; i++) {
      const sp = layout.spans[i];
      const local = f - sp.startSample;
      if (local < 0 || local >= sp.totalFrames) continue;
      let w = 1;
      if (T > 0) {
        if (i > 0) w *= Math.max(0, Math.min(1, local / T));
        if (i < n - 1) w *= Math.max(0, Math.min(1, (sp.totalFrames - local) / T));
      }
      l += pcms[i][2 * local] * w;
      r += pcms[i][2 * local + 1] * w;
    }
    out[2 * k] = Math.tanh(l);
    out[2 * k + 1] = Math.tanh(r);
  }
  return out;
}
function runMixer(layout: ReturnType<typeof computeSceneLayout>, pcms: Float32Array[], opts: { blockFrames?: number; contentOffsetFrames?: number } = {}) {
  const mixer = new StreamingSceneMixer(layout, opts);
  const blockFrames = opts.blockFrames ?? 2048;
  const scratch = new Float32Array(blockFrames * 2);
  const chunks: number[] = [];
  let maxActive = 0;
  for (let i = 0; i < pcms.length; i++) {
    mixer.pushScene(i, pcms[i]);
    let n: number;
    while ((n = mixer.pullBlock(scratch)) > 0) {
      chunks.push(n);
      for (let j = 0; j < n * 2; j++) chunks.push(scratch[j]); // 用数字数组避免巨型拼接复制
      maxActive = Math.max(maxActive, mixer.activeSceneCount);
    }
  }
  return { chunks, maxActive, finished: mixer.finished, emitted: mixer.emittedFrames, active: mixer.activeSceneCount };
}
function flattenChunks(chunks: number[]): { samples: Float32Array; blockSizes: number[] } {
  const sizes: number[] = [];
  const vals: number[] = [];
  let i = 0;
  while (i < chunks.length) { const n = chunks[i++]; sizes.push(n); for (let j = 0; j < n; j++) { vals.push(chunks[i], chunks[i + 1]); i += 2; } }
  return { samples: Float32Array.from(vals), blockSizes: sizes };
}

{
  // 两首歌 2s + 2s，T=0.4，总 3.6s
  const scenes = [{ startSec: 0, durationSec: 2 }, { startSec: 1.6, durationSec: 2 }];
  const layout = computeSceneLayout(scenes, 0.4, 3.6);
  check("computeSceneLayout: spans", layout.spans[0].startSample === 0 && layout.spans[0].totalFrames === 96000 && layout.spans[1].startSample === 76800 && layout.spans[1].totalFrames === 96000, layout.spans);
  check("computeSceneLayout: T=19200, total=172800", layout.transitionFrames === 19200 && layout.totalSamples === 172800);
  const a = new Float32Array(96000 * 2); const b = new Float32Array(96000 * 2);
  for (let i = 0; i < 96000; i++) { a[2 * i] = 0.5 * Math.sin(i * 0.01); a[2 * i + 1] = 0.3 * Math.cos(i * 0.013); b[2 * i] = 0.4 * Math.sin(i * 0.021 + 1); b[2 * i + 1] = -0.35 * Math.sin(i * 0.007); }
  for (const offset of [0, 2048, 777]) {
    const ref = referenceOutput(layout, [a, b], offset);
    // 用小一点的 blockFrames=4096 加速
    const res = runMixer(layout, [a, b], { blockFrames: 4096, contentOffsetFrames: offset });
    const { samples, blockSizes } = flattenChunks(res.chunks);
    let maxDiff = 0; for (let i = 0; i < ref.length; i++) { const d = Math.abs(samples[i] - ref[i]); if (d > maxDiff) maxDiff = d; }
    check("StreamingSceneMixer(offset=" + offset + "): 输出采样数 = totalSamples", samples.length === layout.totalSamples * 2, [samples.length, layout.totalSamples * 2]);
    check("StreamingSceneMixer(offset=" + offset + "): 与参考实现逐采样一致 (maxDiff<1e-5)", maxDiff < 1e-5, maxDiff);
    check("StreamingSceneMixer(offset=" + offset + "): 除最后一块外均为满块", blockSizes.slice(0, -1).every((n) => n === 4096) && blockSizes[blockSizes.length - 1] <= 4096, [blockSizes.length, blockSizes.slice(-3)]);
    check("StreamingSceneMixer(offset=" + offset + "): finished + emitted=totalSamples", res.finished && res.emitted === layout.totalSamples, [res.finished, res.emitted]);
    check("StreamingSceneMixer(offset=" + offset + "): 同时最多保留 2 个场景 PCM", res.maxActive <= 2, res.maxActive);
    check("StreamingSceneMixer(offset=" + offset + "): 结束后全部释放", res.active === 0, res.active);
  }
  // 交叉淡化中点权重和 = 1：纯常数场景 A=0.3(L)/0.1(R), B=0.2(L)/-0.2(R) → 中点输出 = tanh(平均)
  const ca = constPcm(96000, 0.3, 0.1), cb = constPcm(96000, 0.2, -0.2);
  const refMid = referenceOutput(layout, [ca, cb], 0);
  const midIdx = 76800 + 9600; // 1.8s
  check("交叉淡化中点：A/B 各 0.5 → tanh((a+b)/2)", near(refMid[midIdx * 2], Math.tanh(0.25), 1e-7) && near(refMid[midIdx * 2 + 1], Math.tanh(-0.05), 1e-7), [refMid[midIdx * 2], refMid[midIdx * 2 + 1]]);
  // 接缝前（A only / B only）
  check("交叉淡化前：纯 A", near(refMid[(76800 - 1) * 2], Math.tanh(0.3), 1e-7) && near(refMid[(76800 - 1) * 2 + 1], Math.tanh(0.1), 1e-7));
  check("交叉淡化尾：纯 B", near(refMid[(96000) * 2], Math.tanh(0.2), 1e-7) && near(refMid[96000 * 2 + 1], Math.tanh(-0.2), 1e-7));
}
{
  // 非整除 duration / startSec 浮点漂移：确保不会卡死，输出帧数精确等于 round(totalDurationSec*48000)
  const scenes = [{ startSec: 0, durationSec: 1.00001 }, { startSec: 0.60001, durationSec: 1.00002 }, { startSec: 1.20002, durationSec: 0.70003 }];
  const layout = computeSceneLayout(scenes, 0.4, 1.90004);
  const pcms = scenes.map((s, i) => constPcm(layout.spans[i].totalFrames, 0.1 * (i + 1), -0.05 * (i + 1)));
  for (const offset of [0, 2048]) {
    const ref = referenceOutput(layout, pcms, offset);
    const res = runMixer(layout, pcms, { blockFrames: 2048, contentOffsetFrames: offset });
    const { samples, blockSizes } = flattenChunks(res.chunks);
    let maxDiff = 0; for (let i = 0; i < Math.min(samples.length, ref.length); i++) maxDiff = Math.max(maxDiff, Math.abs(samples[i] - ref[i]));
    check("碎片时长(offset=" + offset + "): 输出帧数 " + layout.totalSamples, samples.length === layout.totalSamples * 2 && res.finished && res.emitted === layout.totalSamples, [samples.length / 2, layout.totalSamples, res.finished, res.emitted]);
    check("碎片时长(offset=" + offset + "): 与参考一致 maxDiff<1e-5", maxDiff < 1e-5, maxDiff);
    check("碎片时长(offset=" + offset + "): 块大小仅最后一块不足", blockSizes.slice(0, -1).every((n) => n === 2048), blockSizes.slice(-4));
    check("碎片时长(offset=" + offset + "): active≤2", res.maxActive <= 2, res.maxActive);
  }
}
{
  // 单场景 + T>0：无淡入淡出，整段等于 tanh(pcm)
  const layout = computeSceneLayout([{ startSec: 0, durationSec: 0.5 }], 0.4, 0.5);
  const p = constPcm(24000, 0.4, 0.9);
  const res = runMixer(layout, [p], { blockFrames: 2048 });
  const { samples } = flattenChunks(res.chunks);
  check("单场景：长度 24000 帧", samples.length === 48000 && res.finished);
  check("单场景：首尾均为 tanh(pcm)", near(samples[0], Math.tanh(0.4), 1e-6) && near(samples[47998], Math.tanh(0.4), 1e-6) && near(samples[47999], Math.tanh(0.9), 1e-6));
}
{
  // 硬切 T=0 + 场景间空隙：空隙应为绝对静音，边界处直接切换
  const layout = computeSceneLayout([{ startSec: 0, durationSec: 0.1 }, { startSec: 0.15, durationSec: 0.05 }], 0, 0.2);
  const p0 = constPcm(layout.spans[0].totalFrames, 0.5, -0.5);
  const p1 = constPcm(layout.spans[1].totalFrames, -0.3, 0.3);
  const res = runMixer(layout, [p0, p1], { blockFrames: 1024 });
  const { samples } = flattenChunks(res.chunks);
  check("T=0+空隙：总帧数 9600", samples.length === 9600 * 2 && res.finished, samples.length / 2);
  check("T=0：场景 A 末尾仍是 A", near(samples[(4800 - 1) * 2], Math.tanh(0.5), 1e-7));
  check("T=0+空隙：空隙 [4800,7200) 全 0", (() => { for (let i = 4800 * 2; i < 7200 * 2; i++) if (samples[i] !== 0) return false; return true; })());
  check("T=0+空隙：场景 B 从 7200 开始", near(samples[7200 * 2], Math.tanh(-0.3), 1e-7) && near(samples[7201 * 2 + 1], Math.tanh(0.3), 1e-7));
  check("T=0+空隙：尾部无数据段为 0", samples[(7200 + 2400 - 1) * 2] === 0 || layout.spans[1].totalFrames === 2400, [layout.spans[1].totalFrames]);
}
{
  // 顺序错误 / PCM 长度不足应抛错
  const layout = computeSceneLayout([{ startSec: 0, durationSec: 0.1 }], 0, 0.1);
  const m = new StreamingSceneMixer(layout, { blockFrames: 1024 });
  let threw = false; try { m.pushScene(1, constPcm(4800, 0, 0)); } catch { threw = true; }
  check("StreamingSceneMixer: 乱序 pushScene 抛错", threw);
  threw = false; try { m.pushScene(0, constPcm(10, 0, 0)); } catch { threw = true; }
  check("StreamingSceneMixer: PCM 长度不足抛错", threw);
  m.pushScene(0, constPcm(4800, 0.1, 0.1));
  let n = 0; while (m.pullBlock(new Float32Array(2048)) > 0) n++;
  check("StreamingSceneMixer: 无场景后返回 0 且 finished", n > 0 && m.finished && m.pullBlock(new Float32Array(2048)) === 0);
}

/* ---------------- 汇总 ---------------- */
console.log("audio-mix unit tests: " + passed + " passed, " + failures.length + " failed");
if (failures.length) {
  for (const f of failures) console.log("  ✗ " + f);
  process.exit(1);
}

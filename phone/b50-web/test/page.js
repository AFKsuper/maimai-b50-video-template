/* B50 Worker 浏览器端测试页逻辑（模块脚本）。
 * 用真实 classic Worker 加载打包后的 b50-worker.js；页面负责：
 *  - 解码真实 /b50/sfx/*.wav 与 slide BGM（OfflineAudioContext 48k → 交错双声道 Float32Array）
 *  - 歌曲音乐按请求合成已知频率正弦（440Hz/880Hz/…），便于成品 MP4 的频谱/交叉淡化验证
 *  - 收集 Worker 的 log / state / need-audio 轨迹与成品 MP4，POST 回测试 runner。
 */
const SR = 48000;
const SFX_FILES = {
  answer: "answer.wav", tap: "tap.wav", touch: "touch.wav", break: "break.wav", slide: "slide.wav",
  cheer: "cheer.wav", ex: "ex.wav", firework: "firework.wav", break_slide: "break_slide.wav",
  break_slide_cheer: "break_slide_cheer.wav", touch_hold: "touch_hold.wav",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const decodeCache = new Map();

async function getDecoded(url) {
  if (decodeCache.has(url)) return decodeCache.get(url);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error("fetch " + url + " → HTTP " + resp.status);
  const buf = await resp.arrayBuffer();
  const ctx = new OfflineAudioContext(2, 1, SR);
  const ab = await ctx.decodeAudioData(buf);
  decodeCache.set(url, ab);
  return ab;
}

function interleaveStereo(ab) {
  const n = ab.length;
  const ch = ab.numberOfChannels;
  const out = new Float32Array(n * 2);
  const L = ab.getChannelData(0);
  const R = ch > 1 ? ab.getChannelData(1) : L;
  for (let i = 0; i < n; i++) {
    out[2 * i] = L[i];
    out[2 * i + 1] = R[i];
  }
  return out;
}

function toBase64(bytes) {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

async function runCase(spec) {
  const rec = {
    name: spec.name,
    expected: spec.expected || {},
    logs: [],
    messages: [],
    needAudio: [],
    states: [],
    errors: [],
    file: spec.name + ".mp4",
    startedAt: Date.now(),
  };
  const t0 = performance.now();
  const worker = new Worker("/b50/b50-worker.js");
  let blobBuf = null;
  const done = new Promise((resolve) => {
    let resolved = false;
    const finish = (why) => {
      if (resolved) return;
      resolved = true;
      rec.endReason = why;
      rec.wallMs = Math.round(performance.now() - t0);
      resolve();
    };
    worker.onerror = (ev) => {
      rec.errors.push("worker.onerror: " + (ev.message || ev.type || "?"));
      finish("worker-error");
    };
    worker.onmessage = async (ev) => {
      const m = ev.data;
      if (!m || typeof m !== "object") return;
      if (m.type === "log") {
        rec.logs.push(m.message);
      } else if (m.type === "state") {
        rec.states.push({ at: Math.round(performance.now() - t0), phase: m.phase, frames: m.frames, totalFrames: m.totalFrames, bytes: m.bytes, error: m.error });
      } else if (m.type === "error") {
        rec.errors.push(String(m.error));
        finish("worker-error-message");
      } else if (m.type === "blob") {
        if (!(m.buffer instanceof ArrayBuffer)) {
          rec.errors.push("blob.buffer 不是 ArrayBuffer");
        } else {
          blobBuf = m.buffer;
          rec.blobMeta = { jobId: m.jobId, name: m.name, mime: m.mime, bytes: m.buffer.byteLength };
        }
        rec.messages.push({ type: "blob" });
        finish("blob");
      } else if (m.type === "need-audio") {
        rec.needAudio.push(
          m.kind === "song"
            ? { kind: "song", reqId: m.reqId, lxnsMusicId: m.lxnsMusicId, seekSec: m.seekSec, durationSec: m.durationSec }
            : m.kind === "slide"
              ? { kind: "slide", reqId: m.reqId, url: m.url }
              : { kind: m.kind, reqId: m.reqId },
        );
        handleNeedAudio(worker, rec, spec, m);
      }
    };
    setTimeout(() => finish("timeout"), spec.timeoutMs || 90000);
  });
  worker.postMessage(
    Object.assign(
      {
        type: "init",
        jobId: spec.jobId || "test_" + spec.name,
        name: spec.name + ".mp4",
        b50: spec.b50 || { schemaVersion: 2, user: { displayName: "Tester", rating: 15000 }, b15: [], b35: [], settings: spec.settings || {}, theme: {}, skin: { id: "scorehub-card" }, __mock: spec.mock },
        profile: spec.profile || { name: "test", width: 320, height: 180, fps: 15, bitrate: 500000, audioBitrate: 128000, clipDurationSec: 2, transitionDurationSec: 0.4 },
        origin: location.origin,
      },
      spec.init || {},
    ),
  );
  await done;
  await sleep(60); // 让 blob 之后的 state done 也有机会到达
  rec.statesAfterBlob = rec.states.filter((s) => s.phase === "done");
  worker.terminate();
  rec.elapsedMsAtEnd = Math.round(performance.now() - t0);
  rec.phases = [];
  for (const s of rec.states) if (rec.phases[rec.phases.length - 1] !== s.phase) rec.phases.push(s.phase);
  if (blobBuf) {
    rec.bytes = blobBuf.byteLength;
    const resp = await fetch("/__file?name=" + encodeURIComponent(rec.file), { method: "POST", body: toBase64(new Uint8Array(blobBuf)) });
    rec.saved = await resp.text();
  }
  return rec;
}

async function handleNeedAudio(worker, rec, spec, m) {
  const reply = (obj, transfer) => {
    try {
      worker.postMessage(Object.assign({ type: "audio", reqId: m.reqId }, obj), transfer || []);
    } catch (e) {
      rec.errors.push("postMessage audio reply 失败: " + e);
    }
  };
  try {
    if (m.kind === "sfx") {
      if (spec.sfxFail) {
        setTimeout(() => reply({ ok: false, error: "mock sfx failure" }), 10);
        return;
      }
      await sleep(spec.sfxDelayMs ?? 5);
      const buffers = {};
      const transfer = [];
      for (const [key, file] of Object.entries(SFX_FILES)) {
        if (spec.sfxMissing && spec.sfxMissing.includes(key)) continue;
        const ab = await getDecoded("/b50/sfx/" + file);
        const pcm = interleaveStereo(ab);
        buffers[key] = pcm;
        transfer.push(pcm.buffer);
      }
      rec.sfxDecoded = Object.keys(buffers).map((k) => k + ":" + buffers[k].length / 2);
      reply({ ok: true, buffers }, transfer);
      return;
    }
    if (m.kind === "song") {
      if (spec.songTimeouts && spec.songTimeouts.includes(m.lxnsMusicId)) {
        // 故意不回复，验证 Worker 的超时降级
        return;
      }
      if (spec.songFails && spec.songFails.includes(m.lxnsMusicId)) {
        await sleep(spec.songDelayMs ?? 20);
        reply({ ok: false, error: "mock music failure" });
        return;
      }
      await sleep(spec.songDelayMs ?? 25);
      const FREQ = { 1001: 440, 1002: 880, 1003: 660, 1004: 523.25, 1005: 700 };
      const freq = FREQ[m.lxnsMusicId] || 550;
      const frames = Math.max(1, Math.round(m.durationSec * SR));
      const pcm = new Float32Array(frames * 2);
      for (let i = 0; i < frames; i++) {
        const v = 0.3 * Math.sin((2 * Math.PI * freq * i) / SR);
        pcm[2 * i] = v;
        pcm[2 * i + 1] = v;
      }
      rec.songSynth = (rec.songSynth || []).concat([{ lxnsMusicId: m.lxnsMusicId, freq, frames }]);
      reply({ ok: true, channels: pcm }, [pcm.buffer]);
      return;
    }
    if (m.kind === "slide") {
      if (spec.slideFail) {
        await sleep(10);
        reply({ ok: false, error: "mock slide failure" });
        return;
      }
      if (!m.url || m.url.indexOf("/b50/skins/") !== 0) throw new Error("slide url 未归一化: " + m.url);
      const ab = await getDecoded(m.url);
      const pcm = interleaveStereo(ab);
      rec.slideDecoded = { url: m.url, frames: ab.length, channels: ab.numberOfChannels, sampleRate: ab.sampleRate };
      reply({ ok: true, channels: pcm }, [pcm.buffer]);
      return;
    }
    reply({ ok: false, error: "unknown kind " + m.kind });
  } catch (e) {
    rec.errors.push("handleNeedAudio(" + m.kind + "): " + String((e && e.stack) || e));
    reply({ ok: false, error: String((e && e.message) || e) });
  }
}

function buildCases() {
  const profile = { name: "test", width: 320, height: 180, fps: 15, bitrate: 500000, audioBitrate: 128000, clipDurationSec: 2, transitionDurationSec: 0.4 };
  const songA = { kind: "song", durationSec: 2.0, lxnsMusicId: 1001, title: "Mock Song A", musicStartSec: 30.0, startChartMs: 10000 };
  const songB = { kind: "song", durationSec: 2.0, lxnsMusicId: 1002, title: "Mock Song B", musicStartSec: 30.0, startChartMs: 10000 };
  const cases = [];
  cases.push({
    name: "two-songs-aac",
    profile,
    init: { forceAudioCodec: "aac" },
    mock: { transitionSec: 0.4, scenes: [songA, songB] },
    settings: { audioFadeSec: 0.25 },
    expected: { durationSec: 3.6, frames: 54, width: 320, height: 180, fps: 15, audioCodec: "aac", hasAudio: true },
  });
  cases.push({
    name: "two-songs-opus",
    profile,
    init: { forceAudioCodec: "opus" },
    mock: { transitionSec: 0.4, scenes: [songA, songB] },
    settings: { audioFadeSec: 0.25 },
    expected: { durationSec: 3.6, frames: 54, width: 320, height: 180, fps: 15, audioCodec: "opus", hasAudio: true },
  });
  // 模拟 Android WebView 旧版 AAC 编码器 +2048 采样预置延迟：worker 自检到 delta 后应把混音整体提前对齐。
  // 这里用 init.aacPrimingFrames=2048 跳过运行时自检，直接验证补偿路径（输出 Y[m] = 内容 C[m]）。
  cases.push({
    name: "two-songs-aac-priming2048",
    profile,
    init: { forceAudioCodec: "aac", aacPrimingFrames: 2048 },
    mock: { transitionSec: 0.4, scenes: [songA, songB] },
    settings: { audioFadeSec: 0.25 },
    expected: { durationSec: 3.6, frames: 54, width: 320, height: 180, fps: 15, audioCodec: "aac", hasAudio: true },
  });
  cases.push({
    name: "slide-song-fallback",
    profile,
    init: { forceAudioCodec: "aac" },
    mock: {
      transitionSec: 0.4,
      skinId: "scorehub-card",
      scenes: [
        { kind: "slide", durationSec: 1.2, bgm: "opening", title: "Mock OP" },
        {
          kind: "song",
          durationSec: 2.0,
          lxnsMusicId: 1003,
          title: "Mock Song C（音乐获取失败）",
          musicStartSec: 30.0,
          startChartMs: 10000,
          notes: [
            { type: "tap", t: 10100 },
            { type: "break", t: 10350 },
            { type: "touch", t: 10600, hasFirework: true },
            { type: "touch-hold-start", t: 10900, durationMs: 350 },
            { type: "slide", t: 11400, durationMs: 250, delayMs: 0, isStartBreak: true },
          ],
        },
      ],
    },
    songFails: [1003],
    expected: { durationSec: 2.8, frames: 42, width: 320, height: 180, fps: 15, audioCodec: "aac", hasAudio: true, slideUrl: "/b50/skins/maigen-circle/assets/audio/opening.m4a" },
  });
  cases.push({
    name: "silent-video",
    profile,
    init: { forceAudioCodec: "none" },
    mock: { transitionSec: 0.4, scenes: [{ kind: "song", durationSec: 1.0, lxnsMusicId: 1004, title: "Mock Silent" }] },
    expected: { durationSec: 1.0, frames: 15, width: 320, height: 180, fps: 15, hasAudio: false },
  });
  cases.push({
    name: "song-timeout-sfx-only",
    profile,
    init: { audioTimeoutMs: 350 }, // 不指定 forceAudioCodec：走默认选型（AAC 优先）
    mock: {
      transitionSec: 0.4,
      scenes: [
        {
          kind: "song",
          durationSec: 1.0,
          lxnsMusicId: 1005,
          title: "Mock Timeout",
          musicStartSec: 12.5,
          startChartMs: 5000,
          notes: [{ type: "tap", t: 5150 }, { type: "break", t: 5500 }, { type: "tap", t: 5900 }],
        },
      ],
    },
    songTimeouts: [1005],
    expected: { durationSec: 1.0, frames: 15, width: 320, height: 180, fps: 15, hasAudio: true, audioCodec: "aac" },
  });
  cases.push({
    name: "sfx-fail-opus",
    profile,
    init: { forceAudioCodec: "opus" },
    mock: { transitionSec: 0.4, scenes: [{ kind: "song", durationSec: 1.0, lxnsMusicId: 1001, title: "Mock Song No SFX", musicStartSec: 30 }] },
    sfxFail: true,
    expected: { durationSec: 1.0, frames: 15, width: 320, height: 180, fps: 15, audioCodec: "opus", hasAudio: true },
  });
  return cases;
}

/** 真实 render-core 冒烟：仅一张 OP 幻灯片 + 皮肤 BGM（不需要谱面/曲绘代理） */
function buildRealCases() {
  return [
    {
      name: "real-slide-smoke",
      profile: { name: "test", width: 640, height: 360, fps: 15, bitrate: 600000, audioBitrate: 128000, clipDurationSec: 2, transitionDurationSec: 0.4 },
      init: { forceAudioCodec: "aac" },
      b50: {
        schemaVersion: 2,
        generatedAt: "2026-12-27T00:00:00.000Z",
        user: { displayName: "Tester", username: "tester", rating: 15000, b15Sum: 10000, b35Sum: 5000 },
        settings: { audioFadeSec: 0.25 },
        theme: { preset: "scorehub-card" },
        skin: { id: "scorehub-card" },
        slides: [{ id: "slide_intro", title: "Real Core Smoke", subtitle: "真实 render-core 幻灯片冒烟", durationSec: 1.2, bgm: "opening" }],
        timeline: [{ type: "slide", slideId: "slide_intro" }],
        b15: [],
        b35: [],
      },
      expected: { durationSec: 1.2, frames: 18, width: 640, height: 360, fps: 15, audioCodec: "aac", hasAudio: true },
    },
    {
      name: "real-song-smoke",
      profile: { name: "test", width: 640, height: 360, fps: 15, bitrate: 800000, audioBitrate: 128000, clipDurationSec: 2, transitionDurationSec: 0.4 },
      init: { forceAudioCodec: "aac" },
      b50: {
        schemaVersion: 2,
        generatedAt: "2026-12-27T00:00:00.000Z",
        user: { displayName: "Tester", username: "tester", rating: 15000, b15Sum: 10000, b35Sum: 5000 },
        settings: { audioFadeSec: 0.25 },
        theme: { preset: "maigen-prism" },
        skin: { id: "maigen-prism" },
        b15: [],
        b35: [
          {
            section: "b35", rank: 1, musicId: "1001", lxnsChartId: 2001, lxnsMusicId: 1001, chartIndex: 3, type: "dx",
            title: "Fixture Song", artist: "Tester", bpm: 150, version: "", level: "13", detailLevel: 13, charter: "",
            score: "1005000", achievement: 100.5, dxScore: 2000, dxScoreMax: 3000, fc: "fc", fs: null, rating: 15000,
          },
        ],
        timeline: [{ type: "song", section: "b35", musicId: "1001", chartIndex: 3 }],
      },
      expected: { durationSec: 2.0, frames: 30, width: 640, height: 360, fps: 15, audioCodec: "aac", hasAudio: true },
    },
  ];
}

async function main() {
  const summary = { ua: navigator.userAgent, cases: [], fatal: null };
  try {
    summary.audioSupport = {};
    for (const codec of ["mp4a.40.2", "opus"]) {
      try {
        const s = await AudioEncoder.isConfigSupported({ codec, sampleRate: SR, numberOfChannels: 2, bitrate: 128000 });
        summary.audioSupport[codec] = !!s.supported;
      } catch (e) {
        summary.audioSupport[codec] = "throw: " + e.message;
      }
    }
    summary.videoSupport = {};
    for (const c of [
      { codec: "avc1.640028", width: 320, height: 180, bitrate: 500000, framerate: 15, hardwareAcceleration: "prefer-hardware", latencyMode: "realtime" },
      { codec: "avc1.4D401F", width: 320, height: 180, bitrate: 500000, framerate: 15, hardwareAcceleration: "no-preference", latencyMode: "realtime" },
      { codec: "avc1.42E01E", width: 320, height: 180, bitrate: 500000, framerate: 15, hardwareAcceleration: "no-preference", latencyMode: "realtime" },
    ]) {
      try {
        const s = await VideoEncoder.isConfigSupported(c);
        summary.videoSupport[c.codec] = !!s.supported;
      } catch (e) {
        summary.videoSupport[c.codec] = "throw: " + e.message;
      }
    }
    const isReal = new URLSearchParams(location.search).has("real");
    summary.mode = isReal ? "real-render-core" : "mock-render-core";
    for (const spec of isReal ? buildRealCases() : buildCases()) {
      summary.cases.push(await runCase(spec));
      await sleep(80);
    }
  } catch (e) {
    summary.fatal = String((e && e.stack) || e);
  }
  await fetch("/__result", { method: "POST", body: JSON.stringify(summary) });
  document.title = "B50_TEST_DONE";
}

main();

/**
 * 仅供测试的 render-core 替身（由 build.mjs --mock-render-core 替换 './render-core'）。
 * 实现 CONTRACT.md 第 6 节的三个导出：prepareShow / ShowRenderer / activeScenesAt。
 * 场景描述来自 b50.__mock（见 test/page.js）；不会打进正式 dist/b50-worker.js。
 */
export const __B50_MOCK_RENDER_CORE__ = true;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function makeChart(notes: any[] | undefined): any {
  if (!Array.isArray(notes)) return null;
  const out: any[] = [];
  for (const n of notes) {
    const base: any = { timingMs: n.timingMs ?? n.t ?? 0, type: n.type || "tap" };
    if (base.type === "tap" || base.type === "simultaneous") base.isEx = !!n.isEx;
    if (base.type === "slide") {
      base.isHeadless = !!n.isHeadless;
      base.isStartBreak = !!n.isStartBreak;
      base.delayMs = n.delayMs ?? 0;
      base.durationMs = n.durationMs ?? 200;
    }
    if (base.type === "touch") base.hasFirework = !!n.hasFirework;
    if (base.type === "touch-hold-start" || base.type === "touch-hold-end") {
      base.durationMs = n.durationMs ?? 400;
      base.hasFirework = !!n.hasFirework;
    }
    if (base.type === "hold-start" || base.type === "hold-start-simultaneous") base.isBreakHold = !!n.isBreakHold;
    out.push(base);
  }
  return { notes: out, bpm: 150 };
}

export async function prepareShow(b50: any, profile: any, deps: any): Promise<any> {
  const spec = (b50 && b50.__mock) || {};
  const width = Math.round(profile.width || 960);
  const height = Math.round(profile.height || 540);
  const fps = profile.fps || 30;
  const transitionSec = Number.isFinite(spec.transitionSec)
    ? Number(spec.transitionSec)
    : Number.isFinite(profile.transitionDurationSec)
      ? Number(profile.transitionDurationSec)
      : 0.4;
  const inScenes: any[] = Array.isArray(spec.scenes)
    ? spec.scenes
    : [
        { kind: "song", durationSec: 2, lxnsMusicId: 1001, title: "Mock A", musicStartSec: 30, notes: [{ type: "tap", t: 10050 }] },
        { kind: "song", durationSec: 2, lxnsMusicId: 1002, title: "Mock B", musicStartSec: 30, notes: [{ type: "tap", t: 10050 }] },
      ];

  // 模拟 render-core 的异步准备（拉皮肤 / 谱面 / 曲绘）
  await sleep(5);

  // 通过 Worker 的 Image 垫片加载 sensor 贴图，验证 fetch → createImageBitmap → drawImage → onload 链路
  let sensor: any = null;
  let imageInfo: any = { ok: false, error: "not tried" };
  try {
    if (deps && typeof deps.origin === "string" && deps.origin) {
      sensor = await new Promise<any>((resolve, reject) => {
        const img: any = new (globalThis as any).Image();
        img.onload = () => resolve(img);
        img.onerror = (ev: any) => reject(new Error("sensor load error: " + ((ev && ev.error && ev.error.message) || "onerror")));
        img.src = deps.origin + "/b50/assets/sensor.webp";
        setTimeout(() => reject(new Error("sensor load timeout")), 5000);
      });
      imageInfo = { ok: !!(sensor.complete && sensor.naturalWidth > 0), w: sensor.naturalWidth, h: sensor.naturalHeight };
    }
  } catch (e: any) {
    imageInfo = { ok: false, error: String((e && e.message) || e) };
    sensor = null;
  }
  if (!imageInfo.ok) {
    // 测试替身故意严格：Worker 的 Image 垫片不可用就直接失败，避免 e2e 假绿
    throw new Error("mock render-core: Worker Image 垫片加载 sensor.webp 失败: " + JSON.stringify(imageInfo));
  }

  // document.createElement('canvas') 垫片 + 离屏合成
  const scratch: any = document.createElement("canvas");
  scratch.width = 32;
  scratch.height = 32;
  const sctx = scratch.getContext("2d");
  sctx.fillStyle = "#ffffff";
  sctx.fillRect(0, 0, 32, 32);
  sctx.fillStyle = "#000000";
  sctx.fillRect(8, 8, 16, 16);

  const scenes: any[] = [];
  let cursor = 0;
  for (let i = 0; i < inScenes.length; i++) {
    const s = inScenes[i];
    const durationSec = Math.max(0.05, Number(s.durationSec) || 2);
    const startSec = cursor;
    const isLast = i === inScenes.length - 1;
    cursor = startSec + durationSec - (isLast ? 0 : transitionSec);
    const index = i;
    if (s.kind === "slide") {
      scenes.push({
        kind: "slide",
        index,
        startSec,
        durationSec,
        slide: { id: "mock_slide_" + i, title: s.title || "Mock Slide " + i, durationSec },
        slideKind: i === 0 ? "op" : "ed",
        bgm: s.bgm ?? "opening",
      });
    } else {
      const startChartMs = Number.isFinite(s.startChartMs) ? Number(s.startChartMs) : 10000;
      const musicStartSec = Number.isFinite(s.musicStartSec) ? Number(s.musicStartSec) : 30;
      scenes.push({
        kind: "song",
        index,
        startSec,
        durationSec,
        entry: {
          lxnsMusicId: s.lxnsMusicId ?? 1000 + i,
          title: s.title || "Mock Song " + i,
          artist: "Mock",
          section: "b35",
          rank: i + 1,
          musicId: String(1000 + i),
          lxnsChartId: 2000 + i,
          chartIndex: 3,
        },
        orderIndex: i,
        totalSongs: inScenes.filter((x) => x.kind !== "slide").length,
        chart: makeChart(s.notes),
        clipWindow: {
          startChartMs,
          endChartMs: startChartMs + durationSec * 1000,
          musicStartSec,
          leadInMs: 0,
          firstMs: 0,
          musicOffsetMs: 0,
        },
      });
    }
  }
  const totalDurationSec = cursor;
  const totalFrames = Math.round(totalDurationSec * fps);
  const settings = Object.assign(
    { musicVolume: 0.78, sfxVolume: 0.42, audioFadeSec: 0.8, soundOffsetMs: 0 },
    (b50 && b50.settings) || {},
  );
  return {
    data: b50,
    settings,
    theme: {},
    skinId: spec.skinId || "scorehub-card",
    manifest: spec.manifest || {
      slideAudio: {
        opening: "../maigen-circle/assets/audio/opening.m4a",
        ending: "../maigen-circle/assets/audio/ending.m4a",
      },
    },
    assets: {},
    scenes,
    totalDurationSec,
    transitionSec,
    totalFrames,
    // 非契约字段：仅 mock 用来做测试断言
    width,
    height,
    fps,
    __mock: { imageInfo, scratchOk: scratch.width === 32 && typeof scratch.getContext === "function", sensor, scratch },
  };
}

const PALETTES: [number, number, number][] = [
  [200, 60, 60],
  [50, 90, 200],
  [60, 160, 90],
  [180, 140, 40],
];

export class ShowRenderer {
  show: any;
  disposed = false;
  constructor(show: any) {
    this.show = show;
  }

  async renderScene(sceneIndex: number, localSec: number, ctx: any): Promise<void> {
    const show = this.show;
    const w = show.width;
    const h = show.height;
    const scene = show.scenes[sceneIndex];
    const pal = PALETTES[sceneIndex % PALETTES.length];
    // 轻微依赖时间的背景明暗，保证每帧都不完全相同
    const pulse = Math.round(6 * Math.sin((localSec * Math.PI * 2) / 0.8));
    ctx.fillStyle = `rgb(${pal[0] + pulse},${pal[1] + pulse},${pal[2] + pulse})`;
    ctx.fillRect(0, 0, w, h);

    // 运动白条（验证逐帧时间推进 + 时间参数）
    const barW = Math.max(8, Math.round(w * 0.06));
    const x = Math.floor(((localSec * 150) % (w - barW)));
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(x, h - Math.round(h * 0.12), barW, Math.round(h * 0.07));

    // 离屏 scratch 合成（验证 document.createElement / drawImage）
    if (show.__mock && show.__mock.scratch) {
      ctx.drawImage(show.__mock.scratch, w - 44, 8, 32, 32);
    }
    // sensor 贴图（验证 WorkerImage 可作为 drawImage 源）
    if (show.__mock && show.__mock.sensor) {
      const sz = Math.min(40, Math.round(h * 0.2));
      // WorkerImage 是 OffscreenCanvas 子类，必须能直接作为 drawImage 的源（失败就让测试红）
      ctx.drawImage(show.__mock.sensor, 8, h - sz - 8, sz, sz);
    }
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 16px sans-serif";
    ctx.textBaseline = "top";
    ctx.fillText(`S${sceneIndex} ${scene ? scene.kind : "?"} ${localSec.toFixed(2)}s`, 8, 8);
    // 帧推进小方块
    const tick = Math.floor(localSec * show.fps);
    ctx.fillStyle = "#111111";
    ctx.fillRect(w - 8 - (tick % 10) * 6, h - 14, 4, 4);
  }

  dispose(): void {
    this.disposed = true;
  }
}

/** 返回 0→1 或 1→2 个活动场景；两个时第二个的 alpha = 本地时间 / transitionSec。 */
export function activeScenesAt(show: any, tSec: number): Array<{ sceneIndex: number; localSec: number; alpha: number }> {
  const out: Array<{ sceneIndex: number; localSec: number; alpha: number }> = [];
  const T = Math.max(0, Number(show.transitionSec) || 0);
  for (let i = 0; i < show.scenes.length; i++) {
    const s = show.scenes[i];
    const start = s.startSec;
    const end = start + s.durationSec;
    if (tSec >= start - 1e-9 && tSec < end - 1e-9) {
      const local = Math.max(0, tSec - start);
      let alpha = 1;
      if (i > 0 && T > 0 && local < T) alpha = local / T;
      out.push({ sceneIndex: i, localSec: local, alpha });
    }
  }
  return out;
}

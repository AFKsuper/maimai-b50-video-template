#!/usr/bin/env node
/**
 * B50 Worker 浏览器端端到端测试 runner（零额外依赖：Node 24 + 本机 Chrome/Edge + ffmpeg/ffprobe）。
 *
 *   node test/run-browser-test.mjs                      # 用 mock render-core 构建并跑全部用例
 *   node test/run-browser-test.mjs --no-build           # 用已有 test/out/b50-worker.mock.js
 *   node test/run-browser-test.mjs --worker=dist/b50-worker.js --cases=real   # 可选：真实 dist
 *
 * 流程：起本地 HTTP 静态服务（/b50/* 映射仓库资源）→ headless Chrome 打开 test/page.html →
 * 页面用真实 classic Worker 加载 worker bundle、回传 PCM、上传成品 MP4 → runner 用 ffprobe/ffmpeg
 * 校验容器/码流/时长/画面交叉淡化/音频频谱与增益，写出 test/out/report.json 与 report.md。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync, execFileSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, "..");
const repoRoot = path.resolve(webDir, "..", "..");
const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const hit = args.find((a) => a.startsWith("--" + name + "="));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const hasFlag = (name) => args.includes("--" + name);
const outDir = path.resolve(webDir, getArg("out", "test/out"));
fs.mkdirSync(outDir, { recursive: true });
const workerRel = getArg("worker", "test/out/b50-worker.mock.js");
const workerFile = path.resolve(webDir, workerRel);
const caseFilter = getArg("cases", "");
const browserPref = getArg("browser", "auto");
const resultTimeoutMs = Number(getArg("timeout", "240000"));
const realMode = hasFlag("real"); // 配合 --no-build --worker=dist/b50-worker.js --cases=real-slide-smoke 跑真实 render-core 冒烟

if (!hasFlag("no-build")) {
  const b = spawnSync(process.execPath, [path.join(webDir, "build.mjs"), "--mock-render-core", "--outfile=" + workerRel], { cwd: webDir, stdio: "inherit" });
  if (b.status !== 0) process.exit(b.status || 1);
}
if (!fs.existsSync(workerFile)) {
  console.error("[runner] 找不到 worker bundle:", workerFile);
  process.exit(1);
}

/* ------------------------------ 静态服务 ------------------------------ */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".css": "text/css" };
let resolveResult;
const resultPromise = new Promise((r) => (resolveResult = r));
const savedFiles = [];

function sendFile(res, file) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end("not found: " + file); return; }
  res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (u.pathname === "/__result") {
        fs.writeFileSync(path.join(outDir, "page-result.json"), body);
        res.writeHead(200, { "content-type": "text/plain" }); res.end("ok");
        resolveResult(JSON.parse(body.toString("utf8")));
        return;
      }
      if (u.pathname === "/__file") {
        const name = path.basename(u.searchParams.get("name") || "out.mp4");
        const buf = Buffer.from(body.toString("utf8"), "base64");
        const dst = path.join(outDir, name);
        fs.writeFileSync(dst, buf);
        savedFiles.push({ name, bytes: buf.length });
        res.writeHead(200, { "content-type": "text/plain" }); res.end("saved " + name + " " + buf.length);
        return;
      }
      res.writeHead(404); res.end("nf");
    });
    return;
  }
  const p = decodeURIComponent(u.pathname);
  try {
    if (p === "/" || p === "/index.html") return sendFile(res, path.join(here, "page.html"));
    if (p === "/page.js") return sendFile(res, path.join(here, "page.js"));
    if (p === "/b50/b50-worker.js") return sendFile(res, workerFile);
    if (p.startsWith("/b50/sfx/")) return sendFile(res, path.join(repoRoot, "assets", "chart", path.basename(p)));
    if (p.startsWith("/b50/assets/")) {
      // APK 里 /b50/assets/sensor.webp 来自模板的 assets/chart/sensor.webp；仓库根 assets/ 下只有 chart/，这里做同名回退
      const rel = path.normalize(p.slice("/b50/assets/".length));
      const direct = path.join(repoRoot, "assets", rel);
      if (fs.existsSync(direct)) return sendFile(res, direct);
      return sendFile(res, path.join(repoRoot, "assets", "chart", path.basename(rel)));
    }
    if (p.startsWith("/b50/skins/")) return sendFile(res, path.join(repoRoot, "skins", path.normalize(p.slice("/b50/skins/".length))));
    if (p.startsWith("/b50/chart/")) {
      // 真实 render-core 冒烟夹具：150BPM、24 小节每小节 4 个 Tap（解析后 96 notes，高潮窗口内均有音符）
      // chartIndex 3 → Simai difficulty 5（MASTER），所以夹具写 &inote_5
      const lines = ["&title=Fixture Song", "&artist=Tester", "&bpm=150", "&inote_5=(150)"];
      for (let m = 0; m < 24; m++) lines.push("{4}1,2,3,4,");
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(lines.join("\n"));
      return;
    }
    if (p.startsWith("/b50/cover/")) {
      // 复用仓库内皮肤卡图作为曲绘夹具（仅冒烟用）
      return sendFile(res, path.join(repoRoot, "skins", "maigen-prism", "assets", "cards", "4.png"));
    }
    res.writeHead(404); res.end("nf " + p);
  } catch (e) {
    res.writeHead(500); res.end(String(e));
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const baseUrl = "http://127.0.0.1:" + port + "/";

/* ------------------------------ 启动浏览器 ------------------------------ */
const candidates = browserPref === "edge"
  ? ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"]
  : browserPref === "chrome"
    ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"]
    : ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
const exe = candidates.find((p) => fs.existsSync(p));
if (!exe) { console.error("[runner] 找不到 Chrome/Edge:", candidates.join(", ")); process.exit(1); }
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "b50-worker-test-"));
const chromeArgs = ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--user-data-dir=" + profileDir, "--window-size=900,700", baseUrl + (realMode ? "?real=1" : "")];
console.log("[runner] browser:", exe);
console.log("[runner] worker :", workerFile, "(" + (fs.statSync(workerFile).size / 1024).toFixed(1) + " KB)");
const child = spawn(exe, chromeArgs, { stdio: ["ignore", "ignore", "pipe"] });
let stderrTail = "";
child.stderr.on("data", (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
let timedOut = false;
const timeout = setTimeout(() => { timedOut = true; resolveResult({ fatal: "runner timeout after " + resultTimeoutMs + "ms", cases: [] }); }, resultTimeoutMs);
const pageResult = await resultPromise;
clearTimeout(timeout);
await new Promise((r) => setTimeout(r, 300));
try { child.kill(); } catch { /* ignore */ }
await new Promise((r) => setTimeout(r, 500));
try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* ignore */ }
server.close();

/* ------------------------------ 校验工具 ------------------------------ */
function ffprobe(file) {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { encoding: "utf8" });
  return JSON.parse(out);
}
function decodeAudio(file) {
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-f", "f32le", "-ac", "2", "-ar", "48000", "pipe:1"], { maxBuffer: 256 * 1024 * 1024 });
  return new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4));
}
function audioFrames(pcm) { return Math.floor(pcm.length / 2); }
function goertzelAmp(pcm, startSec, durSec, freq) {
  const n0 = Math.round(startSec * 48000), N = Math.round(durSec * 48000);
  let c = 0, s = 0;
  for (let i = 0; i < N; i++) {
    const v = pcm[(n0 + i) * 2] || 0;
    const a = (2 * Math.PI * freq * i) / 48000;
    c += v * Math.cos(a); s += v * Math.sin(a);
  }
  return (2 * Math.sqrt(c * c + s * s)) / N;
}
function rms(pcm, startSec, durSec) {
  const n0 = Math.round(startSec * 48000), N = Math.round(durSec * 48000);
  let e = 0, cnt = 0;
  for (let i = 0; i < N; i++) { const k = (n0 + i) * 2; if (k + 1 >= pcm.length) break; e += pcm[k] * pcm[k] + pcm[k + 1] * pcm[k + 1]; cnt += 2; }
  return cnt ? Math.sqrt(e / cnt) : 0;
}
function peak(pcm) { let p = 0; for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > p) p = a; } return p; }
function frameRGB(file, tSec) {
  const raw = execFileSync("ffmpeg", ["-v", "error", "-ss", String(tSec), "-i", file, "-frames:v", "1", "-vf", "scale=1:1:flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 1024 * 1024 });
  return [raw[0], raw[1], raw[2]];
}

const checks = [];
function check(caseName, name, ok, detail) {
  checks.push({ case: caseName, name, ok: !!ok, detail });
  return !!ok;
}
const num = (v) => (v === undefined || v === null ? NaN : Number(v));
const near = (a, b, tol) => Math.abs(a - b) <= tol;

function analyze(rec, spec) {
  const cn = rec.name;
  const file = path.join(outDir, rec.file);
  const info = { file, probe: null, checks: [] };
  check(cn, "worker endReason=blob", rec.endReason === "blob", rec.endReason);
  check(cn, "worker errors empty", rec.errors.length === 0, rec.errors.join(" | "));
  check(cn, "blob meta mime/name/jobId", rec.blobMeta && rec.blobMeta.mime === "video/mp4" && rec.blobMeta.name === cn + ".mp4" && rec.blobMeta.jobId === "test_" + cn, JSON.stringify(rec.blobMeta));
  const phases = rec.phases || [];
  for (const ph of spec.expectedPhases || ["preparing", "video", "flushing", "muxing"]) {
    check(cn, "state phase seen: " + ph, phases.includes(ph), phases.join("→"));
  }
  check(cn, "state done seen after blob", (rec.statesAfterBlob || []).length > 0, "done states=" + (rec.statesAfterBlob || []).length);
  // 进度心跳间隔
  let maxGap = 0, prev = 0;
  for (const s of rec.states) { const g = s.at - prev; if (g > maxGap) maxGap = g; prev = s.at; }
  info.maxStateGapMs = maxGap;
  check(cn, "state heartbeat gap <= 2600ms", rec.states.length > 0 && maxGap <= 2600, "maxGap=" + maxGap + "ms over " + rec.states.length + " states");
  // 视频阶段派发帧数覆盖全部帧
  const videoStates = rec.states.filter((s) => s.phase === "video");
  const lastVideo = videoStates[videoStates.length - 1];
  check(cn, "video progress reached totalFrames", !!lastVideo && lastVideo.frames === spec.expected.frames && lastVideo.totalFrames === spec.expected.frames, JSON.stringify(lastVideo || null));
  if (!fs.existsSync(file)) { check(cn, "mp4 file exists", false, file); return info; }
  let probe;
  try { probe = ffprobe(file); } catch (e) { check(cn, "ffprobe readable", false, String(e)); return info; }
  info.probe = { format: probe.format, streams: probe.streams.map((s) => ({ codec_type: s.codec_type, codec_name: s.codec_name, profile: s.profile, width: s.width, height: s.height, sample_rate: s.sample_rate, channels: s.channels, nb_frames: s.nb_frames, duration: s.duration, avg_frame_rate: s.avg_frame_rate, bit_rate: s.bit_rate })) };
  const vs = probe.streams.find((s) => s.codec_type === "video");
  const as = probe.streams.find((s) => s.codec_type === "audio");
  const E = spec.expected;
  check(cn, "has video stream h264", !!vs && vs.codec_name === "h264", vs ? vs.codec_name + " " + vs.profile : "none");
  if (vs) {
    check(cn, "video size " + E.width + "x" + E.height, Number(vs.width) === E.width && Number(vs.height) === E.height, vs.width + "x" + vs.height);
    check(cn, "video nb_frames=" + E.frames, Number(vs.nb_frames) === E.frames, String(vs.nb_frames));
    const vdur = num(vs.duration);
    check(cn, "video duration ~" + E.durationSec, near(vdur, E.durationSec, 0.08), "dur=" + vdur);
    check(cn, "video avg_frame_rate=" + E.fps, vs.avg_frame_rate === E.fps + "/1", vs.avg_frame_rate);
  }
  const fdur = num(probe.format.duration);
  check(cn, "container duration ~" + E.durationSec, near(fdur, E.durationSec, 0.12), "format.duration=" + fdur + " size=" + probe.format.size);
  if (E.hasAudio) {
    check(cn, "has audio stream " + (E.audioCodec || "any"), !!as && (!E.audioCodec || as.codec_name === E.audioCodec), as ? as.codec_name + " / " + as.codec_tag_string : "none");
    if (as) {
      check(cn, "audio 48k stereo", as.sample_rate === "48000" && as.channels === 2, "sr=" + as.sample_rate + " ch=" + as.channels);
      const adur = num(as.duration);
      check(cn, "audio duration ~" + E.durationSec, near(adur, E.durationSec, 0.12), "dur=" + adur);
    }
  } else {
    check(cn, "no audio stream (silent video)", !as, as ? as.codec_name : "none");
  }
  // 画面：首场景 / 中间 / 末场景平均色（仅 mock 场景有固定配色可断言）
  if (vs && spec.isMock !== false) {
    const cEarly = frameRGB(file, E.durationSec * 0.1);
    const cMid = frameRGB(file, E.durationSec * 0.5);
    const cLate = frameRGB(file, E.durationSec * 0.88);
    info.frameColors = { early: cEarly, mid: cMid, late: cLate };
    check(cn, "frame@10% 首场景红底主导", cEarly[0] > cEarly[2] + 40, "rgb=" + cEarly.join(","));
    if (E.expectSceneCount >= 2) {
      check(cn, "frame@88% 末场景蓝底主导", cLate[2] > cLate[0] + 40, "rgb=" + cLate.join(","));
    }
    if (E.name === "two-songs-aac" || E.name === "two-songs-opus" || E.name === "two-songs-aac-priming2048") {
      // 3.6s * 0.5 = 1.8s 正好在 0.4s 交叉淡化中点：前后场景各占 50%，红底+蓝底混合应同时有明显 R/B
      check(cn, "frame@1.8s 交叉淡化中点红蓝混合", cMid[0] > 70 && cMid[2] > 70 && Math.abs(cMid[0] - cMid[2]) < 90, "rgb=" + cMid.join(","));
    }
  }
  info.audio = {};
  if (as && E.hasAudio) {
    const pcm = decodeAudio(file);
    info.audio.decodedFrames = audioFrames(pcm);
    info.audio.decodedSec = +(audioFrames(pcm) / 48000).toFixed(4);
    info.audio.peak = +peak(pcm).toFixed(4);
    check(cn, "audio decoded nonzero", audioFrames(pcm) > 48000 && info.audio.peak > 0.02, "frames=" + info.audio.decodedFrames + " peak=" + info.audio.peak);
    check(cn, "audio peak no clipping (<1.05)", info.audio.peak < 1.05, "peak=" + info.audio.peak);
    check(cn, "audio decoded duration ~" + E.durationSec, near(info.audio.decodedSec, E.durationSec, 0.12), "decodedSec=" + info.audio.decodedSec);
    if (E.name === "two-songs-aac" || E.name === "two-songs-opus" || E.name === "two-songs-aac-priming2048") {
      const p = pcm;
      // priming2048 用例故意用桌面（实测 delta=0）编码器验证“输出整体提前 2048 帧”的补偿接线：
      // 音频输出 Y[m] = 内容 C[m+2048]，因此观察内容 C[t] 要把分析窗口前移 2048/48000 秒。
      const shift = E.name === "two-songs-aac-priming2048" ? -2048 / 48000 : 0;
      const ampAt = (t0, dur, f) => +goertzelAmp(p, t0 + shift, dur, f).toFixed(4);
      const m = {
        "440@[1.00,1.10]": ampAt(1.0, 0.1, 440),
        "880@[1.00,1.10]": ampAt(1.0, 0.1, 880),
        "440@[1.70,1.80]": ampAt(1.7, 0.1, 440),
        "880@[1.70,1.80]": ampAt(1.7, 0.1, 880),
        "440@[1.75,1.85]": ampAt(1.75, 0.1, 440),
        "880@[1.75,1.85]": ampAt(1.75, 0.1, 880),
        "440@[1.85,1.95]": ampAt(1.85, 0.1, 440),
        "880@[1.85,1.95]": ampAt(1.85, 0.1, 880),
        "440@[2.40,2.50]": ampAt(2.4, 0.1, 440),
        "880@[2.40,2.50]": ampAt(2.4, 0.1, 880),
      };
      info.audio.tones = m;
      check(cn, "scene A: 440Hz 强 / 880Hz 无", m["440@[1.00,1.10]"] > 0.17 && m["440@[1.00,1.10]"] < 0.28 && m["880@[1.00,1.10]"] < 0.02, "440=" + m["440@[1.00,1.10]"] + " 880=" + m["880@[1.00,1.10]"]);
      check(cn, "scene B: 880Hz 强 / 440Hz 无", m["880@[2.40,2.50]"] > 0.17 && m["880@[2.40,2.50]"] < 0.28 && m["440@[2.40,2.50]"] < 0.02, "880=" + m["880@[2.40,2.50]"] + " 440=" + m["440@[2.40,2.50]"]);
      check(cn, "crossfade 起点：440 衰减 (1.70>1.75>1.85)", m["440@[1.70,1.80]"] > m["440@[1.75,1.85]"] + 0.01 && m["440@[1.75,1.85]"] > m["440@[1.85,1.95]"] + 0.01, "440: " + m["440@[1.70,1.80]"] + " > " + m["440@[1.75,1.85]"] + " > " + m["440@[1.85,1.95]"]);
      check(cn, "crossfade：880 渐入 (1.70<1.75<1.85)", m["880@[1.85,1.95]"] > m["880@[1.75,1.85]"] + 0.01 && m["880@[1.75,1.85]"] > m["880@[1.70,1.80]"] + 0.01, "880: " + m["880@[1.70,1.80]"] + " < " + m["880@[1.75,1.85]"] + " < " + m["880@[1.85,1.95]"]);
      check(cn, "crossfade 中点两音并存 (各自 0.05~0.2)", m["440@[1.75,1.85]"] > 0.05 && m["440@[1.75,1.85]"] < 0.2 && m["880@[1.75,1.85]"] > 0.05 && m["880@[1.75,1.85]"] < 0.2, "440=" + m["440@[1.75,1.85]"] + " 880=" + m["880@[1.75,1.85]"]);
      // 线性交叉淡化比例：中点 1.75 窗口 w1≈0.5 → 两音幅度应接近相等
      check(cn, "crossfade 中点两音幅度接近", Math.abs(m["440@[1.75,1.85]"] - m["880@[1.75,1.85]"]) < 0.035, "diff=" + Math.abs(m["440@[1.75,1.85]"] - m["880@[1.75,1.85]"]).toFixed(4));
    }
    if (E.name === "slide-song-fallback") {
      const rSlide = +rms(pcm, 0.2, 0.3).toFixed(4);
      const rHits1 = +rms(pcm, 1.13, 0.12).toFixed(4);
      const rHits2 = +rms(pcm, 1.58, 0.12).toFixed(4);
      const a660 = +goertzelAmp(pcm, 1.0, 0.5, 660).toFixed(4);
      info.audio.rms = { slideBgm_0_2_0_5: rSlide, hits_1170_1290: rHits1, hits_1620_1740: rHits2, tone660_song: a660 };
      check(cn, "slide 段 BGM 有声", rSlide > 0.015, "rms=" + rSlide);
      check(cn, "song 段音乐失败后打点音仍响", rHits1 > 0.008 || rHits2 > 0.008, "rms1=" + rHits1 + " rms2=" + rHits2);
      check(cn, "song 段无 660Hz 音乐（确认音乐确实缺失）", a660 < 0.03, "amp660=" + a660);
    }
    if (E.name === "song-timeout-sfx-only") {
      const env = [];
      for (let t = 0; t < 1.0; t += 0.05) env.push(+rms(pcm, t, 0.05).toFixed(4));
      const maxR = Math.max(...env);
      const a523 = +goertzelAmp(pcm, 0.2, 0.4, 523.25).toFixed(4);
      info.audio.env = env; info.audio.maxRms50ms = maxR; info.audio.amp523 = a523;
      check(cn, "超时后仍有打点音（非全静音）", maxR > 0.02, "maxRms50ms=" + maxR);
      check(cn, "无 523Hz 音乐（超时降级生效）", a523 < 0.03, "amp523=" + a523);
    }
    if (E.name === "sfx-fail-opus") {
      const a440 = +goertzelAmp(pcm, 0.2, 0.5, 440).toFixed(4);
      info.audio.amp440 = a440;
      check(cn, "sfx 失败时音乐照常（440Hz 幅度正常）", a440 > 0.17 && a440 < 0.28, "amp440=" + a440);
    }
  }
  return info;
}

/* ------------------------------ 汇总与报告 ------------------------------ */
const specs = {
  "two-songs-aac": { expectedPhases: ["preparing", "audio", "video", "flushing", "muxing", "done"], expected: { durationSec: 3.6, frames: 54, width: 320, height: 180, fps: 15, audioCodec: "aac", hasAudio: true, expectSceneCount: 2 } },
  "two-songs-opus": { expectedPhases: ["preparing", "audio", "video", "flushing", "muxing", "done"], expected: { durationSec: 3.6, frames: 54, width: 320, height: 180, fps: 15, audioCodec: "opus", hasAudio: true, expectSceneCount: 2 } },
  "two-songs-aac-priming2048": { expectedPhases: ["preparing", "audio", "video", "flushing", "muxing", "done"], expected: { durationSec: 3.6, frames: 54, width: 320, height: 180, fps: 15, audioCodec: "aac", hasAudio: true, expectSceneCount: 2 } },
  "slide-song-fallback": { expectedPhases: ["preparing", "audio", "video", "flushing", "muxing", "done"], expected: { durationSec: 2.8, frames: 42, width: 320, height: 180, fps: 15, audioCodec: "aac", hasAudio: true, expectSceneCount: 2 } },
  "silent-video": { expectedPhases: ["preparing", "video", "flushing", "muxing", "done"], expected: { durationSec: 1.0, frames: 15, width: 320, height: 180, fps: 15, hasAudio: false, expectSceneCount: 1 } },
  "song-timeout-sfx-only": { expectedPhases: ["preparing", "audio", "video", "flushing", "muxing", "done"], expected: { durationSec: 1.0, frames: 15, width: 320, height: 180, fps: 15, hasAudio: true, audioCodec: "aac", expectSceneCount: 1 } },
  "sfx-fail-opus": { expectedPhases: ["preparing", "audio", "video", "flushing", "muxing", "done"], expected: { durationSec: 1.0, frames: 15, width: 320, height: 180, fps: 15, hasAudio: true, audioCodec: "opus", expectSceneCount: 1 } },
  "real-slide-smoke": { isMock: false, expectedPhases: ["preparing", "audio", "video", "flushing", "muxing", "done"], expected: { durationSec: 1.2, frames: 18, width: 640, height: 360, fps: 15, audioCodec: "aac", hasAudio: true, expectSceneCount: 1 } },
  "real-song-smoke": { isMock: false, expectedPhases: ["preparing", "audio", "video", "flushing", "muxing", "done"], expected: { durationSec: 2.0, frames: 30, width: 640, height: 360, fps: 15, audioCodec: "aac", hasAudio: true, expectSceneCount: 1 } },
};
const filtered = (pageResult.cases || []).filter((c) => !caseFilter || caseFilter.split(",").includes(c.name));
const report = { generatedAt: new Date().toISOString(), browser: exe, worker: workerRel, ua: pageResult.ua, audioSupport: pageResult.audioSupport, videoSupport: pageResult.videoSupport, fatal: pageResult.fatal || null, cases: [], checks: [] };
const beforeChecks = checks.length;
for (const rec of filtered) {
  const spec = specs[rec.name] || { expected: {} };
  spec.expected.name = rec.name;
  const info = analyze(rec, spec);
  report.cases.push({ name: rec.name, file: path.relative(webDir, path.join(outDir, rec.file)).replace(/\\/g, "/"), bytes: rec.bytes, wallMs: rec.wallMs, endReason: rec.endReason, errors: rec.errors, phases: rec.phases, states: rec.states.length, maxStateGapMs: info.maxStateGapMs, needAudio: rec.needAudio, songsSynth: rec.songSynth, slideDecoded: rec.slideDecoded, sfxDecoded: rec.sfxDecoded, logs: rec.logs, probe: info.probe, frameColors: info.frameColors, audio: info.audio });
  // 用例特有日志/请求断言
  const logsAll = rec.logs.join("\n");
  const needKinds = rec.needAudio.map((n) => n.kind);
  if (rec.name === "slide-song-fallback") {
    const slideReq = rec.needAudio.find((n) => n.kind === "slide");
    check(rec.name, "slide BGM url 归一化 ../maigen-circle → /b50/skins/maigen-circle/...", !!slideReq && slideReq.url === "/b50/skins/maigen-circle/assets/audio/opening.m4a", slideReq ? slideReq.url : "none");
    const songReq = rec.needAudio.find((n) => n.kind === "song");
    check(rec.name, "song need-audio 字段 (lxnsMusicId=1003, seekSec=30, durationSec=2.1)", !!songReq && songReq.lxnsMusicId === 1003 && near(songReq.seekSec, 30, 1e-6) && near(songReq.durationSec, 2.1, 1e-6), JSON.stringify(songReq));
    check(rec.name, "日志记录音乐失败降级", logsAll.includes("音乐获取失败"), "");
    check(rec.name, "日志记录 slide BGM 请求", logsAll.includes("slide #0 url=/b50/skins/maigen-circle"), "");
    check(rec.name, "请求顺序 sfx → slide → song", needKinds.join(",") === "sfx,slide,song", needKinds.join(","));
  }
  if (rec.name === "two-songs-aac-priming2048") {
    check(rec.name, "日志显示按 2048 采样提前输出", logsAll.includes("AAC 预置延迟 2048 采样"), "");
  }
  if (rec.name === "two-songs-aac" || rec.name === "two-songs-opus" || rec.name === "two-songs-aac-priming2048") {
    const s0 = rec.needAudio.filter((n) => n.kind === "song");
    check(rec.name, "两首歌请求参数 (1001→seek30 dur2.1; 1002→seek30 dur2.1)", s0.length === 2 && s0[0].lxnsMusicId === 1001 && s0[1].lxnsMusicId === 1002 && near(s0[0].seekSec, 30, 1e-6) && near(s0[0].durationSec, 2.1, 1e-6) && near(s0[1].durationSec, 2.1, 1e-6), JSON.stringify(s0));
    check(rec.name, "只请求一次 sfx", needKinds.filter((k) => k === "sfx").length === 1, needKinds.join(","));
    check(rec.name, "日志记录每首耗时", logsAll.includes("页面耗时") && logsAll.includes("混音"), "");
    if (rec.name === "two-songs-opus") check(rec.name, "Opus 回退路径生效（日志含 opus → muxer 'opus'）", logsAll.includes("→ muxer 'opus'"), "");
    if (rec.name === "two-songs-aac-priming2048") check(rec.name, "强制预置补偿时未触发运行时自检（aacPrimingFrames 覆盖生效）", !logsAll.includes("AAC 预置延迟自检"), "");
  }
  if (rec.name === "sfx-fail-opus") {
    check(rec.name, "日志记录打点音包不可用", logsAll.includes("打点音包不可用"), "");
  }
  if (rec.name === "song-timeout-sfx-only") {
    const songReq = rec.needAudio.find((n) => n.kind === "song");
    check(rec.name, "song 请求 seekSec=12.5 durationSec=1.1", !!songReq && near(songReq.seekSec, 12.5, 1e-6) && near(songReq.durationSec, 1.1, 1e-6), JSON.stringify(songReq));
    check(rec.name, "日志记录超时降级", logsAll.includes("超时"), "");
  }
  if (rec.name === "silent-video") {
    check(rec.name, "forceAudioCodec=none 不请求 sfx/音频", rec.needAudio.length === 0, JSON.stringify(rec.needAudio));
  }
  if (rec.name === "real-song-smoke") {
    const songReq = rec.needAudio.find((n) => n.kind === "song");
    check(rec.name, "真实 render-core: need-audio 顺序 sfx → song", needKinds.join(",") === "sfx,song", needKinds.join(","));
    check(rec.name, "真实 render-core: 谱面成功解析（日志 notes=96）", logsAll.includes("notes=96"), "");
    check(rec.name, "真实 render-core: 歌曲音乐请求字段 (id=1001, dur=2.1, seek>=0)", !!songReq && songReq.lxnsMusicId === 1001 && near(songReq.durationSec, 2.1, 1e-6) && songReq.seekSec >= 0, JSON.stringify(songReq));
    check(rec.name, "真实 render-core: 音乐 + 打点音混音完成", logsAll.includes("混音") && logsAll.includes("音轨完成"), "");
  }
  if (rec.name === "real-slide-smoke") {
    const slideReq = rec.needAudio.find((n) => n.kind === "slide");
    check(rec.name, "真实 render-core: prepareShow 完成", logsAll.includes("prepareShow 完成"), "");
    check(rec.name, "真实 render-core: need-audio 含 sfx + slide(opening)", needKinds.join(",") === "sfx,slide", needKinds.join(","));
    check(rec.name, "真实 render-core: slide url 归一化到 /b50/skins/<id>/assets/audio/opening.m4a", !!slideReq && /^\/b50\/skins\/[a-z0-9-]+\/assets\/audio\/opening\.m4a$/.test(slideReq.url), slideReq ? slideReq.url : "none");
  }
  // mock Image 垫片是否工作（日志里能间接看到：mock 把结果放在 show 里，但 worker 日志未打印；通过首帧颜色之外的解码统计略过）
}
report.checks = checks.slice(beforeChecks);
report.caseCount = report.cases.length;
// page 侧整体失败
if (pageResult.fatal) check("page", "page fatal empty", false, pageResult.fatal);

const allChecks = checks.slice(beforeChecks);
report.checks = allChecks;
report.ok = !pageResult.fatal && allChecks.length > 0 && allChecks.every((c) => c.ok);

fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));
// Markdown
const md = [];
md.push("# B50 Worker 浏览器端测试报告", "");
md.push("- 生成时间：" + report.generatedAt);
md.push("- 浏览器：" + report.browser);
md.push("- User-Agent：" + (report.ua || ""));
md.push("- Worker bundle：" + report.worker + "（" + (realMode ? "真实 render-core" : "mock render-core") + "，真实 classic Worker 加载）");
md.push("- WebCodecs AudioEncoder 支持：" + JSON.stringify(report.audioSupport));
md.push("- WebCodecs VideoEncoder 支持：" + JSON.stringify(report.videoSupport));
md.push("- 总结果：" + (report.ok ? "**全部通过**" : "**存在失败**") + "（" + allChecks.filter((c) => c.ok).length + "/" + allChecks.length + " 项断言通过）");
md.push("");
for (const c of report.cases) {
  md.push("## 用例 " + c.name, "");
  md.push("- 成品：`" + c.file + "`（" + c.bytes + " bytes，墙钟 " + c.wallMs + " ms，结束原因 " + c.endReason + "）");
  if (c.probe) {
    md.push("- 容器：duration=" + c.probe.format.duration + "s，size=" + c.probe.format.size + " bytes");
    for (const s of c.probe.streams) md.push("  - " + s.codec_type + ": " + s.codec_name + (s.profile ? "/" + s.profile : "") + (s.width ? " " + s.width + "x" + s.height : "") + (s.sample_rate ? " " + s.sample_rate + "Hz " + s.channels + "ch" : "") + " duration=" + s.duration + (s.nb_frames ? " nb_frames=" + s.nb_frames : "") + (s.avg_frame_rate ? " fps=" + s.avg_frame_rate : ""));
  }
  md.push("- 阶段：" + (c.phases || []).join(" → ") + "；state 次数 " + c.states + "，最大间隔 " + c.maxStateGapMs + " ms");
  md.push("- need-audio：" + JSON.stringify(c.needAudio));
  if (c.slideDecoded) md.push("- slide 解码：" + JSON.stringify(c.slideDecoded));
  if (c.audio && c.audio.tones) md.push("- 音频频谱（Goertzel 幅度）：`" + JSON.stringify(c.audio.tones) + "`");
  if (c.audio && c.audio.rms) md.push("- 音频 RMS：" + JSON.stringify(c.audio.rms));
  if (c.audio && c.audio.env) md.push("- 50ms RMS 包络：" + JSON.stringify(c.audio.env));
  if (c.frameColors) md.push("- 画面平均色：" + JSON.stringify(c.frameColors));
  md.push("- Worker 日志：");
  for (const l of c.logs) md.push("  - " + l.replace(/\|/g, "\\|"));
  md.push("");
}
md.push("## 断言明细", "", "| 用例 | 断言 | 结果 | 细节 |", "|---|---|---|---|");
for (const c of allChecks) md.push("| " + c.case + " | " + c.name.replace(/\|/g, "\\|") + " | " + (c.ok ? "PASS" : "FAIL") + " | " + String(c.detail === undefined ? "" : c.detail).replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 220) + " |");
md.push("");
fs.writeFileSync(path.join(outDir, "report.md"), md.join("\n"));

/* ------------------------------ 控制台摘要 ------------------------------ */
console.log("");
for (const c of report.cases) {
  const bad = allChecks.filter((x) => x.case === c.name && !x.ok);
  console.log((bad.length ? "FAIL " : "PASS ") + c.name + "  " + c.bytes + " bytes  " + c.wallMs + "ms  " + (c.probe ? c.probe.streams.map((s) => s.codec_type + "=" + s.codec_name + (s.nb_frames ? "(" + s.nb_frames + "f)" : "")).join(" ") + " dur=" + c.probe.format.duration : "no probe"));
  for (const f of bad) console.log("   ✗ " + f.name + " — " + f.detail);
}
if (pageResult.fatal) console.log("PAGE FATAL:", pageResult.fatal);
console.log("checks: " + allChecks.filter((c) => c.ok).length + "/" + allChecks.length + " passed → " + path.join(outDir, "report.md"));
if (!report.ok) { console.log("chrome stderr tail:", stderrTail.slice(-1500)); }
process.exit(report.ok ? 0 : 2);

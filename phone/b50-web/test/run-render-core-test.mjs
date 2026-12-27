#!/usr/bin/env node
/**
 * B50 render-core 真 Worker 渲染测试 runner（零额外依赖：Node 24 + 本机 Chrome/Edge）。
 *
 *   node test/run-render-core-test.mjs            # 全量：skins/ (png/jpg 清单) 三套皮肤 + 降级/边界 + editor/public/skins (webp) quick 回归
 *   node test/run-render-core-test.mjs --only=full # 只跑全量 png 资源结构
 *   node test/run-render-core-test.mjs --only=webp # 只跑 webp 资源结构 quick 回归
 *   node test/run-render-core-test.mjs --browser=edge --timeout=300000
 *
 * 流程：
 *   1) esbuild 把 test/render-core-test.worker.ts（内含真实 src/render-core.ts + 皮肤渲染器 + 谱面引擎）打成 classic Worker IIFE；
 *   2) 起本地 HTTP 服务：/b50/skins/* → 仓库 skins/ 或 editor/public/skins/；/b50/assets/sensor.webp → 模板 sensor；
 *      /b50/chart/<id>.txt、/b50/cover/<id>.png → 代理 lxns 并缓存到 test/.render-core-cache/；
 *      POST /__save 落盘 PNG、POST /__result 收结果；
 *   3) headless Chrome/Edge 打开 test/render-core-test.html，页面创建真实 Worker（无 DOM）运行测试；
 *   4) 输出 test/render-core-out/<skin>/*.png、report.json、report.md，并在终端打印逐项断言与帧统计。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, "..");
const repoRoot = path.resolve(webDir, "..", "..");
const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const hit = args.find((a) => a.startsWith("--" + name + "="));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const hasFlag = (name) => args.includes("--" + name);
const browserPref = getArg("browser", "auto");
const timeoutMs = Number(getArg("timeout", "300000"));
const only = getArg("only", "all");
const outRoot = path.resolve(webDir, getArg("out", "test/render-core-out"));
const cacheDir = path.resolve(webDir, ".render-core-cache");
const distDir = path.join(here, "render-core-dist");
const workerRel = "/test/render-core-dist/render-core-test.worker.js";
const workerFile = path.join(distDir, "render-core-test.worker.js");

/* ---------------- 1. 构建 Worker bundle ---------------- */
let esbuild;
try {
  esbuild = require("esbuild");
} catch (e) {
  console.error("[runner] 找不到 esbuild（应从仓库根 node_modules 解析）：", e && e.message);
  process.exit(1);
}
fs.mkdirSync(distDir, { recursive: true });
const tBuild = Date.now();
await esbuild.build({
  absWorkingDir: webDir,
  entryPoints: [path.join(here, "render-core-test.worker.ts")],
  outfile: workerFile,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome110", "es2022"],
  charset: "utf8",
  legalComments: "none",
  logLevel: "warning",
  define: { "process.env.NODE_ENV": '"production"' },
});
console.log("[runner] build ok:", path.relative(repoRoot, workerFile), (fs.statSync(workerFile).size / 1024).toFixed(1) + " KB", (Date.now() - tBuild) + " ms");

/* ---------------- 2. 浏览器定位 ---------------- */
const candidates = browserPref === "edge"
  ? ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"]
  : browserPref === "chrome"
    ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"]
    : ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
const browserExe = [process.env.BROWSER, ...candidates].filter(Boolean).find((p) => fs.existsSync(p));
if (!browserExe) {
  console.error("[runner] 找不到 Chrome/Edge：", candidates.join(", "));
  process.exit(1);
}

/* ---------------- 3. 静态/代理/落盘服务 ---------------- */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".txt": "text/plain; charset=utf-8" };

function startServer({ flavor, outDir }) {
  fs.mkdirSync(outDir, { recursive: true });
  const skinRoot = flavor === "webp" ? path.join(repoRoot, "editor", "public", "skins") : path.join(repoRoot, "skins");
  const sensorCandidates = [
    path.join(repoRoot, "editor", "public", "assets", "maimai", "chart", "sensor.webp"),
    path.join(repoRoot, "assets", "chart", "sensor.webp"),
  ];
  let resolveResult;
  let settled = false;
  const resultPromise = new Promise((resolve) => {
    resolveResult = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
  });
  const savedFiles = [];
  const logs = [];
  const upstreamStats = { chartHit: 0, chartFetched: 0, coverHit: 0, coverFetched: 0, failures: [] };

  function sendFile(res, file) {
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found: " + file);
      return false;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
    return true;
  }
  async function upstreamToCache(upstreamUrl, cacheFile, kind) {
    if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0) {
      if (kind === "chart") upstreamStats.chartHit++;
      else upstreamStats.coverHit++;
      return fs.readFileSync(cacheFile);
    }
    try {
      const resp = await fetch(upstreamUrl, { signal: AbortSignal.timeout(30000) });
      if (!resp.ok) {
        upstreamStats.failures.push(kind + " " + upstreamUrl + " HTTP " + resp.status);
        return null;
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length === 0) return null;
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, buf);
      if (kind === "chart") upstreamStats.chartFetched++;
      else upstreamStats.coverFetched++;
      return buf;
    } catch (e) {
      upstreamStats.failures.push(kind + " " + upstreamUrl + " " + String((e && e.message) || e));
      return null;
    }
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST") {
      const chunks = [];
      let total = 0;
      req.on("data", (c) => {
        total += c.length;
        if (total > 64 * 1024 * 1024) { req.destroy(); return; }
        chunks.push(c);
      });
      req.on("end", async () => {
        try {
          const body = Buffer.concat(chunks);
          if (u.pathname === "/__save") {
            const rawName = u.searchParams.get("name") || "frame.png";
            const safe = rawName.replace(/[^A-Za-z0-9_.-]/g, "_");
            if (!/\.png$/i.test(safe)) { res.writeHead(400); res.end("name must be .png"); return; }
            const dst = path.join(outDir, safe);
            fs.writeFileSync(dst, body);
            savedFiles.push({ name: safe, bytes: body.length, path: dst });
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("saved " + safe + " " + body.length);
            return;
          }
          if (u.pathname === "/__log") {
            const line = body.toString("utf8");
            logs.push(line);
            console.log("  [worker] " + line.slice(0, 500));
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("ok");
            return;
          }
          if (u.pathname === "/__result") {
            fs.writeFileSync(path.join(outDir, "report.json"), body);
            let parsed;
            try { parsed = JSON.parse(body.toString("utf8")); } catch (e) { parsed = { ok: false, fatal: "invalid result JSON: " + String(e) }; }
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("ok");
            resolveResult(parsed);
            return;
          }
          res.writeHead(404); res.end("nf");
        } catch (e) {
          res.writeHead(500); res.end(String(e));
        }
      });
      return;
    }

    const p = decodeURIComponent(u.pathname);
    (async () => {
      try {
        if (p === "/" || p === "/test/render-core-test.html") return sendFile(res, path.join(here, "render-core-test.html"));
        if (p === workerRel) return sendFile(res, workerFile);
        if (p === "/data/b50.json") return sendFile(res, path.join(repoRoot, "data", "b50.json"));
        if (p === "/b50/assets/sensor.webp") {
          const found = sensorCandidates.find((f) => fs.existsSync(f));
          return sendFile(res, found);
        }
        if (p.startsWith("/b50/skins/")) {
          const rel = p.slice("/b50/skins/".length);
          const target = path.resolve(skinRoot, rel);
          if (!target.startsWith(skinRoot + path.sep)) { res.writeHead(403); res.end("forbidden"); return; }
          return sendFile(res, target);
        }
        if (p.startsWith("/b50/skins/../")) { res.writeHead(403); res.end("forbidden"); return; }
        let m = /^\/b50\/chart\/([0-9]+)\.txt$/.exec(p);
        if (m) {
          const id = m[1];
          const cacheFile = path.join(cacheDir, "chart", id + ".txt");
          const buf = await upstreamToCache("https://assets2.lxns.net/maimai/chart/" + id + ".txt", cacheFile, "chart");
          if (!buf) { res.writeHead(404); res.end("chart unavailable"); return; }
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          res.end(buf);
          return;
        }
        m = /^\/b50\/cover\/([0-9]+)\.png$/.exec(p);
        if (m) {
          const id = m[1];
          const cacheFile = path.join(cacheDir, "cover", id + ".png");
          const buf = await upstreamToCache("https://assets2.lxns.net/maimai/jacket/" + id + ".png", cacheFile, "cover");
          if (!buf) { res.writeHead(404); res.end("cover unavailable"); return; }
          res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
          res.end(buf);
          return;
        }
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("nf " + p);
      } catch (e) {
        res.writeHead(500); res.end(String(e));
      }
    })();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        server,
        port,
        base: "http://127.0.0.1:" + port,
        resultPromise,
        savedFiles,
        logs,
        upstreamStats,
        resolveResult,
      });
    });
  });
}

function killBrowserTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
  } catch { /* ignore */ }
}

async function runCase(caseName, { query, flavor }) {
  const outDir = path.join(outRoot, caseName);
  const srv = await startServer({ flavor, outDir });
  const profileDir = path.join(cacheDir, "browser-profile-" + caseName + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6));
  fs.mkdirSync(profileDir, { recursive: true });
  const chromeArgs = [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    "--mute-audio", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    "--user-data-dir=" + profileDir, "--window-size=1100,800", srv.base + "/test/render-core-test.html" + query,
  ];
  console.log("\n[runner] case=" + caseName + " flavor=" + flavor + " -> " + srv.base);
  const child = spawn(browserExe, chromeArgs, { stdio: ["ignore", "ignore", "pipe"] });
  let stderrTail = "";
  child.stderr.on("data", (d) => { stderrTail = (stderrTail + d.toString()).slice(-6000); });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    srv.resolveResult({ ok: false, fatal: "runner timeout after " + timeoutMs + "ms", checks: [], failed: [], frames: [] });
  }, timeoutMs);
  const result = await srv.resultPromise;
  clearTimeout(timer);
  await new Promise((r) => setTimeout(r, 250));
  killBrowserTree(child);
  await new Promise((r) => setTimeout(r, 400));
  try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* ignore */ }
  await new Promise((r) => srv.server.close(r));
  if (timedOut) result.fatal = (result.fatal || "") + (stderrTail ? " | browser stderr tail: " + stderrTail.slice(-1500) : "");
  return { caseName, flavor, outDir, result, savedFiles: srv.savedFiles, logs: srv.logs, upstreamStats: srv.upstreamStats, stderrTail, timedOut };
}

/* ---------------- 4. 运行用例 ---------------- */
const cases = [];
if (only === "all" || only === "full" || only === "png") cases.push({ caseName: "skins-png", flavor: "png", query: "" });
if (only === "all" || only === "webp") cases.push({ caseName: "skins-webp-quick", flavor: "webp", query: "?quick=1" });
if (cases.length === 0) { console.error("[runner] unknown --only=" + only); process.exit(1); }

const tAll = Date.now();
const results = [];
for (const c of cases) results.push(await runCase(c.caseName, c));

/* ---------------- 5. 汇总输出 ---------------- */
let allOk = true;
function formatFrame(f) {
  return { name: f.name, scene: f.sceneIndex, localSec: f.localSec, bytes: f.pngBytes, meanLuma: f.meanLuma, minLuma: f.minLuma, maxLuma: f.maxLuma, darkRatio: f.darkRatio, whiteRatio: f.whiteRatio, coloredRatio: f.coloredRatio, pureBlackRatio: f.pureBlackRatio, pureWhiteRatio: f.pureWhiteRatio, quantColors: f.distinctQuantColors, chartBrightPixels: f.chartBrightPixels };
}
for (const r of results) {
  const res = r.result || {};
  const ok = !!res.ok && !res.fatal;
  if (!ok) allOk = false;
  console.log("\n================ case " + r.caseName + " (" + r.flavor + ") : " + (ok ? "PASS" : "FAIL") + " ================");
  if (res.fatal) console.log("FATAL:", res.fatal);
  console.log("checks: " + (res.checksTotal ?? 0) + " total, " + (res.checksFailed ?? 0) + " failed; frames: " + (res.frames?.length ?? 0) + "; elapsed: " + (res.elapsedMs ?? 0) + "ms");
  console.log("upstream: " + JSON.stringify(r.upstreamStats));
  for (const f of res.frames || []) console.log("  frame " + JSON.stringify(formatFrame(f)));
  for (const s of res.shows || []) console.log("  show " + JSON.stringify(s).slice(0, 1800));
  if (!ok || hasFlag("verbose")) {
    for (const c of res.checks || []) {
      if (!hasFlag("verbose") && c.ok) continue;
      console.log("  " + (c.ok ? "PASS" : "FAIL") + " " + c.name + (c.detail ? " :: " + String(c.detail).slice(0, 400) : ""));
    }
  }
  console.log("  PNGs: " + r.savedFiles.map((f) => f.path).join(" | "));
  if (!ok && r.stderrTail) console.log("  browser stderr tail:\n" + r.stderrTail.slice(-1500));
  // report.md
  const md = [];
  md.push("# B50 render-core 真 Worker 渲染测试报告 — " + r.caseName + " (" + r.flavor + ")");
  md.push("");
  md.push("- 结果: **" + (ok ? "PASS" : "FAIL") + "**");
  md.push("- 断言: " + (res.checksTotal ?? 0) + " 项，失败 " + (res.checksFailed ?? 0) + " 项；总耗时 " + (res.elapsedMs ?? 0) + " ms");
  md.push("- Worker bundle: " + workerRel + " (" + (fs.statSync(workerFile).size / 1024).toFixed(1) + " KB)");
  md.push("- 资源上游: " + JSON.stringify(r.upstreamStats));
  if (res.fatal) md.push("- FATAL: " + res.fatal);
  md.push("");
  if ((res.failed || []).length) {
    md.push("## 失败断言");
    for (const c of res.failed || []) md.push("- " + c.name + (c.detail ? " :: " + c.detail : ""));
    md.push("");
  }
  md.push("## 帧统计（PNG 路径相对 " + path.relative(repoRoot, r.outDir) + "）");
  md.push("");
  md.push("| PNG | 场景 | localSec | 大小(B) | 平均亮度 | 亮度范围 | 暗像素比 | 亮像素比 | 彩色像素比 | 纯黑比 | 纯白比 | 量化色数 | 谱面区亮彩像素 |");
  md.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const f of res.frames || []) {
    const x = formatFrame(f);
    md.push("| " + x.name + " | " + x.scene + " | " + x.localSec + " | " + x.bytes + " | " + x.meanLuma + " | " + x.minLuma + "~" + x.maxLuma + " | " + x.darkRatio + " | " + x.whiteRatio + " | " + x.coloredRatio + " | " + x.pureBlackRatio + " | " + x.pureWhiteRatio + " | " + x.quantColors + " | " + x.chartBrightPixels + " |");
  }
  md.push("");
  md.push("## 全部断言");
  for (const c of res.checks || []) md.push("- [" + (c.ok ? "x" : " ") + "] " + c.name + (c.ok ? "" : " :: " + (c.detail || "")));
  md.push("");
  fs.writeFileSync(path.join(r.outDir, "report.md"), md.join("\n"), "utf8");
  fs.writeFileSync(path.join(r.outDir, "summary.json"), JSON.stringify({ case: r.caseName, flavor: r.flavor, ok, upstream: r.upstreamStats, frames: (res.frames || []).map(formatFrame), savedFiles: r.savedFiles }, null, 2), "utf8");
}

console.log("\n[runner] ALL " + (allOk ? "PASS" : "FAIL") + " in " + ((Date.now() - tAll) / 1000).toFixed(1) + "s; output root: " + outRoot);
process.exit(allOk ? 0 : 1);

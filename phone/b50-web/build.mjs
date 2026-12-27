#!/usr/bin/env node
/**
 * B50 Worker 构建脚本：用仓库根目录已安装的 esbuild 把 src/worker.ts 打成单文件 IIFE
 * （classic Worker 可直接 new Worker('/b50/b50-worker.js')）。
 *
 *   node build.mjs                          → dist/b50-worker.js（内联真正的 src/render-core.ts）
 *   node build.mjs --mock-render-core       → 仅测试：把 './render-core' 换成 test/mock-render-core.ts
 *   node build.mjs --outfile=a/b.js         → 自定义输出（相对脚本目录）
 *   node build.mjs --minify                 → 压缩
 *
 * 路径全部相对脚本自身，Windows / Linux 通用。esbuild 从脚本所在目录向上找 node_modules
 * （即 fork/node_modules/esbuild，仓库根 package.json 已安装）。
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..", "..");

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
const getOpt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(name + "="));
  return hit ? hit.slice(name.length + 1) : dflt;
};

const mock = hasFlag("--mock-render-core");
const minify = hasFlag("--minify");
const outfile = path.resolve(scriptDir, getOpt("--outfile", mock ? "test/out/b50-worker.mock.js" : "dist/b50-worker.js"));
const entry = path.join(scriptDir, "src", "worker.ts");
const realRenderCore = path.join(scriptDir, "src", "render-core.ts");

let esbuild;
try {
  esbuild = require("esbuild");
} catch (e) {
  console.error("[build] 找不到 esbuild：请确认已在仓库根目录（" + repoRoot + "）执行过 npm install。", e && e.message);
  process.exit(1);
}

if (!mock && !fs.existsSync(realRenderCore)) {
  console.error("[build] 缺少 " + realRenderCore);
  console.error("[build] 正式构建必须内联真正的 render-core.ts；仅测试链路可用 --mock-render-core（输出到 test/out/，不会覆盖 dist/）。");
  process.exit(1);
}

const mockRenderCorePlugin = {
  name: "b50-mock-render-core",
  setup(b) {
    b.onResolve({ filter: /^\.\/render-core$/ }, (a) => {
      if (a.importer === entry) {
        return { path: path.join(scriptDir, "test", "mock-render-core.ts") };
      }
      return null;
    });
  },
};

const t0 = Date.now();
fs.mkdirSync(path.dirname(outfile), { recursive: true });
await esbuild.build({
  absWorkingDir: scriptDir,
  entryPoints: [entry],
  outfile,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome110", "es2022"],
  minify,
  sourcemap: false,
  legalComments: "none",
  charset: "utf8",
  logLevel: "info",
  treeShaking: true,
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  plugins: mock ? [mockRenderCorePlugin] : [],
});
const stat = fs.statSync(outfile);
const isReal = !mock;
console.log("[build] " + (isReal ? "正式" : "测试 mock") + "产物 " + path.relative(repoRoot, outfile) + " " + (stat.size / 1024).toFixed(1) + " KB，" + (Date.now() - t0) + " ms");
if (isReal) {
  const src = fs.readFileSync(outfile, "utf8");
  // 简单自检：正式产物不应含 mock 标记
  if (src.includes("__B50_MOCK_RENDER_CORE__")) {
    console.error("[build] 错误：正式产物里出现了 mock render-core 标记");
    process.exit(1);
  }
  console.log("[build] 已内联 src/render-core.ts（" + (fs.statSync(realRenderCore).size / 1024).toFixed(1) + " KB 源码）");
}

#!/usr/bin/env bash
# 手工构建 APK：aapt2 → javac → d8 → 追加 dex/lib → zipalign → apksigner
# 本机没有 gradle，也不依赖网络。
set -euo pipefail

export MSYS_NO_PATHCONV=1
export MSYS2_ARG_CONV_EXCL='*'

SDK="D:/AllExe/android-sdk"
BT="$SDK/build-tools/34.0.0"
PLATFORM="$SDK/platforms/android-33/android.jar"
JDK="D:/AllExe/jdk17/bin"

ROOT="D:/AITemp/tmp/2026-11-03_maipreview_app"
PROJ="$ROOT"
SRC="$PROJ/src"
GEN="$PROJ/gen"
OBJ="$PROJ/obj"
DEX="$PROJ/dex"
OUT="$PROJ/dist"
ASSETS="$PROJ/assets"
KEYSTORE="$PROJ/keys/mai.keystore"
KS_PASS="maipreview"
KS_ALIAS="mai"
GOST_SO="$PROJ/lib/arm64-v8a/libgost.so"
SSHD_SO="$PROJ/lib/arm64-v8a/libsshd.so"
SSHD_SRC="D:/AITemp/tmp/2026-11-12_sshserver/libsshd.so"

# 注意：版本号以 AndroidManifest.xml 里的 versionCode/versionName 为准。
# 下面两个环境变量只作为 aapt2 的兜底参数，manifest 里一旦显式写了就以 manifest 为准
# （实测 VC=7 VN=1.2.1 ./build.sh 出的包仍然是 manifest 里的 6/1.2.0）。
# 要升版本请直接改 AndroidManifest.xml 第 4、5 行。
VC="${VC:-6}"
VN="${VN:-1.2.0}"

rm -rf "$GEN" "$OBJ" "$DEX" "$OUT"
mkdir -p "$GEN" "$OBJ" "$DEX" "$OUT"

echo "== 1/6 准备 assets 与 libgost.so =="
mkdir -p "$ASSETS/web"
# 注意：这里必须指向「机器人真正在用的那套 web」，不是 _deploy_stage。
# _deploy_stage/mai_preview/server 是 2026-10-17 的旧版（encoder-worker.js 15828
# 字节、没有 AudioEncoder，也就没有音轨），照它打包就会打出一个无声 APK。
# 生产 web 目录里那份 encoder-worker.js 是 40620 字节，含 SE 打点音混音 + tanh
# 软限幅 + AAC 192k + 等待式背压（后者修掉了每 1.493s 一次的半帧静音塌陷）。
SRV="C:/Users/Administrator/Desktop/机器人搭建工具/HoshinoBot/hoshino/modules/mai_preview/phone_client/web"
for f in worker.html encoder-worker.js render-bundle.js vendor_mp4_muxer.mjs answer.wav; do
  if [ ! -f "$SRV/$f" ]; then
    echo "!! 缺 $SRV/$f" >&2
    exit 1
  fi
  cp -f "$SRV/$f" "$ASSETS/web/$f"
done
# ---- B50 渲染资源（fork/phone/b50-web/CONTRACT.md 第 5 节）----
# 打进 assets/web/b50/：
#   b50-worker.js              ← dist/b50-worker.js（单文件 IIFE）
#   skins/maigen-prism/**      ← fork/skins/maigen-prism
#   skins/maigen-circle/**     ← fork/skins/maigen-circle（scorehub-card 的 slideAudio 用 ../maigen-circle/ 相对引用它，保持目录结构）
#   skins/scorehub-card/**     ← fork/skins/scorehub-card
#   assets/sensor.webp         ← fork/assets/chart/sensor.webp
#   sfx/<键名>.wav             ← fork/assets/chart/*.wav（11 个打点音，键名=文件名）
B50_FORK="${B50_FORK:-D:/AITemp/tmp/2026-12-27_maimai-b50/fork}"
B50_WEB="$B50_FORK/phone/b50-web"
B50_DIST="$B50_WEB/dist/b50-worker.js"
B50_SKINS_SRC="$B50_FORK/skins"
B50_CHART_SRC="$B50_FORK/assets/chart"
B50_ASSETS="$ASSETS/web/b50"
rm -rf "$B50_ASSETS"
mkdir -p "$B50_ASSETS/assets" "$B50_ASSETS/sfx" "$B50_ASSETS/skins"
if [ ! -s "$B50_DIST" ]; then
  echo "!! 缺 $B50_DIST（B50 Worker 尚未构建）" >&2
  exit 1
fi
cp -f "$B50_DIST" "$B50_ASSETS/b50-worker.js"
for skin in maigen-prism maigen-circle scorehub-card; do
  if [ ! -f "$B50_SKINS_SRC/$skin/skin.json" ]; then
    echo "!! 缺皮肤 $B50_SKINS_SRC/$skin/skin.json" >&2
    exit 1
  fi
  cp -R -f "$B50_SKINS_SRC/$skin" "$B50_ASSETS/skins/$skin"
done
if [ ! -s "$B50_CHART_SRC/sensor.webp" ]; then
  echo "!! 缺 $B50_CHART_SRC/sensor.webp" >&2
  exit 1
fi
cp -f "$B50_CHART_SRC/sensor.webp" "$B50_ASSETS/assets/sensor.webp"
# 契约第 4 节的 11 个键：answer tap touch break slide cheer ex firework break_slide break_slide_cheer touch_hold
for sfx in answer tap touch break slide cheer ex firework break_slide break_slide_cheer touch_hold; do
  if [ ! -s "$B50_CHART_SRC/$sfx.wav" ]; then
    echo "!! 缺 $B50_CHART_SRC/$sfx.wav" >&2
    exit 1
  fi
  cp -f "$B50_CHART_SRC/$sfx.wav" "$B50_ASSETS/sfx/$sfx.wav"
done
echo "-- B50 资源："
ls -l "$B50_ASSETS/b50-worker.js" "$B50_ASSETS/assets/sensor.webp"
ls -l "$B50_ASSETS/sfx"
for skin in maigen-prism maigen-circle scorehub-card; do
  echo "   skins/$skin: $(find "$B50_ASSETS/skins/$skin" -type f | wc -l) files"
done

# gost：Android 10+ 只允许从 nativeLibraryDir 执行二进制，
# 所以必须命名成 lib<name>.so 放 lib/arm64-v8a/，运行时从
# /data/app/<pkg>/lib/arm64/libgost.so 取。
mkdir -p "$PROJ/lib/arm64-v8a"
if [ ! -f "$GOST_SO" ]; then
  cp -f "D:/AITemp/tmp/gostprobe/gost" "$GOST_SO"
  chmod 755 "$GOST_SO"
fi
# 内嵌 sshd：Go 静态编译的 aarch64 PIE，改名 libsshd.so 同样靠 nativeLibraryDir 执行。
if [ -f "$SSHD_SRC" ]; then
  cp -f "$SSHD_SRC" "$SSHD_SO"
  chmod 755 "$SSHD_SO"
fi
ls -l "$ASSETS/web" "$GOST_SO" "$SSHD_SO"

echo "== 2/6 aapt2 link =="
"$BT/aapt2.exe" link \
  -o "$OUT/base.apk" \
  -I "$PLATFORM" \
  --manifest "$PROJ/AndroidManifest.xml" \
  -A "$ASSETS" \
  --java "$GEN" \
  --min-sdk-version 26 \
  --target-sdk-version 33 \
  --version-code "$VC" \
  --version-name "$VN" \
  --auto-add-overlay

echo "== 3/6 javac =="
find "$SRC" -name '*.java' > "$PROJ/sources.txt"
find "$GEN" -name '*.java' >> "$PROJ/sources.txt"
# javac 17 已移除 -bootclasspath，改为 -source 8 -target 8 + -classpath android.jar。
"$JDK/javac.exe" -source 8 -target 8 -encoding UTF-8 -nowarn -Xlint:-options \
  -classpath "$PLATFORM" \
  -d "$OBJ" \
  @"$PROJ/sources.txt"

echo "== 4/6 d8 =="
export JAVA_HOME="D:/AllExe/jdk17"
export PATH="/d/AllExe/jdk17/bin:$PATH"
CLASSES=$(find "$OBJ" -name '*.class')
"$BT/d8.bat" --lib "$PLATFORM" --min-api 26 --output "$DEX" $CLASSES

echo "== 5/6 打包 dex + libgost.so =="
cp -f "$OUT/base.apk" "$OUT/unsigned.apk"
py -3.10 "$PROJ/pack_dex.py" "$OUT/unsigned.apk" "$OUT/withdex.apk" \
  "$DEX/classes.dex" \
  "$GOST_SO" "lib/arm64-v8a/libgost.so" \
  "$SSHD_SO" "lib/arm64-v8a/libsshd.so"
# -p 4：把 .so 按 4KB 页对齐（extractNativeLibs 两种模式下都更稳）
"$BT/zipalign.exe" -f -p 4 "$OUT/withdex.apk" "$OUT/aligned.apk"

echo "== 6/6 签名 =="
"$BT/apksigner.bat" sign \
  --ks "$KEYSTORE" \
  --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KS_PASS" \
  --ks-key-alias "$KS_ALIAS" \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --out "$OUT/mai-preview-node.apk" \
  "$OUT/aligned.apk"

"$BT/apksigner.bat" verify --print-certs "$OUT/mai-preview-node.apk" | head -6
ls -l "$OUT/mai-preview-node.apk"
echo "OK → $OUT/mai-preview-node.apk"

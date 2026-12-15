#!/usr/bin/env bash
# Packages a prebuilt Android-mode Vite dist/ as a self-contained APK without Gradle.
set -euo pipefail
: "${ANDROID_HOME:?Android SDK is required}"
: "${JAVA_HOME:?JDK is required}"
: "${APK_KEYSTORE:?Signing keystore is required}"
: "${APK_PASSWORD_FILE:?Passphrase file is required}"
DIST="$(realpath "${1:?Pass web dist directory}")"
OUT="$(realpath -m "${2:?Pass output APK path}")"
cd "$(dirname "$0")"
TOOLS="$ANDROID_HOME/build-tools/35.0.1"
PLATFORM="$ANDROID_HOME/platforms/android-35/android.jar"
export PATH="$JAVA_HOME/bin:$PATH"
python3 check-android-dist.py "$DIST"
mkdir -p build "$(dirname "$OUT")"
WORK="$(mktemp -d "$PWD/build/run.XXXXXXXX")"
mkdir -p "$WORK"/{assets/tiding,classes,dex}
test -f "$DIST/index.html"
test -d "$DIST/assets"
test ! -e "$DIST/sw.js"
cp "$DIST/index.html" "$WORK/assets/tiding/"
cp -a "$DIST/assets" "$WORK/assets/tiding/"
"$TOOLS/aapt2" compile --dir app/src/main/res -o "$WORK/res.zip"
"$TOOLS/aapt2" link -I "$PLATFORM" --manifest app/src/main/AndroidManifest.xml     -A "$WORK/assets" -R "$WORK/res.zip" -o "$WORK/unsigned.apk"
javac --release 8 -classpath "$PLATFORM" -d "$WORK/classes"     app/src/main/java/ru/tidingm/staging/*.java
jar cf "$WORK/app.jar" -C "$WORK/classes" .
"$TOOLS/d8" --release --min-api 26 --lib "$PLATFORM" --output "$WORK/dex" "$WORK/app.jar"
zip -q -j "$WORK/unsigned.apk" "$WORK/dex/classes.dex"
"$TOOLS/zipalign" -f -P 16 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"
"$TOOLS/apksigner" sign --ks "$APK_KEYSTORE" --ks-key-alias tiding-staging     --ks-pass "file:$APK_PASSWORD_FILE" --v4-signing-enabled false --out "$OUT" "$WORK/aligned.apk"
"$TOOLS/zipalign" -c -P 16 4 "$OUT"
"$TOOLS/apksigner" verify --verbose --print-certs "$OUT"
"$TOOLS/aapt2" dump badging "$OUT"
sha256sum "$OUT"

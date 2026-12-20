#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

export JAVA_HOME="${JAVA_HOME:-$HOME/.local/opt/jdk-21}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export PATH="$HOME/.local/bin:$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"

cd "$ROOT_DIR/app"
printf 'sdk.dir=%s\n' "$ANDROID_HOME" > android/local.properties

echo "==> Sincronizando assets web con Capacitor..."
npx cap sync android

echo "==> Compilando APK debug con Gradle..."
cd android
./gradlew assembleDebug --no-daemon

APK_SRC="$ROOT_DIR/app/android/app/build/outputs/apk/debug/app-debug.apk"
OUT_DIR="$ROOT_DIR/dist"
mkdir -p "$OUT_DIR"
cp "$APK_SRC" "$OUT_DIR/Libro-Diario.apk"

echo ""
echo "APK listo en: $OUT_DIR/Libro-Diario.apk"
ls -lh "$OUT_DIR/Libro-Diario.apk"

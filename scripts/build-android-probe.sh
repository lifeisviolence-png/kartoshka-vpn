#!/usr/bin/env bash
# Builds the test-only probe APK used by the Phase 1.5 emulator job.
#
# The probe is not part of the application and is never published. It provides
# two things adb cannot do on a non-rooted emulator: a raw DNS query from an app
# that is inside the tunnel, and a second VpnService that forces Android to call
# onRevoke() on KartoshkaVPN.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"
OUT="${1:-/tmp/kpv-probe}"
BUILD_TOOLS="${KPV_BUILD_TOOLS:-$(find "$SDK/build-tools" -maxdepth 1 -type d -name '[0-9]*' | sort -V | tail -1)}"
PLATFORM="${KPV_PLATFORM:-$(find "$SDK/platforms" -maxdepth 1 -type d -name 'android-*' | sort -V | tail -1)}"
AAPT="$BUILD_TOOLS/aapt"
D8="$BUILD_TOOLS/d8"
APKSIGNER="$BUILD_TOOLS/apksigner"
ZIPALIGN="$BUILD_TOOLS/zipalign"
JAR="$PLATFORM/android.jar"

for tool in "$AAPT" "$D8" "$APKSIGNER" "$ZIPALIGN" "$JAR"; do
  test -e "$tool" || { echo "ERROR: missing $tool" >&2; exit 1; }
done

rm -rf "$OUT"
mkdir -p "$OUT/gen" "$OUT/classes" "$OUT/dex"

"$AAPT" package -f -m \
  -J "$OUT/gen" \
  -M "$ROOT/tests/android-probe/AndroidManifest.xml" \
  -I "$JAR"

find "$ROOT/tests/android-probe/src" -name '*.java' > "$OUT/sources.txt"
find "$OUT/gen" -name '*.java' >> "$OUT/sources.txt"

javac -source 8 -target 8 \
  -bootclasspath "$JAR" \
  -classpath "$JAR" \
  -d "$OUT/classes" \
  @"$OUT/sources.txt"

find "$OUT/classes" -name '*.class' > "$OUT/classes.txt"
"$D8" --lib "$JAR" --min-api 26 --output "$OUT/dex" @"$OUT/classes.txt"

"$AAPT" package -f \
  -M "$ROOT/tests/android-probe/AndroidManifest.xml" \
  -I "$JAR" \
  -F "$OUT/probe-unsigned.apk"
(cd "$OUT/dex" && zip -q "$OUT/probe-unsigned.apk" classes.dex)

"$ZIPALIGN" -f 4 "$OUT/probe-unsigned.apk" "$OUT/probe-aligned.apk"

KS="${KPV_DEBUG_KEYSTORE:-$HOME/.android/debug.keystore}"
if [ ! -f "$KS" ]; then
  mkdir -p "$(dirname "$KS")"
  keytool -genkeypair -v \
    -keystore "$KS" -storepass android -alias androiddebugkey -keypass android \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Android Debug,O=Android,C=US" >/dev/null 2>&1
fi
"$APKSIGNER" sign \
  --ks "$KS" --ks-pass pass:android --key-pass pass:android \
  --out "$OUT/kpv-probe.apk" "$OUT/probe-aligned.apk"
"$APKSIGNER" verify --print-certs "$OUT/kpv-probe.apk" | head -5
"$AAPT" dump badging "$OUT/kpv-probe.apk" | grep -E "^package:|sdkVersion|targetSdkVersion"
echo "PROBE_APK_OK $OUT/kpv-probe.apk"

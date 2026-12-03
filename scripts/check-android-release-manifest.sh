#!/usr/bin/env bash
# Release APK manifest gate.
#
# Fails if the release build is debuggable, still contains the debug-only
# KpvTestStartActivity, or requests any permission outside the reviewed list.
# The list includes the AndroidX-generated DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION,
# which is part of the merged manifest, not an app feature.
set -euo pipefail

APK="${1:-}"
if [ -z "$APK" ] || [ ! -f "$APK" ]; then
  echo "usage: $0 <release.apk>" >&2
  exit 2
fi

AAPT="${AAPT:-}"
if [ -z "$AAPT" ]; then
  for sdk in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Android/Sdk" /usr/local/lib/android/sdk; do
    [ -n "$sdk" ] || continue
    candidate="$(find "$sdk/build-tools" -maxdepth 2 -type f -name aapt 2>/dev/null | sort -V | tail -1)"
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then AAPT="$candidate"; break; fi
  done
  if [ -z "$AAPT" ] && command -v aapt >/dev/null 2>&1; then AAPT="$(command -v aapt)"; fi
  if [ -z "$AAPT" ]; then
    echo 'ERROR: aapt not found; set AAPT or ANDROID_HOME' >&2
    exit 2
  fi
fi

fail() { echo "RELEASE_MANIFEST_FAIL: $*" >&2; exit 1; }

BADGING="$("$AAPT" dump badging "$APK")"
grep -q "package: name='ru.kartoshka.vpn'" <<<"$BADGING" || fail 'unexpected package name'
if grep -q 'application-debuggable' <<<"$BADGING"; then
  fail 'release APK is debuggable'
fi

TREE="$("$AAPT" dump xmltree "$APK" AndroidManifest.xml)"
if grep -q 'KpvTestStartActivity' <<<"$TREE"; then
  fail 'debug-only KpvTestStartActivity is present in the release manifest'
fi

EXPECTED="$(cat <<'EOF'
android.permission.ACCESS_NETWORK_STATE
android.permission.FOREGROUND_SERVICE
android.permission.FOREGROUND_SERVICE_SPECIAL_USE
android.permission.INTERNET
android.permission.POST_NOTIFICATIONS
ru.kartoshka.vpn.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION
EOF
)"
ACTUAL="$("$AAPT" dump permissions "$APK" | sed -n "s/^uses-permission: name='\([^']*\)'$/\1/p" | sort -u)"
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo 'Expected permissions:' >&2
  echo "$EXPECTED" >&2
  echo 'Actual permissions:' >&2
  echo "$ACTUAL" >&2
  fail 'permission list changed; review it before releasing'
fi

echo "RELEASE_MANIFEST_OK package=ru.kartoshka.vpn permissions=$(wc -l <<<"$ACTUAL")"

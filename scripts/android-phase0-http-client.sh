#!/system/bin/sh
# Minimal HTTP client for the Android emulator proofs. It runs inside the
# emulator as the shell UID, so its traffic is routed through the VpnService
# TUN. The default destination is 10.0.2.2:8080, which the Phase 0/1 test
# outbound redirects to 127.0.0.1:8081 (published by `adb reverse`). Keeping
# stdin open for a few seconds makes toybox nc wait for the response instead of
# closing the socket immediately.
#
# The UI test passes a TEST-NET-3 address instead: production routing sends
# private ranges (10.0.0.0/8) directly, so 10.0.2.2 would bypass the proxy and
# would not prove that TUN traffic reached the VLESS outbound.
#
# Usage: kpv-http-client.sh [host] [port]
set -u

HOST="${1:-10.0.2.2}"
PORT="${2:-8080}"

if command -v nc >/dev/null 2>&1; then
  {
    printf 'GET / HTTP/1.0\r\nHost: %s\r\nConnection: close\r\n\r\n' "$HOST"
    sleep 8
  } | nc "$HOST" "$PORT"
  exit $?
fi

echo "no nc client in the emulator system image" >&2
exit 127

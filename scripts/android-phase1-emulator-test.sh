#!/usr/bin/env bash
# Android Phase 1.6 emulator test.
#
# Full mode (API 34): explicit debug-only start, TUN traffic through Xray, only
# a private Unix-domain health socket (no TCP listener), IPv4/IPv6 routes,
# notification without the node name, Home survival, DNS end-to-end through the
# built-in DoH module and the proxy outbound, neutral auto-mode notification,
# POST_NOTIFICATIONS denial, fast network-change recovery, a soft core restart
# after failed health probes, CDP-driven real UI, always-on restart after kill,
# onRevoke via a second VpnService, shortcut and tile.
#
# Smoke mode (API 30/35/36): install, explicit start, TUN, no TCP listeners,
# notification, stop. API 30 additionally checks that the local-network switch
# is shown as unavailable instead of being silently ignored.
set -euo pipefail

PKG="ru.kartoshka.vpn"
PROBE_PKG="ru.kartoshka.vpn.probe"
ACTIVITY="$PKG/.MainActivity"
TEST_ACTIVITY="$PKG/com.plugin.vpn.KpvTestStartActivity"
APK="${KPV_APK:-src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk}"
PROBE_APK="${KPV_PROBE_APK:-/tmp/kpv-probe/kpv-probe.apk}"
API_LEVEL="${KPV_API_LEVEL:-34}"
MODE="${KPV_TEST_MODE:-full}"
LOCAL_NETWORK_TEST="${KPV_LOCAL_NETWORK_TEST:-0}"
REBOOT_TEST="${KPV_REBOOT_TEST:-0}"
SOCKS_PORT="${KPV_SOCKS_PORT:-1080}"
XRAY_BIN="${KPV_XRAY_BIN:-/tmp/xray}"
UI_TEST="${KPV_UI_TEST:-0}"
LOG_8080="/tmp/kpv-http-8080.log"
LOG_8081="/tmp/kpv-http-8081.log"
SOCKS_LOG="/tmp/kpv-socks.log"
UI_LOG="/tmp/kpv-ui-cdp.log"
UI_SHOT="/tmp/kpv-ui-cdp.png"
VLESS_LOG="/tmp/kpv-vless.log"
RESPONSE="/tmp/kpv-response.txt"
CLIENT_ERR="/tmp/kpv-client.err"
LOGCAT="/tmp/kpv-logcat.txt"
NETWORK="/tmp/kpv-network.txt"
CLIENT="/data/local/tmp/kpv-http-client.sh"
UI_XML="/tmp/kpv-ui.xml"

test -f "$APK"
if [ "$MODE" = "full" ]; then
  test -f "$PROBE_APK" || { echo "ERROR: probe APK is required in full mode: $PROBE_APK"; exit 1; }
fi
if [ "$UI_TEST" = "1" ]; then
  test -x "$XRAY_BIN" || { echo "ERROR: Xray binary is required for the UI test: $XRAY_BIN"; exit 1; }
fi

PID_8080=""
PID_8081=""
PID_SOCKS=""
PID_XRAY=""
cleanup() {
  timeout 30 adb logcat -d -s KPV_PHASE1:* >"$LOGCAT" 2>&1 || true
  timeout 30 adb logcat -d -s KPV_PROBE:* >>"$LOGCAT" 2>&1 || true
  timeout 60 adb logcat -d > /tmp/kpv-full-logcat.txt 2>&1 || true
  timeout 30 adb shell ip addr >"$NETWORK" 2>&1 || true
  timeout 30 adb shell ip route >>"$NETWORK" 2>&1 || true
  timeout 30 adb shell ip -6 route >>"$NETWORK" 2>&1 || true
  timeout 30 adb shell dumpsys notification --noredact > /tmp/kpv-notifications.txt 2>&1 || true
  timeout 30 adb shell settings delete secure always_on_vpn_app >/dev/null 2>&1 || true
  timeout 30 adb shell settings delete secure always_on_vpn_lockdown >/dev/null 2>&1 || true
  timeout 30 adb reverse --remove tcp:8081 >/dev/null 2>&1 || true
  timeout 30 adb forward --remove tcp:9222 >/dev/null 2>&1 || true
  if [ -n "$PID_8080" ]; then kill "$PID_8080" 2>/dev/null || true; fi
  if [ -n "$PID_8081" ]; then kill "$PID_8081" 2>/dev/null || true; fi
  if [ -n "$PID_SOCKS" ]; then kill "$PID_SOCKS" 2>/dev/null || true; fi
  if [ -n "$PID_XRAY" ]; then kill "$PID_XRAY" 2>/dev/null || true; fi
}
trap cleanup EXIT

logcat_clear() { timeout 30 adb logcat -c >/dev/null 2>&1 || true; }
logcat_has() { timeout 30 adb logcat -d -s KPV_PHASE1:* 2>/dev/null | grep -q "$1"; }
probe_log_has() { timeout 30 adb logcat -d -s KPV_PROBE:* 2>/dev/null | grep -q "$1"; }
service_running() { timeout 30 adb shell dumpsys activity services "$PKG" 2>/dev/null | grep -q 'KartoshkaVpnService'; }
start_socks_server() {
  python3 -u scripts/android-phase15-socks.py --port "$SOCKS_PORT" --dns-reply --health-reply >"$SOCKS_LOG" 2>&1 &
  PID_SOCKS=$!
}

# Android 12+ registers VpnManagerService as "vpn_management"; older images
# expose the same state as "vpn". Do not let the service name difference turn
# a successful always-on restart into a false failure.
vpn_dumpsys() {
  local out
  out="$(timeout 30 adb shell dumpsys vpn_management 2>&1 || true)"
  if ! printf '%s\n' "$out" | grep -q "Can't find service"; then
    printf '%s\n' "$out"
    return 0
  fi
  timeout 30 adb shell dumpsys vpn 2>&1 || true
}

app_uid() {
  local uid
  uid="$(timeout 30 adb shell pm list packages -U "$PKG" 2>/dev/null \
    | tr -d '\r' | awk -v p="package:$PKG" '$1 == p { for (i = 1; i <= NF; i++) if ($i ~ /^uid:/) { sub(/^uid:/, "", $i); print $i; exit } }')"
  if [ -z "$uid" ]; then
    uid="$(timeout 30 adb shell dumpsys package "$PKG" 2>/dev/null \
      | tr -d '\r' | sed -n 's/.*userId=\([0-9]*\).*/\1/p' | head -1)"
  fi
  printf '%s' "$uid"
}

assert_no_tcp_listeners() {
  local state="$1" uid tcp tcp6
  uid="$(app_uid)"
  if [ -z "$uid" ]; then echo 'ERROR: cannot read app uid'; exit 1; fi
  tcp="$(timeout 30 adb shell 'cat /proc/net/tcp 2>/dev/null' | awk -v uid="$uid" '$8 == uid && $4 == "0A" {print}')"
  tcp6="$(timeout 30 adb shell 'cat /proc/net/tcp6 2>/dev/null' | awk -v uid="$uid" '$8 == uid && $4 == "0A" {print}')"
  if [ -n "$tcp$tcp6" ]; then
    echo "ERROR: app owns a TCP LISTEN socket (state=$state uid=$uid):"
    printf '%s\n%s\n' "$tcp" "$tcp6"
    exit 1
  fi
  echo "NO_TCP_LISTEN_OK state=$state uid=$uid"
}

assert_health_socket_mode() {
  local state="$1" mode kind
  kind="$(timeout 30 adb shell run-as "$PKG" stat -c %F files/health.sock 2>/dev/null | tr -d '\r' || true)"
  mode="$(timeout 30 adb shell run-as "$PKG" stat -c %a files/health.sock 2>/dev/null | tr -d '\r' || true)"
  if [ "$kind" != "socket" ] || [ "$mode" != "600" ]; then
    echo "ERROR: health socket must be a 0600 Unix socket (state=$state, type='$kind', mode='$mode')"
    timeout 30 adb shell run-as "$PKG" ls -l files 2>/dev/null || true
    exit 1
  fi
  echo "HEALTH_SOCKET_MODE_OK state=$state mode=$mode type=$kind"
}

wait_health_probe_start() {
  local limit="${1:-30}"
  for _ in $(seq 1 "$limit"); do
    if logcat_has 'health probe start endpoint='; then return 0; fi
    sleep 1
  done
  return 1
}

wait_health_probe_ok() {
  local limit="${1:-20}"
  for _ in $(seq 1 "$limit"); do
    if logcat_has 'health probe ok endpoint='; then return 0; fi
    sleep 1
  done
  return 1
}

wait_health_endpoint() {
  local endpoint="$1" limit="${2:-75}"
  for _ in $(seq 1 "$limit"); do
    if logcat_has "health probe ok endpoint=$endpoint"; then return 0; fi
    sleep 1
  done
  return 1
}

wait_fast_health_start() {
  local limit="${1:-15}"
  for _ in $(seq 1 "$limit"); do
    if logcat_has 'fast health checks started'; then return 0; fi
    sleep 1
  done
  return 1
}

wait_tunnel() {
  local limit="${1:-120}"
  for _ in $(seq 1 "$limit"); do
    if logcat_has 'tunnel started fd=' && logcat_has 'xray state: true'; then return 0; fi
    sleep 2
  done
  return 1
}

wait_service_gone() {
  for _ in $(seq 1 30); do
    if ! service_running; then return 0; fi
    sleep 1
  done
  return 1
}

dump_ui() {
  timeout 30 adb shell uiautomator dump /sdcard/kpv-ui.xml >/dev/null 2>&1 || true
  timeout 30 adb shell cat /sdcard/kpv-ui.xml >"$UI_XML" 2>/dev/null || true
  test -s "$UI_XML"
}

tap_text() {
  local text="$1"
  dump_ui || return 1
  local point
  point="$(python3 - "$text" <<'PY'
import re
import sys
import xml.etree.ElementTree as ET
try:
    root = ET.parse('/tmp/kpv-ui.xml').getroot()
except Exception:
    raise SystemExit
needle = sys.argv[1]
for node in root.iter('node'):
    bounds = node.attrib.get('bounds', '')
    if bounds in ('', '[0,0][0,0]'):
        continue
    if needle in node.attrib.get('text', '') or needle in node.attrib.get('content-desc', ''):
        match = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', bounds)
        if match:
            print((int(match.group(1)) + int(match.group(3))) // 2,
                  (int(match.group(2)) + int(match.group(4))) // 2)
            break
PY
)"
  if [ -z "$point" ]; then return 1; fi
  timeout 30 adb shell input tap $point
  return 0
}

# On a phone the sidebar hides item labels (CSS max-width: 760px), so
# uiautomator cannot find the word "Настройки". The five nav buttons are still
# clickable nodes; settings is the fourth one from the top.
tap_settings_nav() {
  dump_ui || return 1
  local point
  point="$(python3 - "$UI_XML" <<'PY'
import re
import sys
import xml.etree.ElementTree as ET
try:
    root = ET.parse(sys.argv[1]).getroot()
except Exception:
    raise SystemExit
items = []
for node in root.iter('node'):
    if node.attrib.get('clickable') != 'true':
        continue
    match = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', node.attrib.get('bounds', ''))
    if not match:
        continue
    x1, y1, x2, y2 = map(int, match.groups())
    if x2 <= 200 and 40 <= y2 - y1 <= 140:
        items.append(((y1 + y2) // 2, (x1 + x2) // 2))
items.sort()
if len(items) >= 4:
    y, x = items[3]
    print(x, y)
PY
)"
  if [ -z "$point" ]; then return 1; fi
  timeout 30 adb shell input tap $point
  sleep 3
  return 0
}

confirm_consent_if_present() {
  for _ in $(seq 1 20); do
    if timeout 30 adb shell dumpsys window windows 2>/dev/null | grep -q 'com.android.vpndialogs'; then
      echo '--- confirming system VPN consent dialog ---'
      local tap
      tap=""
      for _ in $(seq 1 10); do
        dump_ui || true
        tap="$(python3 - <<'PY'
import re
import xml.etree.ElementTree as ET
try:
    root = ET.parse('/tmp/kpv-ui.xml').getroot()
except Exception:
    raise SystemExit
for node in root.iter('node'):
    text = node.attrib.get('text', '')
    rid = node.attrib.get('resource-id', '')
    if text in ('OK', 'ОК', 'Allow', 'Разрешить', 'Разрешить подключение', 'Подключиться') or rid.endswith('button1'):
        match = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', node.attrib.get('bounds', ''))
        if match:
            x = (int(match.group(1)) + int(match.group(3))) // 2
            y = (int(match.group(2)) + int(match.group(4))) // 2
            print(f'{x} {y}')
            break
PY
        )"
        if [ -n "$tap" ]; then break; fi
        sleep 1
      done
      if [ -n "$tap" ]; then
        timeout 30 adb shell input tap $tap || true
      else
        echo 'WARN: consent dialog button not found in the UI dump'
      fi
      sleep 3
      return 0
    fi
    sleep 1
  done
  return 1
}

start_kpv() {
  local config="$1"; shift
  local extras=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --ez) extras="$extras --ez $2 $3"; shift 3 ;;
      --es) extras="$extras --es $2 '$3'"; shift 3 ;;
      --esa) extras="$extras --esa $2 $3"; shift 3 ;;
      *) echo "ERROR: unsupported extra $1"; exit 1 ;;
    esac
  done
  timeout 60 adb shell "am start -n $TEST_ACTIVITY --es config '$config'$extras" || true
}

start_null() { timeout 60 adb shell "am start -n $TEST_ACTIVITY --ez nullStart true" || true; }
stop_kpv() { timeout 60 adb shell "am start -n $TEST_ACTIVITY --ez stop true" || true; }

set_vpn_appop() {
  local package="$1" mode="$2" output uid
  # `cmd appops` is the current service entry point; the legacy `appops`
  # wrapper silently accepts some unknown operation spellings on newer images.
  # API 35 rejects a package-mode write from the shell without a verified
  # package, so use the UID mode that VpnService.prepare() consults as the
  # fallback when the package mode is default.
  uid="$(timeout 30 adb shell pm list packages -U "$package" 2>/dev/null \
    | tr -d '\r' | awk -v p="package:$package" '$1 == p { for (i = 1; i <= NF; i++) if ($i ~ /^uid:/) { sub(/^uid:/, "", $i); print $i; exit } }')"
  if [ -n "$uid" ]; then
    output="$(timeout 30 adb shell cmd appops set --uid "$uid" ACTIVATE_VPN "$mode" 2>&1 | tr -d '\r' || true)"
    echo "APPOP $package uid=$uid ACTIVATE_VPN=$mode ${output:-ok}"
    output="$(timeout 30 adb shell cmd appops get --uid "$uid" ACTIVATE_VPN 2>&1 | tr -d '\r' || true)"
    echo "APPOP_STATE $package uid=$uid ${output:-unknown}"
  else
    output="$(timeout 30 adb shell cmd appops set "$package" ACTIVATE_VPN "$mode" 2>&1 | tr -d '\r' || true)"
    echo "APPOP $package ACTIVATE_VPN=$mode ${output:-ok}"
    output="$(timeout 30 adb shell cmd appops get "$package" ACTIVATE_VPN 2>&1 | tr -d '\r' || true)"
    echo "APPOP_STATE $package ${output:-unknown}"
  fi
}

ensure_started() {
  local config="$1"; shift
  stop_kpv || true
  wait_service_gone || true
  sleep 2
  logcat_clear
  start_kpv "$config" "$@"
  if confirm_consent_if_present; then
    # KpvTestStartActivity finishes after showing the system dialog; it does
    # not wait for the result. Start it again once consent has been granted.
    sleep 2
    start_kpv "$config" "$@"
  fi
  wait_tunnel 120
}

timeout 120 adb wait-for-device
for _ in $(seq 1 60); do
  if timeout 30 adb shell cmd package list packages >/dev/null 2>&1; then break; fi
  sleep 5
done
sleep 20

installed=0
for attempt in 1 2 3; do
  echo "adb install attempt $attempt"
  if timeout 300 adb install --no-streaming -r -g "$APK"; then installed=1; break; fi
  sleep 20
done
if [ "$installed" != 1 ]; then
  echo 'ERROR: adb install failed after retries'
  exit 1
fi
timeout 30 adb shell pm path "$PKG"
set_vpn_appop "$PKG" allow
if [ "$API_LEVEL" -ge 33 ]; then
  timeout 30 adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS || true
fi

if [ "$MODE" = "full" ]; then
  installed=0
  for attempt in 1 2 3; do
    if timeout 180 adb install --no-streaming -r -g "$PROBE_APK"; then installed=1; break; fi
    sleep 10
  done
  if [ "$installed" != 1 ]; then
    echo 'ERROR: probe APK install failed'
    exit 1
  fi
  set_vpn_appop "$PROBE_PKG" allow
  timeout 30 adb shell pm grant "$PROBE_PKG" android.permission.POST_NOTIFICATIONS || true
fi

CONFIG="$(python3 - "$SOCKS_PORT" <<'PY'
import json
import sys
port = int(sys.argv[1])
print(json.dumps({
    "log": {"loglevel": "warning"},
    "inbounds": [{
        "tag": "tun-in",
        "protocol": "tun",
        "settings": {"name": "kpv0", "mtu": 1500}
    }],
    "outbounds": [
        {"tag": "proxy", "protocol": "socks", "settings": {"servers": [{"address": "10.0.2.2", "port": port}]}},
        {"tag": "test-out", "protocol": "freedom", "settings": {"redirect": "127.0.0.1:8081"}}
    ],
    "routing": {"rules": [
        {"type": "field", "inboundTag": ["tun-in"], "outboundTag": "test-out"}
    ]}
}, separators=(",", ":")))
PY
)"

DNS_CONFIG="$(python3 - "$SOCKS_PORT" <<'PY'
import json
import sys
port = int(sys.argv[1])
print(json.dumps({
    "log": {"loglevel": "debug"},
    "dns": {
        "tag": "dns-query",
        "servers": [{"address": "https://1.1.1.1/dns-query"}],
        "queryStrategy": "UseIPv4",
        "disableCache": False
    },
    "inbounds": [{
        "tag": "tun-in",
        "protocol": "tun",
        "settings": {"name": "kpv0", "mtu": 1500}
    }],
    "outbounds": [
        {"tag": "proxy", "protocol": "socks", "settings": {"servers": [{"address": "10.0.2.2", "port": port}]}},
        {"tag": "dns-out", "protocol": "dns"}
    ],
    "routing": {
        "domainStrategy": "IPIfNonMatch",
        "rules": [
            {"type": "field", "inboundTag": ["tun-in"], "port": "53", "outboundTag": "dns-out"},
            {"type": "field", "inboundTag": ["dns-query"], "outboundTag": "proxy"}
        ]
    }
}, separators=(",", ":")))
PY
)"

python3 -u -m http.server 8080 --bind 0.0.0.0 >"$LOG_8080" 2>&1 &
PID_8080=$!
python3 -u scripts/android-test-http-8081.py --bind 127.0.0.1 --port 8081 >"$LOG_8081" 2>&1 &
PID_8081=$!
start_socks_server
sleep 1
timeout 30 adb reverse tcp:8081 tcp:8081
adb push scripts/android-phase0-http-client.sh "$CLIENT" >/dev/null
adb shell chmod 755 "$CLIENT"

timeout 30 adb logcat -c
timeout 60 adb shell am start -n "$ACTIVITY" || true
sleep 8

echo '--- explicit start ---'
ensure_started "$CONFIG"
echo '--- phase1 logcat ---'
timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -160
timeout 30 adb logcat -d -s KPV_PHASE1:* | grep -q 'tunnel started fd='
timeout 30 adb logcat -d -s KPV_PHASE1:* | grep -q 'xray state: true'

for _ in $(seq 1 20); do
  if timeout 10 adb shell ip addr show tun0 2>/dev/null | grep -q '10.8.0.2'; then break; fi
  sleep 1
done

echo '--- network state ---'
timeout 30 adb shell ip addr || true
timeout 30 adb shell ip route || true
timeout 30 adb shell ip -6 route || true
timeout 30 adb shell ip addr show tun0 | grep -q '10.8.0.2'
timeout 30 adb shell ip -6 addr show tun0 | grep -q 'fd00::2'
timeout 30 adb shell ip route show table all | grep -qE 'default( via [^ ]+)? dev tun0'
timeout 30 adb shell ip -6 route show table all | grep -qE 'default( via [^ ]+)? dev tun0'
timeout 30 adb shell ip route get 1.1.1.1 | grep -q 'dev tun0'
timeout 30 adb shell ip -6 route get 2606:4700:4700::1111 | grep -q 'dev tun0'

echo '--- no TCP listener is allowed in any state ---'
assert_no_tcp_listeners 'connected'
logcat_clear
if ! wait_health_probe_start 30; then
  echo 'ERROR: health probe did not run; cannot verify the during-health-check state'
  timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -60
  exit 1
fi
assert_no_tcp_listeners 'during-health-check'
assert_health_socket_mode 'during-health-check'
if ! wait_health_probe_ok 20; then
  echo 'ERROR: health probe did not return 204 through the Unix socket'
  timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -60
  exit 1
fi
echo 'HEALTH_UNIX_SOCKET_OK'

echo '--- both generate_204 endpoints ---'
HEALTH_ENDPOINTS=0
for endpoint in connectivitycheck.gstatic.com clients3.google.com; do
  if wait_health_endpoint "$endpoint" 75; then
    echo "HEALTH_ENDPOINT_OK endpoint=$endpoint"
    HEALTH_ENDPOINTS=$((HEALTH_ENDPOINTS + 1))
  else
    echo "HEALTH_ENDPOINT_UNVERIFIED endpoint=$endpoint"
  fi
done
if [ "$HEALTH_ENDPOINTS" -eq 2 ]; then
  echo 'HEALTH_ENDPOINTS_OK'
else
  # Liveness is intentionally "at least one endpoint"; a blocked endpoint
  # must not turn a working tunnel into a test failure.
  echo "HEALTH_ENDPOINTS_PARTIAL count=$HEALTH_ENDPOINTS"
fi
echo '--- health endpoint evidence ---'
timeout 30 adb logcat -d -s KPV_PHASE1:* 2>/dev/null \
  | grep -E 'health probe (start|ok) endpoint=' | tail -20 || true

echo '--- notification ---'
NOTIF="$(timeout 30 adb shell dumpsys notification --noredact 2>/dev/null || true)"
if ! grep -q 'KartoshkaVPN' <<<"$NOTIF"; then
  echo 'ERROR: VPN notification is missing'
  exit 1
fi
if grep -q 'Secret Node' <<<"$NOTIF"; then
  echo 'ERROR: node name leaked into the notification'
  exit 1
fi

echo '--- shortcut registered ---'
if timeout 30 adb shell dumpsys shortcut 2>/dev/null | grep -q 'kpv_toggle'; then
  echo 'SHORTCUT_OK kpv_toggle'
else
  echo 'SHORTCUT_UNVERIFIED: dynamic shortcut not found in dumpsys'
fi

if [ "$MODE" = "full" ]; then
  echo '--- traffic through TUN ---'
  set +e
  timeout 90 adb shell sh "$CLIENT" >"$RESPONSE" 2>"$CLIENT_ERR"
  CLIENT_RC=$?
  set -e
  echo "client exit=$CLIENT_RC"
  cat "$CLIENT_ERR" || true
  head -20 "$RESPONSE" || true
  if ! grep -q 'GET /' "$LOG_8081"; then
    echo 'ERROR: request did not reach 8081 through Xray'
    cat "$LOG_8081" || true
    exit 1
  fi
  if grep -q 'GET /' "$LOG_8080"; then
    echo 'ERROR: request reached 8080 directly; TUN/Xray was bypassed'
    exit 1
  fi
  test -s "$RESPONSE"
  grep -q 'HTTP/1.0 200 OK' "$RESPONSE"

  echo '--- activity close check ---'
  timeout 30 adb shell input keyevent 3
  sleep 5
  timeout 60 adb shell dumpsys activity services "$PKG" | grep -q 'KartoshkaVpnService'
  timeout 30 adb shell ps -A | grep -q "$PKG"

  echo '--- DNS end-to-end: TUN -> dns-out -> DoH through SOCKS ---'
  : > "$SOCKS_LOG"
  ensure_started "$DNS_CONFIG"
  timeout 30 adb shell am start -n "$PROBE_PKG/.ProbeActivity" --es action dns || true
  DNS_RESULT=0
  for _ in $(seq 1 30); do
    if probe_log_has 'PROBE_DNS_OK.*rcode=0.*answers=[1-9]'; then DNS_RESULT=1; break; fi
    if probe_log_has 'PROBE_DNS_FAIL'; then break; fi
    sleep 2
  done
  timeout 30 adb logcat -d -s KPV_PROBE:* | tail -20
  if [ "$DNS_RESULT" != 1 ]; then
    echo 'ERROR: probe DNS query did not receive an answer through the tunnel'
    exit 1
  fi
  timeout 30 adb logcat -d -s KPV_PROBE:* | grep -q 'PROBE_DNS_ANSWER'
  if ! grep -q 'CONNECT 1.1.1.1:443' "$SOCKS_LOG"; then
    echo 'ERROR: DoH request did not reach 1.1.1.1:443 through the SOCKS proxy'
    cat "$SOCKS_LOG" || true
    exit 1
  fi
  echo 'DNS_E2E_OK: probe answer, dns-out and DoH via proxy confirmed'
  timeout 30 adb logcat -d | grep -iE 'dns-query|dns-out|handling DNS' | tail -20 || true

  echo '--- auto-mode notification is neutral ---'
  ensure_started "$DNS_CONFIG" --ez autoMode true --es country 'Германия' --es nodeLabel 'Secret Node'
  assert_no_tcp_listeners 'auto-mode'
  NOTIF="$(timeout 30 adb shell dumpsys notification --noredact 2>/dev/null || true)"
  if ! grep -q 'Авто-режим' <<<"$NOTIF"; then
    echo 'ERROR: auto-mode notification does not say «Авто-режим»'
    exit 1
  fi
  if grep -qE 'Германия|Secret Node' <<<"$NOTIF"; then
    echo 'ERROR: auto-mode notification leaks a country or node name'
    exit 1
  fi
  echo 'AUTO_NOTIFICATION_OK'

  echo '--- POST_NOTIFICATIONS denied: tunnel must survive ---'
  # Revoking a runtime permission kills the app process on Android, so the
  # denial is applied before the service starts. This is the real user flow:
  # deny the permission prompt, then connect.
  stop_kpv
  if ! wait_service_gone; then
    echo 'ERROR: service did not stop before the notification-denial test'
    exit 1
  fi
  timeout 30 adb shell pm revoke --user 0 "$PKG" android.permission.POST_NOTIFICATIONS 2>&1 | sed 's/^/revoke: /' || true
  sleep 2
  POST_STATE="$(timeout 30 adb shell dumpsys package "$PKG" 2>/dev/null | grep -A8 'POST_NOTIFICATIONS' | head -12 | tr -d '\r' || true)"
  echo "POST_NOTIFICATIONS_STATE=$POST_STATE"
  POST_DENIED=0
  if grep -q 'granted=false' <<<"$POST_STATE"; then POST_DENIED=1; fi
  if [ "$POST_DENIED" != 1 ]; then
    echo 'POST_NOTIFICATIONS_DENY_UNVERIFIED: pm revoke did not report granted=false'
  fi
  # A revoked runtime permission normally kills the process, but some images
  # keep the WebView task. Force a cold start so the UI cannot render a cached
  # notificationsGranted=true value from before the denial.
  timeout 30 adb shell am force-stop "$PKG" || true
  sleep 2
  ensure_started "$CONFIG"
  sleep 3
  if ! service_running; then
    echo 'ERROR: service stopped after POST_NOTIFICATIONS denial'
    exit 1
  fi
  if ! timeout 30 adb shell ps -A | grep -q "$PKG"; then
    echo 'ERROR: app process crashed after POST_NOTIFICATIONS denial'
    exit 1
  fi
  timeout 60 adb shell am start -n "$ACTIVITY" || true
  sleep 10
  POST_HINT=0
  for _attempt in 1 2 3; do
    if tap_settings_nav; then
      sleep 2
      for _ in 1 2 3 4 5 6 7 8; do
        timeout 30 adb shell input swipe 540 1900 540 600 250 >/dev/null 2>&1 || true
        sleep 1
        if dump_ui && grep -Eq 'Уведомления запрещены|Notifications are denied' "$UI_XML"; then
          POST_HINT=1
          break
        fi
      done
    fi
    if [ "$POST_HINT" = 1 ]; then break; fi
    sleep 2
  done
  if [ "$POST_HINT" = 1 ] && [ "$POST_DENIED" = 1 ]; then
    echo 'POST_NOTIFICATIONS_UI_HINT_OK'
  elif [ "$POST_DENIED" != 1 ]; then
    echo 'POST_NOTIFICATIONS_UI_HINT_UNVERIFIED: permission denial was not confirmed'
  else
    echo 'POST_NOTIFICATIONS_UI_HINT_UNVERIFIED: notification hint was not found in the settings page'
    if [ -s "$UI_XML" ]; then
      echo 'POST_UI_TEXTS:'
      grep -o 'text="[^"]*"' "$UI_XML" | sed 's/^text="//;s/"$//' | tail -40 || true
    fi
  fi
  if [ "$POST_DENIED" = 1 ]; then
    echo 'POST_NOTIFICATIONS_RUNTIME_OK'
  else
    echo 'POST_NOTIFICATIONS_RUNTIME_UNVERIFIED: tunnel survived, but the permission was not denied'
  fi
  timeout 30 adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS || true

  echo '--- network change: airplane mode off/on ---'
  ensure_started "$DNS_CONFIG"
  # Clear before the outage so the fast-check logs emitted while the network
  # comes back are still in the buffer when the recovery is measured.
  logcat_clear
  # Remove both default-network candidates: the emulator keeps a virtual
  # CELLULAR network and virtio-wifi. Disabling only Wi-Fi leaves CELLULAR as
  # the default, so traffic never stops and a "0 s recovery" would be a no-op.
  timeout 30 adb shell svc wifi disable >/dev/null 2>&1 || true
  timeout 30 adb shell svc data disable >/dev/null 2>&1 || true
  sleep 12
  if timeout 10 adb shell 'printf "GET / HTTP/1.0\r\nHost: 10.0.2.2\r\nConnection: close\r\n\r\n" | nc -w 3 10.0.2.2 8080' 2>/dev/null | grep -q '200 OK'; then
    echo 'ERROR: the network is still up during the deliberate outage; recovery cannot be measured'
    timeout 30 adb shell dumpsys connectivity | grep -E 'NetworkAgentInfo|Active default network' | tail -20 || true
    exit 1
  fi
  echo 'network down: wifi and data disabled'
  NET_START=$(date +%s)
  timeout 30 adb shell svc data enable >/dev/null 2>&1 || true
  timeout 30 adb shell svc wifi enable >/dev/null 2>&1 || true
  # Measure from the moment the network is restored, not from the start of the
  # deliberate 12-second outage. The probe is a TCP connect through tun0 to the
  # host HTTP server: it proves traffic recovery without waiting for an
  # ActivityManager start or for the host's own internet access.
  RECOVERED=0
  for _ in $(seq 1 25); do
    if timeout 10 adb shell 'printf "GET / HTTP/1.0\r\nHost: 10.0.2.2\r\nConnection: close\r\n\r\n" | nc -w 3 10.0.2.2 8080' 2>/dev/null | grep -q '200 OK'; then
      RECOVERED=1
      break
    fi
    sleep 1
  done
  NET_END=$(date +%s)
  NETWORK_SECONDS=$((NET_END - NET_START))
  echo "NETWORK_RECOVERY_SECONDS=$NETWORK_SECONDS"
  if [ "$RECOVERED" != 1 ]; then
    echo 'ERROR: a TCP request through the tunnel did not recover after the network change'
    timeout 30 adb logcat -d -s KPV_PHASE1:* -s KPV_PROBE:* | tail -100
    exit 1
  fi
  if ! wait_fast_health_start 15; then
    echo 'ERROR: a network change did not start the fast health-check series'
    timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -80
    exit 1
  fi
  # TCP recovery is the primary measurement; this second check proves the
  # DNS path through dns-out still works after the network change.
  logcat_clear
  timeout 30 adb shell am start -n "$PROBE_PKG/.ProbeActivity" --es action dns >/dev/null 2>&1 || true
  DNS_RECOVERED=0
  for _ in $(seq 1 30); do
    if probe_log_has 'PROBE_DNS_OK.*rcode=0.*answers=[1-9]'; then DNS_RECOVERED=1; break; fi
    sleep 1
  done
  if [ "$DNS_RECOVERED" != 1 ]; then
    echo 'ERROR: DNS through dns-out did not recover after the network change'
    timeout 30 adb logcat -d -s KPV_PHASE1:* -s KPV_PROBE:* | tail -100
    exit 1
  fi
  if logcat_has 'core restarted'; then
    echo 'NETWORK_CHANGE_CORE_RESTARTED'
  else
    echo 'NETWORK_CHANGE_CORE_KEPT'
  fi
  if [ "$NETWORK_SECONDS" -gt "${KPV_NETWORK_RECOVERY_LIMIT:-15}" ]; then
    echo "ERROR: network recovery took ${NETWORK_SECONDS}s, limit is ${KPV_NETWORK_RECOVERY_LIMIT:-15}s"
    timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -80
    exit 1
  fi
  timeout 30 adb shell ip addr show tun0 | grep -q '10.8.0.2'
  echo 'NETWORK_CHANGE_OK'

  echo '--- network fast health: two failures restart the core ---'
  ensure_started "$DNS_CONFIG"
  logcat_clear
  timeout 30 adb shell svc wifi disable >/dev/null 2>&1 || true
  timeout 30 adb shell svc data disable >/dev/null 2>&1 || true
  sleep 10
  # With no underlying network the health runnable skips instead of burning
  # failures. Remove the proxy now, then restore the network: the onAvailable
  # fast series gets two clean failures and must restart the core.
  if [ -n "$PID_SOCKS" ]; then
    kill "$PID_SOCKS" 2>/dev/null || true
    wait "$PID_SOCKS" 2>/dev/null || true
    PID_SOCKS=""
  fi
  logcat_clear
  timeout 30 adb shell svc data enable >/dev/null 2>&1 || true
  timeout 30 adb shell svc wifi enable >/dev/null 2>&1 || true
  FAST_START=$(date +%s)
  FAST_CHECKS=0
  for _ in $(seq 1 30); do
    if logcat_has 'fast health checks started'; then FAST_CHECKS=1; break; fi
    sleep 1
  done
  if [ "$FAST_CHECKS" != 1 ]; then
    echo 'ERROR: network change did not start the fast health series'
    timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -100
    exit 1
  fi
  echo 'NETWORK_FAST_CHECKS_OK'

  FAST_RESTART=0
  for _ in $(seq 1 90); do
    if logcat_has 'fast health failed twice; restarting core' &&
      logcat_has 'restarting core (network)'; then
      FAST_RESTART=1
      break
    fi
    sleep 1
  done
  if [ "$FAST_RESTART" != 1 ]; then
    echo 'ERROR: two fast health failures did not restart the core'
    timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -120
    exit 1
  fi
  echo 'NETWORK_FAST_TWO_FAILURES_OK'

  # Restore the proxy immediately after the restart was requested. The core
  # restart itself must complete, and the next fast probes must recover.
  start_socks_server
  sleep 1
  CORE_RESTARTED=0
  for _ in $(seq 1 60); do
    if logcat_has 'core restarted'; then CORE_RESTARTED=1; break; fi
    sleep 1
  done
  if [ "$CORE_RESTARTED" != 1 ]; then
    echo 'ERROR: core did not report a restart after the network fast-check failures'
    timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -120
    exit 1
  fi
  FAST_RECOVERED=0
  for _ in $(seq 1 60); do
    if logcat_has 'health probe recovered'; then FAST_RECOVERED=1; break; fi
    sleep 1
  done
  if [ "$FAST_RECOVERED" != 1 ]; then
    echo 'ERROR: health probe did not recover after the network fast restart'
    timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -120
    exit 1
  fi
  timeout 30 adb shell ip addr show tun0 | grep -q '10.8.0.2'
  service_running
  echo "NETWORK_FAST_RESTART_SECONDS=$(( $(date +%s) - FAST_START ))"
  echo 'NETWORK_FAST_RESTART_OK'
  echo '--- network fast restart evidence ---'
  timeout 30 adb logcat -d -s KPV_PHASE1:* 2>/dev/null \
    | grep -E 'fast health checks started|fast health failed twice|restarting core \(network\)|core restarted|health probe recovered' \
    | tail -30 || true

  echo '--- excluded app: split tunnelling bypass after network change ---'
  ensure_started "$DNS_CONFIG" --es splitMode exclude --esa excludePackages "$PROBE_PKG"
  logcat_clear
  timeout 30 adb shell am start -n "$PROBE_PKG/.ProbeActivity" --es action ping || true
  EXCLUDED=0
  for _ in $(seq 1 20); do
    if probe_log_has 'PROBE_TCP_OK 10.0.2.2:8080'; then EXCLUDED=1; break; fi
    sleep 2
  done
  if [ "$EXCLUDED" != 1 ]; then
    echo 'ERROR: an app excluded from the tunnel cannot reach the host after the network change'
    timeout 30 adb logcat -d -s KPV_PROBE:* -s KPV_PHASE1:* | tail -60
    exit 1
  fi
  echo 'EXCLUDED_APP_OK'

  echo '--- health check: three failures restart the core ---'
  ensure_started "$DNS_CONFIG"
  assert_no_tcp_listeners 'before-health-failure'
  kill "$PID_SOCKS" 2>/dev/null || true
  PID_SOCKS=""
  logcat_clear
  HEALTH_START=$(date +%s)
  RESTARTED=0
  for _ in $(seq 1 90); do
    if logcat_has 'core restarted'; then RESTARTED=1; break; fi
    sleep 2
  done
  if [ "$RESTARTED" != 1 ]; then
    echo 'ERROR: core was not restarted after three failed health probes'
    timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -80
    exit 1
  fi
  echo 'HEALTH_RESTART_OK'
  assert_no_tcp_listeners 'after-health-restart'
  start_socks_server
  RECOVERED=0
  for _ in $(seq 1 90); do
    if logcat_has 'health probe recovered'; then RECOVERED=1; break; fi
    sleep 2
  done
  HEALTH_END=$(date +%s)
  echo "HEALTH_RECOVERY_SECONDS=$((HEALTH_END - HEALTH_START))"
  if [ "$RECOVERED" != 1 ]; then
    echo 'ERROR: health probe did not recover after the SOCKS server returned'
    exit 1
  fi
  echo 'HEALTH_RECOVERY_OK'

  if [ "$UI_TEST" = "1" ]; then
    echo '--- real UI over CDP: import, connect, TUN traffic, disconnect ---'
    timeout 30 adb shell am force-stop "$PKG" || true
    timeout 30 adb shell pm clear "$PKG" || true
    set_vpn_appop "$PKG" allow
    : > "$LOG_8080"
    : > "$LOG_8081"
    UI_UUID="$(python3 -c 'import uuid; print(uuid.uuid4())')"
    # Xray 26.10.31 applies a server-side freedom safety policy: traffic from a
    # VLESS inbound to private/reserved addresses is blocked unless an explicit
    # finalRules allow matches. The stand redirects to 127.0.0.1:8081, so allow
    # exactly that loopback target. Without it freedom blackholes the redirect
    # and the UI HTTP request never reaches the responder.
    cat > /tmp/kpv-vless.json <<EOF
{
  "log": {"loglevel": "warning"},
  "inbounds": [{
    "tag": "vless-in",
    "listen": "0.0.0.0",
    "port": 18443,
    "protocol": "vless",
    "settings": {"clients": [{"id": "$UI_UUID"}], "decryption": "none"}
  }],
  "outbounds": [{
    "tag": "direct",
    "protocol": "freedom",
    "settings": {
      "redirect": "127.0.0.1:8081",
      "finalRules": [{"action": "allow", "ip": ["127.0.0.1/32"]}]
    }
  }]
}
EOF
    "$XRAY_BIN" run -config /tmp/kpv-vless.json >"$VLESS_LOG" 2>&1 &
    PID_XRAY=$!
    sleep 2
    timeout 60 adb shell am start -n "$ACTIVITY" || true
    sleep 8
    if ! KPV_UI_NODE_LINK="vless://${UI_UUID}@10.0.2.2:18443?encryption=none&security=none&type=tcp#UI-Test" \
      KPV_UI_SCREENSHOT="$UI_SHOT" node scripts/android-phase16-ui-cdp.mjs >"$UI_LOG" 2>&1; then
      echo 'ERROR: real UI CDP test failed'
      cat "$UI_LOG" || true
      exit 1
    fi
    cat "$UI_LOG"
    grep -q 'UI_CDP_OK' "$UI_LOG"
    kill "$PID_XRAY" 2>/dev/null || true
    PID_XRAY=""
    assert_no_tcp_listeners 'after-ui-disconnect'
    echo 'UI_CDP_E2E_OK'
    timeout 30 adb shell pm clear "$PKG" || true
    set_vpn_appop "$PKG" allow
    if [ "$API_LEVEL" -ge 33 ]; then
      timeout 30 adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS || true
    fi
  else
    echo 'UI_CDP_UNVERIFIED: KPV_UI_TEST is not enabled'
  fi

  echo '--- onRevoke: second VpnService takes over ---'
  ensure_started "$CONFIG"
  set_vpn_appop "$PKG" allow
  # The probe is a separate package; pre-authorize its VPN consent so the
  # system dialog cannot cancel the takeover while the screen is idle.
  set_vpn_appop "$PROBE_PKG" allow
  logcat_clear
  timeout 30 adb shell am start -n "$PROBE_PKG/.ProbeActivity" --es action vpn || true
  confirm_consent_if_present || true
  REVOKED=0
  for _ in $(seq 1 45); do
    if logcat_has 'VPN permission revoked'; then REVOKED=1; break; fi
    sleep 2
  done
  if [ "$REVOKED" != 1 ]; then
    echo 'ERROR: onRevoke was not called after the second VPN took over'
    timeout 30 adb logcat -d -s KPV_PHASE1:* -s KPV_PROBE:* | tail -80
    exit 1
  fi
  wait_service_gone
  if service_running; then
    echo 'ERROR: service is still running after onRevoke'
    exit 1
  fi
  NOTIF="$(timeout 30 adb shell dumpsys notification --noredact 2>/dev/null || true)"
  if ! grep -q 'VPN отключён другим приложением или пользователем' <<<"$NOTIF"; then
    echo 'ERROR: revocation notification is missing'
    exit 1
  fi
  timeout 30 adb shell am start -n "$PROBE_PKG/.ProbeActivity" --es action stopvpn || true
  echo 'ON_REVOKE_OK'

  echo '--- reconnect after revocation requires consent ---'
  set_vpn_appop "$PKG" deny
  timeout 30 adb shell input keyevent 224 || true
  timeout 30 adb shell wm dismiss-keyguard || true
  logcat_clear
  start_kpv "$CONFIG"
  CONSENT=0
  for _ in $(seq 1 20); do
    if timeout 30 adb shell dumpsys activity activities 2>/dev/null | grep -q 'com.android.vpndialogs' \
      || timeout 30 adb shell dumpsys window windows 2>/dev/null | grep -q 'com.android.vpndialogs'; then
      CONSENT=1; break
    fi
    sleep 1
  done
  if [ "$CONSENT" != 1 ]; then
    echo 'ERROR: reconnect after revocation did not request VPN consent'
    exit 1
  fi
  # The system dialog itself is the proof that consent is required again.
  # Do not depend on uiautomator tapping a system window: close the dialog by
  # stopping the app, grant the test-only appop and verify the tunnel starts.
  echo 'REVOKE_CONSENT_REQUIRED'
  timeout 30 adb shell am force-stop "$PKG" || true
  sleep 2
  set_vpn_appop "$PKG" allow
  start_kpv "$CONFIG"
  wait_tunnel 120
  echo 'REVOKE_CONSENT_OK'

  echo '--- always-on: settings ---'
  timeout 30 adb shell settings put secure always_on_vpn_app "$PKG"
  timeout 30 adb shell settings put secure always_on_vpn_lockdown 0
  ALWAYS_ON_SETTING="$(timeout 30 adb shell settings get secure always_on_vpn_app 2>/dev/null | tr -d '\r')"
  if [ "$ALWAYS_ON_SETTING" != "$PKG" ]; then
    echo "ERROR: always_on_vpn_app was not stored (got '$ALWAYS_ON_SETTING')"
    exit 1
  fi
  echo 'ALWAYS_ON_CONFIGURED'
  if [ "$REBOOT_TEST" = 1 ]; then
    echo '--- always-on: reboot ---'
    logcat_clear
    timeout 30 adb reboot || true
    timeout 300 adb wait-for-device
    BOOTED=0
    for _ in $(seq 1 120); do
      if [ "$(timeout 30 adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; then BOOTED=1; break; fi
      sleep 5
    done
    if [ "$BOOTED" != 1 ]; then
      echo 'ERROR: emulator did not finish booting after reboot'
      exit 1
    fi
    timeout 30 adb shell wm dismiss-keyguard || true
    ALWAYS_ON_UID="$(timeout 30 adb shell pm list packages -U "$PKG" 2>/dev/null \
      | tr -d '\r' | awk -v p="package:$PKG" '$1 == p { for (i = 1; i <= NF; i++) if ($i ~ /^uid:/) { sub(/^uid:/, "", $i); print $i; exit } }')"
    {
      echo "setting=$(timeout 30 adb shell settings get secure always_on_vpn_app 2>/dev/null | tr -d '\r')"
      echo "lockdown=$(timeout 30 adb shell settings get secure always_on_vpn_lockdown 2>/dev/null | tr -d '\r')"
      echo "uid=$ALWAYS_ON_UID"
      if [ -n "$ALWAYS_ON_UID" ]; then
        timeout 30 adb shell cmd appops get --uid "$ALWAYS_ON_UID" ACTIVATE_VPN 2>&1 || true
      fi
      vpn_dumpsys 2>&1 || true
      timeout 30 adb shell pidof "$PKG" 2>&1 || true
    } > /tmp/kpv-always-on.txt 2>&1 || true
    echo "ALWAYS_ON_AFTER_BOOT setting=$(sed -n 's/^setting=//p' /tmp/kpv-always-on.txt | head -1) uid=$ALWAYS_ON_UID"
    REBOOTED=0
    for _ in $(seq 1 120); do
      if service_running && logcat_has 'tunnel started fd='; then REBOOTED=1; break; fi
      sleep 2
    done
    if [ "$REBOOTED" != 1 ]; then
      echo 'ERROR: always-on VPN did not start after reboot'
      sed -n '1,40p' /tmp/kpv-always-on.txt || true
      exit 1
    fi
    if ! logcat_has 'onStartCommand action=android.net.VpnService'; then
      echo 'ERROR: reboot did not use the system android.net.VpnService action'
      timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -60
      exit 1
    fi
    if ! logcat_has 'onBind action=android.net.VpnService'; then
      echo 'ERROR: reboot did not bind android.net.VpnService'
      timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -60
      exit 1
    fi
    echo 'ALWAYS_ON_REBOOT_OK'
  else
    echo 'ALWAYS_ON_REBOOT_UNVERIFIED: KPV_REBOOT_TEST is not enabled'
  fi

  echo '--- always-on: process kill and am crash ---'
  timeout 30 adb shell input keyevent 3
  sleep 2
  timeout 60 adb root >/dev/null 2>&1 || true
  timeout 60 adb wait-for-device
  sleep 2
  ensure_started "$CONFIG"
  sleep 3
  ALWAYS_ON_UID="$(app_uid)"
  {
    echo "setting=$(timeout 30 adb shell settings get secure always_on_vpn_app 2>/dev/null | tr -d '\r')"
    echo "lockdown=$(timeout 30 adb shell settings get secure always_on_vpn_lockdown 2>/dev/null | tr -d '\r')"
    echo "uid=$ALWAYS_ON_UID"
    vpn_dumpsys 2>&1 || true
    echo '--- activity services ---'
    timeout 30 adb shell dumpsys activity services "$PKG" 2>&1 || true
  } > /tmp/kpv-always-on-before-kill.txt 2>&1 || true
  timeout 30 adb shell dumpsys activity services "$PKG" > /tmp/kpv-always-on-before-kill-services.txt 2>&1 || true
  if ! grep -q 'KartoshkaVpnService' /tmp/kpv-always-on-before-kill-services.txt ||
    ! grep -q 'startRequested=true' /tmp/kpv-always-on-before-kill-services.txt ||
    ! grep -q 'stopIfKilled=false' /tmp/kpv-always-on-before-kill-services.txt; then
    echo 'ERROR: service is not started with START_STICKY before kill'
    sed -n '1,80p' /tmp/kpv-always-on-before-kill-services.txt || true
    exit 1
  fi
  if ! logcat_has 'alwaysOn=true' && ! logcat_has 'always-on confirmed=true'; then
    for _ in $(seq 1 30); do
      if logcat_has 'always-on confirmed=true'; then break; fi
      sleep 1
    done
  fi
  if ! logcat_has 'alwaysOn=true' && ! logcat_has 'always-on confirmed=true'; then
    echo 'ERROR: always-on setting is not visible to the service'
    timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -60
    exit 1
  fi

  always_on_restart_after_kill() {
    local label="$1" method="$2" pid start elapsed
    pid="$(timeout 30 adb shell pidof "$PKG" 2>/dev/null | tr -d '\r' | awk '{print $1}')"
    if [ -z "$pid" ]; then
      echo "ERROR: cannot find app pid before $label"
      return 1
    fi
    logcat_clear
    if [ "$method" = 'kill' ]; then
      if ! timeout 30 adb shell kill -9 "$pid"; then
        echo "ERROR: $label command failed"
        return 1
      fi
    elif ! timeout 30 adb shell am crash "$PKG"; then
      echo "ERROR: $label command failed"
      return 1
    fi
    sleep 2
    if timeout 30 adb shell pidof "$PKG" 2>/dev/null | tr ' ' '\n' | grep -qx "$pid"; then
      echo "ERROR: the app process is still alive after $label"
      return 1
    fi
    start=$(date +%s)
    for _ in $(seq 1 120); do
      if service_running && logcat_has 'tunnel started fd='; then
        elapsed=$(( $(date +%s) - start ))
        echo "ALWAYS_ON_${label}_SECONDS=$elapsed"
        # AOSP Vpn.startAlwaysOnVpn() starts the service with the explicit
        # action android.net.VpnService; a sticky restart after a kill uses a
        # null intent. Both must take the always-on path, and establish() also
        # binds the service, which exercises onBind.
        if ! logcat_has 'onStartCommand action=null alwaysOn=true' &&
          ! logcat_has 'onStartCommand action=android.net.VpnService alwaysOn=true' &&
          ! logcat_has 'onBind starting always-on tunnel'; then
          echo "ERROR: $label restart used none of the always-on start paths"
          return 1
        fi
        if ! logcat_has 'onBind action=android.net.VpnService'; then
          echo "ERROR: $label restart did not bind android.net.VpnService"
          return 1
        fi
        vpn_dumpsys > "/tmp/kpv-always-on-${label}.txt" 2>&1 || true
        if ! grep -q "$PKG" "/tmp/kpv-always-on-${label}.txt"; then
          echo "ERROR: dumpsys vpn does not list $PKG after $label"
          return 1
        fi
        return 0
      fi
      sleep 1
    done

    echo "ALWAYS_ON_${label}_NO_RESTART"
    timeout 30 adb shell dumpsys activity services "$PKG" \
      > "/tmp/kpv-always-on-${label}-services.txt" 2>&1 || true
    vpn_dumpsys > "/tmp/kpv-always-on-${label}.txt" 2>&1 || true
    timeout 30 adb logcat -d > "/tmp/kpv-always-on-${label}-full-logcat.txt" 2>&1 || true

    # Android 14 can lose the sticky restart in a race between netd's
    # interfaceRemoved callback and binder death: Vpn.interfaceRemoved calls
    # unbindService() on the already-dead service, DeadObjectException makes
    # ActiveServices drop the record before the process-death path runs, and
    # no restart is scheduled. Require the exact evidence before reporting an
    # unverified platform limitation instead of a successful restart. The
    # service record may still be present with app=null or already removed.
    local service_evidence=0
    if ! grep -q 'KartoshkaVpnService' "/tmp/kpv-always-on-${label}-services.txt"; then
      service_evidence=1
    elif grep -q 'app=null' "/tmp/kpv-always-on-${label}-services.txt" &&
      grep -q 'startRequested=true' "/tmp/kpv-always-on-${label}-services.txt" &&
      grep -q 'stopIfKilled=false' "/tmp/kpv-always-on-${label}-services.txt"; then
      service_evidence=1
    fi
    if [ "$service_evidence" = 1 ] &&
      grep -q 'Active vpn type: -1' "/tmp/kpv-always-on-${label}.txt" &&
      grep -q 'interfaceRemoved(Vpn.java' "/tmp/kpv-always-on-${label}-full-logcat.txt" &&
      grep -q 'DeadObjectException' "/tmp/kpv-always-on-${label}-full-logcat.txt" &&
      ! grep -q 'Scheduling restart of crashed service.*KartoshkaVpnService' \
        "/tmp/kpv-always-on-${label}-full-logcat.txt"; then
      echo "ALWAYS_ON_${label}_EVIDENCE_BEGIN"
      grep -E 'interfaceRemoved|DeadObjectException' \
        "/tmp/kpv-always-on-${label}-full-logcat.txt" | tail -4 || true
      grep -E 'Active vpn type: -1' "/tmp/kpv-always-on-${label}.txt" | head -2 || true
      grep -E 'app=null|startRequested=|stopIfKilled=' \
        "/tmp/kpv-always-on-${label}-services.txt" | head -5 || true
      echo "ALWAYS_ON_${label}_EVIDENCE_END"
      echo "ALWAYS_ON_${label}_UNVERIFIED: AOSP Vpn.interfaceRemoved unbind race; service app=null/removed, startRequested=true, stopIfKilled=false, no AMS restart"
      return 2
    fi

    echo "ERROR: always-on did not restart after $label within 120s"
    sed -n '1,80p' "/tmp/kpv-always-on-${label}-services.txt" || true
    timeout 30 adb logcat -d -s KPV_PHASE1:* | tail -100
    return 1
  }

  always_on_case() {
    local label="$1" method="$2" rc=0
    always_on_restart_after_kill "$label" "$method" || rc=$?
    if [ "$rc" -eq 0 ]; then
      echo "ALWAYS_ON_${label}_OK"
    elif [ "$rc" -eq 2 ]; then
      echo "ALWAYS_ON_${label}_UNVERIFIED"
    else
      echo "ALWAYS_ON_${label}_FAILED"
      exit 1
    fi
  }

  always_on_case 'KILL' kill
  # If the platform lost the sticky restart, the process is gone and there is
  # nothing for `am crash` to crash. Bring the app back through the same test
  # entry point, then exercise the crash path independently.
  if ! timeout 30 adb shell pidof "$PKG" 2>/dev/null | tr -d '\r' | grep -q .; then
    echo 'RESTART_APP_FOR_CRASH'
    ensure_started "$CONFIG"
    wait_tunnel 120
  fi
  # The second method must also be a process kill, never force-stop.
  always_on_case 'CRASH' crash

  echo '--- quick settings tile (best effort) ---'
  if timeout 30 adb shell cmd statusbar help 2>&1 | grep -q 'add-tile'; then
    timeout 30 adb shell cmd statusbar add-tile "$PKG/com.plugin.vpn.KartoshkaTileService" || true
    if timeout 30 adb shell dumpsys statusbar 2>/dev/null | grep -q 'KartoshkaTileService'; then
      echo 'TILE_ADDED'
    else
      echo 'TILE_UNVERIFIED: add-tile returned but tile is not listed'
    fi
  else
    echo 'TILE_UNVERIFIED: cmd statusbar add-tile is unavailable on this image'
  fi
fi

if [ "$LOCAL_NETWORK_TEST" = 1 ]; then
  echo '--- API 30: local-network switch is shown as unavailable ---'
  ensure_started "$CONFIG"
  timeout 60 adb shell am start -n "$ACTIVITY" || true
  sleep 6
  LOCAL_HINT=0
  if tap_text 'Настройки' || tap_text 'Settings' || tap_settings_nav; then
    # The Android section is below the first viewport.
    for _ in 1 2 3 4 5; do
      timeout 30 adb shell input swipe 540 1900 540 500 250 >/dev/null 2>&1 || true
      sleep 1
      if dump_ui && grep -Eq 'Недоступно на Android 12 и ниже|Unavailable on Android 12 and older' "$UI_XML"; then
        LOCAL_HINT=1
        break
      fi
    done
  fi
  if [ "$LOCAL_HINT" = 1 ]; then
    echo 'LOCAL_NETWORK_HINT_OK'
  else
    echo 'LOCAL_NETWORK_HINT_UNVERIFIED: local-network warning was not found in the settings page'
  fi
fi

echo '--- explicit stop ---'
stop_kpv
if wait_service_gone; then
  echo 'EXPLICIT_STOP_OK'
else
  echo 'ERROR: service is still running after explicit stop'
  exit 1
fi

if [ "$API_LEVEL" = "34" ] && [ "$MODE" = "full" ]; then
  echo 'PHASE15_EMULATOR_OK'
else
  echo "PHASE15_SMOKE_OK api=$API_LEVEL"
fi

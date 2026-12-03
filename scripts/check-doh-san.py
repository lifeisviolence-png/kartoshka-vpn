#!/usr/bin/env python3
"""Verify every DoH bootstrap IP against the provider certificate.

The Android config uses IP URLs such as https://1.1.1.1/dns-query. TLS then
validates the certificate against the IP, not only the DNS name, so an IP
without an IP SAN is a real connection failure. This gate fails the build when
a provider rotates a certificate and drops one of the pinned addresses.

IPv6 is checked only when the runner actually has a route to it; otherwise the
result is reported as SKIP, never as a pass.
"""
from __future__ import annotations

import json
import socket
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
PROVIDERS = ROOT / "shared" / "dns-providers.json"
OPENSSL = "openssl"
ATTEMPTS = 3


def tcp_reachable(host: str, port: int = 443, timeout: float = 6.0) -> bool:
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    try:
        with socket.socket(family, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect((host, port))
        return True
    except OSError:
        return False


def verify(ip: str, sni: str) -> tuple[bool, str]:
    connect = f"[{ip}]:443" if ":" in ip else f"{ip}:443"
    command = [
        OPENSSL,
        "s_client",
        "-connect",
        connect,
        "-servername",
        sni,
        "-verify_ip",
        ip,
        "-verify_return_error",
    ]
    try:
        result = subprocess.run(
            command,
            input=b"",
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=30,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return False, "openssl timeout"
    output = result.stdout.decode("utf-8", "replace")
    if result.returncode != 0:
        detail = " | ".join(
            line.strip()
            for line in output.splitlines()
            if "verify" in line.lower() or "error" in line.lower()
        )
        return False, detail[:400] or f"openssl exit {result.returncode}"
    return True, ""


def check_ip(ip: str, sni: str) -> tuple[bool, str, bool]:
    """Retry transient runner/network failures, but never hide a real failure.

    GitHub runners occasionally drop the first TCP connection to a public
    resolver; a certificate rotation or a blocked address still fails all
    attempts and is reported below.
    """
    last_detail = ""
    reachable = False
    for attempt in range(1, ATTEMPTS + 1):
        if not tcp_reachable(ip):
            last_detail = "TCP 443 is unreachable"
        else:
            reachable = True
            ok, detail = verify(ip, sni)
            if ok:
                return True, "", True
            last_detail = detail
        if attempt < ATTEMPTS:
            print(f"RETRY {ip}: {last_detail} (attempt {attempt}/{ATTEMPTS})")
            time.sleep(attempt * 2)
    return False, last_detail, reachable


def main() -> int:
    data = json.loads(PROVIDERS.read_text(encoding="utf-8"))
    providers = data.get("providers", [])
    if not providers:
        print("DOH_SAN_FAIL: no providers in shared/dns-providers.json")
        return 1

    failures: list[str] = []
    checked4 = 0
    checked6 = 0
    skipped6 = 0

    for provider in providers:
        name = provider.get("id", "?")
        url = provider.get("url", "")
        ip_url = provider.get("ipUrl", "")
        sni = urlsplit(url).hostname or ""
        ip_host = urlsplit(ip_url).hostname or ""
        bootstrap = provider.get("bootstrap", [])
        if not sni or not ip_host:
            failures.append(f"{name}: url/ipUrl is not a valid https URL")
            continue
        if ip_host not in bootstrap:
            failures.append(f"{name}: ipUrl host {ip_host} is not in bootstrap {bootstrap}")
        for ip in bootstrap:
            is_v6 = ":" in ip
            ok, detail, reachable = check_ip(ip, sni)
            if not ok:
                if is_v6 and not reachable:
                    skipped6 += 1
                    print(f"SKIP {name} {ip}: {detail} (no IPv6 route on this runner)")
                else:
                    failures.append(f"{name} {ip}: {detail}")
                continue
            if is_v6:
                checked6 += 1
            else:
                checked4 += 1
            print(f"OK {name} {ip} (SNI {sni})")

    if failures:
        print("DOH_SAN_FAIL:")
        for failure in failures:
            print(f"  {failure}")
        return 1
    print(
        f"DOH_SAN_OK providers={len(providers)} ipv4={checked4} "
        f"ipv6={checked6} ipv6_skipped={skipped6}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

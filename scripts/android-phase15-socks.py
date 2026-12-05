#!/usr/bin/env python3
"""Minimal SOCKS5 CONNECT server for the Android Phase 1.5/1.6 test stand.

It accepts only CONNECT, logs every destination as `CONNECT host:port` and
relays bytes. The log proves that the built-in DoH client and the health probe
reached the host through the proxy outbound rather than through the host
network. `--dns-reply` and `--health-reply` fake only the test stand answers;
they are not an application code path and do not open any port on the device.
"""
import argparse
import socket
import struct
import sys
import threading

DNS_REPLY = False
HEALTH_REPLY = False


def log(message):
    print(message, flush=True)


def recv_exact(conn, size):
    data = b""
    while len(data) < size:
        chunk = conn.recv(size - len(data))
        if not chunk:
            raise ConnectionError("short read")
        data += chunk
    return data


def read_address(conn, atyp):
    if atyp == 1:
        host = socket.inet_ntoa(recv_exact(conn, 4))
    elif atyp == 3:
        length = recv_exact(conn, 1)[0]
        host = recv_exact(conn, length).decode("ascii", "replace")
    elif atyp == 4:
        host = socket.inet_ntop(socket.AF_INET6, recv_exact(conn, 16))
    else:
        raise ConnectionError(f"unsupported address type {atyp}")
    port = struct.unpack("!H", recv_exact(conn, 2))[0]
    return host, port


def relay(source, destination):
    try:
        while True:
            data = source.recv(65536)
            if not data:
                break
            destination.sendall(data)
    except OSError:
        pass
    finally:
        try:
            destination.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def answer_dns(conn):
    """Answer a TCP DNS query locally so the test does not depend on outbound
    port 53 being allowed by the CI network. The DoH test still uses a real
    CONNECT to 1.1.1.1:443; this only proves the host-side SOCKS path."""
    length = struct.unpack("!H", recv_exact(conn, 2))[0]
    query = bytearray(recv_exact(conn, length))
    if len(query) < 12:
        raise ConnectionError("short DNS query")
    response = bytearray(query)
    response[2] = 0x81  # QR=1, RD=1
    response[3] = 0x80  # RA=1, RCODE=0
    response[6:12] = b"\x00" * 6  # no answers/authority/additional
    conn.sendall(struct.pack("!H", len(response)) + bytes(response))
    log(f"DNS_REPLY bytes={len(response)}")


def answer_health(conn):
    """Answer the health probe locally so the test does not depend on outbound
    port 80. The probe still goes through the real SOCKS outbound path."""
    request = b""
    while b"\r\n\r\n" not in request and len(request) < 8192:
        chunk = conn.recv(4096)
        if not chunk:
            break
        request += chunk
    conn.sendall(
        b"HTTP/1.1 204 No Content\r\n"
        b"Content-Length: 0\r\n"
        b"Connection: close\r\n\r\n"
    )
    log(f"HEALTH_REPLY bytes={len(request)}")


def send_success(conn):
    conn.sendall(b"\x05\x00\x00\x01" + b"\x00" * 6)


def handle(conn, peer):
    remote = None
    try:
        version, count = recv_exact(conn, 2)
        if version != 5:
            return
        methods = recv_exact(conn, count)
        if 0 not in methods:
            conn.sendall(b"\x05\xff")
            return
        conn.sendall(b"\x05\x00")
        version, command, _reserved, atyp = recv_exact(conn, 4)
        if version != 5:
            return
        host, port = read_address(conn, atyp)
        if command != 1:
            log(f"REJECT command={command} {host}:{port} peer={peer[0]}")
            conn.sendall(b"\x05\x07\x00\x01" + b"\x00" * 6)
            return
        original_host = host
        # 10.0.2.2 is the emulator's alias for the host loopback. The app can
        # reach it, but this stand runs on the host, where 10.0.2.2 is not a
        # local address. Translate the alias exactly as the emulator NAT does,
        # so a TCP probe through the tunnel reaches the real host HTTP server.
        if host == "10.0.2.2":
            host = "127.0.0.1"
        log(f"CONNECT {original_host}:{port} peer={peer[0]} target={host}:{port}")
        if DNS_REPLY and port == 53:
            send_success(conn)
            answer_dns(conn)
            return
        if HEALTH_REPLY and port == 80:
            send_success(conn)
            answer_health(conn)
            return
        remote = socket.create_connection((host, port), timeout=15)
        local = remote.getsockname()
        if ":" in local[0]:
            conn.sendall(b"\x05\x00\x00\x04" + socket.inet_pton(socket.AF_INET6, local[0]) + struct.pack("!H", local[1]))
        else:
            conn.sendall(b"\x05\x00\x00\x01" + socket.inet_aton(local[0]) + struct.pack("!H", local[1]))
        client_thread = threading.Thread(target=relay, args=(conn, remote), daemon=True)
        client_thread.start()
        relay(remote, conn)
        client_thread.join(timeout=5)
    except (OSError, ConnectionError) as error:
        log(f"ERROR {type(error).__name__}: {error}")
    finally:
        for item in (remote, conn):
            if item is not None:
                try:
                    item.close()
                except OSError:
                    pass


def main():
    global DNS_REPLY, HEALTH_REPLY
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=1080)
    parser.add_argument("--bind", default="0.0.0.0")
    parser.add_argument("--dns-reply", action="store_true",
                        help="answer TCP DNS on port 53 locally instead of connecting out")
    parser.add_argument("--health-reply", action="store_true",
                        help="answer HTTP health probes on port 80 locally")
    args = parser.parse_args()
    DNS_REPLY = args.dns_reply
    HEALTH_REPLY = args.health_reply
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((args.bind, args.port))
    server.listen(64)
    log(f"SOCKS_READY {args.bind}:{args.port}")
    try:
        while True:
            conn, peer = server.accept()
            threading.Thread(target=handle, args=(conn, peer), daemon=True).start()
    except KeyboardInterrupt:
        pass
    finally:
        server.close()


if __name__ == "__main__":
    sys.exit(main())

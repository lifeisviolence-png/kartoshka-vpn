#!/usr/bin/env python3
"""HTTP responder for the Android Phase 1.6 emulator stand.

The test VLESS server redirects every accepted request to 127.0.0.1:8081.
Two different clients use that endpoint:

* the UI end-to-end test requests ``GET /`` and expects ``HTTP/1.0 200 OK``;
* the service health-check requests ``/generate_204`` and only treats a real
  204 as success.

A plain ``python3 -m http.server`` answers 200 to both, so the health-check
failed and restarted the core in the middle of the UI test.  This responder
keeps the two behaviours separate and logs every request to stdout.
"""

import argparse
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path == "/generate_204":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = b"ok\n"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        sys.stdout.write("%s - %s\n" % (self.address_string(), fmt % args))
        sys.stdout.flush()


class Server(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8081)
    args = parser.parse_args()
    server = Server((args.bind, args.port), Handler)
    print(f"test-http listening on {args.bind}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

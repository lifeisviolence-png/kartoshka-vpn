#!/usr/bin/env python3
"""Local test responder, deliberately NOT a public service or product asset."""
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
import json, os
PORT=int(os.environ.get('KPV_HTTP_PORT','18081'))
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.endswith('/generate_204'):
            self.send_response(204);self.end_headers();return
        body=json.dumps({'ok':True,'marker':'kartoshka-real-vless-e2e','path':self.path}).encode()
        self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
    def log_message(self, fmt, *args):
        print(fmt % args,flush=True)
ThreadingHTTPServer(('127.0.0.1',PORT),Handler).serve_forever()

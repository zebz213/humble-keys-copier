#!/usr/bin/env python3
"""Local harness for humble-keys-copier.user.js.

Serves the project folder plus a fake Humble keys page:

  GET  /test/index.html     page that seeds localStorage and loads the userscript
  POST /humbler/redeemkey   stub reveal endpoint (logs every call)
  GET  /__calls             the logged calls as JSON

Usage: python3 test/server.py [port]
"""

import json
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CALLS = []
MODES = {}
FLAKY_SEEN = {}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, fmt, *args):
        sys.stderr.write("harness: " + (fmt % args) + "\n")

    def _json(self, payload, status=200):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length).decode("utf-8", "replace")

        if self.path == "/__mode":
            MODES.clear()
            MODES.update(json.loads(body or "{}"))
            FLAKY_SEEN.clear()
            self._json({"modes": MODES})
            return

        if not self.path.startswith("/humbler/redeemkey"):
            self.send_error(404)
            return

        params = {key: values[0] for key, values in parse_qs(body).items()}
        CALLS.append(params)

        keytype = str(params.get("keytype", "x")).upper()
        keyindex = str(params.get("keyindex", ""))
        mode = MODES.get(keyindex)

        if mode == "flaky" and not FLAKY_SEEN.get(keyindex):
            FLAKY_SEEN[keyindex] = True
            self._json({"success": False, "error_msg": "slow down"}, status=429)
            return
        if mode == "error":
            self._json({"success": False, "error_msg": "This key is out of stock"}, status=400)
            return

        key = "KEY-%s-%s" % (keytype, keyindex)
        if mode == "object":
            self._json({"success": True, "key": {"key": "OBJ-%s-%s" % (keytype, keyindex)}})
        else:
            self._json({"success": True, "key": key})

    def do_GET(self):
        if self.path == "/__calls":
            self._json(CALLS)
            return
        if self.path == "/__reset":
            CALLS.clear()
            MODES.clear()
            FLAKY_SEEN.clear()
            self.send_response(204)
            self.end_headers()
            return
        super().do_GET()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8793
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print("harness on http://127.0.0.1:%d/test/index.html" % port, flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()

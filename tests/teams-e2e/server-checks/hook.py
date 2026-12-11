#!/usr/bin/env python3
"""A SIEM webhook stand-in for siem.sh: HTTPS on 8443 with the certificate
given on the command line; every POST is appended to /out/hook.jsonl as
{"path", "authorization", "body"} and answered 204. Test fixture only."""
import http.server
import json
import ssl
import sys

CERT, KEY = sys.argv[1], sys.argv[2]


class Hook(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        with open("/out/hook.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({
                "path": self.path,
                "authorization": self.headers.get("Authorization"),
                "contentType": self.headers.get("Content-Type"),
                "body": json.loads(body or b"null"),
            }) + "\n")
        self.send_response(204)
        self.end_headers()

    def log_message(self, *args):
        pass


server = http.server.ThreadingHTTPServer(("0.0.0.0", 8443), Hook)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(CERT, KEY)
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()

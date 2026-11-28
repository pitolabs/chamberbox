#!/usr/bin/env python3
"""chamberbox Fastmail gate: the box's only way to the developer's Fastmail MCP (https://api.fastmail.com/mcp).

Fastmail's API token levels are coarse: drafting needs "Make changes", which also allows deleting and moving mail and
editing contacts, calendars and notes. The token therefore stays here (env, never in the box), and the gate:

- requires the box's own gate token (Authorization: Bearer, constant-time compare);
- forwards POST/DELETE /mcp only, and only the JSON-RPC methods an MCP client needs;
- forwards tools/call only for the READ, DRAFT and ORGANIZE tools below; everything else (delete, move to any folder,
  flag, contacts, calendar and note edits, RSVPs, memos, sending, and any tool Fastmail adds later) is refused here;
- rewrites tools/list so the agent sees only those tools;
- passes Fastmail's MCP session (Mcp-Session-Id) through, and never returns Fastmail's auth challenges to the box.
"""

import hmac
import http.server
import json
import os
import sys
import urllib.error
import urllib.request

LISTEN = ("0.0.0.0", 8080)
UPSTREAM = "https://api.fastmail.com/mcp"
GATE_TOKEN = os.environ["CHAMBERBOX_FASTMAIL_GATE_TOKEN"].encode()
UPSTREAM_AUTH = "Bearer " + os.environ["FASTMAIL_API_TOKEN"]
MAX_BODY = 1 << 20

READ = {
    "search_email",
    "read_email",
    "read_thread",
    "read_attachment",
    "list_folders",
    "list_identities",
    "search_contacts",
    "search_events",
    "list_calendars",
    "search_notes",
    "read_note",
}
DRAFT = {"draft_email", "upload_attachment"}  # a draft sits in Drafts until the developer sends it from Fastmail
# archive_email only moves mail to Archive (or drops the Inbox label in labels mode); undo by moving it back.
# update_email stays refused: it moves mail to any folder, Trash included.
ORGANIZE = {"archive_email"}
ALLOWED = READ | DRAFT | ORGANIZE
CLIENT_METHODS = {
    "initialize",
    "notifications/initialized",
    "notifications/cancelled",
    "ping",
    "tools/list",
    "tools/call",
}
FORWARD_HEADERS = ("Mcp-Session-Id", "Mcp-Protocol-Version", "Last-Event-ID")


def error(req_id, message, code=-32601):
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


def refused(req_id, text):
    return {"jsonrpc": "2.0", "id": req_id, "result": {"isError": True, "content": [{"type": "text", "text": text}]}}


def filter_message(msg):
    """Drop tools outside ALLOWED from a tools/list result (in place); other messages pass unchanged."""
    result = msg.get("result") if isinstance(msg, dict) else None
    if isinstance(result, dict) and isinstance(result.get("tools"), list):
        result["tools"] = [t for t in result["tools"] if isinstance(t, dict) and t.get("name") in ALLOWED]
        for t in result["tools"]:
            if t["name"] == "draft_email":
                t["description"] = (
                    t.get("description") or ""
                ) + " (chamberbox: drafts only; the developer sends them.)"
    return msg


def filter_body(body, ctype):
    """Apply filter_message to a JSON body or to every data: line of an SSE body."""
    if ctype.startswith("application/json"):
        return json.dumps(filter_message(json.loads(body))).encode()
    out = []
    for line in body.decode().split("\n"):
        if line.startswith("data:") and line[5:].strip():
            line = "data: " + json.dumps(filter_message(json.loads(line[5:])))
        out.append(line)
    return "\n".join(out).encode()


class Gate(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "chamberbox-fastmail-gate"
    sys_version = ""

    def log_message(self, fmt, *args):  # no request lines: they would carry mail ids and search terms
        pass

    def _send(self, status, body=b"", headers=None):
        self.send_response(status)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _json(self, status, obj):
        self._send(status, json.dumps(obj).encode(), {"Content-Type": "application/json"})

    def _authorized(self):
        got = self.headers.get("Authorization", "")
        return got.startswith("Bearer ") and hmac.compare_digest(got[7:].encode(), GATE_TOKEN)

    def _upstream(self, method, body, req_id):
        headers = {
            "Authorization": UPSTREAM_AUTH,
            "Accept": "application/json, text/event-stream",
            "User-Agent": "chamberbox-fastmail-gate",
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
        for h in FORWARD_HEADERS:
            if self.headers.get(h):
                headers[h] = self.headers[h]
        try:
            with urllib.request.urlopen(
                urllib.request.Request(UPSTREAM, body, headers, method=method), timeout=120
            ) as r:
                return r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):  # never hand Fastmail's OAuth challenge to the box's MCP client
                print(f"gate: Fastmail answered {e.code}; token revoked or lacking scope", file=sys.stderr)
                self._json(
                    502, error(req_id, "Fastmail rejected the chamberbox token (revoked or missing a scope)", -32001)
                )
                return None
            return e.code, e.headers, e.read()
        except OSError as e:
            print(f"gate: Fastmail unavailable: {type(e).__name__}", file=sys.stderr)
            self._json(502, error(req_id, "Fastmail unavailable", -32002))
            return None

    def _relay(self, status, headers, body, transform=None):
        ctype = headers.get("Content-Type", "") if headers else ""
        if transform and body and status == 200:
            try:
                body = transform(body, ctype)
            except (ValueError, KeyError, TypeError, AttributeError):
                return self._json(502, error(None, "unexpected reply from Fastmail", -32003))
        out = {"Content-Type": ctype} if ctype else {}
        if headers and headers.get("Mcp-Session-Id"):
            out["Mcp-Session-Id"] = headers["Mcp-Session-Id"]
        self._send(status, body or b"", out)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, b"ok", {"Content-Type": "text/plain"})
        # No server-initiated stream: MCP lets a server answer GET /mcp with 405.
        return self._send(405 if self._authorized() else 401)

    def do_DELETE(self):
        if not self._authorized():
            return self._send(401)
        if self.path.split("?", 1)[0] != "/mcp":
            return self._send(404)
        got = self._upstream("DELETE", None, None)
        if got:
            self._relay(*got)

    def do_POST(self):
        if not self._authorized():
            return self._send(401, b"", {"WWW-Authenticate": "Bearer"})
        if self.path.split("?", 1)[0] != "/mcp":
            return self._send(404)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self._send(400)
        if length <= 0 or length > MAX_BODY:
            return self._send(413 if length > MAX_BODY else 400)
        try:
            msg = json.loads(self.rfile.read(length))
        except ValueError:
            return self._json(400, error(None, "invalid JSON"))
        if not isinstance(msg, dict):  # MCP clients do not batch; one check per call
            return self._json(400, error(None, "batches are not supported"))
        method, req_id = msg.get("method"), msg.get("id")
        if method not in CLIENT_METHODS:
            return self._json(200, error(req_id, f"{method} is not available in this box"))
        if method == "tools/call":
            params = msg.get("params")
            name = params.get("name") if isinstance(params, dict) else None
            if name not in ALLOWED:
                return self._json(
                    200, refused(req_id, f"{name} is not available in this box (read, draft and archive only)")
                )
        got = self._upstream("POST", json.dumps(msg).encode(), req_id)
        if got:
            self._relay(*got, transform=filter_body if method == "tools/list" else None)


if __name__ == "__main__":
    if len(GATE_TOKEN) < 32:
        sys.exit("gate: CHAMBERBOX_FASTMAIL_GATE_TOKEN must be at least 32 characters")
    print(
        f"gate: listening on :{LISTEN[1]}, {len(READ)} read + {len(DRAFT)} draft + {len(ORGANIZE)} organize tools",
        file=sys.stderr,
    )
    http.server.ThreadingHTTPServer(LISTEN, Gate).serve_forever()

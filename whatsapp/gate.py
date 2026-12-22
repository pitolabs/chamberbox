#!/usr/bin/env python3
"""chamberbox WhatsApp gate: the only door from a developer's box to their GOWA bridge.

GOWA listens on 127.0.0.1:3000 in the bridge's network namespace; this gate shares that namespace and listens on
:8080, which is all the box (and every agent in it, with a full shell) can reach. The gate:

- requires the box's own token (Authorization: Bearer, constant-time compare);
- forwards POST /mcp only, and only the JSON-RPC methods an MCP client needs; GOWA's REST API stays unreachable;
- forwards tools/call only for the (tool, action) pairs in ALLOWED: reading and searching chats, downloading media,
  sending and replying, reacting, marking read, pairing. Deleting and revoking, group admin, joining and leaving,
  scheduled sends and logout are refused here, whatever the agent sends;
- pins the device: X-Device-Id and every call's device_id become the developer's own device;
- rewrites tools/list so the agent sees only what it may call.

GOWA fetches media to send from *_url arguments. From the bridge it reaches only what the box reaches already (the
internet, the box itself; host-firewall.sh blocks the VM), so a workspace file is sent by serving it from the box
(http://box-<dev>:<port>/...). Downloaded media land in the volume the box mounts at CHAMBERBOX_WHATSAPP_MEDIA
(/workspace/whatsapp/media for the main number, /workspace/whatsapp/<account>/media for each extra one).
GOWA's Basic Auth credential lives only in the bridge and here, never in the box.

The gate also prints a status heartbeat on stdout (see heartbeat_line): the device state from GOWA's
/devices/<id>/status, ~60 s after start and every 600 s. Monitoring and alert rules parse that exact line.
"""

import base64
import hmac
import http.server
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

LISTEN = ("0.0.0.0", 8080)
UPSTREAM = "http://127.0.0.1:3000/mcp"
HEARTBEAT_S = float(os.environ.get("CHAMBERBOX_WHATSAPP_HEARTBEAT_S", "600"))
HEARTBEAT_FIRST_S = float(os.environ.get("CHAMBERBOX_WHATSAPP_HEARTBEAT_FIRST_S", "60"))
DEVICE = os.environ["CHAMBERBOX_WHATSAPP_DEVICE"]
STATUS_URL = f"http://127.0.0.1:3000/devices/{urllib.parse.quote(DEVICE, safe='')}/status"
MEDIA = os.environ["CHAMBERBOX_WHATSAPP_MEDIA"].rstrip("/")
TOKEN = os.environ["CHAMBERBOX_WHATSAPP_TOKEN"].encode()
UPSTREAM_AUTH = "Basic " + base64.b64encode(os.environ["APP_BASIC_AUTH"].encode()).decode()
MAX_BODY = 1 << 20

# (tool, action-or-type) pairs the agent may call. Everything else is refused.
ALLOWED = {
    "whatsapp_app": {"status", "login_qr", "login_code", "reconnect"},
    "whatsapp_chat": {"list_chats", "list_contacts", "get_messages"},
    "whatsapp_message": {"download_media", "react", "mark_read", "mark_played"},
    "whatsapp_send": {"text", "image", "video", "audio", "document", "sticker", "location", "contact", "poll", "link"},
    "whatsapp_group": {"info", "participants"},
}
SELECTOR = {"whatsapp_send": "type"}  # every other tool selects by "action"
# Scheduled and forwarded sends are refused: a schedule would outlive the developer's approval of the call.
STRIPPED = {
    "whatsapp_send": {
        "scheduled_at",
        "timezone",
        "recurrence",
        "weekdays",
        "day_of_month",
        "end_at",
        "occurrence_limit",
        "message_id",
        "is_forwarded",
    },
}
NOTES = {
    "whatsapp_message": f" chamberbox: download_media saves under {MEDIA}/ in the box "
    f"(file_path statics/media/X is {MEDIA}/X). For a voice note or other audio, "
    "run `chamberbox-transcribe <file>` in the box to get its text (English, Portuguese and more).",
    "whatsapp_send": " chamberbox: *_url must be reachable from the bridge: a public URL, or a file served from "
    "the box at http://$HOSTNAME:<port>/<file> (e.g. python3 -m http.server in /workspace). "
    "Scheduling and forwarding are disabled.",
}
CLIENT_METHODS = {
    "initialize",
    "notifications/initialized",
    "notifications/cancelled",
    "ping",
    "tools/list",
    "tools/call",
}


def error(req_id, message):
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": message}}


def check_call(params):
    """None if the tools/call may pass (its device pinned), else the reason it is refused."""
    if not isinstance(params, dict):
        return "invalid tools/call"
    name = params.get("name")
    args = params.setdefault("arguments", {})
    if not isinstance(args, dict):
        return "invalid arguments"
    if name not in ALLOWED:
        return f"{name} is not available in this box"
    selector = SELECTOR.get(name, "action")
    if args.get(selector) not in ALLOWED[name]:
        return f"{name} {selector}={args.get(selector)!r} is not available in this box"
    for prop in STRIPPED.get(name, ()):
        if args.get(prop) not in (None, "", False, [], 0):
            return f"{name}.{prop} is not available in this box"
    args["device_id"] = DEVICE
    return None


def filter_tools(result):
    tools = []
    for tool in result.get("tools", []):
        name = tool.get("name")
        if name not in ALLOWED:
            continue
        props = (tool.get("inputSchema") or {}).get("properties") or {}
        sel = props.get(SELECTOR.get(name, "action"))
        if isinstance(sel, dict) and isinstance(sel.get("enum"), list):
            sel["enum"] = [v for v in sel["enum"] if v in ALLOWED[name]]
        for prop in STRIPPED.get(name, set()) | {"device_id"}:
            props.pop(prop, None)
        tool["description"] = (tool.get("description") or "") + NOTES.get(name, "")
        tools.append(tool)
    result["tools"] = tools
    return result


def heartbeat_line():
    """The heartbeat, a monitoring contract: no ids, `unknown` plus error=<reason> when GOWA cannot be asked."""
    prefix = "chamberbox-whatsapp status:"
    try:
        request = urllib.request.Request(STATUS_URL, headers={"Authorization": UPSTREAM_AUTH})
        with urllib.request.urlopen(request, timeout=5) as r:
            results = json.load(r)["results"]
        logged_in, connected = results["is_logged_in"], results["is_connected"]
        if not isinstance(logged_in, bool) or not isinstance(connected, bool):
            raise TypeError
    except urllib.error.HTTPError as e:
        return f"{prefix} logged_in=unknown connected=unknown error=http_{e.code}"
    except TimeoutError:
        return f"{prefix} logged_in=unknown connected=unknown error=timeout"
    except (ValueError, KeyError, TypeError, AttributeError):
        return f"{prefix} logged_in=unknown connected=unknown error=bad_response"
    except OSError as e:
        reason = getattr(e, "reason", e)
        if isinstance(reason, TimeoutError):
            return f"{prefix} logged_in=unknown connected=unknown error=timeout"
        return f"{prefix} logged_in=unknown connected=unknown error={type(reason).__name__}"
    return f"{prefix} logged_in={str(logged_in).lower()} connected={str(connected).lower()}"


def heartbeat_loop():
    time.sleep(HEARTBEAT_FIRST_S)
    while True:
        try:
            print(heartbeat_line(), flush=True)
        except Exception as e:  # never let the heartbeat take the gate down
            print(f"gate: heartbeat failed: {type(e).__name__}", file=sys.stderr, flush=True)
        time.sleep(HEARTBEAT_S)


class Gate(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "chamberbox-whatsapp-gate"
    sys_version = ""

    def log_message(self, fmt, *args):  # no request lines: they would carry chat ids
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
        return got.startswith("Bearer ") and hmac.compare_digest(got[7:].encode(), TOKEN)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, b"ok", {"Content-Type": "text/plain"})
        return self._send(405 if self._authorized() else 401)

    def do_DELETE(self):  # MCP session close; GOWA keeps no sessions (no Mcp-Session-Id)
        return self._send(200 if self._authorized() else 401)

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
        if not isinstance(msg, dict):  # MCP clients do not batch; refusing batches keeps one check per call
            return self._json(400, error(None, "batches are not supported"))
        method, req_id = msg.get("method"), msg.get("id")
        if method not in CLIENT_METHODS:
            return self._json(200, error(req_id, f"{method} is not available in this box"))
        if method == "tools/call":
            reason = check_call(msg.get("params"))
            if reason:
                return self._json(
                    200,
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {"isError": True, "content": [{"type": "text", "text": reason}]},
                    },
                )
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": UPSTREAM_AUTH,
            "X-Device-Id": DEVICE,
        }
        if self.headers.get("Mcp-Protocol-Version"):
            headers["Mcp-Protocol-Version"] = self.headers["Mcp-Protocol-Version"]
        try:
            with urllib.request.urlopen(
                urllib.request.Request(UPSTREAM, json.dumps(msg).encode(), headers, method="POST"), timeout=180
            ) as r:
                status, ctype, body = r.status, r.headers.get("Content-Type", ""), r.read()
        except urllib.error.HTTPError as e:
            status, ctype, body = e.code, e.headers.get("Content-Type", ""), e.read()
        except OSError as e:
            print(f"gate: bridge unavailable: {type(e).__name__}", file=sys.stderr)
            return self._json(502, error(req_id, "WhatsApp bridge unavailable"))
        if method == "tools/list" and status == 200:
            try:
                reply = json.loads(body)
                reply["result"] = filter_tools(reply["result"])
            except (ValueError, KeyError, TypeError, AttributeError):
                return self._json(502, error(req_id, "unexpected tools/list reply"))
            return self._json(200, reply)
        self._send(status, body, {"Content-Type": ctype or "application/json"})


if __name__ == "__main__":
    if len(TOKEN) < 32:
        sys.exit("gate: CHAMBERBOX_WHATSAPP_TOKEN must be at least 32 characters")
    print(f"gate: listening on :{LISTEN[1]} for device {DEVICE}", file=sys.stderr)
    threading.Thread(target=heartbeat_loop, daemon=True).start()
    http.server.ThreadingHTTPServer(LISTEN, Gate).serve_forever()

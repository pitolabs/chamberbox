#!/usr/bin/env python3
"""OpenChamber action "WhatsApp": link this developer's WhatsApp numbers and give OpenCode MCP access to them.

Each number has its own bridge and gate. The box environment has, only for developers with "whatsapp": true:
  WHATSAPP_MCP_URL / WHATSAPP_MCP_TOKEN                      the main number (OpenCode server "whatsapp")
  WHATSAPP_<ACCOUNT>_MCP_URL / WHATSAPP_<ACCOUNT>_MCP_TOKEN  each "whatsappAccounts" entry (server "whatsapp-<account>")

1. Picks the number (--number <account>, or asks when there are several) and shows whether it is linked.
2. If not linked: pairs it with a QR code drawn in this terminal (scan it with that number's phone) or, on request,
   with an 8-character code typed on the phone.
3. Adds every number's MCP server to ~/.config/opencode/opencode.json (token by reference, {env:...}, never the value)
   and an approval rule for each one's sends, then asks OpenChamber to restart OpenCode so new sessions see the tools.

Safe to re-run: when WhatsApp drops a link (it does now and then), run it again to re-pair that number.
Usage: chamberbox-whatsapp [--number <account>] [--code]   (no flags: interactive menu)
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

CONFIG = os.path.join(os.environ.get("HOME", "/home/box"), ".config", "opencode", "opencode.json")
OPENCHAMBER = "http://127.0.0.1:3000"
MAIN = "main"


class Number:
    def __init__(self, account, prefix):
        self.account = account
        self.prefix = prefix
        self.url = os.environ.get(f"{prefix}_MCP_URL", "")
        self.token = os.environ.get(f"{prefix}_MCP_TOKEN", "")
        self.server = "whatsapp" if account == MAIN else f"whatsapp-{account}"
        self.media = "/workspace/whatsapp/media" if account == MAIN else f"/workspace/whatsapp/{account}/media"
        self.label = "main number" if account == MAIN else f"'{account}' number"

    def server_entry(self):
        return {
            "type": "remote",
            "url": f"{{env:{self.prefix}_MCP_URL}}",
            "headers": {"Authorization": f"Bearer {{env:{self.prefix}_MCP_TOKEN}}"},
            "oauth": False,
        }

    def send_tool(self):
        # OpenCode names MCP tools <server>_<tool>, keeping [A-Za-z0-9_-].
        return f"{self.server}_whatsapp_send"


def numbers():
    """The main number first, then each extra account, from the box environment."""
    found = [Number(MAIN, "WHATSAPP")] if os.environ.get("WHATSAPP_MCP_URL") else []
    extra = sorted(m.group(1) for k in os.environ if (m := re.fullmatch(r"WHATSAPP_([A-Z][A-Z0-9]+)_MCP_URL", k)))
    found += [Number(a.lower(), f"WHATSAPP_{a}") for a in extra]
    return [n for n in found if n.url and n.token]


def mcp_call(n, tool, args, timeout=150):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}})
    req = urllib.request.Request(
        n.url,
        body.encode(),
        {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {n.token}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode()
    msg = json.loads(
        raw if raw.lstrip().startswith("{") else next(line[5:] for line in raw.splitlines() if line.startswith("data:"))
    )
    if "error" in msg:
        raise RuntimeError(msg["error"].get("message", "error"))
    return msg["result"]


def text_of(result):
    return " ".join(c.get("text", "") for c in result.get("content", []) if c.get("type") == "text").strip()


def status(n):
    res = mcp_call(n, "whatsapp_app", {"action": "status"}, timeout=30)
    s = res.get("structuredContent") or {}
    return bool(s.get("is_logged_in")), bool(s.get("is_connected")), res


def draw_qr(code):
    # Half blocks: two QR rows per terminal line, so it fits the action terminal (also on a phone in landscape).
    out = subprocess.run(["qrencode", "-t", "UTF8", "-m", "2", code], capture_output=True, text=True, check=True)
    print(out.stdout)


def wait_linked(n, seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        time.sleep(3)
        try:
            if status(n)[0]:
                return True
        except (OSError, RuntimeError):
            pass
    return False


def pair_qr(n):
    print("Requesting a QR code from WhatsApp...")
    res = mcp_call(n, "whatsapp_app", {"action": "login_qr"})
    code = (res.get("structuredContent") or {}).get("qr_code")
    if not code:
        raise RuntimeError(text_of(res) or "no QR code returned")
    print(f"\nOn the phone of your {n.label}: WhatsApp > Settings > Linked devices > Link a device, then scan this:\n")
    draw_qr(code)
    print("Waiting for the scan (about 2 minutes; WhatsApp shows a new code if this one expires, so if it does,")
    print("run this action again)...")
    return wait_linked(n, 170)


def pair_code(n):
    phone = input(f"Your {n.label} with country code, digits only (e.g. 15555550100): ").strip()
    phone = "".join(ch for ch in phone if ch.isdigit())
    if len(phone) < 8:
        raise RuntimeError("that does not look like a phone number")
    res = mcp_call(n, "whatsapp_app", {"action": "login_code", "phone": phone})
    code = (res.get("structuredContent") or {}).get("pair_code")
    if not code:
        raise RuntimeError(text_of(res) or "no pairing code returned")
    print(f"\n    Pairing code:  {code}\n")
    print("On that phone: WhatsApp > Settings > Linked devices > Link a device >")
    print("'Link with phone number instead', then type the code above. Waiting (about 3 minutes)...")
    return wait_linked(n, 180)


def write_config(nums):
    """Add each number's server and send approval; keep everything else the developer wrote. True if changed."""
    try:
        with open(CONFIG) as f:
            cfg = json.load(f)
    except FileNotFoundError:
        cfg = {"$schema": "https://opencode.ai/config.json"}
    before = json.dumps(cfg, sort_keys=True)
    mcp = cfg.setdefault("mcp", {})
    servers = mcp.setdefault("servers", {}) if isinstance(mcp, dict) else None
    if not isinstance(servers, dict):
        raise RuntimeError(f"{CONFIG}: 'mcp' is not in the OpenCode 2 shape (mcp.servers); fix it by hand")
    perm = cfg.setdefault("permission", {})
    for n in nums:
        servers[n.server] = n.server_entry()
        if isinstance(perm, dict):
            perm.setdefault(n.send_tool(), "ask")  # a developer who chose "allow" or "deny" keeps it
    if json.dumps(cfg, sort_keys=True) == before:
        return False
    os.makedirs(os.path.dirname(CONFIG), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(CONFIG), prefix=".chamberbox-", suffix=".tmp")
    with os.fdopen(fd, "w") as f:
        json.dump(cfg, f, indent=2)
        f.write("\n")
    os.replace(tmp, CONFIG)
    return True


def reload_opencode():
    req = urllib.request.Request(
        OPENCHAMBER + "/api/config/reload", b"{}", {"Content-Type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status == 200
    except (OSError, urllib.error.HTTPError):
        return False


def choose(nums, args):
    """The number to check or pair: --number <account>, the only one, or asked for."""
    if "--number" in args:
        i = args.index("--number")
        want = args[i + 1].lower() if i + 1 < len(args) else ""
        for n in nums:
            if n.account == want:
                return n
        raise RuntimeError(f"no WhatsApp number '{want}' in this box; have: {', '.join(n.account for n in nums)}")
    if len(nums) == 1 or not sys.stdin.isatty():
        return nums[0]
    print("WhatsApp numbers in this box:")
    for i, n in enumerate(nums, 1):
        try:
            state = "linked" if status(n)[0] else "not linked"
        except (OSError, RuntimeError):
            state = "bridge unreachable"
        print(f"  {i}. {n.account:<10} {state}")
    pick = input(f"Which one? [1-{len(nums)}] (Enter: 1) ").strip() or "1"
    if not pick.isdigit() or not 1 <= int(pick) <= len(nums):
        raise RuntimeError(f"pick a number from 1 to {len(nums)}")
    return nums[int(pick) - 1]


def main():
    args = sys.argv[1:]
    nums = numbers()
    if not nums:
        print('WhatsApp is not enabled for this box. Ask the box admin to set "whatsapp": true for you in')
        print("developers.json and redeploy.")
        return 1
    try:
        n = choose(nums, args)
    except RuntimeError as e:
        print(e)
        return 1
    if not shutil.which("qrencode"):
        print("qrencode is missing from the box image; pair with: chamberbox-whatsapp --code")
    try:
        linked, connected, _ = status(n)
    except (OSError, RuntimeError) as e:
        print(f"Cannot reach the WhatsApp bridge for the {n.label} ({e}). It may be restarting; try again in a minute.")
        return 1

    if linked:
        print(f"WhatsApp ({n.label}) is linked.")
    else:
        use_code = "--code" in args or not shutil.which("qrencode")
        if not use_code and sys.stdin.isatty():
            choice = (
                input(
                    f"WhatsApp ({n.label}) is not linked. Pair with [Q]R code (scan with the phone) or a "
                    "phone-number [c]ode? [Q/c] "
                )
                .strip()
                .lower()
            )
            use_code = choice.startswith("c")
        try:
            ok = pair_code(n) if use_code else pair_qr(n)
        except (OSError, RuntimeError) as e:
            print(f"Pairing failed: {e}")
            return 1
        if not ok:
            print("Not linked yet. Run this action again for a fresh code.")
            return 1
        print("Linked. WhatsApp sends your recent history over the next minutes; older chats fill in as they arrive.")

    names = ", ".join(f"'{m.server}'" for m in nums)
    if write_config(nums):
        print(f"Added the {names} MCP server(s) to {CONFIG}. Restarting OpenCode so sessions pick them up...")
        print(
            "OpenCode restarted."
            if reload_opencode()
            else "Could not restart OpenCode automatically: use Settings > Reload configuration in OpenChamber."
        )
    else:
        print(f"OpenCode already has the {names} MCP server(s).")
    print(f"\nAgents can now read and search the chats of your {n.label} (tools {n.server}_*), download media into")
    print(f"{n.media}, react and mark as read. Sending asks you first. Deleting, group admin and scheduled")
    print("sends are disabled. Unlink any time on that phone: WhatsApp > Settings > Linked devices.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print()
        sys.exit(130)

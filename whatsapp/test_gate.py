"""Heartbeat line format of gate.py: a contract with the monitoring rules that parse it."""

import io
import json
import os
import sys
import urllib.error
from pathlib import Path

os.environ.update(
    CHAMBERBOX_WHATSAPP_DEVICE="dev",
    CHAMBERBOX_WHATSAPP_MEDIA="/media",
    CHAMBERBOX_WHATSAPP_TOKEN="t" * 32,
    APP_BASIC_AUTH="u:p",
)
sys.path.insert(0, str(Path(__file__).parent))
import gate  # noqa: E402


class Reply(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def serve(monkeypatch, body=None, raises=None):
    seen = {}

    def urlopen(request, timeout):
        seen.update(url=request.full_url, device=request.get_header("X-device-id"), timeout=timeout)
        if raises:
            raise raises
        return Reply(body)

    monkeypatch.setattr(gate.urllib.request, "urlopen", urlopen)
    return seen


def status(logged_in, connected):
    return json.dumps(
        {"results": {"is_logged_in": logged_in, "is_connected": connected, "jid": "device@example.com"}}
    ).encode()


def test_logged_in(monkeypatch):
    seen = serve(monkeypatch, status(True, True))
    assert gate.heartbeat_line() == "chamberbox-whatsapp status: logged_in=true connected=true"
    assert seen == {"url": gate.STATUS_URL, "device": "dev", "timeout": 5}


def test_logged_out(monkeypatch):
    serve(monkeypatch, status(False, True))
    assert gate.heartbeat_line() == "chamberbox-whatsapp status: logged_in=false connected=true"


def test_unreachable(monkeypatch):
    serve(monkeypatch, raises=urllib.error.URLError(ConnectionRefusedError()))
    assert (
        gate.heartbeat_line()
        == "chamberbox-whatsapp status: logged_in=unknown connected=unknown error=ConnectionRefusedError"
    )


def test_timeout(monkeypatch):
    serve(monkeypatch, raises=TimeoutError())
    assert gate.heartbeat_line().endswith("logged_in=unknown connected=unknown error=timeout")


def test_http_error(monkeypatch):
    serve(monkeypatch, raises=urllib.error.HTTPError(gate.STATUS_URL, 401, "no", {}, None))
    assert gate.heartbeat_line().endswith("logged_in=unknown connected=unknown error=http_401")


def test_bad_response(monkeypatch):
    serve(monkeypatch, b'{"results": {}}')
    assert gate.heartbeat_line().endswith("logged_in=unknown connected=unknown error=bad_response")

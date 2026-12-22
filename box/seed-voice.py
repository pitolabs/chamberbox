#!/usr/bin/env python3
"""Point OpenChamber's dictation at the shared speech-to-text (the stt container), once.

OpenChamber keeps the dictation provider, server URL and model in ~/.config/openchamber/settings.json (instance keys
sttProvider, sttServerUrl, sttModel) and the server's API key in voice-keys.json (kind "stt", mode 0600, read by the
server only; server/lib/tts/voice-keys.js). The language (sttLanguage) stays empty: the model detects it per request.

- First run with CHAMBERBOX_STT_URL set: write the three settings and the key, then record the URL in a marker file so
  a developer who later picks another provider or server in Settings -> Voice keeps their choice.
- Every run: while sttServerUrl is the shared one, keep the stored key equal to this box's CHAMBERBOX_STT_TOKEN (a
  rotated token follows on restart). A key for any other server is never touched, and the token is never printed.
Runs from the entrypoint before OpenChamber starts, so nothing else writes these files meanwhile.
"""

import json
import os
import sys
import tempfile

HOME = os.environ.get("HOME", "/home/box")
OC_DIR = os.path.join(HOME, ".config", "openchamber")
SETTINGS = os.path.join(OC_DIR, "settings.json")
KEYS = os.path.join(OC_DIR, "voice-keys.json")
# Keep the existing marker in persistent homes: reseeding would overwrite a developer's choice.
FILE_PREFIX = ".chamberbox-"
MARKER = os.path.join(OC_DIR, FILE_PREFIX + "stt-seeded")
MODEL = "parakeet-tdt-0.6b-v3"


def read_json(path):
    try:
        with open(path) as f:
            doc = json.load(f)
    except FileNotFoundError:
        return {}
    if not isinstance(doc, dict):
        raise ValueError(f"{path} is not a JSON object")
    return doc


def write_json(path, doc, mode):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=FILE_PREFIX, suffix=".tmp")
    with os.fdopen(fd, "w") as f:
        json.dump(doc, f, indent=2)
        f.write("\n")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def main() -> int:
    url, token = os.environ.get("CHAMBERBOX_STT_URL", ""), os.environ.get("CHAMBERBOX_STT_TOKEN", "")
    if not url or not token:
        return 0
    os.makedirs(OC_DIR, exist_ok=True)
    settings = read_json(SETTINGS)
    try:
        with open(MARKER) as f:
            seeded = f.read().strip() == url
    except FileNotFoundError:
        seeded = False
    if not seeded:
        settings.update(sttProvider="openai-compatible", sttServerUrl=url, sttModel=MODEL)
        write_json(SETTINGS, settings, 0o600)
        with open(MARKER, "w") as f:
            f.write(url + "\n")
        print(f"chamberbox: OpenChamber dictation uses the shared speech-to-text ({url}, {MODEL})", file=sys.stderr)
    if settings.get("sttServerUrl") == url:
        keys = read_json(KEYS)
        if keys.get("stt") != token:
            keys["stt"] = token
            write_json(KEYS, keys, 0o600)
            print("chamberbox: stored the speech-to-text key for OpenChamber", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())

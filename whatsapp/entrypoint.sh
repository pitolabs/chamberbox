#!/bin/sh
# chamberbox WhatsApp bridge: GOWA on 127.0.0.1:3000 (never reachable from the box) plus the gate on :8080 (the only
# door, gate.py). Either process exiting stops the container, so Docker restarts both together.
set -eu
: "${APP_BASIC_AUTH:?}" "${CHAMBERBOX_WHATSAPP_TOKEN:?}" "${CHAMBERBOX_WHATSAPP_DEVICE:?}" \
  "${CHAMBERBOX_WHATSAPP_MEDIA:?}" "${CHAMBERBOX_WHATSAPP_OS:?}"
cd /app

# GOWA's own settings are flags, so `docker inspect` shows them; the credential stays in the env file.
/app/whatsapp rest \
  --host 127.0.0.1 --port 3000 --os "$CHAMBERBOX_WHATSAPP_OS" \
  --ui-enabled=false --ui-auto-update=false \
  --mcp-enabled=true --mcp-oauth-enabled=false --chatwoot-enabled=false \
  --cors-allowed-origins=http://127.0.0.1 --trusted-proxies=127.0.0.1/32 \
  --auto-download-media=false --auto-mark-read=false --auto-reject-call=false \
  --presence-pulse-enabled=false --presence-on-connect=unavailable &
gowa=$!

# The device slot named after the developer (or <dev>-<account>); GOWA keeps it in /app/storages. Idempotent.
i=0
until wget -q -O /dev/null http://127.0.0.1:3000/health; do
  i=$((i + 1)); [ "$i" -le 60 ] || { echo "chamberbox-whatsapp: GOWA did not start" >&2; exit 1; }
  kill -0 "$gowa" 2>/dev/null || { echo "chamberbox-whatsapp: GOWA exited" >&2; exit 1; }
  sleep 1
done
python3 - <<'PY'
import base64, json, os, urllib.error, urllib.request
auth = "Basic " + base64.b64encode(os.environ["APP_BASIC_AUTH"].encode()).decode()
dev = os.environ["CHAMBERBOX_WHATSAPP_DEVICE"]
with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:3000/devices", headers={"Authorization": auth})) as r:
    ids = [d.get("id") for d in json.load(r).get("results") or []]
if dev not in ids:
    req = urllib.request.Request("http://127.0.0.1:3000/devices", json.dumps({"device_id": dev}).encode(),
                                 {"Authorization": auth, "Content-Type": "application/json"}, method="POST")
    urllib.request.urlopen(req).close()
    print(f"chamberbox-whatsapp: created device slot {dev}")
PY

python3 /usr/local/lib/chamberbox/gate.py &
gate=$!
trap 'kill "$gowa" "$gate" 2>/dev/null' TERM INT
# Busybox wait has no -n: poll until either process is gone, then stop the other and exit non-zero.
while kill -0 "$gowa" 2>/dev/null && kill -0 "$gate" 2>/dev/null; do sleep 2; done
echo "chamberbox-whatsapp: $(kill -0 "$gowa" 2>/dev/null && echo gate || echo GOWA) exited; stopping" >&2
kill "$gowa" "$gate" 2>/dev/null || true
wait 2>/dev/null || true
exit 1

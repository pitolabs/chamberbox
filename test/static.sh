#!/usr/bin/env bash
# Static checks: shellcheck, the example site and the front fixture render and validate, YAML parses, third-party
# images pinned by digest, box hardening present, versions agree, no secrets in config, front mode end to end.
# Needs bun, caddy, curl, jq and shellcheck on PATH.
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT" || exit 1
# shellcheck source=../versions.env
source versions.env
FAILS=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; FAILS=$((FAILS + 1)); }
EX=$(mktemp -d); FR=$(mktemp -d); trap 'rm -rf "$EX" "$FR"' EXIT

scripts=(); while IFS= read -r f; do scripts+=("$f"); done < <(git ls-files '*.sh' 2>/dev/null)
if shellcheck -x -P SCRIPTDIR "${scripts[@]}"; then pass "shellcheck (${#scripts[@]} scripts)"; else fail "shellcheck"; fi

if bun scripts/render.ts --out "$EX" >/dev/null; then pass "the example site renders"; else fail "the example site does not render"; fi
if bun scripts/render.ts --site test/fixtures/front --out "$FR" >/dev/null; then pass "the front fixture renders"; else fail "the front fixture does not render"; fi
for d in "$EX" "$FR"; do
  if caddy validate --config "$d/Caddyfile" --adapter caddyfile >/dev/null 2>&1; then pass "$(sed -n 's/^NAME=//p' "$d/site.env"): Caddyfile validates"; else fail "Caddyfile: $(caddy validate --config "$d/Caddyfile" --adapter caddyfile 2>&1 | tail -1)"; fi
done
if out=$(bash test/app-gate.sh 2>&1); then pass "hosted app behind Google gets the login's email, never a client-sent one"; else fail "hosted-app gate: $out"; fi
if out=$(bash test/front.sh 2>&1); then pass "front mode: login redirect, box routing, X-Forwarded-Proto, certificates for box hosts only"; else fail "front mode: $out"; fi

for f in "$EX/docker-compose.yml" "$FR/docker-compose.yml" .github/workflows/ci.yml; do
  if bun -e 'Bun.YAML.parse(await Bun.file(process.argv[1]).text())' "$f" 2>/dev/null; then pass "${f#"$ROOT/"} parses"; else fail "$f invalid YAML"; fi
done

unpinned=$(cat "$EX/docker-compose.yml" "$FR/docker-compose.yml" | grep -E '^\s*image:' | grep -v '@sha256:' | grep -vE 'chamberbox-(box|whatsapp|fastmail|stt):local')
if [[ -z $unpinned ]]; then pass "third-party images pinned by digest"; else fail "unpinned: $unpinned"; fi
if grep -qE '^FROM [^ ]+@sha256:[0-9a-f]{64}' box/Dockerfile; then pass "box base image pinned by digest"; else fail "box base image not pinned"; fi
if [[ $(grep -cE '^\s+ports:' "$EX/docker-compose.yml") == 1 ]]; then pass "example site: exactly one service publishes ports (caddy)"; else fail "example site: more than one service publishes ports"; fi
if [[ $(grep -cE '^\s+ports:' "$FR/docker-compose.yml") == 0 ]]; then pass "front fixture: no service publishes ports"; else fail "front fixture: a service publishes ports"; fi
if grep -q 'docker.sock' "$EX/docker-compose.yml" "$FR/docker-compose.yml"; then fail "docker.sock mounted"; else pass "no docker.sock mount"; fi
for h in 'cap_drop: \[ALL\]' 'no-new-privileges:true' 'pids_limit:' 'mem_limit:'; do
  if grep -qE "$h" "$EX/docker-compose.yml"; then pass "box hardening: $h"; else fail "box hardening missing: $h"; fi
done
if [[ $(grep -c '^FROM ' whatsapp/Dockerfile) == $(grep -cE '^FROM [^ ]+@sha256:[0-9a-f]{64}' whatsapp/Dockerfile) ]] && grep -qE '^RUN apk add --no-cache python3=[0-9]' whatsapp/Dockerfile; then pass "whatsapp image: GOWA pinned by digest, python3 pinned"; else fail "whatsapp/Dockerfile pins"; fi
if grep -q '^USER 1000:1000' whatsapp/Dockerfile; then pass "whatsapp bridge runs as uid 1000"; else fail "whatsapp Dockerfile has no USER 1000"; fi
if grep -q -- '--host 127.0.0.1 --port 3000' whatsapp/entrypoint.sh && grep -q -- '--ui-enabled=false' whatsapp/entrypoint.sh; then pass "GOWA listens on loopback only, dashboard off (box reaches the gate only)"; else fail "GOWA bind/UI flags in whatsapp/entrypoint.sh"; fi
if grep -qE '^FROM [^ ]+@sha256:[0-9a-f]{64}' fastmail/Dockerfile && grep -q '^USER 65534:65534' fastmail/Dockerfile; then pass "fastmail gate: base pinned by digest, runs as nobody"; else fail "fastmail/Dockerfile pin/user"; fi
if grep -qE 'send_email|delete_email|update_email|delete_' <(sed -n '/^READ = /,/^ALLOWED = /p' fastmail/gate.py | grep -v '^#'); then fail "fastmail gate allowlist includes a send/delete/move tool"; else pass "fastmail gate allowlist: read, draft and archive only"; fi
if grep -qE '^FROM [^ ]+@sha256:[0-9a-f]{64}' stt/Dockerfile && grep -q '^USER 65534:65534' stt/Dockerfile && grep -q -- '--require-hashes' stt/Dockerfile; then pass "stt image: base pinned by digest, packages by hash, runs as nobody"; else fail "stt/Dockerfile pins/user"; fi
if [[ $(grep -cE '^\s+\("?[a-z_./-]+"?, "?[A-Za-z0-9_./-]+"?, "[0-9a-f]{64}"\),$|^    \((PARAKEET|SILERO), "[^"]+", "[0-9a-f]{64}"\),$' stt/fetch-models.py) -ge 5 ]] && grep -qE 'PARAKEET=\("[^"]+","[0-9a-f]{40}"' <<<"$(tr -d '\n ' < stt/fetch-models.py)" && grep -qE 'SILERO=\("[^"]+","[0-9a-f]{40}"' <<<"$(tr -d '\n ' < stt/fetch-models.py)"; then pass "stt models pinned by revision + sha256"; else fail "stt/fetch-models.py pins"; fi
if grep -q 'disable_telemetry_events()' stt/server.py && grep -q '^ENV ORT_DISABLE_TELEMETRY=1' stt/Dockerfile; then pass "stt: ONNX Runtime telemetry off"; else fail "stt: ONNX Runtime telemetry not disabled"; fi
if grep -rqE 'tskey-|AKIA[A-Z0-9]{16}|fmu1-[A-Za-z0-9_-]{20}' fastmail/ site.json developers.json "$EX/docker-compose.yml"; then fail "secret-looking value in committed config"; else pass "no Tailscale/AWS/Fastmail keys committed"; fi
if grep -q '^USER box' box/Dockerfile; then pass "box runs as non-root user"; else fail "box Dockerfile has no non-root USER"; fi
if grep -q "@openchamber/web@$OPENCHAMBER_VERSION " box/Dockerfile && grep -q "@opencode/cli@$OPENCODE_VERSION;" box/Dockerfile; then
  pass "box pins OpenChamber $OPENCHAMBER_VERSION + OpenCode $OPENCODE_VERSION (versions.env)"
else
  fail "box/Dockerfile versions differ from versions.env"
fi
if [[ $(jq -r '.devDependencies["@openchamber/sdk"]' package.json) == "$OPENCHAMBER_VERSION" && $(jq -r '.openchamber.engines.openchamber' box/extensions/whatsapp/package.json) == ">=$OPENCHAMBER_VERSION" ]]; then
  pass "SDK and extension follow OpenChamber $OPENCHAMBER_VERSION"
else
  fail "@openchamber/sdk (package.json) or engines.openchamber (box/extensions/whatsapp/package.json) differs from OPENCHAMBER_VERSION"
fi
if grep -qE "\"caddy:$CADDY_VERSION-[^\"]*@sha256:" scripts/render.ts && grep -q "oauth2-proxy:v$OAUTH2_PROXY_VERSION@" scripts/render.ts; then pass "scripts/render.ts agrees with versions.env"; else fail "scripts/render.ts image versions differ from versions.env"; fi
if grep -qi 'oh-my-open\|omo' box/Dockerfile box/opencode.json; then fail "OMO referenced (not supported on OpenCode 2 yet)"; else pass "no OMO in the box"; fi
if grep -qE '\bmapfile\b' <<<"$(grep -vE '^\s*#' verify.sh deploy.sh scripts/site.sh)"; then fail "laptop scripts use mapfile (not in macOS bash 3.2)"; else pass "laptop scripts avoid mapfile (macOS bash 3.2)"; fi
if grep -qE 'rsync .*--(chmod|chown|info|usermap|groupmap)' deploy.sh; then fail "rsync options unsupported by macOS openrsync"; else pass "rsync options macOS-safe"; fi
if out=$(CHAMBERBOX_ENV_FILE=/nonexistent CHAMBERBOX_SECRETS_SSM_PATH=/example/ ./deploy.sh app 2>&1) || [[ $out != *"both set"* ]]; then fail "deploy.sh accepts two secret sources"; else pass "deploy.sh refuses two secret sources"; fi
if grep -rqE '[0-9a-f]{64}' box/opencode.json oauth2-proxy/ site.json developers.json; then fail "key-like value in committed config"; else pass "no key-like values in committed config"; fi
# Every replacement in box/retired-models.json must be a model the template seeds, or the migration drops the old
# entry without adding anything; no retired model may still be seeded.
missing=$(jq -rn --slurpfile r box/retired-models.json --slurpfile t box/opencode.json \
  '($t[0].providers | to_entries | map(.key as $p | .value.models | keys[] | "\($p)/\(.)")) as $seeded
   | ($r[0] | to_entries[] | select(($seeded | index(.value)) == null or ($seeded | index(.key)) != null) | .key)')
if [ -z "$missing" ]; then pass "retired models: every replacement seeded, no retired model seeded"; else fail "box/retired-models.json vs box/opencode.json: $missing"; fi

echo "== result: $FAILS failure(s)"
exit $((FAILS > 0))

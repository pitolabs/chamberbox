#!/usr/bin/env bash
# Validates a rendered site: test/site-check.sh [dir] (default: the repository root, after bun scripts/render.ts).
# 1. caddy validate on the Caddyfile, with oauth-gate's pinned Caddy image (docker run: no local Caddy).
# 2. docker compose config -q on docker-compose.yml. Compose needs every env_file to exist: with CI set, empty
#    stand-ins are created under /etc/<name>/secrets with sudo; elsewhere the step runs only when that directory exists.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
DIR=$(cd "${1:-$ROOT}" && pwd)
NAME=$(sed -n 's/^NAME=//p' "$DIR/site.env")
[[ -n $NAME ]] || { echo "site-check: $DIR/site.env has no NAME; render first" >&2; exit 1; }
FAILS=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; FAILS=$((FAILS + 1)); }

image=$(bun -e 'console.log(Bun.YAML.parse(await Bun.file(process.argv[1]).text()).services.caddy.image)' "$DIR/oauth-gate/compose.yml")
if out=$(docker run --rm -v "$DIR/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -v "$DIR/oauth-gate/oauth.caddy:/etc/caddy/oauth-gate/oauth.caddy:ro" "$image" \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1); then
  pass "$NAME: Caddyfile validates ($image)"
else
  fail "$NAME: Caddyfile: $(tail -3 <<<"$out")"
fi

secrets=/etc/$NAME/secrets
if [[ -n ${CI:-} ]]; then
  sudo mkdir -p "$secrets"
  # shellcheck disable=SC2046 # one path per word, no spaces in them
  sudo touch "$secrets/compose.env" $(grep -oE "$secrets/[A-Za-z0-9._-]+\.env" "$DIR/docker-compose.yml" | sort -u)
fi
if [[ -d $secrets ]]; then
  if out=$(cd "$DIR" && docker compose --env-file "$secrets/compose.env" config -q 2>&1); then
    pass "$NAME: docker-compose.yml validates"
  else
    fail "$NAME: compose config: $out"
  fi
else
  echo "SKIP  compose config (no $secrets here)"
fi

echo "== result: $FAILS failure(s)"
exit $((FAILS > 0))

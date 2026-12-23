#!/usr/bin/env bash
# Front mode, end to end through two real Caddys: render test/fixtures/front (a site behind a front), run its Caddyfile
# with every upstream replaced by a local stub, put a stub front in front of it (on-demand internal TLS that asks the
# site's :8081), and check what a browser and the front see.
# Needs caddy, bun and curl on PATH.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d); trap 'kill "${inner:-}" "${front:-}" 2>/dev/null || true; rm -rf "$tmp"' EXIT
cd "$ROOT"
sh scripts/oauth-gate.sh
cp -R oauth-gate "$tmp/"
FAILS=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; FAILS=$((FAILS + 1)); }

bun -e '
import { loadSite, renderCaddyfile } from "./scripts/render";
const { site, devs, apps } = loadSite("test/fixtures/front");
await Bun.write(process.argv[1], renderCaddyfile(site, devs, apps));' "$tmp/rendered"
# The site's Caddy, upstreams on loopback: oauth2-proxy answers 202 (logged in) only with the cookie login=yes, each
# box echoes its name and the X-Forwarded-Proto it received.
{
  sed -e 's#admin 127.0.0.1:2019#admin off#' \
    -e 's#trusted_proxies static [0-9.]*/32#trusted_proxies static 127.0.0.1/32#' \
    -e 's#:8080 {#:19510 {#' -e 's#http://:8081 {#http://:19511 {#' \
    -e 's#oauth2-proxy:4180#127.0.0.1:19501#' -e 's#box-alex:3000#127.0.0.1:19502#' -e 's#box-ana-m:3000#127.0.0.1:19503#' \
    "$tmp/rendered"
  printf '\nhttp://:19501 {\n\t@in header Cookie *login=yes*\n\trespond @in 202\n\trespond 401\n}\n'
  printf 'http://:19502 {\n\trespond "alex {http.request.header.X-Forwarded-Proto}"\n}\n'
  printf 'http://:19503 {\n\trespond "ana-m {http.request.header.X-Forwarded-Proto}"\n}\n'
} > "$tmp/Caddyfile.inner"
# The front: certificates on demand from Caddy's internal CA, only for hosts the site's :8081 answers 200 for.
cat > "$tmp/Caddyfile.front" <<'EOF'
{
	admin off
	http_port 19520
	https_port 19443
	skip_install_trust
	on_demand_tls {
		ask http://127.0.0.1:19511/
	}
}

*.box.example.org {
	tls internal {
		on_demand
	}
	reverse_proxy 127.0.0.1:19510
}
EOF
export XDG_DATA_HOME=$tmp/data XDG_CONFIG_HOME=$tmp/config
caddy run --config "$tmp/Caddyfile.inner" --adapter caddyfile >"$tmp/inner.log" 2>&1 & inner=$!
caddy run --config "$tmp/Caddyfile.front" --adapter caddyfile >"$tmp/front.log" 2>&1 & front=$!
for _ in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:19511/ && curl -s -o /dev/null http://127.0.0.1:19520/ && break; sleep 0.1; done

get() { local h=$1; shift; curl -sk --max-time 10 --resolve "$h:19443:127.0.0.1" "$@" "https://$h:19443/"; }
loc=$(get alex.box.example.org -o /dev/null -w '%{http_code} %header{location}' || true)
if [[ $loc == "302 /oauth2/start?rd=/" ]]; then pass "box host without a login: 302 to /oauth2/start?rd="; else fail "box host without a login: '$loc'"; fi

for mode in cors no-cors same-origin websocket navigate; do
  result=$(get alex.box.example.org -H "Sec-Fetch-Mode: $mode" -o /dev/null -w '%{http_code}:%header{location}')
  want=401:
  if [[ $mode == navigate ]]; then want='302:/oauth2/start?rd=/'; fi
  if [[ $result == "$want" ]]; then pass "$mode: $result"; else fail "$mode: $result, want $want"; fi
done

body=$(get ana-m.box.example.org -H 'Sec-Fetch-Mode: cors' -H 'Cookie: login=yes' -H 'X-Forwarded-Proto: http' || true)
if [[ $body == "ana-m https" ]]; then pass "with a login: that developer's box, which saw X-Forwarded-Proto: https"; else fail "with a login: '$body'"; fi

if get nobody.box.example.org -o /dev/null 2>/dev/null; then fail "a host that is not a box got a certificate"; else pass "a host that is not a box fails the TLS handshake"; fi

yes=$(curl -s -o /dev/null -w '%{http_code}' 'http://127.0.0.1:19511/?domain=alex.box.example.org')
no=$(curl -s -o /dev/null -w '%{http_code}' 'http://127.0.0.1:19511/?domain=nobody.box.example.org')
if [[ $yes == 200 && $no == 403 ]]; then pass "ask endpoint: 200 for a box host, 403 otherwise"; else fail "ask endpoint: box $yes, other $no"; fi

if ((FAILS)); then tail -20 "$tmp/inner.log" "$tmp/front.log" >&2; fi
echo "== result: $FAILS failure(s)"
exit $((FAILS > 0))

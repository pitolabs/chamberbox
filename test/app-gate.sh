#!/usr/bin/env bash
# Hosted-app gate, end to end through a real Caddy: render a "google" app site from scripts/render.ts, point its
# oauth2-proxy at a stub that logs in real@example.com, and check what the app receives. A plain `handle` sorts
# forward_auth before request_header, which then strips the email the login set; this catches that ordering.
# Needs caddy and bun on PATH. Exit 0 when the app sees exactly the login's email, with or without a forged header.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d); trap 'kill "${pid:-}" 2>/dev/null || true; rm -rf "$tmp"' EXIT
cd "$ROOT"
sh scripts/oauth-gate.sh
cp -R oauth-gate "$tmp/"
bun -e '
import { renderCaddyfile, validate, validateApps, validateSite } from "./scripts/render";
const site = validateSite({
  name: "gatebox", domain: "box.example.com", adminUser: "admin", boxMemory: "1g", model: { keyEnv: "MODEL_API_KEY" },
  env: { oauthClientId: "ID", oauthClientSecret: "SECRET", modelKey: "KEY_{DEV}" },
  agent: { sharedRepo: "https://github.com/example/skills.git" },
});
const devs = validate([{ name: "dev", email: "real@example.com" }], site);
const apps = validateApps([{ name: "app", host: "app.example.com", port: 4111, slot: 0, access: "google", users: ["dev"] }], devs, site);
const c = renderCaddyfile(site, devs, apps);
const start = c.indexOf("app.example.com {");
await Bun.write(process.argv[1], c.slice(start, c.indexOf("\n}", start) + 2));' "$tmp/site"
{
  printf '{\n\tauto_https off\n\tadmin off\n}\nimport oauth-gate/oauth.caddy\n(common) {\n}\n'
  sed -e 's#^app.example.com {#http://127.0.0.1:19400 {#' -e 's#oauth2-proxy:4180#127.0.0.1:19401#' -e 's#app:4111#127.0.0.1:19402#' "$tmp/site"
  printf '\nhttp://127.0.0.1:19401 {\n\theader X-Auth-Request-Email "real@example.com"\n\trespond 202\n}\n'
  printf 'http://127.0.0.1:19402 {\n\trespond "[{http.request.header.X-Auth-Request-Email}]"\n}\n'
} > "$tmp/Caddyfile"
caddy run --config "$tmp/Caddyfile" --adapter caddyfile >"$tmp/log" 2>&1 & pid=$!
for _ in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:19402/ && break; sleep 0.1; done
plain=$(curl -s http://127.0.0.1:19400/)
forged=$(curl -s -H 'X-Auth-Request-Email: attacker@example.com' http://127.0.0.1:19400/)
[[ $plain == "[real@example.com]" && $forged == "[real@example.com]" ]] || { echo "app saw: plain=$plain forged=$forged" >&2; exit 1; }

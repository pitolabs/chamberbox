#!/usr/bin/env bash
# chamberbox verification of one site, run from the laptop after a deploy: `scripts/site.sh <site> verify`, or
# `./verify.sh` from a rendered tree (site.json, developers.json, apps.json, versions.env, box/retired-models.json
# and test/stt/ are the site's). Prints evidence; exits non-zero on any FAIL.
# Browser login (the site's provider) is the one MANUAL step, listed at the end.
# CHAMBERBOX_SSH_KEY: the only key ssh offers the host (default: ssh's own choice).
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SITE=$HERE/site.json
DEVELOPERS=$HERE/developers.json
[[ -f $SITE && -f $DEVELOPERS ]] || { echo "verify: site.json and developers.json are required in $HERE" >&2; exit 1; }
NAME=$(jq -r '.name' "$SITE")
DOMAIN=$(jq -r '.domain' "$SITE")
ADMIN=$(jq -r '.adminUser' "$SITE")
[[ -n $NAME && $NAME != null && -n $DOMAIN && $DOMAIN != null && -n $ADMIN && $ADMIN != null ]] \
  || { echo "verify: site.json needs name, domain and adminUser" >&2; exit 1; }
SECRETS=/etc/$NAME/secrets
FRONT_NETWORK=$(jq -r '.front.network // empty' "$SITE")
FRONT=0; [[ -z $FRONT_NETWORK ]] || FRONT=1
BLOCKED=$(jq -r '.blockedNetworks // [] | .[]' "$SITE")
UNREACHABLE=$(jq -r '.unreachable // [] | .[]' "$SITE")
CONFIG_REPO=$(jq -r '.agent.configRepo // empty' "$SITE")
RELAY_TARGET=$(jq -r '.relay.target // empty' "$SITE")
HOME_ALIASES=$(jq -r '.homeAliases // [] | length' "$SITE")
LOGIN=$(jq -r '.login.provider // "google"' "$SITE")
case $LOGIN in
  google) LOGIN_NAME=Google; LOGIN_URL=https://accounts.google.com/ ;;
  entra-id) LOGIN_NAME=Microsoft; LOGIN_URL="https://login.microsoftonline.com/$(jq -r '.login.tenantId' "$SITE")/oauth2/v2.0/authorize?" ;;
  *) echo "verify: unknown login.provider '$LOGIN'" >&2; exit 1 ;;
esac
OPENCODE_VERSION=$(sed -n 's/^OPENCODE_VERSION=//p' "$HERE/versions.env")
OPENCHAMBER_VERSION=$(sed -n 's/^OPENCHAMBER_VERSION=//p' "$HERE/versions.env")

HOST=${CHAMBERBOX_HOST:-$(jq -r '.host // empty' "$SITE")}
[[ -n $HOST ]] || { echo 'no host: set CHAMBERBOX_HOST or "host" in site.json' >&2; exit 1; }
if [[ $HOST =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then IP=$HOST; else IP=$(dig +short A "$HOST" | tail -1); fi
[[ -n $IP ]] || { echo "verify: no server IP for $HOST" >&2; exit 1; }

FAILS=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; FAILS=$((FAILS + 1)); }
SSH_KEY_OPTS=()
[[ -z ${CHAMBERBOX_SSH_KEY:-} ]] || SSH_KEY_OPTS=(-i "$CHAMBERBOX_SSH_KEY" -o IdentitiesOnly=yes)
# ${a[@]+…}: bash 3.2 (macOS) treats an empty array as unset under set -u.
vm() { ssh -o BatchMode=yes ${SSH_KEY_OPTS[@]+"${SSH_KEY_OPTS[@]}"} "$ADMIN@$IP" "$@"; }
dc() { vm "cd /opt/$NAME && sudo docker compose --env-file $SECRETS/compose.env $*"; }
# -G is the connect timeout on macOS nc (-w alone does not bound connect there, so a dropped port hangs);
# GNU/OpenBSD nc on Linux bounds connect with -w.
port_open() {
  if [[ $(uname) == Darwin ]]; then nc -z -G 3 -w 3 "$1" "$2" 2>/dev/null
  else timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; fi
}
# TLS handshake to the server for host $1 verifies. Behind a front the first handshake of a host makes the front
# issue its certificate, so that case retries for up to 30 s.
cert_ok() {
  local out end=$((SECONDS + (FRONT ? 30 : 0)))
  while :; do
    out=$(echo | openssl s_client -connect "$IP:443" -servername "$1" -verify_return_error 2>/dev/null)
    [[ $out == *"Verify return code: 0 (ok)"* ]] && return 0
    ((SECONDS < end)) || return 1
    sleep 3
  done
}
# $1 is a whitespace-separated list; true when it holds the word $2.
has_word() { grep -qxF -- "$2" <<<"$(tr ' ' '\n' <<<"$1")"; }
# jq over one developer: devq <dev> <filter>.
devq() { jq -r --arg d "$1" ".[] | select(.name == \$d) | $2" "$DEVELOPERS"; }

DEVS=$(jq -r '.[].name' "$DEVELOPERS")
D1=$(head -1 <<<"$DEVS")
EMAIL1=$(jq -r '.[0].email' "$DEVELOPERS")
PROXY_DEVS=$(jq -r '.[] | select(.homeProxy == true) | .name' "$DEVELOPERS")
# One line per WhatsApp bridge: <dev> (main number) or <dev>:<account> (each extra number, bridge whatsapp-<dev>-<account>).
WHATSAPP_BRIDGES=$(jq -r '.[] | select(.whatsapp == true) | .name, (.name + ":" + (.whatsappAccounts // [])[])' "$DEVELOPERS")
FASTMAIL_DEVS=$(jq -r '.[] | select(.fastmail == true) | .name' "$DEVELOPERS")
# Hosted apps from other repos: "<name> <host> <access> <stt>" per line; apps.json may be absent.
APPS=""
[[ ! -f $HERE/apps.json ]] || APPS=$(jq -r '.[] | "\(.name) \(.host) \(.access) \(.stt // false)"' "$HERE/apps.json")

echo "== target *.$DOMAIN ($NAME on $IP)"

echo "== DNS + TLS"
for h in $DEVS; do
  dns=$(dig +short "$h.$DOMAIN" A 2>/dev/null | tail -1)
  if [[ $dns == "$IP" ]]; then pass "A $h.$DOMAIN -> $IP"; else fail "A $h.$DOMAIN -> '$dns' (want $IP)"; fi
  if cert_ok "$h.$DOMAIN"; then pass "certificate valid for $h.$DOMAIN"; else fail "certificate not valid for $h.$DOMAIN"; fi
done

echo "== exposure"
for p in 22 80 443; do if port_open "$IP" "$p"; then pass "tcp/$p open"; else fail "tcp/$p closed"; fi; done
CLOSED="3000 4180 2019 2375 2376"
((FRONT)) && CLOSED+=" 8080 8081"
for p in $CLOSED; do
  if port_open "$IP" "$p"; then fail "tcp/$p reachable from outside"; else pass "tcp/$p closed"; fi
done
# One line per service: its name, then each published host port (none for expose-only services). A failed `ps`
# fails the check instead of passing it.
if published=$(dc "ps --all --format '{{.Service}} {{range .Publishers}}{{if .PublishedPort}}{{.URL}}:{{.PublishedPort}} {{end}}{{end}}'" </dev/null); then
  publishers=$(awk 'NF > 1 {print $1}' <<<"$published" | sort -u | tr '\n' ' ')
  if ((FRONT)); then
    if [[ -z $publishers ]]; then pass "no service of this project publishes ports"; else fail "services publishing ports: $publishers"; fi
  else
    if [[ $publishers == "caddy " ]]; then pass "only caddy publishes ports"; else fail "services publishing ports: '${publishers}' (want caddy only)"; fi
  fi
else
  fail "could not list the project's published ports"
fi

echo "== IPv6 (phones on mobile data prefer it)"
# IPv6 goes through docker-proxy on the host, which connects to Caddy from a box-subnet bridge address;
# host-firewall.sh once dropped Caddy's replies there, so every IPv6 visit timed out while IPv4 worked.
V6=$(vm "ip -6 addr show scope global | awk '/inet6/ {sub(/\\/.*/, \"\", \$2); print \$2; exit}'")
for h in $DEVS; do
  aaaa=$(dig +short "$h.$DOMAIN" AAAA 2>/dev/null | tail -1)
  if [[ -n $V6 && $aaaa == "$V6" ]]; then pass "AAAA $h.$DOMAIN -> $V6"; else fail "AAAA $h.$DOMAIN -> '$aaaa' (VM has '$V6')"; fi
  code=$(vm "curl -s -o /dev/null -m 10 -w '%{http_code}' --resolve '$h.$DOMAIN:443:$V6' https://$h.$DOMAIN/")
  if [[ $code == 302 ]]; then pass "$h: HTTPS over IPv6 answers (302 sign-in)"; else fail "$h: HTTPS over IPv6 -> '$code' (host-firewall dropping docker-proxy replies?)"; fi
done
if curl -s -6 -o /dev/null -m 5 https://www.google.com/ 2>/dev/null; then
  code=$(curl -s -6 -o /dev/null -m 10 -w '%{http_code}' "https://$D1.$DOMAIN/")
  if [[ $code == 302 ]]; then pass "HTTPS over IPv6 from this machine (302)"; else fail "HTTPS over IPv6 from this machine -> '$code'"; fi
else
  echo "SKIP  this machine has no IPv6 route; the on-VM IPv6 check above covers the server side"
fi

echo "== host firewall"
rules=$(vm "sudo iptables -S INPUT" | grep -F -- '172.31.128.0/17')
first=$(head -1 <<<"$rules"); second=$(sed -n 2p <<<"$rules")
if [[ $first == *"--ctstate "*ESTABLISHED*"-j ACCEPT" && $first == *RELATED* && $second == *"-j DROP" && $(wc -l <<<"$rules") -eq 2 ]]; then pass "host-firewall: replies ACCEPT, then DROP of new box->host connections"; else fail "host-firewall INPUT rules: $(tr '\n' ';' <<<"$rules")"; fi
# Networks the site keeps boxes off: FORWARDed, so DOCKER-USER (first in FORWARD) drops them.
if [[ -z $BLOCKED ]]; then
  echo "SKIP  host-firewall: no blockedNetworks in this site"
else
  dockeruser=$(vm "sudo iptables -S DOCKER-USER" | grep '^-A')
  forward1=$(vm "sudo iptables -S FORWARD" | grep '^-A' | head -1)
  for cidr in $BLOCKED; do
    if grep -qxF -- "-A DOCKER-USER -s 172.31.128.0/17 -d $cidr -j DROP" <<<"$dockeruser"; then pass "host-firewall: DOCKER-USER drops box->$cidr"; else fail "host-firewall: no DOCKER-USER drop of box->$cidr ($(tr '\n' ';' <<<"$dockeruser"))"; fi
  done
  if [[ $forward1 == "-A FORWARD -j DOCKER-USER" ]]; then pass "host-firewall: DOCKER-USER is the first FORWARD jump"; else fail "host-firewall FORWARD first rule '$forward1'"; fi
fi
if [[ -z $UNREACHABLE ]]; then
  echo "SKIP  no unreachable targets in this site"
else
  for d in $DEVS; do
    if ! dc "exec -T box-$d true" </dev/null >/dev/null 2>&1; then fail "box-$d: cannot run a command in it, so unreachable targets prove nothing"; continue; fi
    for t in $UNREACHABLE; do
      if dc "exec -T box-$d sh -c 'timeout 5 bash -c \"exec 3<>/dev/tcp/${t%:*}/${t##*:}\"'" </dev/null >/dev/null 2>&1; then fail "box-$d reaches $t"; else pass "box-$d: $t not reachable"; fi
    done
  done
fi

echo "== $LOGIN_NAME gate"
for d in $DEVS; do
  hdr=$(curl -sS -o /dev/null -D - "https://$d.$DOMAIN/" | tr -d '\r')
  code=$(awk 'NR==1{print $2}' <<<"$hdr"); loc=$(awk -F': ' 'tolower($1)=="location"{print $2}' <<<"$hdr")
  if [[ $code == 302 && $loc == "/oauth2/start?rd="* ]]; then pass "$d: unauthenticated / -> 302 sign-in on $d.$DOMAIN"; else fail "$d: / -> $code $loc"; fi
  for path in /health /api/version /api/config/providers /api/terminal; do
    code=$(curl -sS -o /dev/null -w '%{http_code}' "https://$d.$DOMAIN$path")
    if [[ $code == 302 ]]; then pass "$d: $path gated (302)"; else fail "$d: $path -> $code without login"; fi
  done
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H 'Cookie: _chamberbox_auth=forged' "https://$d.$DOMAIN/")
  if [[ $code == 302 ]]; then pass "$d: forged cookie rejected"; else fail "$d: forged cookie -> $code"; fi
  start=$(curl -sS -o /dev/null -D - "https://$d.$DOMAIN/oauth2/start?rd=/" | tr -d '\r' | awk -F': ' 'tolower($1)=="location"{print $2}')
  if [[ $start == "$LOGIN_URL"* && $start == *"redirect_uri=https%3A%2F%2F$d.$DOMAIN%2Foauth2%2Fcallback"* ]]; then pass "$d: sign-in goes to $LOGIN_NAME ($LOGIN_URL) with the $d.$DOMAIN callback"; else fail "$d: oauth2/start -> ${start:0:160}"; fi
done

echo "== boxes"
for d in $DEVS; do
  st=$(dc "ps --format '{{.Service}} {{.Health}}' box-$d" | awk '{print $2}')
  if [[ $st == healthy ]]; then pass "box-$d healthy"; else fail "box-$d health '$st'"; fi
  v=$(dc "exec -T box-$d sh -c 'opencode --version; openchamber --version'" 2>&1 | tr '\n' ' ')
  if [[ $v == *"v$OPENCODE_VERSION"*"$OPENCHAMBER_VERSION"* ]]; then pass "box-$d: OpenCode $OPENCODE_VERSION + OpenChamber $OPENCHAMBER_VERSION ($v)"; else fail "box-$d versions: $v (want v$OPENCODE_VERSION, $OPENCHAMBER_VERSION)"; fi
  b=$(dc "exec -T box-$d sh -c 'jq -r .version \"\$(npm root -g)/@openchamber/web/build/opencode-server/assets/manifest.json\"'" </dev/null 2>&1)
  if [[ $b == "$OPENCODE_VERSION" ]]; then pass "box-$d: OpenChamber bundles OpenCode $OPENCODE_VERSION"; else fail "box-$d: OpenChamber bundles OpenCode '${b:0:200}' (want $OPENCODE_VERSION)"; fi
  h=$(dc "exec -T box-$d curl -sf http://127.0.0.1:3000/health")
  if jq -e '.isOpenCodeReady == true and .openCodeRunning == true' <<<"$h" >/dev/null 2>&1; then pass "box-$d: OpenChamber reports OpenCode ready"; else fail "box-$d: health ${h:0:200}"; fi
  # OpenChamber's host guard: the box's own host (OPENCHAMBER_LAN_URL) answers, any other is refused.
  hc=$(dc "exec -T box-$d sh -c 'for h in $d.$DOMAIN other.example.com; do curl -s -o /dev/null -w \"%{http_code} \" -H \"Host: \$h\" http://127.0.0.1:3000/health; done'" </dev/null 2>&1)
  if [[ $hc == "200 403 " ]]; then pass "box-$d: answers on its own host only"; else fail "box-$d: host guard '${hc:0:200}' (want 200 for $d.$DOMAIN, 403 for another host)"; fi
  # stdin closed: `opencode run` otherwise waits for more prompt text on an open pipe and never answers.
  # No -m: this is the box's default model.
  reply=$(dc "exec -T box-$d sh -c 'cd /workspace && timeout 120 opencode run --standalone \"Reply with the single word CHAMBERBOX_MODEL_OK and nothing else.\" </dev/null'" </dev/null 2>&1)
  if grep -q CHAMBERBOX_MODEL_OK <<<"$reply"; then pass "box-$d: model reply from the box's default model"; else fail "box-$d: model call: ${reply: -300}"; fi
  # Project actions earlier images seeded (ids chamberbox-*): the entrypoint removes them from every project file.
  act=$(dc "exec -T box-$d sh -c 'cat /home/box/.config/openchamber/projects/*.json 2>/dev/null | jq -s \"[.[].projectActions[]? | select((.id // \\\"\\\") | tostring | startswith(\\\"chamberbox-\\\"))] | length\"'" </dev/null 2>&1)
  if [[ $act == 0 ]]; then pass "box-$d: no retired project action"; else fail "box-$d: retired project actions left: ${act:0:200}"; fi
  # Models the template no longer seeds (box/retired-models.json): the entrypoint replaces them in existing configs.
  retired=$(dc "exec -T box-$d jq -r --argjson r '$(jq -c 'keys' "$HERE/box/retired-models.json")' '[(.providers // {} | to_entries[] | .key as \$p | .value.models // {} | keys[] | \"\(\$p)/\(.)\"), .model, .small_model] | map(select(. as \$m | \$r | index(\$m))) | join(\" \")' /home/box/.config/opencode/opencode.json" </dev/null 2>&1)
  if [[ -z $retired ]]; then pass "box-$d: no retired model in OpenCode config"; else fail "box-$d: retired model still configured: $retired"; fi
  # Agent instructions and shared skills (written by agent-sync): linked from the read-only /etc/chamberbox/agent by
  # box/link-agent.mjs; the box cannot change them. The skills link is the first skill agent-sync cloned, and OpenCode
  # itself lists it (its first listing after a start can be empty, so ask a few times).
  ai=$(dc "exec -T box-$d sh -c 'k=\$(ls /etc/chamberbox/agent/shared/skills | head -n 1); test \"\$(readlink /home/box/.config/opencode/AGENTS.md)\" = /etc/chamberbox/agent/AGENTS.md && test -n \"\$k\" && test -L /home/box/.config/opencode/skills/\$k && echo linked; for i in 1 2 3 4 5; do curl -sf http://127.0.0.1:3000/api/skill | jq -e --arg k \"\$k\" \"[.data[].id] | index(\\\$k)\" >/dev/null && { echo listed; break; }; sleep 2; done; touch /etc/chamberbox/agent/AGENTS.md 2>/dev/null || echo read-only'" </dev/null 2>&1 | tr '\n' ' ')
  if [[ $ai == "linked listed read-only " ]]; then pass "box-$d: agent instructions and skills linked, read-only, and OpenCode lists a shared skill"; else fail "box-$d: agent instructions: '${ai:0:200}' (want 'linked listed read-only'; agent-sync logs: docker compose logs agent-sync)"; fi
done

echo "== isolation"
for d in $DEVS; do
  out=$(dc "exec -T box-$d sh -s" < "$HERE/test/box-probe.sh" 2>&1)
  r=(); while IFS= read -r line; do r+=("$line"); done <<<"$out"
  echo "box-$d: uid=${r[0]} capeff=${r[1]} ${r[2]} ${r[3]} ${r[4]} model-keys=${r[5]}"
  if [[ ${r[0]} == 1000 ]]; then pass "box-$d non-root (uid 1000)"; else fail "box-$d uid ${r[0]}"; fi
  if [[ ${r[1]} == 0000000000000000 ]]; then pass "box-$d: no capabilities"; else fail "box-$d: CapEff ${r[1]}"; fi
  if [[ ${r[2]} == nosock ]]; then pass "box-$d: no Docker socket"; else fail "box-$d: Docker socket present"; fi
  if [[ ${r[3]} == host=blocked* ]]; then pass "box-$d: host sshd not reachable (${r[3]})"; else fail "box-$d: ${r[3]}"; fi
  if [[ ${r[4]} == oauth2=blocked ]]; then pass "box-$d: oauth2-proxy not reachable"; else fail "box-$d: oauth2-proxy reachable"; fi
  if [[ ${r[5]} == 1 ]]; then pass "box-$d holds exactly its own model key"; else fail "box-$d model keys: ${r[5]}"; fi
  nets=$(vm "sudo docker inspect $NAME-box-$d-1 --format '{{range \$k,\$v := .NetworkSettings.Networks}}{{\$k}} {{end}}'")
  if [[ $nets == "${NAME}_box-$d " ]]; then pass "box-$d: only on its own network"; else fail "box-$d networks: $nets"; fi
  # Box network members: the box, Caddy, the shared speech-to-text, this developer's own opt-in sidecars, and the
  # containers of other compose projects the developer's mcp entries name.
  want_members="$NAME-box-$d-1 $NAME-caddy-1 $NAME-stt-1"
  has_word "$PROXY_DEVS" "$d" && want_members+=" $NAME-ts-proxy-$d-1"
  for w in $WHATSAPP_BRIDGES; do [[ ${w%%:*} == "$d" ]] && want_members+=" $NAME-whatsapp-$(tr : - <<<"$w")-1"; done
  has_word "$FASTMAIL_DEVS" "$d" && want_members+=" $NAME-fastmail-$d-1"
  for c in $(devq "$d" '(.mcp // [])[] | .container // empty'); do want_members+=" $c"; done
  want_members=$(tr ' ' '\n' <<<"$want_members" | sort | tr '\n' ' ')
  members=$(vm "sudo docker network inspect ${NAME}_box-$d --format '{{range .Containers}}{{.Name}} {{end}}'" | tr ' ' '\n' | grep . | sort | tr '\n' ' ')
  if [[ $members == "$want_members" ]]; then pass "box-$d network: ${members% }"; else fail "box-$d network members: $members (want $want_members)"; fi
  # One entry per mount: home (once more per home alias), workspace, agent-files, each mounts[] volume, each WhatsApp media.
  mounts=$(vm "sudo docker inspect $NAME-box-$d-1 --format '{{range .Mounts}}{{.Name}} {{end}}'")
  want=$((3 + HOME_ALIASES)); extra_ok=1
  for vol in $(devq "$d" '(.mounts // [])[] | .volume'); do
    want=$((want + 1)); has_word "$mounts" "$vol" || extra_ok=0
  done
  for w in $WHATSAPP_BRIDGES; do
    [[ ${w%%:*} == "$d" ]] || continue
    want=$((want + 1)); has_word "$mounts" "${NAME}_whatsapp-$(tr : - <<<"$w")-media" || extra_ok=0
  done
  if has_word "$mounts" "${NAME}_box-$d-home" && has_word "$mounts" "${NAME}_box-$d-workspace" && has_word "$mounts" "${NAME}_agent-files" && [[ $extra_ok == 1 && $(wc -w <<<"$mounts") -eq $want ]]; then pass "box-$d: only its own volumes and the read-only agent files ($want mounts)"; else fail "box-$d mounts: $mounts (want $want entries)"; fi
done

echo "== agent-sync"
if [[ -n $CONFIG_REPO ]]; then
  # Its deploy key on the config repository: titled "<name> agent-sync" and read-only (other keys may exist).
  slug=${CONFIG_REPO#git@github.com:}; slug=${slug%.git}
  keys=$(gh api "repos/$slug/keys" --jq "[.[] | select(.title == \"$NAME agent-sync\") | .read_only] | join(\" \")" 2>&1)
  if [[ $keys == true ]]; then pass "$slug: deploy key '$NAME agent-sync' present, read-only"; else fail "$slug deploy key '$NAME agent-sync': '$keys'"; fi
  for d in $DEVS; do
    if dc "exec -T box-$d grep -q '^## Environment: ' /home/box/.config/opencode/AGENTS.md" </dev/null >/dev/null 2>&1; then pass "box-$d: AGENTS.md has an '## Environment: ' section"; else fail "box-$d: AGENTS.md has no '## Environment: ' line (agent-sync logs: docker compose logs agent-sync)"; fi
  done
else
  echo "SKIP  no agent.configRepo in this site: deploy key and environment section not checked"
fi
as=$(vm "sudo docker inspect $NAME-agent-sync-1 --format '{{range \$k,\$v := .NetworkSettings.Networks}}{{\$k}} {{end}}'")
if [[ $as == "${NAME}_agent-sync " ]]; then pass "agent-sync: only on its own network"; else fail "agent-sync networks: $as"; fi

echo "== mounts (volumes of other projects, site.json mounts)"
for d in $DEVS; do
  for path in $(devq "$d" '(.mounts // [])[] | .path'); do
    n=$(dc "exec -T box-$d sh -c 'touch $path/.chamberbox-write-test && rm $path/.chamberbox-write-test && echo writable'" </dev/null 2>&1 | tr '\n' ' ')
    if [[ $n == *writable* ]]; then pass "box-$d: $path writable"; else fail "box-$d: $path: $n"; fi
  done
done

echo "== mcp (servers of other projects, developers.json mcp)"
for d in $DEVS; do
  for m in $(devq "$d" '(.mcp // [])[] | "\(.name),\(.url)"'); do
    mname=${m%%,*}; url=${m#*,}; upper=$(tr '[:lower:]-' '[:upper:]_' <<<"$mname")
    code=$(dc "exec -T box-$d curl -s -o /dev/null -w %{http_code} -m 10 -X POST $url" </dev/null 2>&1)
    if [[ $code == 401 ]]; then pass "box-$d: $mname refuses a missing token (401)"; else fail "box-$d -> $mname ($url): $code"; fi
    cfgv=$(dc "exec -T box-$d jq -c '.mcp.servers[\"$mname\"].headers.Authorization' /home/box/.config/opencode/opencode.json" </dev/null 2>&1)
    if [[ $cfgv == "\"Bearer {env:${upper}_MCP_TOKEN}\"" ]]; then pass "box-$d: OpenCode has the $mname server (token by reference)"; else fail "box-$d OpenCode $mname config: $cfgv"; fi
  done
done

echo "== home proxy (home-proxy over the tailnet relay)"
for d in $PROXY_DEVS; do
  st=$(dc "ps --format '{{.Service}} {{.State}} {{.Health}}' ts-proxy-$d proxy-relay-$d" </dev/null)
  if grep -q "^ts-proxy-$d running healthy" <<<"$st" && grep -q "^proxy-relay-$d running" <<<"$st"; then pass "ts-proxy-$d healthy, proxy-relay-$d running"; else fail "home-proxy sidecars: $st"; fi
  env=$(dc "exec -T box-$d sh -c 'echo env=\$HOME_PROXY'" </dev/null 2>&1)
  if grep -qx 'env=http://home-proxy:8888' <<<"$env"; then pass "box-$d: HOME_PROXY set"; else fail "box-$d: HOME_PROXY: $env"; fi
  if [[ -z $RELAY_TARGET ]]; then
    fail "box-$d has homeProxy but site.json has no relay.target"
  elif dc "exec -T box-$d sh -c 'timeout 5 bash -c \"exec 3<>/dev/tcp/${RELAY_TARGET%:*}/${RELAY_TARGET##*:}\"'" </dev/null >/dev/null 2>&1; then
    fail "box-$d reaches the relay target $RELAY_TARGET directly"
  else
    pass "box-$d: no direct route to $RELAY_TARGET (only the relay)"
  fi
done

echo "== whatsapp (GOWA linked device behind the gate, one bridge per number)"
for w in $WHATSAPP_BRIDGES; do
  d=${w%%:*}
  if [[ $w == *:* ]]; then
    a=${w#*:}; id=$d-$a; alias=whatsapp-$a; var=WHATSAPP_$(tr '[:lower:]' '[:upper:]' <<<"$a"); media=/workspace/whatsapp/$a/media
  else
    id=$d; alias=whatsapp; var=WHATSAPP; media=/workspace/whatsapp/media
  fi
  # The other numbers' gates in the same box, to check this number's token opens only its own gate.
  siblings=$(for o in $WHATSAPP_BRIDGES; do [[ ${o%%:*} == "$d" && $o != "$w" ]] && { [[ $o == *:* ]] && echo "whatsapp-${o#*:}" || echo whatsapp; }; done | tr '\n' ' ')
  st=$(dc "ps --format '{{.Service}} {{.State}} {{.Health}}' whatsapp-$id" </dev/null)
  if grep -q "^whatsapp-$id running healthy" <<<"$st"; then pass "whatsapp-$id healthy"; else fail "whatsapp-$id: $st"; fi
  # From the box: the gate refuses no/wrong token, refuses a delete, answers status with the box's token; GOWA's own
  # port and REST API are unreachable. The box holds the gate tokens only, never GOWA's credential or session.
  probe=$(dc "exec -T -e V=$var -e H=$alias -e SIB='$siblings' box-$d sh -s" </dev/null <<'PROBE' 2>&1
u=$(printenv "${V}_MCP_URL"); t=$(printenv "${V}_MCP_TOKEN")
c() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$@"; }
call() { printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"%s","arguments":%s}}' "$1" "$2"; }
echo "url=$u"
echo "notoken=$(c -X POST -H 'Content-Type: application/json' -d "$(call whatsapp_app '{"action":"status"}')" "$u")"
echo "badtoken=$(c -X POST -H 'Authorization: Bearer wrong' -H 'Content-Type: application/json' -d "$(call whatsapp_app '{"action":"status"}')" "$u")"
echo "status=$(curl -s -m 30 -X POST -H "Authorization: Bearer $t" -H 'Content-Type: application/json' -d "$(call whatsapp_app '{"action":"status"}')" "$u" | jq -c '.result.structuredContent // .')"
echo "delete=$(curl -s -m 30 -X POST -H "Authorization: Bearer $t" -H 'Content-Type: application/json' -d "$(call whatsapp_message '{"action":"delete","phone":"1","message_id":"x"}')" "$u" | jq -c '.result.isError // false')"
echo "media=$(curl -s -m 30 -X POST -H "Authorization: Bearer $t" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' "$u" | jq -r '.result.tools[] | select(.name == "whatsapp_message") | .description' | grep -oE '/workspace/whatsapp/[a-z0-9/]*media' | head -1)"
echo "rest=$(c -X POST -H "Authorization: Bearer $t" -H 'Content-Type: application/json' -d '{}' "http://$H:8080/devices")"
echo "gowa=$(c "http://$H:3000/health")"
echo "basic=$(env | grep -c APP_BASIC_AUTH)"
s=""; for o in $SIB; do s="$s$(c -X POST -H "Authorization: Bearer $t" -H 'Content-Type: application/json' -d "$(call whatsapp_app '{"action":"status"}')" "http://$o:8080/mcp") "; done
echo "siblings=$s"
PROBE
)
  echo "$probe" | grep -v '^status=' | tr '\n' ' '; echo
  if grep -qx "url=http://$alias:8080/mcp" <<<"$probe"; then pass "box-$d: ${var}_MCP_URL set"; else fail "box-$d: $(head -1 <<<"$probe")"; fi
  if grep -qx 'notoken=401' <<<"$probe" && grep -qx 'badtoken=401' <<<"$probe"; then pass "gate refuses a missing or wrong token"; else fail "gate token check: $(grep token= <<<"$probe" | tr '\n' ' ')"; fi
  if grep -qE '^status=\{"device_id":"'"$id"'",' <<<"$probe"; then pass "box-$d: $alias status through the gate ($(grep -oE 'is_logged_in":(true|false)' <<<"$probe"))"; else fail "status via gate: $(grep '^status=' <<<"$probe" | cut -c1-200)"; fi
  if grep -qx 'delete=true' <<<"$probe"; then pass "gate refuses whatsapp_message delete"; else fail "gate let delete through: $(grep '^delete=' <<<"$probe")"; fi
  if grep -qx "media=$media" <<<"$probe"; then pass "tool description points at $media"; else fail "media hint: $(grep '^media=' <<<"$probe")"; fi
  if grep -qx 'rest=404' <<<"$probe" && grep -qx 'gowa=000' <<<"$probe"; then pass "GOWA's REST API and port 3000 unreachable from the box"; else fail "GOWA reachable: $(grep -E '^(rest|gowa)=' <<<"$probe" | tr '\n' ' ')"; fi
  if grep -qx 'basic=0' <<<"$probe"; then pass "box-$d holds no GOWA credential"; else fail "GOWA credential in box-$d env"; fi
  if [[ -n ${siblings// /} ]]; then
    if grep -qxE 'siblings=(401 )+' <<<"$probe"; then pass "$alias's token refused by the box's other WhatsApp gates ($siblings)"; else fail "$alias token on other gates: $(grep '^siblings=' <<<"$probe")"; fi
  fi
  mounts=$(vm "sudo docker ps -q --filter volume=${NAME}_whatsapp-$id-session | xargs -r sudo docker inspect --format '{{.Name}}'")
  if [[ $mounts == "/$NAME-whatsapp-$id-1" ]]; then pass "session volume mounted by whatsapp-$id only"; else fail "session volume mounted by: $(tr '\n' ' ' <<<"$mounts")"; fi
  ro=$(vm "sudo docker inspect $NAME-whatsapp-$id-1 --format '{{.HostConfig.ReadonlyRootfs}} {{.Config.User}} {{.HostConfig.CapDrop}}'")
  if [[ $ro == "true 1000:1000 [ALL]" ]]; then pass "whatsapp-$id: read-only root, uid 1000, no capabilities"; else fail "whatsapp-$id hardening: $ro"; fi
  # Every box resolves "whatsapp" to its own gate, so probe the other gate by its name and by its IPs.
  ips=$(vm "sudo docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' $NAME-whatsapp-$id-1")
  for o in $DEVS; do
    [[ $o == "$d" ]] && continue
    if dc "exec -T box-$o sh -c 'for h in whatsapp-$id $ips; do timeout 5 bash -c \"exec 3<>/dev/tcp/\$h/8080\" && exit 0; done; exit 1'" </dev/null >/dev/null 2>&1; then fail "box-$o reaches $d's WhatsApp ($alias)"; else pass "box-$o cannot reach $d's WhatsApp ($alias)"; fi
  done
done
# The WhatsApp extension (box/extensions/whatsapp): installed and approved in each box with a number, its service
# answering for every number without a token, the numbers file 0600 outside the volumes, sends behind a permission
# rule; absent in a box without a number.
for d in $DEVS; do
  n=0; for w in $WHATSAPP_BRIDGES; do [[ ${w%%:*} == "$d" ]] && n=$((n + 1)); done
  ext=$(dc "exec -T box-$d sh -s" </dev/null <<'PROBE' 2>&1
echo "installed=$(curl -sf http://127.0.0.1:3000/api/guests | jq -c '[.guests[] | select(.id == "chamberbox-whatsapp") | .enabled != false and ((.capabilities.requested | sort) == (.capabilities.granted | sort))]')"
echo "numbers=$(curl -sf -X POST -H 'Content-Type: application/json' -d '{"method":"GET","path":"/numbers"}' http://127.0.0.1:3000/api/guests/chamberbox-whatsapp/service/request | jq -r 'if .status == 200 then (.body | fromjson | .numbers | if any(.[]; has("token") or has("url")) then "with tokens" else length end) else "status \(.status)" end')"
echo "file=$(stat -c '%a %U' /run/chamberbox/whatsapp.json 2>/dev/null || echo none)"
echo "send=$(jq '[.permissions[]? | select((.action // "") | test("^whatsapp.*_whatsapp_send$"))] | length' /home/box/.config/opencode/opencode.json)"
PROBE
)
  if ((n > 0)); then
    if grep -qx 'installed=\[true\]' <<<"$ext"; then pass "box-$d: WhatsApp extension installed and approved"; else fail "box-$d: WhatsApp extension: $(grep '^installed=' <<<"$ext")"; fi
    if grep -qx "numbers=$n" <<<"$ext"; then pass "box-$d: its service answers for $n number(s), without tokens"; else fail "box-$d: WhatsApp extension service: $(grep '^numbers=' <<<"$ext") (want $n)"; fi
    if grep -qx 'file=600 box' <<<"$ext"; then pass "box-$d: numbers file is 0600, outside the volumes"; else fail "box-$d: WhatsApp numbers file: $(grep '^file=' <<<"$ext")"; fi
    if grep -qxE 'send=[1-9][0-9]*' <<<"$ext"; then pass "box-$d: a permission rule covers WhatsApp sends"; else fail "box-$d: no permission rule for WhatsApp sends ($(grep '^send=' <<<"$ext"))"; fi
  else
    if grep -qx 'installed=\[\]' <<<"$ext" && grep -qx 'file=none' <<<"$ext"; then pass "box-$d: no WhatsApp extension"; else fail "box-$d: WhatsApp extension without a number: $(tr '\n' ' ' <<<"$ext")"; fi
  fi
done

echo "== fastmail (read, drafts and archive through the gate)"
for d in $FASTMAIL_DEVS; do
  st=$(dc "ps --format '{{.Service}} {{.State}} {{.Health}}' fastmail-$d" </dev/null)
  if grep -q "^fastmail-$d running healthy" <<<"$st"; then pass "fastmail-$d healthy"; else fail "fastmail-$d: $st"; fi
  # From the box: token checks, Fastmail answers through the gate (folder count only), only read, draft and archive
  # tools are listed, delete/move/send are refused, and the box holds the gate token but not the Fastmail token.
  probe=$(dc "exec -T box-$d sh -s" </dev/null <<'PROBE' 2>&1
u=$FASTMAIL_MCP_URL
c() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$@"; }
call() { printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"%s","arguments":%s}}' "$1" "$2"; }
# Fastmail's MCP needs a session: initialize first, then send its Mcp-Session-Id on every call (as OpenCode does).
p() { curl -s -m 60 -X POST -H "Authorization: Bearer $FASTMAIL_MCP_TOKEN" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' ${sid:+-H "Mcp-Session-Id: $sid"} -d "$1" "$u"; }
sid=$(curl -s -m 60 -o /dev/null -D - -X POST -H "Authorization: Bearer $FASTMAIL_MCP_TOKEN" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"chamberbox-verify","version":"0"}}}' "$u" \
  | awk -F': ' 'tolower($1)=="mcp-session-id" {print $2}' | tr -d '\r')
echo "session=${sid:+yes}"
echo "url=$u"
echo "notoken=$(c -X POST -H 'Content-Type: application/json' -d "$(call list_folders '{}')" "$u")"
echo "folders=$(p "$(call list_folders '{}')" | jq -r '.result.content[0].text | fromjson | (if type == "array" then . else (.folders // .results // []) end) | length')"
echo "tools=$(p '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | jq -r '[.result.tools[].name] | sort | join(",")')"
echo "delete=$(p "$(call delete_email '{"ids":["x"]}')" | jq -c '.result.isError // false')"
echo "send=$(p "$(call send_email '{}')" | jq -c '.result.isError // false')"
echo "move=$(p "$(call update_email '{"ids":["x"],"folder":"Trash"}')" | jq -c '.result.isError // false')"
echo "fmtoken=$(env | grep -c '^FASTMAIL_API_TOKEN=')"
echo "config=$(jq -c '.mcp.servers.fastmail.headers.Authorization' /home/box/.config/opencode/opencode.json)"
PROBE
)
  echo "$probe" | grep -v '^tools=' | tr '\n' ' '; echo
  if grep -qx 'url=http://fastmail:8080/mcp' <<<"$probe"; then pass "box-$d: FASTMAIL_MCP_URL set"; else fail "box-$d: $(head -1 <<<"$probe")"; fi
  if grep -qx 'notoken=401' <<<"$probe"; then pass "fastmail gate refuses a missing token"; else fail "fastmail gate: $(grep notoken= <<<"$probe")"; fi
  if grep -qE '^folders=[1-9][0-9]*$' <<<"$probe"; then pass "box-$d: Fastmail answers through the gate ($(grep -o 'folders=[0-9]*' <<<"$probe"))"; else fail "Fastmail via gate: $(grep '^folders=' <<<"$probe")"; fi
  tools=$(sed -n 's/^tools=//p' <<<"$probe")
  if [[ $tools == *draft_email* && $tools == *search_email* && $tools == *archive_email* && ! $tools =~ (delete|send|update)_ ]]; then pass "only read, draft and archive tools listed ($(tr ',' '\n' <<<"$tools" | grep -c .))"; else fail "fastmail tools listed: $tools"; fi
  if grep -qx 'delete=true' <<<"$probe" && grep -qx 'send=true' <<<"$probe" && grep -qx 'move=true' <<<"$probe"; then pass "fastmail gate refuses delete_email, update_email and send_email"; else fail "fastmail gate let through: $(grep -E '^(delete|send|move)=' <<<"$probe" | tr '\n' ' ')"; fi
  if grep -qx 'fmtoken=0' <<<"$probe"; then pass "box-$d holds no Fastmail API token"; else fail "Fastmail API token in box-$d env"; fi
  if grep -qx 'config="Bearer {env:FASTMAIL_MCP_TOKEN}"' <<<"$probe"; then pass "box-$d: OpenCode has the fastmail server (token by reference)"; else fail "box-$d OpenCode fastmail config: $(grep '^config=' <<<"$probe")"; fi
  ro=$(vm "sudo docker inspect $NAME-fastmail-$d-1 --format '{{.HostConfig.ReadonlyRootfs}} {{.Config.User}} {{.HostConfig.CapDrop}}'")
  if [[ $ro == "true 65534:65534 [ALL]" ]]; then pass "fastmail-$d: read-only root, nobody, no capabilities"; else fail "fastmail-$d hardening: $ro"; fi
  # Every box with Fastmail resolves "fastmail" to its own gate, so probe the other gate by its name and by its IPs.
  ips=$(vm "sudo docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' $NAME-fastmail-$d-1")
  for o in $DEVS; do
    [[ $o == "$d" ]] && continue
    if dc "exec -T box-$o sh -c 'for h in fastmail-$d $ips; do timeout 5 bash -c \"exec 3<>/dev/tcp/\$h/8080\" && exit 0; done; exit 1'" </dev/null >/dev/null 2>&1; then fail "box-$o reaches $d's Fastmail gate"; else pass "box-$o cannot reach $d's Fastmail gate"; fi
  done
done

echo "== speech-to-text (shared stt, Parakeet Ultra int8)"
st=$(dc "ps --format '{{.Service}} {{.State}} {{.Health}}' stt" </dev/null)
if grep -q "^stt running healthy" <<<"$st"; then pass "stt healthy"; else fail "stt: $st"; fi
ro=$(vm "sudo docker inspect $NAME-stt-1 --format '{{.HostConfig.ReadonlyRootfs}} {{.Config.User}} {{.HostConfig.CapDrop}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}'")
if [[ $ro == "true 65534:65534 [ALL] 2000000000 2147483648" ]]; then pass "stt: read-only root, nobody, no capabilities, 2 CPUs, 2 GiB"; else fail "stt hardening: $ro"; fi
SAMPLES=""
for s in pt-br en; do [[ ! -f $HERE/test/stt/$s.ogg ]] || SAMPLES+=" $s"; done
[[ -n $SAMPLES ]] || echo "SKIP  no voice samples in this site (test/stt/)"
for d in $DEVS; do
  # From the box: the token checks, the single route, OpenChamber's settings + stored key, and (when the site has
  # voice samples in test/stt/, piped in) a real transcription of a Brazilian Portuguese and an English voice note
  # with chamberbox-transcribe.
  probe=$(dc "exec -T box-$d sh -s" </dev/null <<'PROBE' 2>&1
u=$CHAMBERBOX_STT_URL
c() { curl -s -o /dev/null -m 30 -w '%{http_code}' "$@"; }
echo "url=$u"
echo "notoken=$(c -F file=@/etc/hostname "$u/audio/transcriptions")"
echo "badtoken=$(c -H 'Authorization: Bearer wrong' -F file=@/etc/hostname "$u/audio/transcriptions")"
echo "models=$(printf 'Authorization: Bearer %s\n' "$CHAMBERBOX_STT_TOKEN" | c -H @- -X POST "$u/models/x")"
echo "settings=$(jq -c '[.sttProvider, .sttServerUrl]' ~/.config/openchamber/settings.json)"
echo "key=$([ "$(jq -r '.stt // empty' ~/.config/openchamber/voice-keys.json)" = "$CHAMBERBOX_STT_TOKEN" ] && echo stored || echo missing)"
echo "keyperm=$(stat -c %a ~/.config/openchamber/voice-keys.json)"
echo "remote=$OPENCHAMBER_ALLOW_REMOTE_OPENAI_COMPAT_URLS"
PROBE
)
  echo "$probe" | tr '\n' ' '; echo
  if grep -qx 'url=http://stt:8000/v1' <<<"$probe" && grep -qx 'remote=true' <<<"$probe"; then pass "box-$d: CHAMBERBOX_STT_URL set, OpenChamber allows the stt server"; else fail "box-$d stt env: $(grep -E '^(url|remote)=' <<<"$probe" | tr '\n' ' ')"; fi
  if grep -qx 'notoken=401' <<<"$probe" && grep -qx 'badtoken=401' <<<"$probe" && grep -qx 'models=404' <<<"$probe"; then pass "stt refuses a missing or wrong token; model routes absent"; else fail "stt auth/routes: $(grep -E '^(notoken|badtoken|models)=' <<<"$probe" | tr '\n' ' ')"; fi
  if grep -qx 'key=stored' <<<"$probe" && grep -qx 'keyperm=600' <<<"$probe"; then pass "box-$d: OpenChamber holds this box's stt key (0600)"; else fail "box-$d OpenChamber stt key: $(grep -E '^key' <<<"$probe" | tr '\n' ' ')"; fi
  if grep -qx 'settings=\["openai-compatible","http://stt:8000/v1"\]' <<<"$probe"; then pass "box-$d: OpenChamber dictation uses the shared stt"; else echo "INFO  box-$d dictation is the developer's own choice: $(grep '^settings=' <<<"$probe")"; fi
  for s in $SAMPLES; do
    t0=$(date +%s)
    txt=$(dc "exec -T box-$d sh -c 'f=\$(mktemp --suffix=.ogg); cat > \$f; chamberbox-transcribe \$f; rm -f \$f'" < "$HERE/test/stt/$s.ogg" 2>&1)
    echo "box-$d $s ($(($(date +%s) - t0))s): $txt"
    case $s in
      pt-br) want='revise.*amanhã de manhã.*resumo' ;;
      en) want='review.*pull request tomorrow morning.*summary' ;;
    esac
    if grep -qiE "$want" <<<"$txt"; then pass "box-$d: $s voice note transcribed"; else fail "box-$d: $s transcription: ${txt:0:200}"; fi
  done
done

echo "== hosted apps (apps.json: other repos' compose projects behind this site's Caddy)"
[[ -n $APPS ]] || echo "INFO  no hosted apps"
while read -r name host access stt <&3; do
  [[ -n $name ]] || continue
  dns=$(dig +short "$host" A 2>/dev/null | tail -1)
  if [[ $dns == "$IP" ]]; then pass "A $host -> $IP"; else fail "A $host -> '$dns' (want $IP; the app repo owns this record)"; fi
  # From this site only Caddy may sit on it, plus stt when the app has "stt": true; every other member is the app's own
  # (compose project not "$NAME").
  members=$(vm "sudo docker network inspect $NAME-app-$name --format '{{range .Containers}}{{.Name}} {{end}}'" 2>&1)
  allowed="^$NAME-caddy-1\$"; [[ $stt == true ]] && allowed="^$NAME-(caddy|stt)-1\$"
  ours=$(tr ' ' '\n' <<<"$members" | grep "^$NAME-" | grep -vE "$allowed" || true)
  theirs=$(tr ' ' '\n' <<<"$members" | grep . | grep -v "^$NAME-" || true)
  if [[ $members == *"$NAME-caddy-1"* && -z $ours ]]; then pass "$NAME-app-$name: members of this site are only the expected ones ($members)"; else fail "$NAME-app-$name members: $members"; fi
  if [[ $stt == true ]]; then
    if [[ $members == *"$NAME-stt-1"* ]]; then pass "$NAME-app-$name: shared speech-to-text joined"; else fail "$NAME-app-$name: stt missing ($members)"; fi
    # The app's own token, from inside stt (Python, token on stdin): a known token with an empty upload gets 400
    # ("the 'file' field is required"), an unknown one 401.
    code=$(vm "sudo sed -n 's/^TOKEN=//p' $SECRETS/stt-app-$name.secrets | sudo docker exec -i $NAME-stt-1 python3 -c '
import sys, urllib.request, urllib.error
t = sys.stdin.read().strip()
r = urllib.request.Request(\"http://127.0.0.1:8000/v1/audio/transcriptions\", b\"--x--\\r\\n\", {\"Authorization\": \"Bearer \" + t, \"Content-Type\": \"multipart/form-data; boundary=x\"})
try: print(urllib.request.urlopen(r, timeout=10).status)
except urllib.error.HTTPError as e: print(e.code)
'" </dev/null)
    if [[ $code == 400 ]]; then pass "$name's stt token is accepted by stt (400 on an empty upload)"; else fail "$name stt token: HTTP $code"; fi
  fi
  if [[ -n $theirs ]]; then
    if cert_ok "$host"; then pass "certificate valid for $host"; else fail "certificate not valid for $host"; fi
    if [[ $access == google ]]; then
      hdr=$(curl -sS -o /dev/null -D - "https://$host/" | tr -d '\r')
      code=$(awk 'NR==1{print $2}' <<<"$hdr"); loc=$(awk -F': ' 'tolower($1)=="location"{print $2}' <<<"$hdr")
      if [[ $code == 302 && $loc == "/oauth2/start?rd="* ]]; then pass "$host: unauthenticated -> 302 sign-in"; else fail "$host: / -> $code $loc"; fi
      code=$(curl -sS -o /dev/null -w '%{http_code}' -H "X-Auth-Request-Email: $EMAIL1" "https://$host/")
      if [[ $code == 302 ]]; then pass "$host: a client-sent X-Auth-Request-Email does not get in"; else fail "$host: forged login header -> $code"; fi
    fi
  else
    echo "INFO  $name: no app container on $NAME-app-$name yet (TLS and gate checks need it running)"
  fi
done 3<<<"$APPS"

echo "== secrets on disk"
perm=$(vm "sudo find $SECRETS -printf '%m %u %y %p\n'")
if awk '$3=="d" && $1!="700"{exit 1} $3=="f" && $1!="600"{exit 1} $2!="root"{exit 1}' <<<"$perm"; then pass "secrets root 0700/0600"; else fail "secret permissions"; fi

echo
echo "MANUAL: open https://$D1.$DOMAIN in a browser, sign in with $LOGIN_NAME, and confirm OpenChamber loads."
echo "== result: $FAILS failure(s)"
exit $((FAILS > 0))

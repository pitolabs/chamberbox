#!/usr/bin/env bash
# chamberbox deploy, run from the operator's laptop against one Docker host over ssh:
#   ./deploy.sh app   render, push the tree, render secrets, build the images, compose up --wait
# A site normally runs it through `scripts/site.sh <site dir> app`, which copies the site's files over this tree.
# The host already runs Docker; making or resizing it is the site's own business.
#
# Inputs:
#   site.json, developers.json, apps.json   the site (scripts/render.ts validates them)
#   The secrets come from exactly one source per run; setting both is an error. Key names come from site.json "env"; the
#   restic keys are RESTIC_AWS_ACCESS_KEY_ID, RESTIC_AWS_SECRET_ACCESS_KEY, RESTIC_PASSWORD, RESTIC_S3_BUCKET,
#   RESTIC_S3_REGION. Neither source is ever sourced or printed.
#   CHAMBERBOX_ENV_FILE                      an env file (default ./.env), read by a strict parser
#   CHAMBERBOX_SECRETS_SSM_PATH              SSM Parameter Store path prefix, e.g. /acme/env/ : one parameter per key
#                                            (/acme/env/MODEL_KEY_ALEX), read with the AWS CLI's
#                                            get-parameters-by-path --recursive --with-decryption
#   CHAMBERBOX_SECRETS_SSM_PROFILE           optional: AWS profile for that read (default: the AWS CLI's own)
#   CHAMBERBOX_SECRETS_SSM_REGION            optional: AWS region for that read (default: the AWS CLI's own)
#   CHAMBERBOX_HOST                          the Docker host (DNS name or IPv4); else site.json "host"
#   CHAMBERBOX_SSH_KEY                       the only key ssh offers the host (default: ssh's own choice)
# "whatsapp": true needs nothing here: render-secrets.sh generates each bridge's credential and gate token on the host.
# "mcp" token files and "mounts" volumes belong to other projects on the host: deploy those first.
# With agent.configRepo, render-secrets.sh makes agent-sync's deploy key on the host and this script registers its
# public half as a read-only deploy key on that repository with `gh` (logged in as an admin of it).
set -euo pipefail
umask 077

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SSM_PATH=${CHAMBERBOX_SECRETS_SSM_PATH:-}
SSM_PROFILE=${CHAMBERBOX_SECRETS_SSM_PROFILE:-}
SSM_REGION=${CHAMBERBOX_SECRETS_SSM_REGION:-}
SITE=$HERE/site.json
DEVS=$HERE/developers.json
APPS=$HERE/apps.json

log() { printf '[chamberbox] %s\n' "$*" >&2; }
die() { printf '[chamberbox] ERROR: %s\n' "$*" >&2; exit 1; }
tools() { local t; for t in "$@"; do command -v "$t" >/dev/null || die "missing tool: $t"; done; }

# One source per run. SECRETS_FROM names it in messages.
if [[ -n $SSM_PATH ]]; then
  [[ -z ${CHAMBERBOX_ENV_FILE:-} ]] || die "CHAMBERBOX_ENV_FILE and CHAMBERBOX_SECRETS_SSM_PATH are both set: use one source"
  [[ $SSM_PATH == */ ]] || SSM_PATH+=/
  SECRETS_FROM="SSM $SSM_PATH"
else
  ENV_FILE=${CHAMBERBOX_ENV_FILE:-./.env}
  SECRETS_FROM=$ENV_FILE
fi

envv() { local n="ENV_$1"; printf '%s' "${!n:-}"; }
# Every parameter under $SSM_PATH becomes ENV_<KEY>. The values reach bun through a pipe (printf is a builtin), never a
# command line or a file.
load_env_ssm() {
  local json key val aws_opts=()
  [[ -z $SSM_PROFILE ]] || aws_opts+=(--profile "$SSM_PROFILE")
  [[ -z $SSM_REGION ]] || aws_opts+=(--region "$SSM_REGION")
  json=$(aws ssm get-parameters-by-path ${aws_opts[@]+"${aws_opts[@]}"} \
    --path "$SSM_PATH" --recursive --with-decryption --output json) \
    || die "cannot read the secrets in SSM $SSM_PATH (is the AWS session logged in for ${SSM_PROFILE:-the default profile}?)"
  # shellcheck disable=SC2016  # the single-quoted text is JavaScript; its ${…} is not shell
  while IFS= read -r -d '' key && IFS= read -r -d '' val; do
    [[ $key =~ ^[A-Z0-9_]+$ ]] || die "unexpected parameter name under $SSM_PATH (A-Z, 0-9, _ only)"
    printf -v "ENV_$key" '%s' "$val"
  done < <(printf '%s' "$json" | SSM_PATH=$SSM_PATH bun -e '
    const prefix = process.env.SSM_PATH;
    for (const p of JSON.parse(await Bun.stdin.text()).Parameters) process.stdout.write(`${p.Name.slice(prefix.length)}\0${p.Value}\0`);')
}
load_env_file() {
  [[ -f $ENV_FILE ]] || die "$ENV_FILE not found (set CHAMBERBOX_ENV_FILE, or CHAMBERBOX_SECRETS_SSM_PATH to read SSM)"
  local line key val re='^[[:space:]]*(export[[:space:]]+)?([A-Z0-9_]+)=(.*)$'
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ ^[[:space:]]*(#|$) ]] && continue
    [[ $line =~ $re ]] || die "unparseable line in $ENV_FILE (values are not shown)"
    key=${BASH_REMATCH[2]}
    val=${BASH_REMATCH[3]}
    val=${val%$'\r'}
    if [[ $val =~ ^\"(.*)\"$ || $val =~ ^\'(.*)\'$ ]]; then val=${BASH_REMATCH[1]}; fi
    printf -v "ENV_$key" '%s' "$val"
  done < "$ENV_FILE"
}
load_env() { if [[ -n $SSM_PATH ]]; then load_env_ssm; else load_env_file; fi; }

site() { jq -r "$1 // empty" "$SITE"; }
# Developer and app lists (bash 3.2 on macOS: no mapfile).
dev_names() { jq -r '.[].name' "$DEVS"; }
devs_with() { jq -r --arg k "$1" '.[] | select(.[$k] == true) | .name' "$DEVS"; }
# One line per WhatsApp bridge: <dev> (main number) or <dev>:<account> (each extra number).
whatsapp_bridges() { jq -r '.[] | select(.whatsapp == true) | .name, (.name + ":" + (.whatsappAccounts // [])[])' "$DEVS"; }
# One line per MCP server: <dev>:<name>:<tokenFile>.
mcp_entries() { jq -r '.[] | .name as $d | (.mcp // [])[] | "\($d):\(.name):\(.tokenFile)"' "$DEVS"; }
mount_volumes() { jq -r '[.[] | (.mounts // [])[] | .volume] | unique[]' "$DEVS"; }
stt_apps() { if [[ -f $APPS ]]; then jq -r '.[] | select(.stt == true) | .name' "$APPS"; fi; }
# The env-file key for a site.json "env" template and a developer: {DEV} is the name upper-cased, "-" as "_".
key_for() { local t; t=$(site ".env.$1"); printf '%s' "${t//\{DEV\}/$(printf '%s' "${2:-}" | tr 'a-z-' 'A-Z_')}"; }

# KEY=VALUE lines for render-secrets.sh (its names), from the env file (the site's names). Dies on a missing value.
secret_lines() {
  local d k pairs=()
  pairs+=("OAUTH2_PROXY_CLIENT_ID=$(key_for oauthClientId)" "OAUTH2_PROXY_CLIENT_SECRET=$(key_for oauthClientSecret)")
  for k in RESTIC_AWS_ACCESS_KEY_ID RESTIC_AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD RESTIC_S3_BUCKET RESTIC_S3_REGION; do pairs+=("$k=$k"); done
  [[ -z $(site .stt.fixUrl) ]] || pairs+=("STT_FIX_KEY=$(key_for sttFixKey)")
  for d in $(dev_names); do pairs+=("MODEL_KEY_$d=$(key_for modelKey "$d")"); done
  for d in $(devs_with homeProxy); do pairs+=("RELAY_AUTHKEY_$d=$(key_for relayAuthKey "$d")"); done
  for d in $(devs_with fastmail); do pairs+=("FASTMAIL_API_TOKEN_$d=$(key_for fastmailToken "$d")"); done
  for k in "${pairs[@]}"; do
    [[ -n $(envv "${k#*=}") ]] || die "${k#*=} missing or empty in $SECRETS_FROM"
    printf '%s=%s\n' "${k%%=*}" "$(envv "${k#*=}")"
  done
}

host_ip() {
  local h=${CHAMBERBOX_HOST:-$(site .host)} ip
  [[ -n $h ]] || die 'no host: set CHAMBERBOX_HOST or "host" in site.json'
  if [[ $h =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then printf '%s' "$h"; return; fi
  ip=$(dig +short "$h" A | grep -E '^[0-9.]+$' | tail -1)
  [[ -n $ip ]] || die "cannot resolve $h"
  printf '%s' "$ip"
}

deploy_app() {
  local name admin ip remote secrets dc front config repo v pub
  name=$(site .name); admin=$(site .adminUser); front=$(site .front.network); config=$(site .agent.configRepo)
  remote=/opt/$name; secrets=/etc/$name/secrets
  dc="sudo docker compose --env-file $secrets/compose.env"
  (cd "$HERE" && bun scripts/render.ts) || die "render failed"
  ip=$(host_ip)
  log "$name on $ip"
  local ssh_opts=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new)
  [[ -z ${CHAMBERBOX_SSH_KEY:-} ]] || ssh_opts+=(-i "$CHAMBERBOX_SSH_KEY" -o IdentitiesOnly=yes)
  ssh_vm() { ssh "${ssh_opts[@]}" -o ConnectTimeout=10 "$admin@$ip" "$@"; }

  ssh_vm "sudo install -d -o $admin -g $admin -m 0755 $remote && sudo install -d -o root -g root -m 0700 $secrets"
  if [[ -n $front ]]; then
    ssh_vm "sudo docker network inspect $front >/dev/null 2>&1" || die "network $front missing: deploy the front first"
  fi
  for v in $(mount_volumes); do
    ssh_vm "sudo docker volume inspect $v >/dev/null 2>&1" || die "volume $v missing: deploy its owner first"
  done

  # Portable rsync options only (macOS ships openrsync); permissions are normalised on the host.
  rsync -a --delete \
    --exclude '.git/' --exclude '.cache/' --exclude 'test/' --exclude '.github/' --exclude 'stt/eval/' \
    --exclude '.env*' --exclude '*.key' --exclude 'node_modules/' --exclude '.venv/' --exclude '.turbo/' \
    -e "ssh ${ssh_opts[*]}" \
    "$HERE/" "$admin@$ip:$remote/"
  ssh_vm "chmod -R u+rwX,go+rX,go-w $remote"

  secret_lines | ssh_vm "sudo bash $remote/render-secrets.sh --relay '$(devs_with homeProxy | tr '\n' ' ')' --whatsapp '$(whatsapp_bridges | tr '\n' ' ')' --fastmail '$(devs_with fastmail | tr '\n' ' ')' --mcp '$(mcp_entries | tr '\n' ' ')' --stt-apps '$(stt_apps | tr '\n' ' ')' $(dev_names | tr '\n' ' ')"

  # agent-sync's deploy key, read-only on the config repository. Only its public half leaves the host (ssh-keygen -y);
  # registered once, matched by key material.
  if [[ -n $config ]]; then
    repo=${config#git@github.com:}; repo=${repo%.git}
    pub=$(ssh_vm "sudo ssh-keygen -y -f $secrets/agent-config-deploy-key") || die "cannot read agent-sync's deploy key on the host"
    pub=$(cut -d' ' -f1,2 <<<"$pub")
    if ! gh api "repos/$repo/keys" --jq '.[].key' | grep -qxF "$pub"; then
      gh api -X POST "repos/$repo/keys" -f title="$name agent-sync" -f key="$pub" -F read_only=true >/dev/null \
        || die "could not register agent-sync's deploy key on $repo (gh logged in as a repo admin?)"
      log "registered agent-sync's read-only deploy key on $repo"
    fi
  fi

  ssh_vm "sudo install -m 0644 $remote/systemd/$name-backup.service $remote/systemd/$name-backup.timer $remote/systemd/$name-box-fw.service /etc/systemd/system/ \
    && sudo systemctl daemon-reload && sudo systemctl enable --now $name-backup.timer \
    && sudo systemctl enable $name-box-fw.service && sudo systemctl restart $name-box-fw.service \
    && cd $remote && sudo docker build --pull -t chamberbox-box:local box \
    && sudo docker build -f stt/Dockerfile -t chamberbox-stt:local . \
    && { [ -z \"$(devs_with whatsapp)\" ] || sudo docker build -t chamberbox-whatsapp:local whatsapp; } \
    && { [ -z \"$(devs_with fastmail)\" ] || sudo docker build -t chamberbox-fastmail:local fastmail; } \
    && $dc up -d --wait --wait-timeout 300 --remove-orphans \
    && { $dc exec -T caddy cat /etc/caddy/Caddyfile | cmp -s - Caddyfile \
         || { echo 'Caddyfile changed: recreating caddy'; $dc up -d --wait --force-recreate --no-deps caddy; }; } \
    && { pid=\$(sudo docker inspect -f '{{.State.Pid}}' \$($dc ps -q oauth2-proxy)); \
         sudo cmp -s /proc/\$pid/root/etc/oauth2-proxy/allowed-emails developers.emails \
           && sudo cmp -s /proc/\$pid/root/etc/oauth2-proxy/oauth2-proxy.cfg oauth2-proxy/oauth2-proxy.cfg \
         || { echo 'oauth2-proxy allowlist/config changed: recreating oauth2-proxy'; $dc up -d --wait --force-recreate --no-deps oauth2-proxy; }; } \
    && $dc ps"
  # rsync replaces bind-mounted files with new inodes; a running container keeps the old file, so the checks above
  # recreate caddy / oauth2-proxy whenever what they see differs (certificates live in the caddy-data volume; login
  # sessions are cookies, so recreating oauth2-proxy signs nobody out). oauth2-proxy has no cat, and docker cp
  # follows the host path, so its view is read through /proc/<pid>/root.
  log "done. Next: verify (scripts/site.sh <site> verify); then open https://$(jq -r '.[0].name' "$DEVS").$(site .domain)"
}

case ${1:-} in
  app)
    tools bun jq ssh rsync dig
    [[ -z $SSM_PATH ]] || tools aws
    [[ -z $(site .agent.configRepo) ]] || tools gh
    load_env
    deploy_app ;;
  *) echo "usage: $0 app" >&2; exit 2 ;;
esac

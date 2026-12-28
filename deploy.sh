#!/usr/bin/env bash
# chamberbox deploy against one Docker host:
#   ./deploy.sh app            from the operator's laptop, over ssh: render, push the tree, render secrets, build the
#                              images, compose up --wait
#   ./deploy.sh release-check  ON the host, as root: the preflight of release-local, which changes nothing on the host.
#                              Exit status 3: the site needs a manual `app` deploy first (see below)
#   ./deploy.sh release-local  ON the host, as root: uses the retained secrets and fetches the gate on a cache miss
#   ./deploy.sh render-input   the secrets as KEY=VALUE lines (render-secrets.sh's names) on stdout, never a terminal: for a
#                              CI job that sends them to the host, where CHAMBERBOX_RENDER_INPUT=<file> (root 0600) makes
#                              release-check and release-local use them instead of the retained ones
# A site normally runs them through `scripts/site.sh <site dir> <app|render-input|release-check|release-local>`, which
# copies the site's files over this tree. The host already runs Docker; making or resizing it is the site's own business.
#
# A successful `app` leaves the render input it used (only the keys render-secrets.sh needs, root 0600) in
# /etc/<name>/secrets/render-input.env. A release renders its secrets from that file, which render-secrets.sh checks before
# using it. It exits 3 instead of releasing when the retained input cannot serve the site as it is now: a key the site
# newly needs (a developer, an integration; not with CHAMBERBOX_RENDER_INPUT), no retained input, or an
# agent.configRepo that no `app` deploy registered (its deploy key is registered on GitHub with `gh`, which a release has no credentials for). Run `app` then.
#
# Inputs (app, render-input):
#   site.json, developers.json, apps.json   the site (scripts/render.ts validates them)
#   The secrets come from exactly one source per run; setting both is an error. Key names come from site.json "env"; the
#   restic keys are RESTIC_AWS_ACCESS_KEY_ID, RESTIC_AWS_SECRET_ACCESS_KEY, RESTIC_PASSWORD, RESTIC_S3_BUCKET,
#   RESTIC_S3_REGION. Neither source is ever sourced or printed.
#   CHAMBERBOX_ENV_FILE                      an env file (default ./.env), read by a strict parser
#   CHAMBERBOX_SECRETS_SSM_PATH              SSM Parameter Store path prefix, e.g. /acme/env/ : one parameter per key
#                                            (/acme/env/MODEL_KEY_ALEX), read with the AWS CLI's
#                                            get-parameters --with-decryption: only the keys this site uses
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

log() { printf '[chamberbox] %s\n' "$*" >&2; }
die() { printf '[chamberbox] ERROR: %s\n' "$*" >&2; exit 1; }
tools() { local t; for t in "$@"; do command -v "$t" >/dev/null || die "missing tool: $t"; done; }

# One source per run (app and render-input). SECRETS_FROM names it in messages.
if [[ ${1:-} == app || ${1:-} == render-input ]]; then
  if [[ -n $SSM_PATH ]]; then
    [[ -z ${CHAMBERBOX_ENV_FILE:-} ]] || die "CHAMBERBOX_ENV_FILE and CHAMBERBOX_SECRETS_SSM_PATH are both set: use one source"
    [[ $SSM_PATH == */ ]] || SSM_PATH+=/
    SECRETS_FROM="SSM $SSM_PATH"
  else
    ENV_FILE=${CHAMBERBOX_ENV_FILE:-./.env}
    SECRETS_FROM=$ENV_FILE
  fi
fi

envv() { local n="ENV_$1"; printf '%s' "${!n:-}"; }
# This site's keys under $SSM_PATH, and no others (a CI role may read only these), become ENV_<KEY>. The values reach
# bun through a pipe (printf is a builtin), never a command line or a file.
load_env_ssm() {
  local json key val i aws_opts=() names=()
  [[ -z $SSM_PROFILE ]] || aws_opts+=(--profile "$SSM_PROFILE")
  [[ -z $SSM_REGION ]] || aws_opts+=(--region "$SSM_REGION")
  while IFS= read -r key; do names+=("$SSM_PATH$key"); done < <(secret_pairs | sed 's/^[^=]*=//' | sort -u)
  # get-parameters takes 10 names at most. A missing one is reported by secret_lines.
  for ((i = 0; i < ${#names[@]}; i += 10)); do
    json=$(aws ssm get-parameters ${aws_opts[@]+"${aws_opts[@]}"} \
      --names "${names[@]:i:10}" --with-decryption --output json) \
      || die "cannot read the secrets in SSM $SSM_PATH (is the AWS session logged in for ${SSM_PROFILE:-the default profile}?)"
    # shellcheck disable=SC2016  # the single-quoted text is JavaScript; its ${…} is not shell
    while IFS= read -r -d '' key && IFS= read -r -d '' val; do
      [[ $key =~ ^[A-Z0-9_]+$ ]] || die "unexpected parameter name under $SSM_PATH (A-Z, 0-9, _ only)"
      printf -v "ENV_$key" '%s' "$val"
    done < <(printf '%s' "$json" | SSM_PATH=$SSM_PATH bun -e '
      const prefix = process.env.SSM_PATH;
      for (const p of JSON.parse(await Bun.stdin.text()).Parameters) process.stdout.write(`${p.Name.slice(prefix.length)}\0${p.Value}\0`);')
  done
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
# Developer lists (bash 3.2 on macOS: no mapfile).
dev_names() { jq -r '.[].name' "$DEVS"; }
devs_with() { jq -r --arg k "$1" '.[] | select(.[$k] == true) | .name' "$DEVS"; }
# One line per WhatsApp bridge: <dev> (main number) or <dev>:<account> (each extra number).
whatsapp_bridges() { jq -r '.[] | select(.whatsapp == true) | .name, (.name + ":" + (.whatsappAccounts // [])[])' "$DEVS"; }
# One line per MCP server: <dev>:<name>:<tokenFile>.
mcp_entries() { jq -r '.[] | .name as $d | (.mcp // [])[] | "\($d):\(.name):\(.tokenFile)"' "$DEVS"; }
mount_volumes() { jq -r '[.[] | (.mounts // [])[] | .volume] | unique[]' "$DEVS"; }
# The env-file key for a site.json "env" template and a developer: {DEV} is the name upper-cased, "-" as "_".
key_for() { local t; t=$(site ".env.$1"); printf '%s' "${t//\{DEV\}/$(printf '%s' "${2:-}" | tr 'a-z-' 'A-Z_')}"; }

# One line per secret: <render-secrets.sh's name>=<the site's key>.
secret_pairs() {
  local d k pairs=()
  pairs+=("OAUTH2_PROXY_CLIENT_ID=$(key_for oauthClientId)" "OAUTH2_PROXY_CLIENT_SECRET=$(key_for oauthClientSecret)")
  for k in RESTIC_AWS_ACCESS_KEY_ID RESTIC_AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD RESTIC_S3_BUCKET RESTIC_S3_REGION; do pairs+=("$k=$k"); done
  for d in $(dev_names); do pairs+=("MODEL_KEY_$d=$(key_for modelKey "$d")"); done
  for d in $(devs_with homeProxy); do pairs+=("RELAY_AUTHKEY_$d=$(key_for relayAuthKey "$d")"); done
  for d in $(devs_with fastmail); do pairs+=("FASTMAIL_API_TOKEN_$d=$(key_for fastmailToken "$d")"); done
  printf '%s\n' "${pairs[@]}"
}
# KEY=VALUE lines for render-secrets.sh (its names), from the secrets source (the site's names). Dies on a missing value.
secret_lines() {
  local k
  for k in $(secret_pairs); do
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

# The arguments of render-secrets.sh the site decides (no secrets), as one shell-quoted string for the host's shell.
render_args() {
  printf -- "--relay '%s' --whatsapp '%s' --fastmail '%s' --mcp '%s' --agent-config '%s' %s" \
    "$(devs_with homeProxy | tr '\n' ' ')" "$(whatsapp_bridges | tr '\n' ' ')" "$(devs_with fastmail | tr '\n' ' ')" \
    "$(mcp_entries | tr '\n' ' ')" "$(site .agent.configRepo)" "$(dev_names | tr '\n' ' ')"
}

# What the steps below act on, from site.json; SUDO is the prefix of a privileged command on the host ("sudo" over ssh,
# nothing for the release, which already runs as root).
site_vars() {
  NAME=$(site .name); ADMIN=$(site .adminUser); FRONT=$(site .front.network); CONFIG=$(site .agent.configRepo)
  REMOTE=/opt/$NAME; SECRETS=/etc/$NAME/secrets
}
# Excluded from the tree on the host; --delete removes what the host has and the tree does not.
RSYNC_EXCLUDES=(
  --exclude '.git/' --exclude '.cache/' --exclude 'test/' --exclude '.github/'
  --exclude '.env*' --exclude '*.key' --exclude 'node_modules/' --exclude '.venv/' --exclude '.turbo/'
)

# Runs one command line on the host: over ssh (app) or here, as root (release).
host() { if [[ $WHERE == local ]]; then bash -c "$1"; else ssh_vm "$1"; fi; }

# The network of the front and the volumes of other projects must exist.
host_needs() {
  local v
  if [[ -n $FRONT ]]; then
    host "$SUDO docker network inspect $FRONT >/dev/null 2>&1" || die "network $FRONT missing: deploy the front first"
  fi
  for v in $(mount_volumes); do
    host "$SUDO docker volume inspect $v >/dev/null 2>&1" || die "volume $v missing: deploy its owner first"
  done
}

# The command line of the steps on the host once the tree and the secrets are there: units, firewall, images, compose,
# the bind-mounted config refresh and, last, keeping the render input. app and release-local run this same text.
host_steps() {
  local dc="$SUDO docker compose --env-file $SECRETS/compose.env"
  printf '%s\n' "$SUDO install -m 0644 $REMOTE/systemd/$NAME-backup.service $REMOTE/systemd/$NAME-backup.timer $REMOTE/systemd/$NAME-box-fw.service /etc/systemd/system/ \
    && $SUDO systemctl daemon-reload && $SUDO systemctl enable --now $NAME-backup.timer \
    && $SUDO systemctl enable $NAME-box-fw.service && $SUDO systemctl restart $NAME-box-fw.service \
    && cd $REMOTE && $SUDO docker build --pull -t chamberbox-box:local box \
    && { [ -z \"$(devs_with whatsapp)\" ] || $SUDO docker build -t chamberbox-whatsapp:local whatsapp; } \
    && { [ -z \"$(devs_with fastmail)\" ] || $SUDO docker build -t chamberbox-fastmail:local fastmail; } \
    && $dc up -d --wait --wait-timeout 300 --remove-orphans \
    && { $dc exec -T caddy cat /etc/caddy/Caddyfile | cmp -s - Caddyfile \
         && $dc exec -T caddy cat /etc/caddy/oauth-gate/oauth.caddy | cmp -s - oauth-gate/oauth.caddy \
         || { echo 'Caddy config changed: recreating caddy'; $dc up -d --wait --force-recreate --no-deps caddy; }; } \
    && { pid=\$($SUDO docker inspect -f '{{.State.Pid}}' \$($dc ps -q oauth2-proxy)); \
         $SUDO cmp -s /proc/\$pid/root/etc/oauth2-proxy/allowed-emails developers.emails \
           && $SUDO cmp -s /proc/\$pid/root/etc/oauth2-proxy/oauth2-proxy.cfg oauth-gate/oauth2-proxy.cfg \
         || { echo 'oauth2-proxy allowlist/config changed: recreating oauth2-proxy'; $dc up -d --wait --force-recreate --no-deps oauth2-proxy; }; } \
    && $dc ps \
    && $SUDO bash $REMOTE/render-secrets.sh --promote '$CONFIG'"
  # rsync replaces bind-mounted files with new inodes; a running container keeps the old file, so the checks above
  # recreate caddy / oauth2-proxy whenever what they see differs (certificates live in the caddy-data volume; login
  # sessions are cookies, so recreating oauth2-proxy signs nobody out). oauth2-proxy has no cat, and docker cp
  # follows the host path, so its view is read through /proc/<pid>/root. Only a deploy that got this far keeps its
  # render input (render-secrets.sh --promote).
}

deploy_app() {
  local ip keys pub repo
  WHERE=ssh; SUDO=sudo
  site_vars
  sh "$HERE/scripts/oauth-gate.sh" || die "cannot install oauth-gate"
  (cd "$HERE" && bun scripts/render.ts) || die "render failed"
  ip=$(host_ip)
  log "$NAME on $ip"
  local ssh_opts=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new)
  [[ -z ${CHAMBERBOX_SSH_KEY:-} ]] || ssh_opts+=(-i "$CHAMBERBOX_SSH_KEY" -o IdentitiesOnly=yes)
  ssh_vm() { ssh "${ssh_opts[@]}" -o ConnectTimeout=10 "$ADMIN@$ip" "$@"; }

  ssh_vm "sudo install -d -o $ADMIN -g $ADMIN -m 0755 $REMOTE && sudo install -d -o root -g root -m 0700 $SECRETS"
  host_needs

  # Portable rsync options only (macOS ships openrsync); permissions are normalised on the host.
  rsync -a --delete "${RSYNC_EXCLUDES[@]}" -e "ssh ${ssh_opts[*]}" "$HERE/" "$ADMIN@$ip:$REMOTE/"
  ssh_vm "chmod -R u+rwX,go+rX,go-w $REMOTE"

  secret_lines | ssh_vm "sudo bash $REMOTE/render-secrets.sh $(render_args)"

  # agent-sync's deploy key, read-only on the config repository. Only its public half leaves the host (ssh-keygen -y);
  # registered once, matched by key material.
  if [[ -n $CONFIG ]]; then
    repo=${CONFIG#git@github.com:}; repo=${repo%.git}
    pub=$(ssh_vm "sudo ssh-keygen -y -f $SECRETS/agent-config-deploy-key") || die "cannot read agent-sync's deploy key on the host"
    pub=$(cut -d' ' -f1,2 <<<"$pub")
    keys=$(gh api --paginate "repos/$repo/keys" --jq '.[].key')
    if ! grep -qxF "$pub" <<<"$keys"; then
      gh api -X POST "repos/$repo/keys" -f title="$NAME agent-sync" -f key="$pub" -F read_only=true >/dev/null \
        || die "could not register agent-sync's deploy key on $repo (gh logged in as a repo admin?)"
      log "registered agent-sync's read-only deploy key on $repo"
    fi
  fi

  ssh_vm "$(host_steps)"
  log "done. Next: verify (scripts/site.sh <site> verify); then open https://$(jq -r '.[0].name' "$DEVS").$(site .domain)"
}

release_input() { [[ -z ${CHAMBERBOX_RENDER_INPUT:-} ]] || printf -- "--input '%s'" "$CHAMBERBOX_RENDER_INPUT"; }

# The release's checks, which change nothing on the host: a Linux host, root, the tools, the admin user, the front and
# the volumes, and the render input (retained, or CHAMBERBOX_RENDER_INPUT) against the site as it is now
# (render-secrets.sh --release check, status 3).
release_preflight() {
  WHERE=local; SUDO=
  [[ $(uname -s) == Linux ]] || die "release runs on the Linux host itself"
  [[ $EUID -eq 0 ]] || die "release must run as root on the host"
  tools bun git tar jq rsync docker systemctl openssl ssh-keygen
  site_vars
  sh "$HERE/scripts/oauth-gate.sh" || die "cannot install oauth-gate"
  (cd "$HERE" && bun scripts/render.ts) || die "render failed"
  id "$ADMIN" >/dev/null 2>&1 || die "adminUser $ADMIN does not exist on this host"
  host_needs
  host "bash '$HERE/render-secrets.sh' --release check $(release_input) $(render_args)"
}

# The steps of app on this host: no ssh, and the secrets from the retained render input. The preflight runs
# first, so a site that needs a manual deploy is refused (status 3) before the tree on the host changes.
deploy_local() {
  local group
  release_preflight
  [[ $HERE != "$REMOTE" ]] || die "run the release from a copy of the tree, not from $REMOTE"
  log "$NAME: release on this host"
  group=$(id -gn "$ADMIN")
  install -d -o "$ADMIN" -g "$group" -m 0755 "$REMOTE"
  rsync -a --delete "${RSYNC_EXCLUDES[@]}" "$HERE/" "$REMOTE/"
  chown -R "$ADMIN:$group" "$REMOTE"
  chmod -R u+rwX,go+rX,go-w "$REMOTE"

  host "bash $REMOTE/render-secrets.sh --release local $(release_input) $(render_args)"
  host "$(host_steps)"
  log "done. Next: verify (scripts/site.sh <site> verify)"
}

case ${1:-} in
  app)
    tools bun git tar jq ssh rsync dig
    [[ -z $SSM_PATH ]] || tools aws
    [[ -z $(site .agent.configRepo) ]] || tools gh
    load_env
    deploy_app ;;
  render-input)
    [[ ! -t 1 ]] || die "render-input prints secrets: only into a pipe"
    tools bun jq
    [[ -z $SSM_PATH ]] || tools aws
    load_env
    secret_lines ;;
  release-check)
    release_preflight
    log "$NAME: release-check ok; release-local can run" ;;
  release-local) deploy_local ;;
  *) echo "usage: $0 <app|render-input|release-check|release-local>" >&2; exit 2 ;;
esac

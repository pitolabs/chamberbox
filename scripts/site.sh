#!/usr/bin/env bash
# Runs a site: scripts/site.sh <site dir> <render|check|app|render-input|release-check|release-local|verify>
# Copies the files in OVERLAY from the site directory over this tree (a throwaway copy: a site's deploy wrapper extracts
# a pinned commit for each run), renders, then:
#   render   nothing more (CHAMBERBOX_OUT=<dir> writes the generated files there instead of into this tree)
#   check    test/site-check.sh: the rendered Caddyfile and compose file validate
#   app      ./deploy.sh app (from the operator's laptop, over ssh)
#   release-check   ./deploy.sh release-check: ON the host, as root, changes nothing there. Exit status 3: the site
#            cannot be released from what the host retained (a new secret key, an agent.configRepo no `app` deploy
#            registered): run `app`
#   release-local   ./deploy.sh release-local: ON the host, as root, with the retained secrets and pinned gate
#   render-input    ./deploy.sh render-input: the secrets on stdout, for a CI job that sends them to the host
#   verify   ./verify.sh (from the laptop; with CHAMBERBOX_LOCAL=1 ON the host, as root)
# site.json and developers.json are required; the other entries are optional (this tree's neutral defaults stay).
set -euo pipefail

OVERLAY=(site.json developers.json apps.json box/opencode.json box/retired-models.json test/stt)

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
die() { printf 'site: %s\n' "$*" >&2; exit 1; }
[[ $# -eq 2 ]] || die "usage: scripts/site.sh <site dir> <render|check|app|render-input|release-check|release-local|verify>"
[[ -d $1 ]] || die "$1 is not a directory"
SITE=$(cd "$1" && pwd)
CMD=$2
[[ $SITE != "$ROOT" ]] || die "$SITE is this tree; give the site's own directory"
for f in site.json developers.json; do [[ -f $SITE/$f ]] || die "$SITE has no $f"; done

for f in "${OVERLAY[@]}"; do
  [[ -e $SITE/$f ]] || continue
  rm -rf "${ROOT:?}/$f"
  mkdir -p "$(dirname "$ROOT/$f")"
  cp -R "$SITE/$f" "$ROOT/$f"
done
# A site without apps.json has none: never the example's.
[[ -e $SITE/apps.json ]] || printf '[]\n' > "$ROOT/apps.json"

cd "$ROOT"
# Deploy commands install the gate and render from this overlay themselves.
case $CMD in
  app|render-input|release-check|release-local) exec ./deploy.sh "$CMD" ;;
  render|check) sh scripts/oauth-gate.sh ;;
  verify) ;;
  *) die "unknown command $CMD (render|check|app|render-input|release-check|release-local|verify)" ;;
esac
if [[ -n ${CHAMBERBOX_OUT:-} ]]; then
  mkdir -p "$CHAMBERBOX_OUT"
  bun scripts/render.ts --out "$CHAMBERBOX_OUT"
else
  bun scripts/render.ts
fi
case $CMD in
  render) ;;
  check) test/site-check.sh "${CHAMBERBOX_OUT:-$ROOT}" ;;
  verify) ./verify.sh ;;
esac

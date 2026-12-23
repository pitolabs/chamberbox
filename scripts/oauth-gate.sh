#!/bin/sh
# Copy this bootstrap to scripts/oauth-gate.sh. Only the lock changes between compatible releases.
set -eu
cd "$(dirname "$0")/.."
pin=$(cat oauth-gate.lock)
if [ "$(printf '%s\n' "$pin" | wc -l)" -ne 1 ] || ! printf '%s\n' "$pin" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+@[a-f0-9]{40}$'; then
  echo 'oauth-gate.lock: expected vX.Y.Z@<40 lowercase hex digits>' >&2; exit 1
fi
rev=${pin#*@}
cache=${XDG_CACHE_HOME:-$HOME/.cache}/oauth-gate.git
if [ ! -d "$cache" ]; then git init --bare -q "$cache"; fi
if ! git -C "$cache" cat-file -e "$rev^{commit}" 2>/dev/null; then
  git -C "$cache" fetch --quiet --no-tags --depth=1 https://github.com/pitolabs/oauth-gate.git "$rev"
fi
# Re-extract even on a cache hit: local edits and leftovers must never enter a build.
stage=$(mktemp -d ./.oauth-gate.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/new"
git -C "$cache" archive --format=tar "$rev:gate" > "$stage/gate.tar"
tar -xf "$stage/gate.tar" -C "$stage/new"
git -C "$cache" show "$rev:LICENSE" > "$stage/new/LICENSE"
for f in compose.yml oauth.caddy oauth2-proxy.cfg versions.sh; do test -s "$stage/new/$f"; done
printf '%s\n' "$rev" > "$stage/new/.revision"
chmod 755 "$stage/new"
chmod 644 "$stage/new"/* "$stage/new/.revision"
if [ -e oauth-gate ]; then
  if [ ! -f oauth-gate/.revision ] || [ -L oauth-gate ]; then
    echo 'refusing to replace an unmanaged oauth-gate directory' >&2; exit 1
  fi
  if diff -qr oauth-gate "$stage/new" >/dev/null; then exit 0; fi
  mv oauth-gate "$stage/old"
fi
if ! mv "$stage/new" oauth-gate; then
  if [ -d "$stage/old" ]; then mv "$stage/old" oauth-gate; fi
  exit 1
fi

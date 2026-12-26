---
name: chamberbox-update
description: >-
  Use when updating chamberbox to the latest upstream versions end to end — 'update all to
  latest', 'bump everything in chamberbox', 'upgrade OpenChamber / OpenCode', 'are we on the
  latest versions'. Asks one confirmation question up front, then bumps every pin (npm
  packages, image digests, Python hashes, CLI tarballs, CI actions), checks
  locally, commits and pushes. Deploying is each site's own step (it moves its pin). Do NOT
  use for adding a developer or changing a gate allowlist.
---

# Update chamberbox to latest

The user wants **one question, then the whole job**: bump, check, commit, push. Do not stop after the edits to ask
whether to commit; that was the confirmation.

## 0. Confirm once

Before touching anything, ask a single batched question (the `ask` tool):

- **Scope:** everything (recommended) / images and packages only (skip CI actions).
- **Major moves:** stay on the current Python minor (`fastmail/` base) and Debian release (box base)
  (recommended) / move to the newest.

After the answer, run to the end without more check-ins. Stop only on a real failure or a breaking change that needs
a decision.

## 1. Find every pin

The guide's "Upgrades" lists where versions live; `test/static.sh` cross-checks them. List the current literals with:

```bash
grep -rnE 'sha256:[0-9a-f]{64}|@[0-9]+\.[0-9]+\.[0-9]+|==[0-9]|_VERSION=|ARG [A-Z_]+=|version: "|uses: ' \
  versions.env box/Dockerfile */Dockerfile scripts/render.ts oauth-gate.lock .github/workflows pyproject.toml package.json
```

Latest-version lookups (run them in parallel):

| Kind | Command |
|---|---|
| npm (OpenChamber, OpenCode, TypeScript) | `npm view <pkg> version`. OpenCode's `time` is full of `0.0.0-dev-*`, so use `version` |
| GitHub releases (gh, jq, ripgrep, uv, mise, Pulumi, Tailscale, GOWA, shellcheck, Bun, actions) | `gh release view -R <owner/repo> --json tagName -q .tagName`. OpenChamber is `openchamber/openchamber`, OpenCode `anomalyco/opencode` (npm metadata has no repo field) |
| Image digest (multi-arch index) | `docker buildx imagetools inspect <image:new-tag> --format '{{json .Manifest.Digest}}'`, using the exact tag that will be pinned, never `latest`. Re-check unchanged tags too, since bases get rebuilt |
| Docker Hub tags without releases (alpine/socat) | `curl -s 'https://hub.docker.com/v2/repositories/<repo>/tags?page_size=8&ordering=last_updated' \| jq -r '.results[].name'` |
| apt / apk pins inside a base | `docker run --rm <base@digest> sh -c 'apt-get update -qq; apt-cache policy <pkg>'` (`apk policy` on Alpine); a pin that disappears breaks the build |

## 2. Read the release notes before bumping

Read `gh release view <tag> -R <repo> --json body -q .body` for every component that moved, looking for removed
flags, config renames and minimum runtimes. Known traps:

- **OpenChamber** declares `engines.node` (`npm view @openchamber/web@<v> engines`). The box base must satisfy it.
- **Tailscale, socat:** the relay runs `socat` as uid 65534 read-only from `/bin/sh`; check the entrypoint and user did
  not change (`imagetools inspect --format '{{json .Image}}'`).
- **OpenChamber bundles OpenCode.** `OPENCODE_VERSION` is not the newest `@opencode/cli`: it is the version in
  `@openchamber/web`'s `build/opencode-server/assets/manifest.json` (`npm pack @openchamber/web@<v>`, then read it).
  CI's `box-image` job fails when they differ.
- **OpenChamber's host guard.** Read the release notes for changes to which `Host` a passwordless server answers;
  boxes rely on `OPENCHAMBER_LAN_URL` (`AGENTS.md`).

## 3. Bump

- `versions.env` and `box/Dockerfile` go together; `verify.sh` and CI read the versions from `versions.env`.
- `@openchamber/sdk` in `package.json` and `engines.openchamber` in `box/extensions/whatsapp/package.json` move with
  `OPENCHAMBER_VERSION`; then `bun run build:extensions`.
- Bun, uv, mise and Pulumi in `box/Dockerfile` carry their arm64 asset's sha256: `gh api
  repos/<owner/repo>/releases/tags/<tag> --jq '.assets[] | "\(.name) \(.digest)"'`.
- Keep each base on its current major line unless step 0 said otherwise; only the digest moves.
- Compose images live in `scripts/render.ts` (keep the `export const <NAME>_IMAGE =` shape Renovate matches). Caddy and
  oauth2-proxy are not bumped here: move `oauth-gate.lock` to a newer
  [oauth-gate](https://github.com/pitolabs/oauth-gate) commit.
- **Python:** the direct dependencies are the exact pins in `pyproject.toml`; `uv.lock` holds the rest with hashes.
  Bump with `uv lock --upgrade-package <pkg>`. uv itself is pinned in CI's setup-uv `version`.

## 4. Check locally (arm64 laptop = host arch)

```bash
test/static.sh          # needs caddy on PATH; download the release tarball to .cache/bin if missing
bun run format:check && bun run typecheck && bun run test
sh scripts/ruff.sh check . && uv run --locked pytest
```

Build and smoke every image the way `.github/workflows/ci.yml` does (box health `isOpenCodeReady`, uid 1000; whatsapp
and fastmail build).

## 5. Commit and push

Commit `chore: update all pinned versions to latest`, with the was→now list in the body, and push to `main` (CI runs
the image smokes). Each site deploys the change by moving its pin (a Renovate run, or its own `pin` command) and running its deploy and verify.

## Report

A was→now table of everything that moved, the list of components already on the latest, and the CI result. Say
plainly what is not done (e.g. a held major move).

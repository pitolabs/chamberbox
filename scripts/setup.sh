#!/bin/sh
# One command after cloning: installs the pinned check tools (mise.toml, verified against mise.lock), the locked
# JavaScript (Bun) and Python (uv) environments, and turns on the pre-commit hook.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
mise install
# bun install runs "prepare" (core.hooksPath); --frozen-lockfile fails when bun.lock no longer matches package.json.
bun install --frozen-lockfile
# --locked, not --frozen: --frozen installs from uv.lock without checking it still matches pyproject.toml.
uv sync --locked
git config core.hooksPath .githooks

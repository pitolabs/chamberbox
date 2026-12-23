# Contributing

Thanks for stopping by. Issues and pull requests are welcome; small, focused changes land fastest.

## Setup

```bash
git clone git@github.com:pitolabs/chamberbox.git && cd chamberbox
sh scripts/setup.sh   # mise install, bun install, uv sync, git hooks on (core.hooksPath .githooks)
```

Bun 1.4 (`packageManager` in `package.json`) with Biome pinned in `devDependencies`, run only through
`scripts/biome.sh`; uv with Ruff pinned in `pyproject.toml`, run only through `scripts/ruff.sh`. The hooks and the
base checks need [mise](https://mise.jdx.dev) (`brew install mise`): it installs the gitleaks, Arbitre, zizmor,
shellcheck and osv-scanner pinned in `mise.toml`, each checked against `mise.lock`.

## Checks

```bash
test/static.sh                                             # needs caddy, shellcheck, jq on PATH; runs test/front.sh too
bun run format:check && bun run typecheck && bun run test  # Biome, tsc, the renderer tests
sh scripts/ruff.sh format --check . && sh scripts/ruff.sh check . && uv run --locked pytest
mise run check                                             # gitleaks, workflows, shellcheck, osv-scanner
```

`test/static.sh` first installs the pinned [oauth-gate](https://github.com/pitolabs/oauth-gate)
(`sh scripts/oauth-gate.sh`, needs GitHub access once).

CI also builds the box, WhatsApp and Fastmail images on arm64 and smoke-tests them.

## The hooks

- **pre-commit** refuses a commit whose staged changes carry a secret or personal data
  (`scripts/privacy-scan.sh --staged`: the mise-pinned gitleaks with the rules in `.gitleaks.toml`, plus a private
  blocklist kept outside the repository), then formats the staged files.
- **pre-push** runs the same scan over every outgoing commit, and requires every author/committer e-mail to be a
  GitHub noreply address: `git config user.email "<id>+<login>@users.noreply.github.com"` (`gh api user --jq .id`).

The scan needs `~/.config/privacy/blocklist.txt` to exist; an empty file is fine for a contributor.

## Neutral names

Examples, comments and tests use role names (`alex`, `dev`, `example.com`, documentation IP ranges), never the name of
a product, person, host or place that runs chamberbox. A value that differs between sites is a `site.json` key, never
a constant (see [AGENTS.md](AGENTS.md)). Before a commit:

```bash
git grep -n -i -E '<the private names you know>'
```

## Security

Report a vulnerability privately, as [SECURITY.md](SECURITY.md) says; not in a public issue.

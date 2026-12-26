# AGENTS.md

chamberbox is public: a push publishes. No person, no site that runs it, no private host, tool or address in code,
comments, tests or docs; examples use `example.com`, `dev`, `alex`. `scripts/privacy-scan.sh` and the pre-push hook
catch what a machine can. Proof before a push: `git grep -n -i -E '<the private names you know>'` prints nothing.

## A site is data; this tree runs one site

`site.json`, `developers.json` and `apps.json` at the root are the example site. A real site is its own repository:
it pins a commit of this one and runs `scripts/site.sh <site dir> <render|check|app|verify>`, which copies the files
in `OVERLAY` over a throwaway copy of this tree.

- A value that differs between sites is a key of `Site` (`scripts/render.ts`, `validateSite`), never a constant.
- A file a site may replace is in `OVERLAY` (`scripts/site.sh`) and has a neutral default here.
- Generated files (`docker-compose.yml`, `Caddyfile`, `developers.emails`, `site.env`, `systemd/`) are not committed.
- Running sites depend on: compose service names, volume keys, file names under `/etc/<name>/secrets`, network
  names and subnets, the box user `box` (uid 1000) and `/home/box`, `<NAME>_MCP_URL` / `_TOKEN`, the `OVERLAY` paths,
  the `site.json` keys. Changing one needs the migration written in the same change and "BREAKING" in the subject.

Proof: `test/static.sh`, `bun run test`.

## Behind another proxy: `front`

With `front`, Caddy publishes nothing: it serves `http://<dev>.<domain>:8080`, trusts `X-Forwarded-*` only from
`front.proxy`, and answers the front's on-demand TLS question on `:8081` (200 for a box host, 403 otherwise).
Hosted apps need this Caddy to own 80 and 443: `validateApps` refuses them with `front`.

Proof: `test/front.sh`.

## Image pins live in `scripts/render.ts`; the login gate's in `oauth-gate.lock`

Caddy and oauth2-proxy (images, shared config, Caddy snippets) come from
[pitolabs/oauth-gate](https://github.com/pitolabs/oauth-gate) at the commit in `oauth-gate.lock`;
`scripts/oauth-gate.sh` installs it into `oauth-gate/` (ignored, never edited here).

The other compose images are constants in `scripts/render.ts`; sites render the compose file at deploy time. A Renovate
run (on request) updates them through the `scripts/render.ts` manager in `renovate.json`, which reads:

```ts
export const <NAME>_IMAGE =
	"<image>:<tag>@sha256:<digest>";
```

(on one line or wrapped after `=`, as Biome does). Keep that shape for every image constant, and give a new image one.
If the regex stops matching, Renovate silently stops proposing updates for that image. After changing either side,
check that a Renovate lookup (or the Dependency Dashboard issue) lists `scripts/render.ts` under `regex`.

Proof: `test/static.sh` ("third-party images pinned by digest").

## Box models: the site's `box/opencode.json` seeds, `box/retired-models.json` migrates

`box/opencode.json` here is a neutral example; a site replaces it (and `box/retired-models.json`) through `OVERLAY`.
It is copied into a box only on its first start; later changes never reach an existing box by themselves. When a model
leaves a site's template, the site adds `"<provider>/<old id>": "<provider>/<new id>"` to its
`box/retired-models.json` in the same commit: `box/entrypoint.sh` then removes the old entry from every box's config,
adds the replacement from the template, and moves `model` / `small_model` off it. The replacement must be in the
template; `test/static.sh` fails otherwise.

Proof: `test/static.sh` ("retired models"), then a site's verify ("no retired model").

## OpenChamber answers to the box's own host only: `OPENCHAMBER_LAN_URL`

Since 2.9.0 OpenChamber without a UI password refuses (403) any request whose `Host` is not localhost, an IP
address, a private name or the host of `OPENCHAMBER_LAN_URL`. Boxes have no UI password (the login is Caddy's), so
`scripts/render.ts` sets `OPENCHAMBER_LAN_URL: https://<dev>.<domain>` on every box. A change to how a box is
reached (another host name, a second domain) changes that value in the same commit.

Proof: CI's `box-image` job (200 for the box's host, 403 for another), a site's verify ("answers on its own host
only").

## OpenChamber bundles its OpenCode; the SDK is its contract

`@openchamber/web` ships an OpenCode server (`build/opencode-server`, version in its `assets/manifest.json`), and
`@openchamber/sdk` has the version of the OpenChamber it describes. `OPENCODE_VERSION` in `versions.env` is that
bundled version and `@openchamber/sdk` in `package.json` is `OPENCHAMBER_VERSION`: the three move in one commit,
and Renovate leaves the SDK alone (`renovate.json`). After moving them: `bun run build:extensions`, and commit the
bundles.

Proof: `test/static.sh` ("SDK and extension follow OpenChamber"), CI's `box-image` job, `bun run test`.

## The WhatsApp extension: `box/extensions/whatsapp`

Pairing and link status are an OpenChamber extension the image ships at
`/usr/local/share/chamberbox/extensions/whatsapp`: a panel (`panel/`), a local service (`service/`) and a skill
(`skills/chamberbox-whatsapp/`). `box/whatsapp-extension.mjs`, run by the entrypoint, writes the numbers and their
gate tokens to `/run/chamberbox/whatsapp.json` (0600, outside every volume, so never in a backup), then installs
and approves the extension through OpenChamber's own API on loopback, or removes it when the box has no number.

- The service gets no box environment (OpenChamber passes extensions an allowlist): that file is its only source of
  tokens. Its answers to the panel never carry a URL or a token.
- `panel/main.js` and `service/main.js` are build output, committed: OpenChamber never compiles, and the image has
  no bundler. After editing `panel/main.ts` or `service/main.ts`: `bun run build:extensions`.
- The agent's tools are still the gate's MCP servers, which the entrypoint adds from `CHAMBERBOX_MCP_SERVERS`
  (`scripts/render.ts` lists the WhatsApp ones first), with one `permissions` rule that makes every send ask.
- A package version that asks for a new capability is approved by the same script at the next start; nothing else
  grants capabilities.

Proof: `bun run test` (`test/whatsapp-extension.test.ts`), CI's `box-image` job, a site's verify ("WhatsApp
extension").

## The box's agent instructions: agent-sync on the host, read-only in every box

The `agent-sync` service (`box/agent-sync.mjs`, in `scripts/render.ts`) is the only thing that reads GitHub for them:
the shared repository (`agent.sharedRepo`: `instructions/AGENTS.md` and `skills/<name>/`) over HTTPS, and, when set,
the config repository (`agent.configRepo`) with its read-only deploy key, which runs
`scripts/install.ts <layer> --builder-skills <dir> --out <file>` there. No box mounts the key, no developer needs
access to the config repository. It writes `/srv/agent` (volume `agent-files`); boxes mount it `:ro` at
`/etc/chamberbox/agent` and `box/link-agent.mjs` only makes links. Keep it that way: a box never clones these
repositories or holds a credential for them, and no box `depends_on` agent-sync (link-agent retries instead).

`box/agent-sync.mjs` runs every 15 minutes for good, so its log must stay readable: a pass that changes nothing
writes no line. It logs a repository that moved (`<repo> <old>..<new>`, or `at <sha>` on the first pass after a
start), `wrote <file>` only when the file was rewritten, a problem once when it appears or changes, and
`back to normal` when it clears. A change to the service keeps that. Proof, a few 4-second passes against the image
(`docker build -t chamberbox-box:local box` first): the log holds one `shared at …; wrote …` line however many passes
ran: `docker run --rm -d --name as-log --user 0:0 --read-only --tmpfs /tmp --tmpfs /srv/agent -e HOME=/tmp
-e CHAMBERBOX_AGENT_SHARED_REPO=https://github.com/pitolabs/builder-skills.git --entrypoint sh chamberbox-box:local
-c "sed 's/15 \* 60_000/4000/' /usr/local/lib/chamberbox/agent-sync.mjs > /tmp/a.mjs && node /tmp/a.mjs"; sleep 25;
docker logs as-log; docker rm -f as-log`.

What an agent in a box can rely on (user `box`, no root or Docker, only the home and `/workspace` persist, Bun, uv,
mise and Pulumi in the image, instructions read-only from `/etc/chamberbox/agent`) is written in each site's instruction layer.
A change here that makes one of those false says so in its commit, so sites can update their layer.

Proof: `bun run test`, CI's `box-image` job (cold start on an empty volume), a site's verify.

## Boxes must not reach the host: `host-firewall.sh` and `blockedNetworks`

`host-firewall.sh` (`<name>-box-fw.service`, before Docker) holds the rules for `BOXES_SUBNET` 172.31.128.0/17: INPUT
drops packets to the host itself, and `DOCKER-USER` drops packets to each `blockedNetworks` entry (a private network
the host is attached to), which are FORWARDed and never reach INPUT. Those rules live in `DOCKER-USER` because Docker
jumps to it first in FORWARD and never flushes it (moby `daemon/libnetwork/firewall_linux.go`; Docker's iptables
backend only, `"firewall-backend": "nftables"` has no such chain). The script creates the chain when it runs before
Docker.

Proof: `shellcheck host-firewall.sh`, a site's verify ("host-firewall:" PASS lines), `sudo iptables -S DOCKER-USER`
on the host.

## The WhatsApp heartbeat line is a contract

The gate prints `chamberbox-whatsapp status: logged_in=<true|false|unknown> connected=<true|false|unknown>` (plus
` error=<reason>` when GOWA cannot be asked) 60 s after start and every 600 s. Sites' monitoring matches that line:
changing its format is a BREAKING change.

Proof: `uv run --locked pytest whatsapp`.

## This repository is public

A push publishes at once, on any branch, and a later commit that removes something leaves it in the history. The
privacy hooks (`scripts/privacy-scan.sh`) refuse known secret formats and the exact strings on the personal
blocklist; they do not see what a person did or how our systems are built. That judgement is yours:

- **Nothing about a person:** names, contacts, what someone bought, searched for, said, earns or suffers from, where
  they live or work, whose session something happened in. A lesson from a session goes in as the rule and a neutral
  example ("a session sat 36 minutes on …"), never as the story (who, what they were doing, the date).
- **Nothing internal:** host names and addresses, where secrets and keys are kept, the names and interfaces of private
  tools and services, how servers and containers are locked down, backup schedules. They belong in the `AGENTS.md` of
  the private repository that owns them.
- Examples use neutral names (`example.com`, `<dev>`, `my-app`).
- Before committing, read the staged diff once against this list, as you would for a secret. Something already
  pushed: remove it in a new commit and tell the developer; rewriting public history is their call.

# Guide: running a site

How to run chamberbox for a team: the site repository, deploys, developers, the opt-ins and day-to-day operations.
Every key is listed in the [reference](reference.md); the [README](../README.md) has the short version.

```text
browser ──HTTPS──► caddy ──forward_auth──► oauth2-proxy (Google or Entra ID; allowed_emails = that box's owner)
 <dev>.<domain>  │   /oauth2/* (sign-in, callback) on the same host
                 └──► box-<dev>:3000   OpenChamber ──spawns──► opencode serve (127.0.0.1)
                       own network, own home + workspace volumes,      │
                       uid 1000, no capabilities, host blocked         └──► your model gateway (own key)
                         └──► stt:8000 (opt-in: a separate papagaio-stt container, own token per box)
nightly 02:20 UTC: restic ─► S3: every home + workspace volume, certificates, secrets
```

## A site repository

A site is data: `site.json`, `developers.json`, optionally `apps.json`, and the files `scripts/site.sh` lists in
`OVERLAY` (`box/opencode.json` and `box/retired-models.json` for your models, `test/stt/en.ogg` and
`test/stt/pt-br.ogg` as voice samples for verify). Keep it in its own private repository and pin one chamberbox commit
there:

```bash
# versions.env
CHAMBERBOX_REF=<40-hex commit of chamberbox main>
```

The site's deploy wrapper fetches exactly that commit into a throwaway folder (git checks every object against the
hash), and runs `scripts/site.sh <site dir> <render|check|app|verify|render-input|release-check|release-local>` from it. A site can have Renovate's `git-refs`
datasource move the pin to the newest `main` with a regex manager on `versions.env` (`currentDigest` capture,
`currentValueTemplate: "main"`), so an upgrade is one change whose CI runs `check`.

`scripts/site.sh` copies the site's files over the tree, installs the pinned
[oauth-gate](https://github.com/pitolabs/oauth-gate) (`scripts/oauth-gate.sh`: needs git, and GitHub access when that
commit is not installed or cached yet), renders, then: `check` validates the Caddyfile (through the
pinned Caddy image) and the compose file; `app` runs `./deploy.sh app`; `verify` runs `./verify.sh`;
`render` with `CHAMBERBOX_OUT=<dir>` writes the generated files, with a copy of `oauth-gate/`, there for a review.

## Deploy

`./deploy.sh app` (through `site.sh`) reads the secrets (never sourced or printed), resolves the host
(`CHAMBERBOX_HOST`, else `site.json` `host`), then: renders; creates `/opt/<name>` and
`/etc/<name>/secrets`; checks the front's network and every mounted volume exist; rsyncs the tree; pipes the secrets to
`render-secrets.sh` on the host over ssh stdin; registers agent-sync's deploy key on the config repository (with
`gh`, only with `agent.configRepo`); installs the backup and firewall units; builds the images on the host;
`docker compose up -d --wait`; and recreates Caddy or oauth2-proxy when their bind-mounted files changed.

To roll back, move the site's pin to the previous commit, deploy again and run `verify`: the gate's version moves with
the chamberbox commit.

For a host-side release, first deploy once with `app`. It keeps only the render inputs the site used in
`/etc/<name>/secrets/render-input.env` (root, 0600). In a temporary checkout on the Linux host, as root, run
`scripts/site.sh <site dir> release-check`, then `release-local` to build and start the site. The first command
checks the inputs without touching the live site. Exit 3 requires `app` again, for example to supply a new key
or register a different agent config repository. The site wrapper must validate the revision and serialize deployments.

A CI job can also supply the secrets: `scripts/site.sh <site dir> render-input` prints them as `KEY=VALUE` lines. Send them
to the host over ssh stdin, into a root-only file (0600), and set `CHAMBERBOX_RENDER_INPUT=<file>` for `release-check` and
`release-local`; a new or changed key then needs no `app`. `scripts/site.sh <site dir> verify` with `CHAMBERBOX_LOCAL=1`
and `CHAMBERBOX_HOST=<the host's IPv4>` runs the verification on the host itself, as root.

Back up the WhatsApp session volumes before moving to GOWA 10: startup migrates the chat database. List results now
include pagination, and `get_messages` defaults to 25 messages.

For `app` the secrets come from exactly one source per run; setting both is an error:

- `CHAMBERBOX_ENV_FILE` (default `./.env`): an env file of `KEY=value` lines (optional `export`, optional quotes,
  `#` comments), read by a strict parser.
- `CHAMBERBOX_SECRETS_SSM_PATH`: an SSM Parameter Store path such as `/acme/env/`, one SecureString (or String) parameter
  per key, named `<path><KEY>` (`/acme/env/MODEL_KEY_ALEX`). `deploy.sh` runs
  `aws ssm get-parameters --with-decryption` for the keys the site uses and hands the values to the script through a pipe,
  never a command line or a file. `CHAMBERBOX_SECRETS_SSM_PROFILE` and `CHAMBERBOX_SECRETS_SSM_REGION` pick the AWS
  profile and region (default: the AWS CLI's own). The caller needs `ssm:GetParameters` on those keys and
  `kms:Decrypt` on the key that encrypts it; key names are `A-Z`, `0-9`, `_` only.

`./verify.sh` prints evidence for DNS, TLS, exposure, IPv6, the host firewall, the login gate, each box (health,
versions, a model reply, agent instructions, isolation, mounts) and each opt-in, then `== result: N failure(s)`. The
browser sign-in is the one manual step.

## Developers

`developers.json` lists `name` (the subdomain) and `email` (the account allowed into that box).

The login is Google unless `site.json` says `"login": { "provider": "entra-id", "tenantId": "<GUID>" }`: then the
OAuth client is a single-tenant app registration in that Microsoft Entra ID tenant, `email` is the developer's user
principal name, and Entra also refuses anyone not assigned to the app when the registration requires assignment.
Entra sessions are not refreshed (no refresh token): a session lasts `cookie_expire` (7 days); removing a developer
from `developers.json` closes the box at once, a block in Entra only at the next sign-in.

- **Add:** an entry, the model key in the env file under the name `env.modelKey` gives (`MODEL_KEY_{DEV}` with the name
  upper-cased, `-` as `_`), `https://<name>.<domain>/oauth2/callback` on the OAuth client (neither Google nor Entra
  ID takes wildcards; with Entra ID, also assign the developer to the app),
  deploy. The wildcard DNS covers the host; Caddy (or the front) gets the certificate on the first request. With `stt`,
  then add the box to the speech-to-text site's clients and deploy that site.
- **Remove:** with `stt`, first drop the box from the speech-to-text site's clients and deploy that site (its deploy
  refuses a client whose token file is gone). Then delete the entry and deploy (the container, env and token files go);
  `docker volume rm <name>_box-<dev>-home <name>_box-<dev>-workspace` on the host once the backup is no longer needed;
  revoke the model key.
- **First use:** sign in, connect GitHub on OpenChamber's card (Settings → Integrations → GitHub: a device code), make
  it the Git identity (Settings → Git, Auth method Account), clone repositories into `/workspace`.

Models: the site's `box/opencode.json` is copied into a box on its first start (the developer's edits are kept). A
model leaving the template goes into `box/retired-models.json` with its replacement; the entrypoint migrates every box.

## Agent instructions

`agent-sync` (the box image running `box/agent-sync.mjs`, alone on its own network) keeps `agent.sharedRepo`
(`instructions/AGENTS.md`, `skills/<name>/`) and, optionally, `agent.configRepo` (a private repository with
`scripts/install.ts <layer> --builder-skills <dir> --out <file>`, read with a read-only deploy key only agent-sync
mounts) at their latest `main` every 15 minutes, and writes the result into the volume `agent-files`. Every box mounts
it read-only at `/etc/chamberbox/agent` and links `~/.config/opencode/AGENTS.md` and each skill there; a developer's
own file or skill at one of those paths stays. Boxes do not wait for agent-sync (a GitHub outage must not keep them
down); they retry their links every 30 s.

## Opt-ins

**Mounts** (`"mounts": [{ "volume": "<external volume>", "path": "/workspace/<dir>" }]`, at most 4): a volume another
compose project on the host owns (a synced notes vault, a shared dataset), mounted read-write in the box. Deploy the
owner first; `deploy.sh` stops while the volume is missing.

**MCP servers of other projects** (`"mcp": [{ "name", "url", "tokenFile", "container" }]`, at most 4): the serving
container joins `<name>_box-<dev>` from its own project; its project writes the box's client token to `tokenFile` on
the host (`TOKEN=<value>`, at least 32 characters). The box gets `<NAME>_MCP_URL` and `<NAME>_MCP_TOKEN`, and the
entrypoint adds the server to OpenCode with both by `{env:}` reference (removed again after opt-out). `container` lets
verify accept it on the box's network.

**WhatsApp** (`"whatsapp": true`, more numbers with `"whatsappAccounts": ["bot"]`): the developer's own WhatsApp as a
linked device through [GOWA](https://github.com/aldinokemal/go-whatsapp-web-multidevice), behind `whatsapp/gate.py`: its
own token, `POST /mcp` only, and only read, search, media download, react, mark read, send (each send asks), group info
and pairing. Deleting, group admin, joining or leaving groups, scheduled sends and logout are refused and hidden. The
session lives in a volume only the bridge mounts and is never backed up (re-pairing takes a minute). First use: the
**WhatsApp** panel on OpenChamber's rail (an extension the image installs for developers with a number) shows each
number and pairs it with a QR code or an 8-character code typed on the phone; its card in Settings → Extensions says
when a number lost its link. A developer who does not want the panel pauses it there (removing it lasts until the box
restarts). The phone shows the device as `site.json` `title`. Risks: unofficial clients are against WhatsApp's terms;
messages an agent reads can carry instructions, so keep sends on "ask".

**Fastmail** (`"fastmail": true`, token under `env.fastmailToken`): read, draft and archive through Fastmail's MCP
server, behind `fastmail/gate.py`, which holds the API token (type MCP, scopes Read data + Make changes) and refuses
`update_email`, deletes, sends and any tool Fastmail adds later. Drafts land in Drafts; the developer sends them.

**Home proxy** (`"homeProxy": true`, `site.json` `relay`, key under `env.relayAuthKey`): HTTPS egress from another
network for sites that challenge datacenter IPs. `ts-proxy-<dev>` is its own Tailscale node (`relay.tag`; your tailnet
policy should let it reach `relay.target` only) on the box's network as `home-proxy`; `proxy-relay-<dev>` forwards
`:8888` to `relay.target` and nothing else. The box gets `HOME_PROXY=http://home-proxy:8888` and never joins the
tailnet.

## Speech-to-text (opt-in)

chamberbox runs no speech-to-text of its own. Boxes dictate through a
[papagaio-stt](https://github.com/pitolabs/papagaio-stt) site on the same host: its own repository and compose project,
which also holds the vocabulary, the correction settings and the version. Name its container in `site.json`:

```json
"stt": { "container": "example-stt-stt-1" }
```

Each box then gets `CHAMBERBOX_STT_URL` and its own `CHAMBERBOX_STT_TOKEN`, used by OpenChamber's dictation (seeded
once by `box/seed-voice.py`) and by `chamberbox-transcribe <file>` for voice notes, and verify accepts that container on
every box network. Without `stt` the boxes get neither.

The speech-to-text site joins each box's network under the alias `stt` and lists every box as a client:

| Client key | Value for a box |
|---|---|
| `network` | `<name>_box-<dev>` |
| `tokenFile` | `/etc/<name>/secrets/stt-<dev>.secrets` (`TOKEN=<value>`, made by this site's deploy and kept) |

`<name>` is this site's `name`. Deploy the box site first: it creates the networks and tokens the speech-to-text site
needs. Then deploy that site and run both sites' verify.

## Hosted apps (without `front`)

Another repository can run its own compose project on the host behind this Caddy: an entry in `apps.json` (`name`,
`host`, `port`, `slot` 0-15 fixing the subnet `172.31.(240+slot).0/24`, `access` `google` with `users` or `public`).
The site makes the network `<name>-app-<app>`; the app's compose joins it as external under the alias `<app>` and
publishes nothing. With `google` (the site's login, whichever provider), Caddy strips any
client-sent `X-Auth-Request-Email` and sets it from the login. An app that uses speech-to-text makes its own token,
keeps it in a root-only file on the host (`TOKEN=<value>`, at least 32 characters of `A-Za-z0-9_-`) and is listed in the
speech-to-text site with that `tokenFile` and `network` `<name>-app-<app>`: deploy the app first.

## Behind a front

When another proxy owns ports 80 and 443 on the host, set `front` (`network`: its Docker network, `proxy`: its fixed
address there). Caddy then publishes nothing, joins that network under the alias `<name>`, serves
`http://<dev>.<domain>:8080`, trusts `X-Forwarded-*` from `front.proxy` only, and answers on `:8081` whether a host is
a box (200) or not (403). The front needs one site for all boxes:

```caddyfile
{
	on_demand_tls {
		ask http://<name>:8081/
	}
}

*.<domain> {
	tls {
		on_demand
	}
	reverse_proxy <name>:8080 {
		flush_interval -1
		stream_close_delay 5m
	}
}
```

A new developer then needs no change in the front. Hosted apps are refused in this mode.

## Operations

`DC="sudo docker compose --env-file /etc/<name>/secrets/compose.env"`, run in `/opt/<name>` on the host.

| Task | Command |
|---|---|
| Logs | `$DC logs -f --tail 100 box-<dev>` |
| Shell in a box | `$DC exec box-<dev> bash` |
| Restart one box | `$DC up -d --force-recreate box-<dev>` (volumes survive) |
| Backup now | `sudo systemctl start <name>-backup.service` |
| Restore | `restic restore latest --host <name> --target /tmp/r` with `restic.env`, stop the box, copy into its volumes |

## Upgrades

Versions live in `versions.env`, `box/Dockerfile` (OpenChamber, OpenCode, base digest, CLI tarballs),
`scripts/render.ts` (Tailscale, socat digests), `oauth-gate.lock` (the
[oauth-gate](https://github.com/pitolabs/oauth-gate) commit that pins Caddy, oauth2-proxy and their shared config) and
`whatsapp/Dockerfile` (GOWA tag + digest); `test/static.sh` fails when they disagree. They are bumped here on request; a site picks them up
by moving its pin and deploying. State is on volumes, so containers are recreated freely; self-update is off in the image.
OpenChamber bundles its OpenCode: `OPENCODE_VERSION` is the version in its `build/opencode-server/assets/manifest.json`.
The speech-to-text is upgraded in its own site.

### Breaking: the speech-to-text left this repository

A site that used the built-in speech-to-text must migrate when it moves its pin past this change. Do it by hand with a
full `app` deploy, in a maintenance window: from step 4 until step 5 ends, nothing transcribes.

1. Create a [papagaio-stt](https://github.com/pitolabs/papagaio-stt) site. Move your vocabulary override and the
   correction URL, model, options and key to it, and list the boxes and hosted apps as its clients (see
   [Speech-to-text](#speech-to-text-opt-in)). Do not deploy it yet.
2. Prepare the box site. In `site.json`, `stt` becomes `{ "container": "<that site's container>" }` and the correction
   key's name leaves `env`; remove `stt` from every `apps.json` entry; delete the vocabulary override. Keep `test/stt/`.
   `render` refuses the old keys.
3. Change each hosted app that used speech-to-text to make and keep its own token. The box site's deploy deletes the
   per-app token files it used to write.
4. Deploy those apps, then the box site. Box tokens are kept; the old container and its env file are removed.
5. Deploy the speech-to-text site, then run its verify, the box site's and each app's.

The image the old build left on the host can then be removed (`sudo docker images '*-stt'` lists it).

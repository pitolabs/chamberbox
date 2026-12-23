# Reference

Every key of `site.json` and `developers.json`, what the renderer generates, the security model and the repository
layout. How to use them: the [guide](guide.md).

## `site.json`

`scripts/render.ts` `validateSite` refuses an unknown key, a missing required key or a bad value, naming the key.
`{DEV}` in an env template is the developer name upper-cased with `-` as `_`.

|Key|Type, rule|What it sets|
|---|---|---|
|`name` (required)|`^[a-z][a-z0-9-]{1,30}$`|compose project, `/opt/<name>`, `/etc/<name>/secrets`, `<name>-backup.*`, `<name>-box-fw.service`, `<name>-restic-cache`, restic host tag, `<name>-app-<app>` networks, `<name>-<dev>-proxy` nodes, the deploy key title `<name> agent-sync`|
|`title`|1-31 letters, digits, spaces, `._-`; default `name`|the WhatsApp linked-device label|
|`domain` (required)|host name|boxes at `https://<dev>.<domain>`|
|`adminUser` (required)|`^[a-z_][a-z0-9_-]{0,31}$`|ssh user on the host (sudo; owns `/opt/<name>`)|
|`host`|DNS name or IPv4|the Docker host; `CHAMBERBOX_HOST` overrides; a name is resolved with `dig`|
|`boxMemory` (required)|`^[0-9]+[mg]$`|each box's `mem_limit`|
|`front`|`{ "network", "proxy" }`: a Docker network name and an IPv4|Caddy behind another proxy (guide, "Behind a front")|
|`login`|`{ "provider": "google" }` (default) or `{ "provider": "entra-id", "tenantId": "<GUID>" }`|who signs developers in: any Google account, or the accounts of one Microsoft Entra ID tenant (login email = the user principal name)|
|`env.oauthClientId`, `env.oauthClientSecret` (required)|env key names|the Google OAuth client, or the tenant's single-tenant app registration|
|`env.modelKey` (required)|env key name containing `{DEV}`|each developer's model key|
|`env.fastmailToken`, `env.relayAuthKey`|env key names; required when a developer has `fastmail` / `homeProxy`; without `{DEV}` only when exactly one developer uses the feature|Fastmail API token, Tailscale auth key|
|`model.keyEnv` (required)|`^[A-Z][A-Z0-9_]*$`|the variable the box's OpenCode config reads its key from|
|`stt`|`{ "container": "<name>" }`, the name `^[a-z0-9][a-z0-9_.-]{0,62}$`|the container of a [papagaio-stt](https://github.com/pitolabs/papagaio-stt) site on the same host: each box gets `CHAMBERBOX_STT_URL` and its own token, and verify accepts that container on every box network; absent = neither|
|`agent.sharedRepo` (required)|https git URL|shared instructions and skills|
|`agent.configRepo`, `agent.layer`|both or neither; `git@github.com:<owner>/<repo>.git`|config repository and the layer its installer builds|
|`relay`|`{ "target": "<ipv4>:<port>", "tag": "tag:…" }`; required with `homeProxy`|home-proxy relay target and Tailscale tag|
|`blockedNetworks`|IPv4 CIDR list, default `[]`|one `DOCKER-USER` DROP per network for traffic from boxes|
|`unreachable`|`<ipv4>:<port>` list, default `[]`|verify proves every box fails to connect to each|
|`homeAliases`|paths `/home/<dir>` other than `/home/box`, default `[]`|each box's home volume also mounted there (paths an older image wrote into configs)|

The restic keys have fixed names in the secrets source (env file or SSM parameters): `RESTIC_AWS_ACCESS_KEY_ID`,
`RESTIC_AWS_SECRET_ACCESS_KEY`, `RESTIC_PASSWORD`, `RESTIC_S3_BUCKET`, `RESTIC_S3_REGION`.

## `developers.json`

A list of at most 32 developers:

|Key|Rule|Effect|
|---|---|---|
|`name` (required)|`^[a-z][a-z0-9-]{1,30}$`|subdomain, service and volume names|
|`email` (required)|one address|the only account admitted to the box (with Entra ID, its user principal name)|
|`whatsapp`, `whatsappAccounts`|boolean; at most 4 names `^[a-z][a-z0-9]{1,15}$`|GOWA bridges behind the gate|
|`fastmail`|boolean|the Fastmail gate|
|`homeProxy`|boolean|Tailscale node + relay, `HOME_PROXY`|
|`mounts`|at most 4 `{ "volume", "path" }`; `path` matches `^/workspace/[a-z0-9][a-z0-9._/-]*$`, not under `/workspace/whatsapp`, unique|external volumes in the box (`mount-<dev>-<i>`)|
|`mcp`|at most 4 `{ "name", "url", "tokenFile", "container"? }`; `name` `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, 2 to 31 characters, not `fastmail`, `stt`, `caddy` or `whatsapp…`; `url` `http://…`; `tokenFile` absolute|`<NAME>_MCP_URL` / `<NAME>_MCP_TOKEN` (`my-notes`: `MY_NOTES_…`), an OpenCode MCP server|

`apps.json` (hosted apps, only without `front`): `name`, `host`, `port`, `slot` (0-15), `access` (`google` with
`users`: behind the site's login, whichever provider; or `public`). An app may not be named like a service or a
developer's `mcp` server.

## Generated files

`bun scripts/render.ts [--site <dir>] [--out <dir>]` writes, none of them committed:

|File|Content|
|---|---|
|`docker-compose.yml`|the project: caddy, oauth2-proxy, agent-sync, one box per developer, opt-in sidecars|
|`Caddyfile`|one site per box (and per hosted app); with `front`, plain-HTTP sites on `:8080` and the ask site on `:8081`|
|`developers.emails`|oauth2-proxy's allowlist|
|`site.env`|`NAME`, `MODEL_KEY_ENV`, `STT` (`1` with `stt`, else `0`), `AGENT_CONFIG`, `BLOCKED_NETWORKS`, sourced by the host scripts|
|`systemd/<name>-backup.service`, `.timer`, `<name>-box-fw.service`|nightly backup at 02:20 UTC; the host firewall before Docker|

Subnets, inside the host firewall's 172.31.128.0/17: edge `.128`, boxes `.129`-`.160`, agent-sync `.193`, hosted apps
`.240`-`.255`.

## Security model

- **Login:** each developer signs in on their own host; `/oauth2/*` there is oauth2-proxy, the callback is
  `https://<dev>.<domain>/oauth2/callback`, the session cookie host-only. Each box's site calls
  `/oauth2/auth?allowed_emails=<owner>`, so another developer's account is refused. OpenChamber's own password is off:
  the box listens only on its private network, which only Caddy and the box's own sidecars share.
- **Isolation:** every box is alone on its own bridge network with Caddy, its own sidecars and, with `stt`, the
  speech-to-text container (reached with the box's own token; its routes and hardening are that project's); it cannot
  reach other boxes or oauth2-proxy. `host-firewall.sh` drops traffic from 172.31.128.0/17 to the
  host and to each `blockedNetworks` entry. Boxes run as uid 1000 with `cap_drop: ALL`, `no-new-privileges`, memory and
  PID limits, no Docker socket, and mount only their own volumes (plus their `mounts`).
- **Internet:** boxes have normal outbound access: they are development machines.
- **Secrets:** `/etc/<name>/secrets` (root 0700/0600), written by `render-secrets.sh` from values piped over ssh stdin.
  A box's env file holds only its own model key, speech-to-text token (with `stt`) and gate tokens. Gate credentials
  (GOWA's, the Fastmail token) never reach a box. `stt-<dev>.secrets` holds the box's speech-to-text token for the
  speech-to-text site to read.
- **Exposure:** only Caddy publishes ports, and none with `front`.

## Box environment

User `box` (uid 1000), home `/home/box` and `/workspace` on volumes; agent files read-only at `/etc/chamberbox/agent`.
Commands: `chamberbox-transcribe`. Files: `/run/chamberbox/whatsapp.json` (the WhatsApp numbers and gate tokens for the
extension's service, 0600, not on a volume). Variables:
`OPENCHAMBER_LAN_URL`, `CHAMBERBOX_STT_URL` and `CHAMBERBOX_STT_TOKEN` (with `stt`), `CHAMBERBOX_MODEL_KEY_ENV`, `<model.keyEnv>`,
`CHAMBERBOX_MCP_SERVERS`, `WHATSAPP[_<ACCOUNT>]_MCP_URL` / `_TOKEN`, `FASTMAIL_MCP_URL` / `_TOKEN`, `<NAME>_MCP_URL` /
`_TOKEN`, `HOME_PROXY`.

## Repository

|Path|Purpose|
|---|---|
|`site.json`, `developers.json`, `apps.json`|the example site|
|`scripts/render.ts`|validation and rendering; image pins|
|`oauth-gate.lock`, `scripts/oauth-gate.sh`|the pinned [oauth-gate](https://github.com/pitolabs/oauth-gate) commit (Caddy and oauth2-proxy images, shared config and Caddy snippets) and its installer into `oauth-gate/`|
|`scripts/site.sh`|runs a site: overlay, render, `check`/`app`/`verify` or `release-check`/`release-local` on the host|
|`deploy.sh`, `render-secrets.sh`|laptop-side deploy; host-side secret rendering (fails closed)|
|`host-firewall.sh`, `backup.sh`|box-to-host block; nightly restic backup|
|`verify.sh`, `test/box-probe.sh`|acceptance against the live host|
|`box/`|box image: Dockerfile, entrypoint, agent-sync and link-agent, the WhatsApp extension (`extensions/whatsapp`, `whatsapp-extension.mjs`), voice seeding, example OpenCode config|
|`whatsapp/`, `fastmail/`|gate images|
|`test/`|renderer tests, `static.sh`, `app-gate.sh`, `front.sh` (with `fixtures/front`), `site-check.sh`|

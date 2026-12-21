<p align="center"><img src="docs/hero.svg" alt="chamberbox: one gated, isolated OpenChamber box per developer, behind Google login, on one Docker host" width="100%"></p>

<p align="center">
  <a href="https://github.com/pitolabs/chamberbox/actions/workflows/ci.yml"><img src="https://github.com/pitolabs/chamberbox/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

# 👋 Welcome to chamberbox

chamberbox gives each developer on a team their own coding-agent box in the browser, at `https://<dev>.<your domain>`:
an [OpenChamber](https://github.com/openchamber/openchamber) web UI (also usable from a phone) driving
[OpenCode](https://opencode.ai), in a container only that developer's Google or Microsoft account opens. *Can I leave an agent
working on a pull request from my phone and pick it up on my laptop?* Yes: the box keeps running, with its own home,
workspace and model key. You describe your team in two JSON files; chamberbox renders, deploys and verifies the rest
on one Docker host.

## ✨ What you get

- 🔒 **One login per box**: Caddy + oauth2-proxy (Google, or one Microsoft Entra ID tenant); each box admits exactly its owner's e-mail, on its own host,
  with a host-only cookie.
- 📦 **Real isolation**: every box alone on its own Docker network, uid 1000, `cap_drop: ALL`, no Docker socket, memory
  and PID caps; a host firewall keeps boxes off the host and off private networks you name.
- 🔑 **A model key per developer**: each box holds only its own key, so one developer is revoked without touching the
  others; any OpenAI-compatible gateway works.
- 🎙️ **Speech-to-text built in**: one shared Parakeet Ultra container on CPU for dictation and voice notes in 25 languages,
  with an optional LLM pass that fixes your team's jargon.
- 🛡️ **Gated integrations (opt-in)**: the developer's own WhatsApp (linked device, paired from a panel in OpenChamber)
  and Fastmail through allowlist gates that refuse deletes and admin actions; MCP servers and volumes from other
  projects on the host.
- 🧠 **Shared agent instructions**: one service keeps your instructions and skills repositories current and mounts them
  read-only in every box.
- 🌐 **Owns the edge or sits behind one**: Caddy on 80/443 with automatic HTTPS, or `front` mode behind a proxy that
  already owns them, with on-demand certificates for box hosts only.
- 💾 **Nightly backups**: restic to S3 of every home and workspace volume, certificates and secrets.

## 🪶 Why it is light

- **One host, one compose project**: no Kubernetes, no database; state is Docker volumes.
- **Small surface**: a TypeScript renderer, a handful of shell scripts and three small Python gates; every
  third-party image pinned by digest, every model file by sha256.
- **Private by construction**: audio never leaves the host (only text, and only when you turn the correction pass
  on); secrets travel over ssh stdin, never argv, and live root 0600 on the host.
- **Verified, not assumed**: `verify` checks DNS, TLS, the login gate, isolation, every opt-in and secret permissions
  against the live host, and ends with a failure count.

## 🚀 Quick start

You need a Docker host you can ssh into with sudo, a wildcard DNS record `*.<domain>` pointing at it, a Google OAuth
client, an S3 bucket for backups, and `bun`, `jq`, `rsync` and `dig` on your laptop. A site is a directory (usually
its own private repository) with two files:

```jsonc
// site.json
{
	"name": "acmebox",
	"domain": "box.example.com",
	"adminUser": "admin",
	"host": "203.0.113.10",
	"boxMemory": "6g",
	"env": { "oauthClientId": "OAUTH2_PROXY_CLIENT_ID", "oauthClientSecret": "OAUTH2_PROXY_CLIENT_SECRET", "modelKey": "MODEL_KEY_{DEV}" },
	"model": { "keyEnv": "MODEL_API_KEY" },
	"agent": { "sharedRepo": "https://github.com/pitolabs/builder-skills.git" }
}
```

```json
[{ "name": "alex", "email": "alex@example.com" }]
```

(`developers.json`). Keep the secrets (`OAUTH2_PROXY_CLIENT_ID`, `OAUTH2_PROXY_CLIENT_SECRET`, `MODEL_KEY_ALEX`,
`RESTIC_AWS_ACCESS_KEY_ID`, `RESTIC_AWS_SECRET_ACCESS_KEY`, `RESTIC_PASSWORD`, `RESTIC_S3_BUCKET`, `RESTIC_S3_REGION`)
in one of two places: an env file, or SSM Parameter Store, one parameter per key under a path such as
`/acme/env/`. Add `https://alex.box.example.com/oauth2/callback` to the OAuth client, then from a checkout of this
repository:

```bash
scripts/site.sh ../acmebox check                                 # render and validate
CHAMBERBOX_ENV_FILE=~/acme.env scripts/site.sh ../acmebox app      # deploy, secrets from an env file
CHAMBERBOX_SECRETS_SSM_PATH=/acme/env/ scripts/site.sh ../acmebox app   # deploy, secrets from SSM
scripts/site.sh ../acmebox verify                                # prove it, against the live host
```

Exactly one source is used per run; setting both variables is an error.

Then open `https://alex.box.example.com`, sign in, and connect GitHub on OpenChamber's Integrations card. Your site
also provides the boxes' OpenCode config (`box/opencode.json`, pointing at your model gateway with
`{env:MODEL_API_KEY}`); the guide shows how a site pins a commit of chamberbox so upgrades are one reviewed change.

## 📚 Learn more

| | |
|---|---|
| 🧭 [Guide](docs/guide.md) | Running a site: the site repository, deploys, developers, every opt-in, operations, upgrades |
| 📖 [Reference](docs/reference.md) | Every `site.json` and `developers.json` key, the generated files, the security model, the repository layout |
| 🎙️ [Speech-to-text](stt/README.md) | Why Parakeet, every measurement, the correction pass and its evaluation |
| 🤝 [Contributing](CONTRIBUTING.md) | Setup, hooks, checks, neutral names |
| 🔐 [Security](SECURITY.md) | Reporting a vulnerability privately |

## ⚠️ Before you adopt

- **arm64 host, Docker with the iptables backend**: the box image downloads arm64 builds of its CLI tools (CI builds
  and smoke-tests it on arm64), and the host firewall uses the `DOCKER-USER` chain, which the nftables backend does not
  have.
- **Google or Microsoft Entra ID login**: `site.json` `login` picks one; another provider needs a case in
  `scripts/render.ts` (`renderLoginEnv`) and in `verify.sh`.
- **WhatsApp is an unofficial linked device**: against WhatsApp's terms, a linked number could be banned. It is
  off unless a developer opts in.

## 💬 Who made it and why

Built for a small team that wanted agent boxes they can reach from anywhere without handing anyone the server; the
maintainers run it in production. MIT licensed ([LICENSE](LICENSE)); not affiliated with OpenChamber or OpenCode.
Issues and pull requests are welcome.

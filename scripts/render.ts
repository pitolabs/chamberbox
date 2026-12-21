#!/usr/bin/env bun
// Renders a site (site.json, developers.json, apps.json) into the files deploy.sh ships: docker-compose.yml,
// Caddyfile, developers.emails, site.env and the systemd units. None of them is committed.
//   Usage: bun scripts/render.ts [--site <dir>] [--out <dir>]   (both default to the repository root)
//
// Isolation model (one box per developer):
// - box-<dev> sits alone on its own bridge network box-<dev> (172.31.(129+i).0/24). Caddy is the only other
//   member, so a box cannot reach another box, oauth2-proxy, or anything but Caddy and the internet.
// - Each developer signs in on their own host: <dev>.<domain>/oauth2/* is oauth2-proxy (the site's login: Google, or
//   Microsoft Entra ID), the callback is https://<dev>.<domain>/oauth2/callback, and the session cookie is host-only.
// - <dev>.<domain> passes Caddy's forward_auth only for that developer's own login email (oauth2-proxy's
//   allowed_emails query parameter), so a valid login for one box never opens another.
// - host-firewall.sh drops every packet from 172.31.128.0/17 to the host itself (sshd, Docker API), and to each of the
//   site's blockedNetworks.
//
// Behind another proxy ("front" in site.json): Caddy publishes nothing. The front ends TLS, forwards every box host
// over the external network <front.network> to this Caddy (alias <name>) on :8080, and asks :8081 before it gets a
// certificate for a host (200 for a box, 403 otherwise). X-Forwarded-* is trusted from <front.proxy> only.
//
// Mounts (opt-in per developer, "mounts"): external Docker volumes another project owns, mounted under /workspace.
// deploy.sh refuses to continue while one is missing.
//
// MCP servers of other projects (opt-in per developer, "mcp"): the box gets <NAME>_MCP_URL here and <NAME>_MCP_TOKEN in
// its env file (render-secrets.sh copies it from the tokenFile on the host). The serving container joins the box's
// network from its own compose project.
//
// Home proxy (opt-in per developer, "homeProxy": true): reach selected sites from another network (site.json "relay")
// because some WAFs challenge datacenter IPs. ts-proxy-<dev> is a separate Tailscale node (relay.tag; the tailnet
// policy should let it reach relay.target only), sitting on box-<dev> under the alias home-proxy. proxy-relay-<dev>
// runs in its namespace and forwards :8888 to relay.target, nothing else, so the box gets
// HOME_PROXY=http://home-proxy:8888 and still has no tailnet route.
//
// WhatsApp (opt-in per developer, "whatsapp": true): whatsapp-<dev> links the developer's own WhatsApp as a linked
// device (GOWA, whatsmeow) and holds that session in its own volume; the box never sees it. It sits on box-<dev> under
// the alias whatsapp, where only its gate (:8080, the box's token, a tool/action allowlist) is reachable; GOWA itself
// listens on 127.0.0.1. Downloaded media land in whatsapp-<dev>-media, which the box mounts at /workspace/whatsapp/media.
// More numbers ("whatsappAccounts": ["bot"]): each gets its own bridge whatsapp-<dev>-<account> (own GOWA credential,
// gate token, session and media volumes), alias whatsapp-<account>, media at /workspace/whatsapp/<account>/media.
// The box-side pairing is the extension in box/extensions/whatsapp.
//
// Fastmail (opt-in per developer, "fastmail": true): fastmail-<dev> holds the developer's Fastmail MCP API token and
// is the box's only way to https://api.fastmail.com/mcp. Its gate (:8080, the box's token) forwards read and draft
// tools only: Fastmail's "Make changes" scope (needed for drafts) also allows deleting and moving mail, so those are
// refused here. It sits on box-<dev> under the alias fastmail; the box never holds the Fastmail token.
//
// Speech-to-text (every developer): one shared stt container (stt/, Parakeet Ultra int8 on CPU) serves an OpenAI-compatible
// /v1/audio/transcriptions to every box: OpenChamber's dictation ("server" provider) and chamberbox-transcribe (WhatsApp
// voice notes). It sits on every box network under the alias stt, like Caddy, and serves that one route, each box with
// its own token; it holds no volume and no secret but those tokens (and the optional correction key), and downloads
// nothing at run time.
//
// Agent instructions (every developer): one agent-sync service (the box image, box/agent-sync.mjs) keeps the shared
// repository (agent.sharedRepo, public) and, optionally, a config repository (agent.configRepo, private, a read-only
// deploy key that only this service holds) at their latest main and writes the instructions into the volume
// agent-files. Every box mounts that volume read-only at /etc/chamberbox/agent and only links OpenCode's paths to it,
// so no box needs GitHub access for it and none can change it. agent-sync sits alone on its own network.
//
// Hosted apps (apps.json, only without "front"): services from other repos that run on this host as their own compose
// project. The site owns Caddy and the network <name>-app-<app> (172.31.(240+slot).0/24, inside the host-firewall
// range), which only Caddy joins from here; the app's own compose joins it as external under the alias <app>. Caddy
// serves https://<host> either behind the site's login for listed developers or public (the app authenticates). Boxes get
// oom_score_adj 500, so an out-of-memory host kills a box's build before an app.
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Who signs developers in. Google: any Google account (oauthClient is a Google OAuth client). Entra ID: the accounts of
 * one Microsoft tenant (oauthClient is a single-tenant app registration there); the login email is the user principal
 * name, which a work account always has (its `email` claim is empty without a mailbox).
 */
export type Login = { provider: "google" } | { provider: "entra-id"; tenantId: string };

/** A site: every value that differs between two deployments of chamberbox. See README "Site reference". */
export interface Site {
	/** Host-side names: /opt/<name>, /etc/<name>/secrets, compose project <name>, <name>-backup.*, … */
	name: string;
	/** Human name (the WhatsApp linked-device label). */
	title: string;
	/** Boxes live at https://<dev>.<domain>. */
	domain: string;
	/** The ssh user on the host (sudo, owner of /opt/<name>). */
	adminUser: string;
	/** DNS name or IPv4 of the Docker host; CHAMBERBOX_HOST overrides. */
	host?: string;
	/** Memory cap of each box (compose mem_limit). */
	boxMemory: string;
	/** Another proxy owns ports 80 and 443 on the host: Caddy serves plain HTTP behind it. */
	front?: { network: string; proxy: string };
	/** The login provider; default Google. */
	login: Login;
	/** Names of keys in the laptop env file. {DEV} is the developer name upper-cased, "-" as "_". */
	env: {
		oauthClientId: string;
		oauthClientSecret: string;
		modelKey: string;
		sttFixKey?: string;
		fastmailToken?: string;
		relayAuthKey?: string;
	};
	/** The variable a box's OpenCode config reads its model key from. */
	model: { keyEnv: string };
	/**
	 * The speech-to-text correction pass (an OpenAI-compatible chat completions URL and model), optionally with the
	 * worked examples (fewShot) and a reasoning_effort for the model; stt/README.md has the measurements behind them.
	 */
	stt?: { fixUrl: string; fixModel: string; fewShot?: boolean; reasoningEffort?: string };
	agent: { sharedRepo: string; configRepo?: string; layer?: string };
	relay?: { target: string; tag: string };
	blockedNetworks: string[];
	unreachable: string[];
	homeAliases: string[];
}

export interface Mount {
	/** An external Docker volume another project owns. */
	volume: string;
	/** Where the box mounts it, under /workspace. */
	path: string;
}

export interface Mcp {
	name: string;
	url: string;
	/** A file on the host with a line TOKEN=<value>; render-secrets.sh copies the value into the box's env file. */
	tokenFile: string;
	/** A container of another compose project allowed on the box's network. */
	container?: string;
}

export interface Developer {
	name: string;
	email: string;
	/** Give the box HOME_PROXY: HTTPS egress through site.json's relay (Tailscale node + TCP relay). */
	homeProxy?: boolean;
	/** Link the developer's WhatsApp (GOWA bridge + allowlist gate) and give the box MCP access to it. */
	whatsapp?: boolean;
	/** More WhatsApp numbers for the same box, one bridge each (needs "whatsapp": true). */
	whatsappAccounts?: string[];
	/** Give the box read, draft and archive access to the developer's Fastmail (MCP, through an allowlist gate). */
	fastmail?: boolean;
	/** External volumes mounted under /workspace. */
	mounts?: Mount[];
	/** MCP servers of other projects on this host. */
	mcp?: Mcp[];
}

export const CADDY_IMAGE =
	"caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0";
export const TAILSCALE_IMAGE =
	"tailscale/tailscale:v1.104.7@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4";
export const OAUTH2_PROXY_IMAGE =
	"quay.io/oauth2-proxy/oauth2-proxy:v7.15.5@sha256:8498b0d0ef0a7b29686414000a08aee467f02d0299c9ed1e006a8f33fc017916";
export const SOCAT_IMAGE =
	"alpine/socat:1.8.1.3@sha256:5aa280c6fc5bee94dbd2bbdf2a58d30f50396eaa110be84b03636945b157ae68";
export const HOME_PROXY_URL = "http://home-proxy:8888";
const WHATSAPP_ACCOUNT = /^[a-z][a-z0-9]{1,15}$/;
const MAX_WHATSAPP_ACCOUNTS = 4;
const MAX_MOUNTS = 4;
const MAX_MCP = 4;
export const FASTMAIL_URL = "http://fastmail:8080/mcp";
export const STT_URL = "http://stt:8000/v1";
// Subnet plan inside the host-firewall range 172.31.128.0/17: edge .128, boxes .129-.160, agent-sync .193, hosted apps
// .240-.255. The other /24s are free for other projects on the same host whose networks boxes must not reach either.
// 32 developers keep the box ranges from overlapping.
const MAX_DEVELOPERS = 32;
const APP_SLOTS = 16;
/** Service names on networks Caddy joins; an app named like one would make Caddy's upstream ambiguous. */
const RESERVED_APP_NAMES =
	/^(caddy|oauth2-proxy|stt|agent-sync|fastmail|home-proxy|whatsapp(-.*)?|(box|ts|ts-proxy|proxy-relay|fastmail|whatsapp)-.*)$/;
/** MCP names a box already uses for its own sidecars, or that would clash with their variables. */
const RESERVED_MCP_NAMES = /^(fastmail|stt|caddy|whatsapp.*)$/;
/** An OpenCode MCP server name; its variables use envKey(name) (`my-notes` -> MY_NOTES_MCP_URL). */
const MCP_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

const SITE_NAME = /^[a-z][a-z0-9-]{1,30}$/;
const HOSTNAME = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const OCTET = "(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`);
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ipv4 = (v: unknown) => typeof v === "string" && IPV4.test(v);
const cidr = (v: unknown) => {
	if (typeof v !== "string") return false;
	const [ip, bits, ...rest] = v.split("/");
	return rest.length === 0 && ipv4(ip) && /^([0-9]|[12][0-9]|3[0-2])$/.test(bits ?? "");
};
const hostPort = (v: unknown) => {
	if (typeof v !== "string") return false;
	const i = v.lastIndexOf(":");
	const port = Number(v.slice(i + 1));
	return i > 0 && ipv4(v.slice(0, i)) && /^[0-9]+$/.test(v.slice(i + 1)) && port >= 1 && port <= 65535;
};

/** Throws unless obj's keys are all in `allowed` and every key of `required` is present. */
function keys(obj: Record<string, unknown>, where: string, allowed: readonly string[], required: readonly string[]) {
	for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw new Error(`site.json: unknown key ${where}${k}`);
	for (const k of required) if (obj[k] === undefined) throw new Error(`site.json: ${where}${k} is required`);
}

export function validateSite(raw: unknown): Site {
	if (!isObject(raw)) throw new Error("site.json must be an object");
	keys(
		raw,
		"",
		[
			"name",
			"title",
			"domain",
			"adminUser",
			"host",
			"boxMemory",
			"front",
			"login",
			"env",
			"model",
			"stt",
			"agent",
			"relay",
			"blockedNetworks",
			"unreachable",
			"homeAliases",
		],
		["name", "domain", "adminUser", "boxMemory", "env", "model", "agent"],
	);
	const bad = (key: string, rule: string): never => {
		throw new Error(`site.json: ${key} ${rule}`);
	};
	const { name, title, domain, adminUser, host, boxMemory } = raw;
	if (typeof name !== "string" || !SITE_NAME.test(name)) bad("name", `must match ${SITE_NAME.source}`);
	if (title !== undefined && (typeof title !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,30}$/.test(title)))
		bad("title", "must be 1-31 letters, digits, spaces, dots, dashes or underscores");
	if (typeof domain !== "string" || !HOSTNAME.test(domain)) bad("domain", "must be a host name");
	if (typeof adminUser !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(adminUser))
		bad("adminUser", "must match ^[a-z_][a-z0-9_-]{0,31}$");
	if (host !== undefined && !(typeof host === "string" && (HOSTNAME.test(host) || ipv4(host))))
		bad("host", "must be a DNS name or an IPv4 address");
	if (typeof boxMemory !== "string" || !/^[0-9]+[mg]$/.test(boxMemory)) bad("boxMemory", "must match ^[0-9]+[mg]$");

	let front: Site["front"];
	if (raw.front !== undefined) {
		if (!isObject(raw.front)) bad("front", "must be an object");
		const f = raw.front as Record<string, unknown>;
		keys(f, "front.", ["network", "proxy"], ["network", "proxy"]);
		if (typeof f.network !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(f.network))
			bad("front.network", "must be a Docker network name");
		if (!ipv4(f.proxy)) bad("front.proxy", "must be an IPv4 address");
		front = { network: f.network as string, proxy: f.proxy as string };
	}

	let login: Login = { provider: "google" };
	if (raw.login !== undefined) {
		if (!isObject(raw.login)) bad("login", "must be an object");
		const l = raw.login as Record<string, unknown>;
		if (l.provider === "google") keys(l, "login.", ["provider"], ["provider"]);
		else if (l.provider === "entra-id") {
			keys(l, "login.", ["provider", "tenantId"], ["provider", "tenantId"]);
			if (typeof l.tenantId !== "string" || !UUID.test(l.tenantId))
				bad("login.tenantId", "must be the tenant's id (a lower-case GUID)");
			login = { provider: "entra-id", tenantId: l.tenantId as string };
		} else bad("login.provider", 'must be "google" or "entra-id"');
	}

	if (!isObject(raw.env)) bad("env", "must be an object");
	const e = raw.env as Record<string, unknown>;
	const envKeys = ["oauthClientId", "oauthClientSecret", "modelKey", "sttFixKey", "fastmailToken", "relayAuthKey"];
	keys(e, "env.", envKeys, ["oauthClientId", "oauthClientSecret", "modelKey"]);
	// {DEV} stands for a developer: the rest must be an env key name.
	for (const k of envKeys) {
		const v = e[k];
		if (v !== undefined && !(typeof v === "string" && ENV_NAME.test(v.replaceAll("{DEV}", "X"))))
			bad(`env.${k}`, "must be an env key name (A-Z, 0-9, _, {DEV})");
	}
	for (const k of ["oauthClientId", "oauthClientSecret", "sttFixKey"])
		if (typeof e[k] === "string" && (e[k] as string).includes("{DEV}")) bad(`env.${k}`, "must not contain {DEV}");
	if (!(e.modelKey as string).includes("{DEV}")) bad("env.modelKey", "must contain {DEV}: each box has its own key");

	if (!isObject(raw.model)) bad("model", "must be an object");
	const m = raw.model as Record<string, unknown>;
	keys(m, "model.", ["keyEnv"], ["keyEnv"]);
	if (typeof m.keyEnv !== "string" || !ENV_NAME.test(m.keyEnv)) bad("model.keyEnv", `must match ${ENV_NAME.source}`);

	let stt: Site["stt"];
	if (raw.stt !== undefined) {
		if (!isObject(raw.stt)) bad("stt", "must be an object");
		const s = raw.stt as Record<string, unknown>;
		keys(s, "stt.", ["fixUrl", "fixModel", "fewShot", "reasoningEffort"], ["fixUrl", "fixModel"]);
		if (typeof s.fixUrl !== "string" || !/^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._~/-]*)?$/.test(s.fixUrl))
			bad("stt.fixUrl", "must be an https:// URL");
		if (typeof s.fixModel !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(s.fixModel))
			bad("stt.fixModel", "must be a model id");
		if (s.fewShot !== undefined && typeof s.fewShot !== "boolean") bad("stt.fewShot", "must be true or false");
		if (
			s.reasoningEffort !== undefined &&
			(typeof s.reasoningEffort !== "string" || !/^[a-z]{1,20}$/.test(s.reasoningEffort))
		)
			bad("stt.reasoningEffort", "must be a reasoning_effort level, e.g. none or low");
		if (e.sttFixKey === undefined) bad("env.sttFixKey", "is required when stt is set");
		stt = {
			fixUrl: s.fixUrl as string,
			fixModel: s.fixModel as string,
			...(s.fewShot !== undefined ? { fewShot: s.fewShot as boolean } : {}),
			...(s.reasoningEffort !== undefined ? { reasoningEffort: s.reasoningEffort as string } : {}),
		};
	} else if (e.sttFixKey !== undefined) bad("env.sttFixKey", "is only used with stt");

	if (!isObject(raw.agent)) bad("agent", "must be an object");
	const a = raw.agent as Record<string, unknown>;
	keys(a, "agent.", ["sharedRepo", "configRepo", "layer"], ["sharedRepo"]);
	if (typeof a.sharedRepo !== "string" || !/^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._-]+)+$/.test(a.sharedRepo))
		bad("agent.sharedRepo", "must be an https git URL");
	if ((a.configRepo === undefined) !== (a.layer === undefined)) bad("agent.configRepo", "and agent.layer go together");
	if (
		a.configRepo !== undefined &&
		(typeof a.configRepo !== "string" || !/^git@github\.com:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(a.configRepo))
	)
		bad("agent.configRepo", "must be git@github.com:<owner>/<repo>.git");
	if (a.layer !== undefined && (typeof a.layer !== "string" || !/^[a-z][a-z0-9-]{0,30}$/.test(a.layer)))
		bad("agent.layer", "must match ^[a-z][a-z0-9-]{0,30}$");

	let relay: Site["relay"];
	if (raw.relay !== undefined) {
		if (!isObject(raw.relay)) bad("relay", "must be an object");
		const r = raw.relay as Record<string, unknown>;
		keys(r, "relay.", ["target", "tag"], ["target", "tag"]);
		if (!hostPort(r.target)) bad("relay.target", "must be <ipv4>:<port>");
		if (typeof r.tag !== "string" || !/^tag:[a-z0-9][a-z0-9-]{0,62}$/.test(r.tag))
			bad("relay.tag", "must be tag:<name>");
		relay = { target: r.target as string, tag: r.tag as string };
	}

	const list = (key: string, ok: (v: unknown) => boolean, rule: string): string[] => {
		const v = raw[key] ?? [];
		if (!Array.isArray(v)) bad(key, "must be a list");
		for (const x of v as unknown[]) if (!ok(x)) bad(key, `${JSON.stringify(x)} ${rule}`);
		if (new Set(v as string[]).size !== (v as string[]).length) bad(key, "has duplicates");
		return [...(v as string[])];
	};
	const blockedNetworks = list("blockedNetworks", cidr, "is not an IPv4 CIDR");
	const unreachable = list("unreachable", hostPort, "is not <ipv4>:<port>");
	const homeAliases = list(
		"homeAliases",
		(v) => typeof v === "string" && /^\/home\/[a-z0-9][a-z0-9._-]*$/.test(v) && v !== "/home/box",
		"is not a path /home/<dir> other than /home/box",
	);

	return {
		name: name as string,
		title: (title as string | undefined) ?? (name as string),
		domain: domain as string,
		adminUser: adminUser as string,
		...(host !== undefined ? { host: host as string } : {}),
		boxMemory: boxMemory as string,
		...(front ? { front } : {}),
		login,
		env: Object.fromEntries(envKeys.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])) as Site["env"],
		model: { keyEnv: m.keyEnv as string },
		...(stt ? { stt } : {}),
		agent: {
			sharedRepo: a.sharedRepo as string,
			...(a.configRepo !== undefined ? { configRepo: a.configRepo as string, layer: a.layer as string } : {}),
		},
		...(relay ? { relay } : {}),
		blockedNetworks,
		unreachable,
		homeAliases,
	};
}

function validateMounts(raw: unknown, where: string): Mount[] {
	if (!Array.isArray(raw) || raw.length > MAX_MOUNTS)
		throw new Error(`${where} must be a list of at most ${MAX_MOUNTS}`);
	const paths = new Set<string>();
	return raw.map((m, j) => {
		const at = `${where}[${j}]`;
		if (!isObject(m)) throw new Error(`${at} must be an object`);
		for (const k of Object.keys(m)) if (k !== "volume" && k !== "path") throw new Error(`${at}: unknown key ${k}`);
		const { volume, path: p } = m;
		if (typeof volume !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(volume))
			throw new Error(`${at}.volume is not a Docker volume name`);
		if (
			typeof p !== "string" ||
			!/^\/workspace\/[a-z0-9][a-z0-9._/-]*$/.test(p) ||
			p.endsWith("/") ||
			/\/\.|\/\//.test(p)
		)
			throw new Error(`${at}.path must match ^/workspace/[a-z0-9][a-z0-9._/-]*$`);
		if (p === "/workspace/whatsapp" || p.startsWith("/workspace/whatsapp/"))
			throw new Error(`${at}.path must not be under /workspace/whatsapp (WhatsApp media)`);
		if (paths.has(p)) throw new Error(`${at}.path ${p} is used twice`);
		paths.add(p);
		return { volume, path: p };
	});
}

function validateMcp(raw: unknown, where: string): Mcp[] {
	if (!Array.isArray(raw) || raw.length > MAX_MCP) throw new Error(`${where} must be a list of at most ${MAX_MCP}`);
	const names = new Set<string>();
	return raw.map((m, j) => {
		const at = `${where}[${j}]`;
		if (!isObject(m)) throw new Error(`${at} must be an object`);
		for (const k of Object.keys(m))
			if (!["name", "url", "tokenFile", "container"].includes(k)) throw new Error(`${at}: unknown key ${k}`);
		const { name, url, tokenFile, container } = m;
		if (typeof name !== "string" || !MCP_NAME.test(name) || name.length < 2 || name.length > 31)
			throw new Error(`${at}.name must match ${MCP_NAME.source} (2 to 31 characters)`);
		if (RESERVED_MCP_NAMES.test(name)) throw new Error(`${at}.name ${name} is reserved for the box's own servers`);
		if (names.has(name)) throw new Error(`${at}.name ${name} is used twice`);
		names.add(name);
		if (typeof url !== "string" || !/^http:\/\/[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?(\/[A-Za-z0-9._~/-]*)?$/.test(url))
			throw new Error(`${at}.url must be an http:// URL`);
		if (typeof tokenFile !== "string" || !/^\/[A-Za-z0-9._/-]+$/.test(tokenFile))
			throw new Error(`${at}.tokenFile must be an absolute path`);
		if (
			container !== undefined &&
			(typeof container !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(container))
		)
			throw new Error(`${at}.container is not a container name`);
		return { name, url, tokenFile, ...(container !== undefined ? { container } : {}) };
	});
}

export function validate(devs: unknown, site: Site): Developer[] {
	if (!Array.isArray(devs) || devs.length === 0) throw new Error("developers.json must be a non-empty array");
	if (devs.length > MAX_DEVELOPERS) throw new Error(`at most ${MAX_DEVELOPERS} developers`);
	const names = new Set<string>();
	const out: Developer[] = devs.map((d, i) => {
		const name = (d as Developer)?.name;
		const email = (d as Developer)?.email;
		if (typeof name !== "string" || !/^[a-z][a-z0-9-]{1,30}$/.test(name)) {
			throw new Error(`developers[${i}].name must match ^[a-z][a-z0-9-]{1,30}$`);
		}
		// Hosted apps' speech-to-text tokens are stt-app-<app>.secrets / CHAMBERBOX_STT_TOKEN_APP_<APP>; a developer named
		// app-<x> would share them with app <x> (render-secrets.sh refuses it too).
		if (name.startsWith("app-"))
			throw new Error(`developers[${i}].name must not start with "app-" (hosted apps' namespace)`);
		if (typeof email !== "string" || !/^[^@\s,]+@[^@\s,]+\.[^@\s,]+$/.test(email)) {
			throw new Error(`developers[${i}].email is not one email address`);
		}
		for (const k of Object.keys(d as object))
			if (!["name", "email", "homeProxy", "whatsapp", "whatsappAccounts", "fastmail", "mounts", "mcp"].includes(k))
				throw new Error(`developers[${i}]: unknown key ${k}`);
		const homeProxy = (d as Developer)?.homeProxy;
		if (homeProxy !== undefined && typeof homeProxy !== "boolean")
			throw new Error(`developers[${i}].homeProxy must be true or false`);
		const whatsapp = (d as Developer)?.whatsapp;
		if (whatsapp !== undefined && typeof whatsapp !== "boolean")
			throw new Error(`developers[${i}].whatsapp must be true or false`);
		const whatsappAccounts = (d as Developer)?.whatsappAccounts;
		if (whatsappAccounts !== undefined) {
			if (!Array.isArray(whatsappAccounts) || whatsappAccounts.length > MAX_WHATSAPP_ACCOUNTS) {
				throw new Error(`developers[${i}].whatsappAccounts must be a list of at most ${MAX_WHATSAPP_ACCOUNTS} names`);
			}
			if (!whatsapp) throw new Error(`developers[${i}].whatsappAccounts needs "whatsapp": true`);
			for (const a of whatsappAccounts) {
				if (typeof a !== "string" || !WHATSAPP_ACCOUNT.test(a))
					throw new Error(
						`developers[${i}].whatsappAccounts: ${JSON.stringify(a)} must match ${WHATSAPP_ACCOUNT.source}`,
					);
				if (a === "main") throw new Error(`developers[${i}].whatsappAccounts: "main" is the name of the main number`);
			}
			if (new Set(whatsappAccounts).size !== whatsappAccounts.length)
				throw new Error(`developers[${i}].whatsappAccounts has duplicates`);
		}
		const fastmail = (d as Developer)?.fastmail;
		if (fastmail !== undefined && typeof fastmail !== "boolean")
			throw new Error(`developers[${i}].fastmail must be true or false`);
		const rawMounts = (d as Developer)?.mounts;
		const mounts = rawMounts === undefined ? [] : validateMounts(rawMounts, `developers[${i}].mounts`);
		const rawMcp = (d as Developer)?.mcp;
		const mcp = rawMcp === undefined ? [] : validateMcp(rawMcp, `developers[${i}].mcp`);
		if (names.has(name)) throw new Error(`duplicate developer ${name}`);
		names.add(name);
		return {
			name,
			email,
			...(homeProxy ? { homeProxy } : {}),
			...(whatsapp ? { whatsapp } : {}),
			...(whatsappAccounts?.length ? { whatsappAccounts: [...whatsappAccounts] } : {}),
			...(fastmail ? { fastmail } : {}),
			...(mounts.length ? { mounts } : {}),
			...(mcp.length ? { mcp } : {}),
		};
	});
	// Bridge services and volumes are named whatsapp-<id>: developer "alex-bot" and alex's account "bot" would clash.
	const ids = new Set<string>();
	for (const w of out.flatMap(whatsappBridges)) {
		if (ids.has(w.id)) throw new Error(`WhatsApp bridge whatsapp-${w.id} would be generated twice; rename the account`);
		ids.add(w.id);
	}
	// Rules that need both files: a feature's secret comes from site.json's env, its target from site.json.
	const feature = (users: Developer[], key: "fastmailToken" | "relayAuthKey", what: string) => {
		if (!users.length) return;
		const template = site.env[key];
		if (template === undefined)
			throw new Error(`site.json: env.${key} is required: developer ${users[0]?.name} has "${what}": true`);
		if (!template.includes("{DEV}") && users.length > 1)
			throw new Error(
				`site.json: env.${key} needs {DEV}: ${users.map((u) => u.name).join(" and ")} both have "${what}": true`,
			);
	};
	const proxies = out.filter((d) => d.homeProxy);
	if (proxies.length && !site.relay)
		throw new Error(`site.json: relay is required: developer ${proxies[0]?.name} has "homeProxy": true`);
	feature(proxies, "relayAuthKey", "homeProxy");
	feature(
		out.filter((d) => d.fastmail),
		"fastmailToken",
		"fastmail",
	);
	return out;
}

export interface WhatsAppBridge {
	/** whatsapp-<id> service, whatsapp-<id>-{session,media} volumes, whatsapp-<id>.env secrets; also GOWA's device id. */
	id: string;
	/** Name on the box network; the OpenCode MCP server name too. */
	alias: string;
	/** Box env prefix: <prefix>_MCP_URL and <prefix>_MCP_TOKEN. */
	envPrefix: string;
	/** Where the box mounts this number's downloaded media. */
	media: string;
}

/** The developer's WhatsApp bridges: the main number first (unchanged names), then each extra account. */
export function whatsappBridges(d: Developer): WhatsAppBridge[] {
	if (!d.whatsapp) return [];
	return [
		{ id: d.name, alias: "whatsapp", envPrefix: "WHATSAPP", media: "/workspace/whatsapp/media" },
		...(d.whatsappAccounts ?? []).map((a) => ({
			id: `${d.name}-${a}`,
			alias: `whatsapp-${a}`,
			envPrefix: `WHATSAPP_${a.toUpperCase()}`,
			media: `/workspace/whatsapp/${a}/media`,
		})),
	];
}

/** The MCP servers of gates and other projects: Fastmail first, then the developer's own list. renderCompose lists the
 * WhatsApp numbers' servers (whatsappBridges' aliases) before them in CHAMBERBOX_MCP_SERVERS. */
export const mcpServers = (d: Developer) => [...(d.fastmail ? ["fastmail"] : []), ...(d.mcp ?? []).map((m) => m.name)];

export const boxSubnet = (i: number) => `172.31.${129 + i}.0/24`;
export const appSubnet = (slot: number) => `172.31.${240 + slot}.0/24`;
export const envKey = (name: string) => name.toUpperCase().replaceAll("-", "_");

/**
 * A service from another repo running on this host as its own compose project. The site owns Caddy and the network
 * <site>-app-<name>; the app repo joins that network (external) under the alias <name>, listens on <port>, and
 * publishes nothing. Caddy serves https://<host> and forwards to <name>:<port>.
 */
export interface App {
	name: string;
	/** Public hostname; its DNS record belongs to the app repo, pointing at this host. */
	host: string;
	port: number;
	/** Fixed subnet 172.31.(240 + slot).0/24: renumbering would recreate a network the app's containers sit on. */
	slot: number;
	/** "google": Caddy admits only these developers' Google logins. "public": the app authenticates every request. */
	access: "google" | "public";
	/** Developer names (developers.json) let in when access is "google". */
	users?: string[];
	/**
	 * Shared speech-to-text: stt joins this app's network as "stt" and render-secrets.sh gives the app its own token
	 * (CHAMBERBOX_STT_TOKEN_APP_<NAME> in stt.env; /etc/<site>/secrets/stt-app-<name>.secrets for the app's own deploy).
	 */
	stt?: boolean;
}

export function validateApps(apps: unknown, devs: readonly Developer[], site: Site): App[] {
	if (!Array.isArray(apps)) throw new Error("apps.json must be an array");
	if (site.front && apps.length)
		throw new Error(
			'apps.json must be empty with "front" in site.json: hosted apps need this Caddy on ports 80 and 443',
		);
	if (apps.length > APP_SLOTS) throw new Error(`at most ${APP_SLOTS} apps`);
	const devHosts = new Set(devs.map((d) => `${d.name}.${site.domain}`));
	const devNames = new Set(devs.map((d) => d.name));
	const mcpNames = new Set(devs.flatMap((d) => (d.mcp ?? []).map((m) => m.name)));
	const seen = { name: new Set<string>(), host: new Set<string>(), slot: new Set<number>() };
	return apps.map((a, i) => {
		const { name, host, port, slot, access, users, stt } = (a ?? {}) as App;
		if (typeof name !== "string" || !/^[a-z][a-z0-9-]{1,30}$/.test(name))
			throw new Error(`apps[${i}].name must match ^[a-z][a-z0-9-]{1,30}$`);
		if (RESERVED_APP_NAMES.test(name)) throw new Error(`apps[${i}].name ${name} is a chamberbox service name`);
		if (mcpNames.has(name)) throw new Error(`apps[${i}].name ${name} is a developer's mcp server name`);
		if (typeof host !== "string" || !HOSTNAME.test(host)) throw new Error(`apps[${i}].host is not a hostname`);
		if (devHosts.has(host)) throw new Error(`apps[${i}].host ${host} is a developer's box`);
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`apps[${i}].port must be 1-65535`);
		if (!Number.isInteger(slot) || slot < 0 || slot >= APP_SLOTS)
			throw new Error(`apps[${i}].slot must be 0-${APP_SLOTS - 1}`);
		if (access !== "google" && access !== "public") throw new Error(`apps[${i}].access must be "google" or "public"`);
		if (access === "google") {
			if (!Array.isArray(users) || users.length === 0)
				throw new Error(`apps[${i}].users must list developers for "google" access`);
			for (const u of users)
				if (!devNames.has(u)) throw new Error(`apps[${i}].users: ${JSON.stringify(u)} is not in developers.json`);
		} else if (users !== undefined) {
			throw new Error(`apps[${i}].users only applies to "google" access`);
		}
		if (stt !== undefined && typeof stt !== "boolean") throw new Error(`apps[${i}].stt must be true or false`);
		for (const [k, v] of [
			["name", name],
			["host", host],
			["slot", slot],
		] as const) {
			const set = seen[k] as Set<string | number>;
			if (set.has(v)) throw new Error(`apps[${i}].${k} ${v} is used twice`);
			set.add(v);
		}
		return {
			name,
			host,
			port,
			slot,
			access,
			...(access === "google" ? { users: [...(users as string[])] } : {}),
			...(stt ? { stt } : {}),
		};
	});
}

export function renderCompose(site: Site, devs: readonly Developer[], apps: readonly App[] = []): string {
	const S = `/etc/${site.name}/secrets`;
	const boxes = devs
		.map((d) => {
			const wa = whatsappBridges(d);
			const waEnv = wa
				.map(
					(w) => `
      # This developer's WhatsApp${w.alias === "whatsapp" ? "" : ` (${w.alias})`}, through whatsapp-${w.id}'s gate (token in the env file below).
      ${w.envPrefix}_MCP_URL: http://${w.alias}:8080/mcp`,
				)
				.join("");
			const mcpEnv = (d.mcp ?? [])
				.map(
					(m) => `
      # MCP server ${m.name} (another project on this host), token in the env file below.
      ${envKey(m.name)}_MCP_URL: ${m.url}`,
				)
				.join("");
			const servers = mcpServers(d);
			const gateTokens = [
				...wa.map((w) => `${w.envPrefix}_MCP_TOKEN`),
				...servers.map((n) => `${envKey(n)}_MCP_TOKEN`),
			];
			const listed = [...wa.map((w) => w.alias), ...servers];
			return `
  box-${d.name}:
    # ${d.email}: https://${d.name}.${site.domain}
    image: chamberbox-box:local
    restart: unless-stopped
    hostname: box-${d.name}
    environment:
      # This box's public address. OpenChamber without a UI password answers only to localhost, IP addresses, private
      # names and this host (its DNS-rebinding guard); the login is Caddy's, in front of it.
      OPENCHAMBER_LAN_URL: https://${d.name}.${site.domain}
      # Shared speech-to-text (stt), this box's own token in the env file below. OpenChamber refuses non-localhost
      # speech servers unless this is set.
      CHAMBERBOX_STT_URL: ${STT_URL}
      OPENCHAMBER_ALLOW_REMOTE_OPENAI_COMPAT_URLS: "true"
      # The variable OpenCode's config reads the model key from (the entrypoint warns when it is missing).
      CHAMBERBOX_MODEL_KEY_ENV: ${site.model.keyEnv}${
				d.homeProxy
					? `
      # HTTPS egress through the site's relay, via proxy-relay-${d.name}.
      HOME_PROXY: ${HOME_PROXY_URL}`
					: ""
			}${waEnv}${
				d.fastmail
					? `
      # This developer's Fastmail (read, drafts, archive), through fastmail-${d.name}'s gate (token in the env file below).
      FASTMAIL_MCP_URL: ${FASTMAIL_URL}`
					: ""
			}${mcpEnv}${
				listed.length
					? `
      # MCP servers the entrypoint adds to OpenCode's config (URL and token by {env:} reference).
      CHAMBERBOX_MCP_SERVERS: "${listed.join(" ")}"`
					: ""
			}
    env_file:
      # ${site.model.keyEnv} (this developer's own model key), CHAMBERBOX_STT_TOKEN (its speech-to-text token)${gateTokens.length ? `, plus gate tokens: ${gateTokens.join(", ")}` : ""}.
      - ${S}/box-${d.name}.env
    volumes:
      - box-${d.name}-home:/home/box${site.homeAliases
				.map(
					(a) => `
      - box-${d.name}-home:${a}`,
				)
				.join("")}
      - box-${d.name}-workspace:/workspace
      # Agent instructions and shared skills, kept by agent-sync; read-only here.
      - agent-files:/etc/chamberbox/agent:ro${(d.mounts ?? [])
				.map(
					(m, j) => `
      - mount-${d.name}-${j}:${m.path}`,
				)
				.join("")}${wa
				.map(
					(w) => `
      - whatsapp-${w.id}-media:${w.media}`,
				)
				.join("")}
    expose: ["3000"]
    healthcheck:
      test: ["CMD", "curl", "-sf", "http://127.0.0.1:3000/health"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 90s
    <<: *box-hardening
    networks: [box-${d.name}]`;
		})
		.join("\n");
	const relay = site.relay;
	const homeProxy = devs
		.filter((d) => d.homeProxy && relay)
		.map(
			(d) => `

  ts-proxy-${d.name}:
    # ${d.name}'s home-proxy Tailscale node (${relay?.tag}). The tailnet policy should let it reach ${relay?.target} only.
    # On box-${d.name} as "home-proxy" so the box reaches the relay below; the box itself never joins the tailnet.
    image: ${TAILSCALE_IMAGE}
    restart: unless-stopped
    hostname: ${site.name}-${d.name}-proxy
    environment:
      TS_HOSTNAME: ${site.name}-${d.name}-proxy
      TS_EXTRA_ARGS: --advertise-tags=${relay?.tag}
      TS_STATE_DIR: /var/lib/tailscale
      TS_USERSPACE: "false"
      TS_ACCEPT_DNS: "false"
    env_file:
      # TS_AUTHKEY: a ${relay?.tag} auth key for this developer's tailnet.
      - ${S}/ts-proxy-${d.name}.env
    volumes:
      - ts-proxy-${d.name}-state:/var/lib/tailscale
    devices: ["/dev/net/tun:/dev/net/tun"]
    cap_drop: [ALL]
    cap_add: [NET_ADMIN, NET_RAW]
    security_opt: ["no-new-privileges:true"]
    healthcheck:
      test: ["CMD", "tailscale", "status", "--peers=false"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 60s
    networks:
      box-${d.name}:
        aliases: [home-proxy]

  proxy-relay-${d.name}:
    # Forwards :8888 to ${relay?.target} only. A container sharing a namespace keeps the old one when its node is
    # restarted, so the loop exits once tailscale0 is gone and Docker restarts the relay in the new namespace.
    image: ${SOCAT_IMAGE}
    restart: unless-stopped
    network_mode: service:ts-proxy-${d.name}
    user: "65534:65534"
    entrypoint: ["/bin/sh", "-c"]
    command:
      - |
        i=0; while [ ! -e /sys/class/net/tailscale0 ]; do i=$$((i+1)); [ $$i -gt 30 ] && exit 1; sleep 2; done
        socat TCP-LISTEN:8888,fork,reuseaddr TCP:${relay?.target},connect-timeout=10 & s=$$!
        while [ -e /sys/class/net/tailscale0 ] && kill -0 $$s 2>/dev/null; do sleep 5; done
        echo "proxy-relay: tailscale0 gone or socat exited; restarting" >&2; exit 1
    depends_on:
      ts-proxy-${d.name}: { condition: service_healthy }
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 64m
    pids_limit: 128`,
		)
		.join("");
	const whatsapp = devs
		.flatMap((d) => whatsappBridges(d).map((w) => ({ d, w })))
		.map(
			({ d, w }) => `

  whatsapp-${w.id}:
    # ${d.name}'s WhatsApp${w.alias === "whatsapp" ? "" : ` (${w.alias})`} as a linked device (GOWA + gate.py, built on the host from whatsapp/).
    # The box reaches only the gate at ${w.alias}:8080 (its own token, a tool/action allowlist); GOWA listens on
    # 127.0.0.1:3000 inside.
    image: chamberbox-whatsapp:local
    restart: unless-stopped
    hostname: whatsapp-${w.id}
    environment:
      CHAMBERBOX_WHATSAPP_DEVICE: ${w.id}
      # Where the box sees this number's downloads (told to agents in the tool description).
      CHAMBERBOX_WHATSAPP_MEDIA: ${w.media}
      # The linked device's name on the phone.
      CHAMBERBOX_WHATSAPP_OS: ${JSON.stringify(site.title)}
    env_file:
      # APP_BASIC_AUTH (GOWA's own credential, never in the box) and CHAMBERBOX_WHATSAPP_TOKEN (the box's gate token).
      - ${S}/whatsapp-${w.id}.env
    volumes:
      # The linked-device session and message cache: only this container mounts it (never backed up; re-pair instead).
      - whatsapp-${w.id}-session:/app/storages
      - whatsapp-${w.id}-media:/app/statics/media
    tmpfs:
      - /tmp:size=64m,uid=1000,gid=1000
      - /app/statics/qrcode:size=8m,uid=1000,gid=1000
      - /app/statics/senditems:size=128m,uid=1000,gid=1000
    expose: ["8080"]
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/health"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 30s
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 512m
    pids_limit: 256
    networks:
      box-${d.name}:
        aliases: [${w.alias}]`,
		)
		.join("");
	const fastmail = devs
		.filter((d) => d.fastmail)
		.map(
			(d) => `

  fastmail-${d.name}:
    # ${d.name}'s Fastmail: gate.py (built on the host from fastmail/) in front of https://api.fastmail.com/mcp, read,
    # draft and archive tools only. Holds the Fastmail API token; the box reaches only this gate, with its own token.
    image: chamberbox-fastmail:local
    restart: unless-stopped
    hostname: fastmail-${d.name}
    env_file:
      # FASTMAIL_API_TOKEN (the developer's Fastmail MCP token) and CHAMBERBOX_FASTMAIL_GATE_TOKEN (the box's gate token).
      - ${S}/fastmail-${d.name}.env
    expose: ["8080"]
    healthcheck:
      test: ["CMD", "python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4)"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 128m
    pids_limit: 64
    networks:
      box-${d.name}:
        aliases: [fastmail]`,
		)
		.join("");
	const nets = devs
		.map(
			(d, i) => `
  box-${d.name}:
    ipam:
      config: [{ subnet: ${boxSubnet(i)} }]`,
		)
		.join("");
	const vols = devs
		.map(
			(d) =>
				`\n  box-${d.name}-home:\n  box-${d.name}-workspace:` +
				(d.mounts ?? [])
					.map((m, j) => `\n  mount-${d.name}-${j}:\n    name: ${m.volume}\n    external: true`)
					.join("") +
				(d.homeProxy && relay ? `\n  ts-proxy-${d.name}-state:` : "") +
				whatsappBridges(d)
					.map((w) => `\n  whatsapp-${w.id}-session:\n  whatsapp-${w.id}-media:`)
					.join(""),
		)
		.join("");
	const config = site.agent.configRepo;
	const caddyEdge = site.front
		? `
    # Behind the front (${site.front.network}): it ends TLS and forwards box hosts here on :8080, and asks :8081 before
    # it gets a certificate. This Caddy publishes nothing.
    expose: ["8080", "8081"]`
		: `
    # The only service that publishes ports. Automatic HTTPS, HTTP/3.
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"`;
	return `# GENERATED by scripts/render.ts from site.json, developers.json and apps.json. Do not edit.
# ${site.title}: https://<dev>.${site.domain}, one OpenChamber + OpenCode 2 container per developer,
# behind Caddy (routing${site.front ? "; TLS ends at the front" : ", TLS"}) and oauth2-proxy (${LOGIN_NAME[site.login.provider]} login, one email per box).
# Third-party images are pinned by tag + multi-arch digest; the chamberbox images are built on the host.

name: ${site.name}

x-box-hardening: &box-hardening
  cap_drop: [ALL]
  security_opt: ["no-new-privileges:true"]
  mem_limit: ${site.boxMemory}
  pids_limit: 4096
  # If the host runs out of memory, the kernel kills a box's build before a hosted app or a WhatsApp bridge.
  oom_score_adj: 500

services:
  caddy:
    image: ${CADDY_IMAGE}
    restart: unless-stopped${caddyEdge}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config
    networks:
      edge: { ipv4_address: 172.31.128.10 }${site.front ? `\n      front: { aliases: [${site.name}] }` : ""}${devs.map((d) => `\n      box-${d.name}: {}`).join("")}${apps.map((a) => `\n      app-${a.name}: {}`).join("")}
    depends_on: [oauth2-proxy]

  oauth2-proxy:
    # ${LOGIN_NAME[site.login.provider]} login. Caddy asks it via forward_auth; it never proxies box traffic.
    image: ${OAUTH2_PROXY_IMAGE}
    restart: unless-stopped
    command: ["--config=/etc/oauth2-proxy/oauth2-proxy.cfg"]
    environment:
      # Relative: the callback is built from the host the developer signed in on (<dev>.${site.domain}).
      # No cookie domain: the session cookie is host-only, so each box has its own login.
      OAUTH2_PROXY_REDIRECT_URL: /oauth2/callback${renderLoginEnv(site.login)}
    env_file:
      # OAUTH2_PROXY_CLIENT_ID, OAUTH2_PROXY_CLIENT_SECRET, OAUTH2_PROXY_COOKIE_SECRET
      - ${S}/oauth2-proxy.env
    volumes:
      - ./oauth2-proxy/oauth2-proxy.cfg:/etc/oauth2-proxy/oauth2-proxy.cfg:ro
      - ./developers.emails:/etc/oauth2-proxy/allowed-emails:ro
    expose: ["4180"]
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    networks:
      edge: { ipv4_address: 172.31.128.11 }

  stt:
    # Speech-to-text for every box (stt/server.py, built on the host): Parakeet Ultra int8 (TDT 0.6B), EN + pt-BR and 23
    # more languages, detected per request${site.stt ? ", then an LLM pass that fixes misheard terms (text only)" : ""}. One
    # worker process, 2 threads, loaded on first use and stopped after 10 idle minutes. Serves
    # /v1/audio/transcriptions only, with each box's (and each stt-enabled hosted app's) own token.
    image: chamberbox-stt:local
    restart: unless-stopped
    env_file:
      # CHAMBERBOX_STT_TOKEN_<DEV> per developer and CHAMBERBOX_STT_TOKEN_APP_<NAME> per stt app${site.stt ? ", the correction pass's URL, key and model" : ""}; render-secrets.sh.
      - ${S}/stt.env
    expose: ["8000"]
    healthcheck:
      test: ["CMD", "python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=4)"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s
    read_only: true
    tmpfs:
      - /tmp:size=64m
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    cpus: 2
    mem_limit: 2g
    pids_limit: 128
    networks:${devs.map((d) => `\n      box-${d.name}: { aliases: [stt] }`).join("")}${apps
			.filter((a) => a.stt)
			.map((a) => `\n      app-${a.name}: { aliases: [stt] }`)
			.join("")}

  agent-sync:
    # Agent instructions for every box (box/agent-sync.mjs): every 15 minutes, the shared repository${config ? " and the config repository (its read-only deploy key)" : ""} at
    # their latest main, then the instructions written into agent-files, which every box mounts read-only. No box
    # reaches it.
    image: chamberbox-box:local
    restart: unless-stopped
    entrypoint: ["node", "/usr/local/lib/chamberbox/agent-sync.mjs"]
    # uid 0 only to read the deploy key, root 0600 like every file in ${S}; with no capabilities it
    # can touch nothing but what root owns among its mounts.
    user: "0:0"
    environment:
      HOME: /tmp
      CHAMBERBOX_AGENT_SHARED_REPO: ${site.agent.sharedRepo}${
				config
					? `
      CHAMBERBOX_AGENT_CONFIG_REPO: ${config}
      CHAMBERBOX_AGENT_LAYER: ${site.agent.layer}`
					: ""
			}
    volumes:
      - agent-files:/srv/agent${
				config
					? `
      # The config repository's read-only deploy key (render-secrets.sh; deploy.sh registers its public half on GitHub).
      - ${S}/agent-config-deploy-key:/run/secrets/agent-config-deploy-key:ro`
					: ""
			}
    read_only: true
    tmpfs:
      - /tmp:size=64m
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 256m
    pids_limit: 128
    # Healthy once a bundle is there (the last good one survives a failed pass). Boxes do not wait for it: on an
    # empty volume they retry their links every 30 s; deploy's --wait does wait, so a first deploy shows a sync failure.
    healthcheck:
      test: ["CMD", "test", "-s", "/srv/agent/AGENTS.md"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 120s
    networks: [agent-sync]
${boxes}${homeProxy}${whatsapp}${fastmail}

volumes:
  caddy-data:
  caddy-config:
  agent-files:${vols}

networks:
  edge:
    ipam:
      # Fixed so oauth2-proxy trusts X-Forwarded-* only from Caddy (172.31.128.10).
      config: [{ subnet: 172.31.128.0/24 }]${
				site.front
					? `
  front:
    # The front's network (another compose project makes it); Caddy joins it as "${site.name}".
    name: ${site.front.network}
    external: true`
					: ""
			}
  agent-sync:
    # agent-sync alone: outbound to GitHub, no box, no Caddy.
    ipam:
      config: [{ subnet: 172.31.193.0/24 }]${nets}${apps
				.map(
					(a) => `
  app-${a.name}:
    # ${a.name} (another repo, its own compose project) joins this network as external "${site.name}-app-${a.name}" under
    # the alias ${a.name}; only Caddy is on it from this project. Fixed name and subnet: the app's containers depend on both.
    name: ${site.name}-app-${a.name}
    ipam:
      config: [{ subnet: ${appSubnet(a.slot)} }]`,
				)
				.join("")}
`;
}

const LOGIN_NAME: Record<Login["provider"], string> = { google: "Google", "entra-id": "Microsoft Entra ID" };

/** oauth2-proxy's provider settings (environment overrides oauth2-proxy.cfg, which holds what every site shares). */
function renderLoginEnv(login: Login): string {
	if (login.provider === "google")
		return `
      OAUTH2_PROXY_PROVIDER: google
      OAUTH2_PROXY_COOKIE_REFRESH: 1h`;
	return `
      # One tenant: the app registration is single-tenant, and the issuer pins the tenant's own tokens.
      OAUTH2_PROXY_PROVIDER: entra-id
      OAUTH2_PROXY_OIDC_ISSUER_URL: https://login.microsoftonline.com/${login.tenantId}/v2.0
      OAUTH2_PROXY_SCOPE: openid profile
      # The user principal name (name@tenant domain): always in a work account's token; email is empty without a mailbox.
      OAUTH2_PROXY_OIDC_EMAIL_CLAIM: preferred_username
      # No refresh (no offline_access, so no refresh token): with refresh on, oauth2-proxy would re-validate the one-hour
      # ID token and send the developer back to sign in every hour. A session lasts cookie_expire; removing the developer
      # from developers.json takes effect at the next request (Caddy's allowed_emails), a block in Entra at the next sign-in.
      OAUTH2_PROXY_COOKIE_REFRESH: "0"`;
}

export function renderCaddyfile(site: Site, devs: readonly Developer[], apps: readonly App[] = []): string {
	const emailOf = new Map(devs.map((d) => [d.name, d.email]));
	const appSites = apps
		.map((a) => {
			const body =
				a.access === "google"
					? `	# ${LOGIN_NAME[site.login.provider]} sign-in on this host; then only ${(a.users ?? []).join(", ")} get through.
	handle /oauth2/* {
		reverse_proxy oauth2-proxy:4180
	}
	handle {
		# route keeps this order (a plain handle sorts forward_auth before request_header, which then strips the
		# login header forward_auth just set): drop what the client sent, log in, copy the email, then proxy.
		# The app may trust X-Auth-Request-Email.
		route {
			request_header -X-Auth-Request-Email
			forward_auth oauth2-proxy:4180 {
				uri /oauth2/auth?allowed_emails=${(a.users ?? []).map((u) => encodeURIComponent(emailOf.get(u) ?? "")).join(",")}
				copy_headers X-Auth-Request-Email
				@unauth status 401
				handle_response @unauth {
					redir * /oauth2/start?rd={uri}
				}
			}
			reverse_proxy ${a.name}:${a.port} {
				flush_interval -1
			}
		}
	}`
					: `	# Public: the app authenticates every request itself. No login header from the client reaches it.
	handle {
		request_header -X-Auth-Request-Email
		reverse_proxy ${a.name}:${a.port} {
			flush_interval -1
		}
	}`;
			return `

${a.host} {
	import common
	# Hosted app ${a.name} (its own repo and compose project) on network ${site.name}-app-${a.name}.
${body}
}`;
		})
		.join("");
	const address = (d: Developer) => (site.front ? `http://${d.name}.${site.domain}:8080` : `${d.name}.${site.domain}`);
	const sites = devs
		.map(
			(d) => `
${address(d)} {
	import common
	# ${LOGIN_NAME[site.login.provider]} sign-in, callback and sign-out for this box, on its own host.
	handle /oauth2/* {
		reverse_proxy oauth2-proxy:4180
	}
	# Everything else: only ${d.email} gets through, even with a valid login for another box.
	# Explicit handle blocks are mutually exclusive, so /oauth2/* above is never itself gated.
	handle {
		forward_auth oauth2-proxy:4180 {
			uri /oauth2/auth?allowed_emails=${encodeURIComponent(d.email)}
			copy_headers X-Auth-Request-Email
			@unauth status 401
			handle_response @unauth {
				redir * /oauth2/start?rd={uri}
			}
		}
		reverse_proxy box-${d.name}:3000 {
			flush_interval -1
			stream_close_delay 5m
		}
	}
}`,
		)
		.join("\n");
	const global = site.front
		? `{
	# Admin API on loopback only (used for reloads); never published.
	admin 127.0.0.1:2019
	# TLS ends at the front (${site.front.network}), which reaches this Caddy over plain HTTP; only its address is a
	# trusted proxy, so X-Forwarded-* from anyone else is replaced.
	auto_https off
	servers {
		trusted_proxies static ${site.front.proxy}/32
	}
}`
		: `{
	# Admin API on loopback only (used for reloads); never published.
	admin 127.0.0.1:2019
}`;
	const ask = site.front
		? `

# The front asks here before it gets a certificate for a host: boxes only.
http://:8081 {
	@box query ${devs.map((d) => `domain=${d.name}.${site.domain}`).join(" ")}
	respond @box 200
	respond 403
}`
		: "";
	return `# GENERATED by scripts/render.ts from site.json, developers.json and apps.json. Do not edit.
${global}

(common) {
	encode zstd gzip
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options nosniff
		Referrer-Policy no-referrer
		-Server
	}
}

${sites}${appSites}${ask}
`;
}

export function renderEmails(devs: readonly Developer[]): string {
	return `${devs.map((d) => d.email).join("\n")}\n`;
}

/** Sourced by the scripts that run on the host (render-secrets.sh, backup.sh, host-firewall.sh). */
export function renderSiteEnv(site: Site): string {
	return `# GENERATED by scripts/render.ts from site.json. Do not edit. Values are validated: none needs quoting.
NAME=${site.name}
MODEL_KEY_ENV=${site.model.keyEnv}
STT_FIX_URL=${site.stt?.fixUrl ?? ""}
STT_FIX_MODEL=${site.stt?.fixModel ?? ""}
STT_FIX_FEW_SHOT=${site.stt?.fewShot ? 1 : ""}
STT_FIX_REASONING_EFFORT=${site.stt?.reasoningEffort ?? ""}
AGENT_CONFIG=${site.agent.configRepo ? 1 : 0}
BLOCKED_NETWORKS="${site.blockedNetworks.join(" ")}"
`;
}

export function renderUnits(site: Site): Record<string, string> {
	const n = site.name;
	return {
		[`${n}-backup.service`]: `[Unit]
Description=${site.title} nightly restic backup of developer homes and workspaces to S3
Wants=network-online.target docker.service
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/usr/bin/bash /opt/${n}/backup.sh
Nice=10
IOSchedulingClass=idle
`,
		[`${n}-backup.timer`]: `[Unit]
Description=${site.title} nightly backup (before a 03:30 UTC unattended-upgrade reboot window)

[Timer]
OnCalendar=*-*-* 02:20:00 UTC
RandomizedDelaySec=10m
Persistent=true

[Install]
WantedBy=timers.target
`,
		[`${n}-box-fw.service`]: `[Unit]
Description=Block ${site.title} developer boxes from reaching the host
Before=docker.service
After=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/bash /opt/${n}/host-firewall.sh apply

[Install]
WantedBy=multi-user.target
`,
	};
}

/** Every file a site renders to: path relative to the output directory -> text. */
export function renderAll(site: Site, devs: readonly Developer[], apps: readonly App[]): Record<string, string> {
	return {
		"docker-compose.yml": renderCompose(site, devs, apps),
		Caddyfile: renderCaddyfile(site, devs, apps),
		"developers.emails": renderEmails(devs),
		"site.env": renderSiteEnv(site),
		...Object.fromEntries(Object.entries(renderUnits(site)).map(([f, s]) => [`systemd/${f}`, s])),
	};
}

/** Reads and validates the site in `dir`: site.json, developers.json and apps.json (absent = []). */
export function loadSite(dir: string): { site: Site; devs: Developer[]; apps: App[] } {
	const json = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
	const site = validateSite(json("site.json"));
	const devs = validate(json("developers.json"), site);
	const apps = validateApps(fs.existsSync(path.join(dir, "apps.json")) ? json("apps.json") : [], devs, site);
	return { site, devs, apps };
}

if (import.meta.main) {
	const root = path.join(import.meta.dirname, "..");
	const arg = (flag: string) => {
		const i = process.argv.indexOf(flag);
		if (i < 0) return root;
		const v = process.argv[i + 1];
		if (!v) throw new Error(`render: ${flag} needs a directory`);
		return path.resolve(v);
	};
	const { site, devs, apps } = loadSite(arg("--site"));
	const out = arg("--out");
	for (const [f, s] of Object.entries(renderAll(site, devs, apps))) {
		fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
		fs.writeFileSync(path.join(out, f), s);
	}
	console.log(
		`render: ${site.name}: ${devs.length} developer(s): ${devs.map((d) => d.name).join(", ")}; ${apps.length} app(s)${apps.length ? `: ${apps.map((a) => a.name).join(", ")}` : ""}${site.front ? `; behind ${site.front.network}` : ""}`,
	);
}

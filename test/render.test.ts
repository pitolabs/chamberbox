// Unit tests for scripts/render.ts: site and developer validation and the per-box gate/isolation it generates.
import { describe, expect, test } from "bun:test";
import {
	renderCaddyfile,
	renderCompose,
	renderSiteEnv,
	renderUnits,
	type Site,
	STT_URL,
	validate,
	validateApps,
	validateSite,
} from "../scripts/render";

// A parsed YAML tree: the tests below assert its shape themselves.
// biome-ignore lint/suspicious/noExplicitAny: Bun.YAML.parse returns untyped data, indexed freely by the assertions
type Tree = Record<string, any>;

const RAW_SITE = {
	name: "testbox",
	domain: "box.example.com",
	adminUser: "admin",
	boxMemory: "6g",
	env: {
		oauthClientId: "OAUTH_ID",
		oauthClientSecret: "OAUTH_SECRET",
		modelKey: "MODEL_KEY_{DEV}",
		fastmailToken: "FASTMAIL_TOKEN_{DEV}",
		relayAuthKey: "RELAY_AUTHKEY_{DEV}",
	},
	model: { keyEnv: "MODEL_API_KEY" },
	agent: {
		sharedRepo: "https://github.com/example/skills.git",
		configRepo: "git@github.com:example/agent-config.git",
		layer: "box",
	},
	relay: { target: "192.0.2.10:8888", tag: "tag:box-proxy" },
};
const site = validateSite(RAW_SITE);
const siteWith = (extra: Record<string, unknown>) => validateSite({ ...RAW_SITE, ...extra });
const S = "/etc/testbox/secrets";
const HOST = (d: string) => `${d}.box.example.com`;

// Every box's environment carries its own public host, the shared speech-to-text settings and the model key's name;
// opt-ins add to them.
const boxEnv = (name: string) => ({
	OPENCHAMBER_LAN_URL: `https://${HOST(name)}`,
	CHAMBERBOX_STT_URL: "http://stt:8000/v1",
	OPENCHAMBER_ALLOW_REMOTE_OPENAI_COMPAT_URLS: "true",
	CHAMBERBOX_MODEL_KEY_ENV: "MODEL_API_KEY",
});
const devs = validate(
	[
		{ name: "alex", email: "alex@example.com" },
		{ name: "ana-m", email: "ana@example.com" },
	],
	site,
);
const compose = (ds = devs, s: Site = site) =>
	Bun.YAML.parse(renderCompose(s, ds)) as { services: Tree; networks: Tree; volumes: Tree };
const membersOf = (y: { services: Tree }, net: string) =>
	Object.entries(y.services)
		.filter(([, s]) => JSON.stringify(s.networks ?? {}).includes(`"${net}"`))
		.map(([n]) => n)
		.sort();

describe("validateSite", () => {
	test("accepts the minimal site and fills the defaults", () => {
		const { relay: _, agent: __, env: ___, ...rest } = RAW_SITE;
		const s = validateSite({
			...rest,
			env: { oauthClientId: "A", oauthClientSecret: "B", modelKey: "K_{DEV}" },
			agent: { sharedRepo: "https://github.com/example/skills.git" },
		});
		expect(s.title).toBe("testbox");
		expect(s.blockedNetworks).toEqual([]);
		expect(s.unreachable).toEqual([]);
		expect(s.homeAliases).toEqual([]);
		expect(s.front).toBeUndefined();
	});
	test("refuses an unknown key, at the top and inside an object, naming it", () => {
		expect(() => siteWith({ domian: "x.example.com" })).toThrow(/unknown key domian/);
		expect(() => siteWith({ model: { keyEnv: "K", extra: 1 } })).toThrow(/unknown key model\.extra/);
	});
	test("refuses a missing required key, naming it", () => {
		const { adminUser: _, ...rest } = RAW_SITE;
		expect(() => validateSite(rest)).toThrow(/adminUser is required/);
	});
	test("login: Google by default; Entra ID needs its tenant's id and nothing else", () => {
		expect(site.login).toEqual({ provider: "google" });
		const tenantId = "00000000-1111-2222-3333-444444444444";
		expect(siteWith({ login: { provider: "entra-id", tenantId } }).login).toEqual({ provider: "entra-id", tenantId });
		expect(() => siteWith({ login: { provider: "entra-id" } })).toThrow(/login\.tenantId is required/);
		expect(() => siteWith({ login: { provider: "entra-id", tenantId: "example.com" } })).toThrow(/login\.tenantId/);
		expect(() => siteWith({ login: { provider: "google", tenantId } })).toThrow(/unknown key login\.tenantId/);
		expect(() => siteWith({ login: { provider: "github" } })).toThrow(/login\.provider/);
	});
	test("refuses a modelKey without {DEV}: each box has its own key", () => {
		expect(() => siteWith({ env: { ...RAW_SITE.env, modelKey: "MODEL_KEY" } })).toThrow(/env\.modelKey/);
	});
	test("configRepo and layer go together", () => {
		expect(() =>
			siteWith({ agent: { sharedRepo: RAW_SITE.agent.sharedRepo, configRepo: RAW_SITE.agent.configRepo } }),
		).toThrow(/agent\.configRepo/);
		expect(() => siteWith({ agent: { sharedRepo: RAW_SITE.agent.sharedRepo, layer: "box" } })).toThrow(
			/agent\.configRepo/,
		);
	});
	test("refuses bad values: name, memory, front, networks, aliases, stt without its key", () => {
		expect(() => siteWith({ name: "Bad Name" })).toThrow(/name/);
		expect(() => siteWith({ boxMemory: "6 GB" })).toThrow(/boxMemory/);
		expect(() => siteWith({ front: { network: "edge", proxy: "300.1.1.1" } })).toThrow(/front\.proxy/);
		expect(() => siteWith({ blockedNetworks: ["198.51.100.0/33"] })).toThrow(/blockedNetworks/);
		expect(() => siteWith({ unreachable: ["198.51.100.1"] })).toThrow(/unreachable/);
		expect(() => siteWith({ homeAliases: ["/home/box"] })).toThrow(/homeAliases/);
		expect(() => siteWith({ stt: { fixUrl: "https://llm.example.com/v1/chat/completions", fixModel: "m1" } })).toThrow(
			/sttFixKey/,
		);
		const fix = { fixUrl: "https://llm.example.com/v1/chat/completions", fixModel: "m1" };
		const key = { ...RAW_SITE.env, sttFixKey: "STT_FIX" };
		expect(() => siteWith({ env: key, stt: { ...fix, fewShot: "yes" } })).toThrow(/stt\.fewShot/);
		expect(() => siteWith({ env: key, stt: { ...fix, reasoningEffort: "none; rm" } })).toThrow(/stt\.reasoningEffort/);
	});
});

describe("validate", () => {
	test("rejects bad names, duplicates, multi-address emails and unknown keys", () => {
		expect(() => validate([], site)).toThrow();
		expect(() => validate([{ name: "Alex", email: "a@example.com" }], site)).toThrow();
		expect(() => validate([{ name: "x;rm", email: "a@example.com" }], site)).toThrow();
		expect(() => validate([{ name: "alex", email: "a@example.com,c@example.com" }], site)).toThrow();
		expect(() => validate([{ name: "alex", email: "a@example.com", obsidian: true }], site)).toThrow(
			/unknown key obsidian/,
		);
		expect(() =>
			validate(
				[
					{ name: "alex", email: "a@example.com" },
					{ name: "alex", email: "c@example.com" },
				],
				site,
			),
		).toThrow();
	});
	test("a developer named app-<x> is refused: it would share app <x>'s speech-to-text token file and env key", () => {
		expect(() => validate([{ name: "app-mastra", email: "a@example.com" }], site)).toThrow(/app-/);
		expect(
			validate(
				[
					{ name: "app", email: "a@example.com" },
					{ name: "apple", email: "c@example.com" },
				],
				site,
			).map((d) => d.name),
		).toEqual(["app", "apple"]);
	});
	test("homeProxy needs relay and relayAuthKey in site.json", () => {
		const { relay: _, ...noRelay } = RAW_SITE;
		expect(() => validate([{ name: "alex", email: "a@example.com", homeProxy: true }], validateSite(noRelay))).toThrow(
			/relay is required.*alex/,
		);
		const noKey = siteWith({ env: { ...RAW_SITE.env, relayAuthKey: undefined } });
		expect(() => validate([{ name: "alex", email: "a@example.com", homeProxy: true }], noKey)).toThrow(
			/relayAuthKey.*alex/,
		);
	});
	test("a key template without {DEV} serves exactly one developer of the feature", () => {
		const one = siteWith({ env: { ...RAW_SITE.env, fastmailToken: "FASTMAIL_TOKEN" } });
		expect(validate([{ name: "alex", email: "a@example.com", fastmail: true }], one)).toHaveLength(1);
		expect(() =>
			validate(
				[
					{ name: "alex", email: "a@example.com", fastmail: true },
					{ name: "ana-m", email: "c@example.com", fastmail: true },
				],
				one,
			),
		).toThrow(/fastmailToken needs \{DEV\}: alex and ana-m/);
		const none = siteWith({ env: { ...RAW_SITE.env, fastmailToken: undefined } });
		expect(() => validate([{ name: "alex", email: "a@example.com", fastmail: true }], none)).toThrow(
			/fastmailToken is required/,
		);
	});
});

describe("Caddyfile", () => {
	const c = renderCaddyfile(site, devs);
	test("each box admits only its own developer's email", () => {
		expect(c).toContain(`${HOST("alex")} {`);
		expect(c).toContain("uri /oauth2/auth?allowed_emails=alex%40example.com");
		expect(c).toContain("uri /oauth2/auth?allowed_emails=ana%40example.com");
		const alex = c.slice(c.indexOf(`${HOST("alex")} {`), c.indexOf("reverse_proxy box-alex:3000"));
		expect(alex).not.toContain("ana%40example.com");
	});
	test("each developer signs in on their own host; no shared login host", () => {
		expect(c).not.toContain("auth.box.example.com");
		for (const d of devs) {
			const s = c.slice(c.indexOf(`${HOST(d.name)} {`));
			expect(s.indexOf("handle /oauth2/*")).toBeGreaterThan(-1);
			expect(s.indexOf("handle /oauth2/*")).toBeLessThan(s.indexOf("forward_auth"));
		}
		expect(c).toContain("redir * /oauth2/start?rd={uri}");
	});
	test("every box site is behind forward_auth before reverse_proxy", () => {
		for (const d of devs) {
			const s = c.slice(c.indexOf(`${HOST(d.name)} {`));
			expect(s.indexOf("forward_auth")).toBeGreaterThan(-1);
			expect(s.indexOf("forward_auth")).toBeLessThan(s.indexOf(`reverse_proxy box-${d.name}:3000`));
		}
	});
	test("without a front: no ask site, no plain-HTTP box sites", () => {
		expect(c).not.toContain(":8081");
		expect(c).not.toContain("http://alex");
		expect(c).not.toContain("trusted_proxies");
	});
});

describe("compose", () => {
	const y = compose();
	test("one hardened box per developer, each on its own network with its own volumes and key file", () => {
		for (const d of devs) {
			const s = y.services[`box-${d.name}`];
			expect(s.image).toBe("chamberbox-box:local");
			expect(s.networks).toEqual([`box-${d.name}`]);
			expect(s.volumes).toEqual([
				`box-${d.name}-home:/home/box`,
				`box-${d.name}-workspace:/workspace`,
				"agent-files:/etc/chamberbox/agent:ro",
			]);
			expect(s.env_file).toEqual([`${S}/box-${d.name}.env`]);
			expect(s.cap_drop).toEqual(["ALL"]);
			expect(s.security_opt).toEqual(["no-new-privileges:true"]);
			expect(s.ports).toBeUndefined();
		}
	});
	test("the compose project and every host path carry the site's name", () => {
		const text = renderCompose(site, devs);
		expect(text).toContain("\nname: testbox\n");
		expect(text.match(/\/etc\/[a-z-]+\/secrets/g)?.every((p) => p === S)).toBe(true);
	});
	test("boxMemory reaches every box's mem_limit", () => {
		const small = compose(devs, siteWith({ boxMemory: "3g" }));
		for (const d of devs) expect(small.services[`box-${d.name}`].mem_limit).toBe("3g");
	});
	test("homeAliases mounts each box's own home volume at every alias as well", () => {
		const aliased = compose(devs, siteWith({ homeAliases: ["/home/old", "/home/older"] }));
		for (const d of devs)
			expect(aliased.services[`box-${d.name}`].volumes.slice(0, 3)).toEqual([
				`box-${d.name}-home:/home/box`,
				`box-${d.name}-home:/home/old`,
				`box-${d.name}-home:/home/older`,
			]);
	});
	test("oauth2-proxy builds the callback from the request host and sets a host-only cookie", () => {
		const env = y.services["oauth2-proxy"].environment;
		expect(env.OAUTH2_PROXY_REDIRECT_URL).toBe("/oauth2/callback");
		expect(env.OAUTH2_PROXY_COOKIE_DOMAINS).toBeUndefined();
	});
	test("oauth2-proxy signs in with the site's provider: Google refreshes hourly, Entra ID pins the tenant and the UPN", () => {
		const google = y.services["oauth2-proxy"].environment;
		expect(google.OAUTH2_PROXY_PROVIDER).toBe("google");
		expect(google.OAUTH2_PROXY_COOKIE_REFRESH).toBe("1h");
		expect(google.OAUTH2_PROXY_OIDC_ISSUER_URL).toBeUndefined();
		const tenantId = "00000000-1111-2222-3333-444444444444";
		const entra = compose(devs, siteWith({ login: { provider: "entra-id", tenantId } })).services["oauth2-proxy"]
			.environment;
		expect(entra).toMatchObject({
			OAUTH2_PROXY_PROVIDER: "entra-id",
			OAUTH2_PROXY_OIDC_ISSUER_URL: `https://login.microsoftonline.com/${tenantId}/v2.0`,
			OAUTH2_PROXY_OIDC_EMAIL_CLAIM: "preferred_username",
			OAUTH2_PROXY_COOKIE_REFRESH: "0",
		});
	});
	test("only caddy publishes ports; oauth2-proxy is not on any box network", () => {
		const publishers = Object.entries(y.services)
			.filter(([, s]) => s.ports)
			.map(([n]) => n);
		expect(publishers).toEqual(["caddy"]);
		expect(Object.keys(y.services["oauth2-proxy"].networks)).toEqual(["edge"]);
		expect(Object.keys(y.services.caddy.networks).sort()).toEqual(["box-alex", "box-ana-m", "edge"]);
	});
	test("a box network holds the box, Caddy and the shared speech-to-text, nothing else", () => {
		for (const d of devs) expect(membersOf(y, `box-${d.name}`)).toEqual([`box-${d.name}`, "caddy", "stt"]);
	});
	test("box subnets are distinct and inside the host-firewall range 172.31.128.0/17", () => {
		const subnets = devs.map((d) => y.networks[`box-${d.name}`].ipam.config[0].subnet as string);
		expect(new Set(subnets).size).toBe(devs.length);
		for (const s of subnets) {
			const third = Number(s.split(".")[2]);
			expect(s.startsWith("172.31.")).toBe(true);
			expect(third >= 128 && third <= 255).toBe(true);
		}
	});
	test("boxes are the ones the kernel kills first when the host runs out of memory", () => {
		for (const d of devs) expect(y.services[`box-${d.name}`].oom_score_adj).toBe(500);
	});
});

describe("front (behind another proxy)", () => {
	const fronted = siteWith({ front: { network: "edge-front", proxy: "192.0.2.22" } });
	const y = compose(devs, fronted);
	const c = renderCaddyfile(fronted, devs);
	test("no service publishes ports; caddy exposes 8080 and 8081 and joins the front's network as the site", () => {
		expect(Object.entries(y.services).filter(([, s]) => s.ports)).toEqual([]);
		expect(y.services.caddy.expose).toEqual(["8080", "8081"]);
		expect(y.services.caddy.networks.front).toEqual({ aliases: ["testbox"] });
		expect(y.networks.front).toEqual({ name: "edge-front", external: true });
	});
	test("box sites are plain HTTP on :8080, and X-Forwarded-* is trusted from the front only", () => {
		for (const d of devs) expect(c).toContain(`\nhttp://${HOST(d.name)}:8080 {`);
		expect(c).not.toMatch(/^[a-z-]+\.box\.example\.com \{/m);
		expect(c).toContain("trusted_proxies static 192.0.2.22/32");
		expect(c).toContain("auto_https off");
	});
	test("the ask site lists exactly the developers' hosts", () => {
		const ask = c.slice(c.indexOf("http://:8081 {"));
		expect(ask).toContain(`@box query domain=${HOST("alex")} domain=${HOST("ana-m")}\n`);
		expect(ask).toContain("respond @box 200");
		expect(ask).toContain("respond 403");
	});
	test("hosted apps are refused: they need this Caddy on 80 and 443", () => {
		expect(validateApps([], devs, fronted)).toEqual([]);
		expect(() =>
			validateApps([{ name: "api", host: "api.example.com", port: 80, slot: 0, access: "public" }], devs, fronted),
		).toThrow(/front/);
	});
});

describe("site.env and units", () => {
	test("site.env carries the host scripts' values, empty correction values without stt", () => {
		expect(renderSiteEnv(siteWith({ blockedNetworks: ["198.51.100.0/24", "203.0.113.0/24"] }))).toContain(
			'NAME=testbox\nMODEL_KEY_ENV=MODEL_API_KEY\nSTT_FIX_URL=\nSTT_FIX_MODEL=\nSTT_FIX_FEW_SHOT=\nSTT_FIX_REASONING_EFFORT=\nAGENT_CONFIG=1\nBLOCKED_NETWORKS="198.51.100.0/24 203.0.113.0/24"\n',
		);
		const withStt = siteWith({
			env: { ...RAW_SITE.env, sttFixKey: "STT_FIX" },
			stt: {
				fixUrl: "https://llm.example.com/v1/chat/completions",
				fixModel: "small-model",
				fewShot: true,
				reasoningEffort: "none",
			},
		});
		expect(renderSiteEnv(withStt)).toContain(
			"STT_FIX_URL=https://llm.example.com/v1/chat/completions\nSTT_FIX_MODEL=small-model\nSTT_FIX_FEW_SHOT=1\nSTT_FIX_REASONING_EFFORT=none\n",
		);
	});
	test("units are named after the site and run its scripts from /opt/<name>", () => {
		const u = renderUnits(site);
		expect(Object.keys(u).sort()).toEqual(["testbox-backup.service", "testbox-backup.timer", "testbox-box-fw.service"]);
		expect(u["testbox-backup.service"]).toContain("ExecStart=/usr/bin/bash /opt/testbox/backup.sh\n");
		expect(u["testbox-box-fw.service"]).toContain("ExecStart=/usr/bin/bash /opt/testbox/host-firewall.sh apply\n");
	});
});

describe("agent instructions (every box)", () => {
	const y = compose();
	const sync = y.services["agent-sync"];
	test("one agent-sync writes the volume; every box mounts it read-only only", () => {
		expect(sync.volumes).toContain("agent-files:/srv/agent");
		const writers = Object.entries(y.services)
			.filter(([, s]) => (s.volumes ?? []).some((v: string) => v.startsWith("agent-files:") && !v.endsWith(":ro")))
			.map(([n]) => n);
		expect(writers).toEqual(["agent-sync"]);
		for (const d of devs) expect(y.services[`box-${d.name}`].volumes).toContain("agent-files:/etc/chamberbox/agent:ro");
	});
	test("agent-sync gets the repositories and layer from site.json", () => {
		expect(sync.environment).toEqual({
			HOME: "/tmp",
			CHAMBERBOX_AGENT_SHARED_REPO: "https://github.com/example/skills.git",
			CHAMBERBOX_AGENT_CONFIG_REPO: "git@github.com:example/agent-config.git",
			CHAMBERBOX_AGENT_LAYER: "box",
		});
	});
	test("the deploy key reaches agent-sync only, read-only; agent-sync is alone on its own network", () => {
		const holders = Object.entries(y.services)
			.filter(([, s]) => JSON.stringify(s.volumes ?? []).includes("agent-config-deploy-key"))
			.map(([n]) => n);
		expect(holders).toEqual(["agent-sync"]);
		expect(sync.volumes).toContain(`${S}/agent-config-deploy-key:/run/secrets/agent-config-deploy-key:ro`);
		expect(sync.networks).toEqual(["agent-sync"]);
		expect(membersOf(y, "agent-sync")).toEqual(["agent-sync"]);
		expect(sync.ports).toBeUndefined();
	});
	test("without a config repository: no deploy key, no config variables", () => {
		const shared = compose(devs, siteWith({ agent: { sharedRepo: RAW_SITE.agent.sharedRepo } })).services["agent-sync"];
		expect(shared.volumes).toEqual(["agent-files:/srv/agent"]);
		expect(shared.environment).toEqual({ HOME: "/tmp", CHAMBERBOX_AGENT_SHARED_REPO: RAW_SITE.agent.sharedRepo });
	});
	test("runs hardened: read-only root, no capabilities, bounded", () => {
		expect(sync.read_only).toBe(true);
		expect(sync.cap_drop).toEqual(["ALL"]);
		expect(sync.security_opt).toEqual(["no-new-privileges:true"]);
		expect(sync.mem_limit).toBe("256m");
	});
	test("healthy once a bundle exists; no box waits for it (GitHub down must not keep boxes from starting)", () => {
		expect(sync.healthcheck.test).toEqual(["CMD", "test", "-s", "/srv/agent/AGENTS.md"]);
		for (const d of devs) expect(y.services[`box-${d.name}`].depends_on).toBeUndefined();
	});
});

describe("hosted apps (apps.json)", () => {
	const apps = validateApps(
		[
			{ name: "mastra", host: "mastra.example.com", port: 4111, slot: 0, access: "google", users: ["alex"] },
			{ name: "api", host: "api.example.com", port: 8080, slot: 3, access: "public" },
		],
		devs,
		site,
	);
	const y = Bun.YAML.parse(renderCompose(site, devs, apps)) as { services: Tree; networks: Tree };
	const c = renderCaddyfile(site, devs, apps);
	const siteBlock = (host: string) => c.slice(c.indexOf(`${host} {`), c.indexOf("\n}", c.indexOf(`${host} {`)));
	const app = (a: Record<string, unknown>) =>
		validateApps([{ name: "x1", host: "x.example.com", port: 80, slot: 0, access: "public", ...a }], devs, site);

	test("rejects bad entries, service names, box hosts, unknown users and reused slots", () => {
		expect(() => validateApps({}, devs, site)).toThrow();
		expect(() => app({ name: "Mastra" })).toThrow();
		for (const name of ["caddy", "stt", "whatsapp-bot", "box-x", "fastmail"])
			expect(() => app({ name })).toThrow(/chamberbox service/);
		expect(() => app({ host: HOST("alex") })).toThrow(/developer's box/);
		expect(() => app({ port: 0 })).toThrow();
		expect(() => app({ slot: 16 })).toThrow();
		expect(() => app({ access: "open" })).toThrow();
		expect(() => app({ access: "google" })).toThrow(/users/);
		expect(() => app({ access: "google", users: ["nobody"] })).toThrow(/not in developers.json/);
		expect(() => app({ users: ["alex"] })).toThrow(/only applies/);
		expect(() =>
			validateApps(
				[
					{ name: "a1", host: "a.example.com", port: 80, slot: 1, access: "public" },
					{ name: "b1", host: "b.example.com", port: 80, slot: 1, access: "public" },
				],
				devs,
				site,
			),
		).toThrow(/slot 1 is used twice/);
	});
	test("an app named like a developer's mcp server is refused", () => {
		const withMcp = validate(
			[
				{
					name: "alex",
					email: "a@example.com",
					mcp: [{ name: "notes", url: "http://notes:8080/mcp", tokenFile: "/etc/n/t" }],
				},
			],
			site,
		);
		expect(() =>
			validateApps([{ name: "notes", host: "n.example.com", port: 80, slot: 0, access: "public" }], withMcp, site),
		).toThrow(/mcp server name/);
	});
	test("each app gets a fixed-name network in the host-firewall range that only Caddy joins from this project", () => {
		expect(y.networks["app-mastra"]).toEqual({
			name: "testbox-app-mastra",
			ipam: { config: [{ subnet: "172.31.240.0/24" }] },
		});
		expect(y.networks["app-api"].ipam.config[0].subnet).toBe("172.31.243.0/24");
		expect(membersOf(y, "app-mastra")).toEqual(["caddy"]);
		expect(
			Object.entries(y.services)
				.filter(([, s]) => s.ports)
				.map(([n]) => n),
		).toEqual(["caddy"]);
	});
	test('an app with stt gets the shared speech-to-text on its network as "stt"; one without does not', () => {
		const withStt = validateApps(
			[
				{
					name: "mastra",
					host: "mastra.example.com",
					port: 4111,
					slot: 0,
					access: "google",
					users: ["alex"],
					stt: true,
				},
			],
			devs,
			site,
		);
		const sy = Bun.YAML.parse(renderCompose(site, devs, withStt)) as { services: Tree };
		expect(sy.services.stt.networks["app-mastra"]).toEqual({ aliases: ["stt"] });
		expect(membersOf(sy, "app-mastra")).toEqual(["caddy", "stt"]);
		expect(y.services.stt.networks["app-mastra"]).toBeUndefined();
		expect(() => app({ stt: "yes" })).toThrow(/stt must be/);
	});
	test("app subnets never meet box subnets, even at the developer limit", () => {
		const many = validate(
			Array.from({ length: 32 }, (_, i) => ({ name: `dev${i}`, email: `d${i}@example.com` })),
			site,
		);
		const ny = Bun.YAML.parse(renderCompose(site, many, apps)) as { networks: Tree };
		const subnets = Object.values(ny.networks).map((n) => n.ipam.config[0].subnet as string);
		expect(new Set(subnets).size).toBe(subnets.length);
		expect(() =>
			validate(
				Array.from({ length: 33 }, (_, i) => ({ name: `dev${i}`, email: `d${i}@example.com` })),
				site,
			),
		).toThrow();
	});
	test("a google app admits only its listed developers", () => {
		const m = siteBlock("mastra.example.com");
		expect(m).toContain("uri /oauth2/auth?allowed_emails=alex%40example.com\n");
		expect(m).not.toContain("ana%40example.com");
	});
	test("a public app has no login gate and never receives a client-sent login header", () => {
		const p = siteBlock("api.example.com");
		expect(p).not.toContain("forward_auth");
		expect(p).not.toContain("oauth2-proxy");
		expect(p.indexOf("request_header -X-Auth-Request-Email")).toBeLessThan(p.indexOf("reverse_proxy api:8080"));
	});
});

describe("speech-to-text (every box)", () => {
	const y = compose();
	const stt = y.services.stt;

	test("one shared service, reachable as stt on every box network, publishing nothing", () => {
		expect(stt.networks).toEqual({ "box-alex": { aliases: ["stt"] }, "box-ana-m": { aliases: ["stt"] } });
		expect(stt.ports).toBeUndefined();
		expect(Object.keys(y.services).filter((n) => n.startsWith("stt"))).toEqual(["stt"]);
	});
	test("every box gets its own public host, the speech-to-text URL and OpenChamber's remote-server switch, the token only through its env file", () => {
		for (const d of devs) expect(y.services[`box-${d.name}`].environment).toEqual(boxEnv(d.name));
		expect(STT_URL).toBe(boxEnv("alex").CHAMBERBOX_STT_URL);
		expect(stt.env_file).toEqual([`${S}/stt.env`]);
		expect(renderCompose(site, devs)).not.toMatch(/CHAMBERBOX_STT_TOKEN[A-Z_]*=/);
	});
	test("runs hardened and bounded: read-only, no capabilities, no volume, CPU and memory capped", () => {
		expect(stt.read_only).toBe(true);
		expect(stt.cap_drop).toEqual(["ALL"]);
		expect(stt.security_opt).toEqual(["no-new-privileges:true"]);
		expect(stt.volumes).toBeUndefined();
		expect(stt.cpus).toBe(2);
		expect(stt.mem_limit).toBe("2g");
		expect(Object.keys(y.volumes ?? {}).filter((v) => v.includes("stt"))).toEqual([]);
	});
});

describe("mounts (opt-in)", () => {
	const mount = (m: unknown) => validate([{ name: "alex", email: "a@example.com", mounts: m }], site);
	const mixed = validate(
		[
			{
				name: "alex",
				email: "alex@example.com",
				mounts: [
					{ volume: "notes_vault-alex", path: "/workspace/notes" },
					{ volume: "data_shared", path: "/workspace/data/shared" },
				],
			},
			{ name: "ana-m", email: "ana@example.com" },
		],
		site,
	);
	const y = compose(mixed);

	test("rejects bad lists, paths outside /workspace, WhatsApp's folder and reused paths", () => {
		expect(() => mount("x")).toThrow(/mounts/);
		expect(() => mount(Array.from({ length: 5 }, (_, i) => ({ volume: `v${i}`, path: `/workspace/p${i}` })))).toThrow(
			/at most 4/,
		);
		expect(() => mount([{ volume: "v", path: "/home/box/x" }])).toThrow(/path must match/);
		expect(() => mount([{ volume: "v", path: "/workspace/a/../../etc" }])).toThrow(/path must match/);
		expect(() => mount([{ volume: "v", path: "/workspace/whatsapp" }])).toThrow(/whatsapp/);
		expect(() => mount([{ volume: "v", path: "/workspace/whatsapp/media" }])).toThrow(/whatsapp/);
		expect(() => mount([{ volume: "bad volume", path: "/workspace/x" }])).toThrow(/volume/);
		expect(() =>
			mount([
				{ volume: "a", path: "/workspace/x" },
				{ volume: "b", path: "/workspace/x" },
			]),
		).toThrow(/used twice/);
		expect(() => mount([{ volume: "v", path: "/workspace/x", ro: true }])).toThrow(/unknown key ro/);
	});
	test("each mount is an external volume, mounted at its path in its developer's box only", () => {
		expect(y.volumes["mount-alex-0"]).toEqual({ name: "notes_vault-alex", external: true });
		expect(y.volumes["mount-alex-1"]).toEqual({ name: "data_shared", external: true });
		expect(y.services["box-alex"].volumes).toEqual(
			expect.arrayContaining(["mount-alex-0:/workspace/notes", "mount-alex-1:/workspace/data/shared"]),
		);
		expect(JSON.stringify(y.services["box-ana-m"])).not.toContain("mount-");
		const users = Object.entries(y.services)
			.filter(([, s]) => JSON.stringify(s.volumes ?? []).includes("mount-alex-"))
			.map(([n]) => n);
		expect(users).toEqual(["box-alex"]);
	});
	test("the box stays on its own network only", () => {
		expect(y.services["box-alex"].networks).toEqual(["box-alex"]);
	});
});

describe("mcp (opt-in)", () => {
	const notes = { name: "notes", url: "http://notes:8080/mcp", tokenFile: "/etc/notes/secrets/box-alex.token" };
	const mcp = (m: unknown, extra: Record<string, unknown> = {}) =>
		validate([{ name: "alex", email: "a@example.com", mcp: m, ...extra }], site);
	const mixed = validate(
		[
			{ name: "alex", email: "alex@example.com", fastmail: true, mcp: [{ ...notes, container: "notes-server-1" }] },
			{ name: "ana-m", email: "ana@example.com" },
		],
		site,
	);
	const rendered = renderCompose(site, mixed);
	const y = Bun.YAML.parse(rendered) as { services: Tree };

	test("rejects bad names, reserved names, duplicates, non-http URLs and relative token files", () => {
		expect(() => mcp([{ ...notes, name: "Notes" }])).toThrow(/name must match/);
		for (const name of ["n", "my--notes", "my-notes-", "-notes", "my_notes", `n${"o".repeat(31)}`])
			expect(() => mcp([{ ...notes, name }])).toThrow(/name must match/);
		for (const name of ["fastmail", "stt", "caddy", "whatsapp", "whatsappbot"])
			expect(() => mcp([{ ...notes, name }])).toThrow(/reserved/);
		expect(() => mcp([notes, notes])).toThrow(/used twice/);
		expect(() => mcp([{ ...notes, url: "https://notes.example.com/mcp" }])).toThrow(/url/);
		expect(() => mcp([{ ...notes, tokenFile: "box.token" }])).toThrow(/tokenFile/);
		expect(() => mcp([{ ...notes, container: "bad name" }])).toThrow(/container/);
		expect(() => mcp([1, 2, 3, 4, 5].map((i) => ({ ...notes, name: `notes${i}` })))).toThrow(/at most 4/);
	});
	test("the box gets the URL in compose and the server list, WhatsApp first, then Fastmail; the token stays in the env file", () => {
		expect(y.services["box-alex"].environment).toEqual({
			...boxEnv("alex"),
			FASTMAIL_MCP_URL: "http://fastmail:8080/mcp",
			NOTES_MCP_URL: "http://notes:8080/mcp",
			CHAMBERBOX_MCP_SERVERS: "fastmail notes",
		});
		expect(y.services["box-ana-m"].environment).toEqual(boxEnv("ana-m"));
		expect(rendered).not.toContain("NOTES_MCP_TOKEN=");
	});
	test("a hyphenated name is the OpenCode server name; its variables use `_`", () => {
		const compose = Bun.YAML.parse(renderCompose(site, mcp([{ ...notes, name: "team-notes" }]))) as { services: Tree };
		expect(compose.services["box-alex"].environment).toMatchObject({
			TEAM_NOTES_MCP_URL: "http://notes:8080/mcp",
			CHAMBERBOX_MCP_SERVERS: "team-notes",
		});
	});
	test("no service is generated for it: the serving container joins from its own project", () => {
		expect(Object.keys(y.services).filter((n) => n.includes("notes"))).toEqual([]);
		expect(membersOf(y, "box-alex")).toEqual(["box-alex", "caddy", "fastmail-alex", "stt"]);
	});
});

describe("home proxy (opt-in)", () => {
	const mixed = validate(
		[
			{ name: "alex", email: "alex@example.com", homeProxy: true },
			{ name: "ana-m", email: "ana@example.com" },
		],
		site,
	);
	const y = compose(mixed);

	test("rejects a non-boolean homeProxy flag", () => {
		expect(() => validate([{ name: "alex", email: "a@example.com", homeProxy: 1 }], site)).toThrow();
	});
	test("only the opted-in developer gets the proxy node, relay and HOME_PROXY", () => {
		expect(
			Object.keys(y.services)
				.filter((n) => /^(ts-proxy|proxy-relay)-/.test(n))
				.sort(),
		).toEqual(["proxy-relay-alex", "ts-proxy-alex"]);
		expect(y.services["box-alex"].environment).toEqual({ ...boxEnv("alex"), HOME_PROXY: "http://home-proxy:8888" });
		expect(y.services["box-ana-m"].environment).toEqual(boxEnv("ana-m"));
	});
	test("the proxy node is a separate tailnet identity named after the site, reachable from its box only", () => {
		const ts = y.services["ts-proxy-alex"];
		expect(ts.environment.TS_EXTRA_ARGS).toBe("--advertise-tags=tag:box-proxy");
		expect(ts.environment.TS_HOSTNAME).toBe("testbox-alex-proxy");
		expect(ts.env_file).toEqual([`${S}/ts-proxy-alex.env`]);
		expect(ts.networks).toEqual({ "box-alex": { aliases: ["home-proxy"] } });
		expect(membersOf(y, "box-ana-m")).toEqual(["box-ana-m", "caddy", "stt"]);
	});
	test("the box still never joins the tailnet", () => {
		const box = y.services["box-alex"];
		expect(box.networks).toEqual(["box-alex"]);
		expect(box.network_mode).toBeUndefined();
	});
	test("the relay runs in the node's namespace, unprivileged, and forwards to relay.target only", () => {
		const r = y.services["proxy-relay-alex"];
		expect(r.network_mode).toBe("service:ts-proxy-alex");
		expect(r.user).toBe("65534:65534");
		expect(r.cap_drop).toEqual(["ALL"]);
		expect(r.read_only).toBe(true);
		expect(r.restart).toBe("unless-stopped");
		const script = r.command.join("\n") as string;
		expect(script.match(/TCP:[^ ,]+/g)).toEqual(["TCP:192.0.2.10:8888"]);
		// Without this exit the relay stays in a dead namespace after its node restarts (seen in testing).
		expect(script).toContain("tailscale0");
	});
	test("no secret values in the rendered compose", () => {
		expect(renderCompose(site, mixed)).not.toMatch(/TS_AUTHKEY=|tskey-/);
	});
});

describe("whatsapp (opt-in)", () => {
	const mixed = validate(
		[
			{ name: "alex", email: "alex@example.com", homeProxy: true, whatsapp: true },
			{ name: "ana-m", email: "ana@example.com" },
		],
		site,
	);
	const y = compose(mixed);

	test("rejects a non-boolean whatsapp flag", () => {
		expect(() => validate([{ name: "alex", email: "a@example.com", whatsapp: "on" }], site)).toThrow();
	});
	test("only the opted-in developer gets the bridge, the MCP URL and the media mount", () => {
		expect(Object.keys(y.services).filter((n) => n.startsWith("whatsapp-"))).toEqual(["whatsapp-alex"]);
		expect(y.services["box-alex"].environment).toEqual({
			...boxEnv("alex"),
			HOME_PROXY: "http://home-proxy:8888",
			WHATSAPP_MCP_URL: "http://whatsapp:8080/mcp",
			CHAMBERBOX_MCP_SERVERS: "whatsapp",
		});
		expect(y.services["box-alex"].volumes).toContain("whatsapp-alex-media:/workspace/whatsapp/media");
		expect(y.services["box-ana-m"].environment).toEqual(boxEnv("ana-m"));
		expect(JSON.stringify(y.services["box-ana-m"])).not.toContain("whatsapp");
	});
	test("the bridge is reachable from its own box only, and publishes nothing", () => {
		const wa = y.services["whatsapp-alex"];
		expect(wa.networks).toEqual({ "box-alex": { aliases: ["whatsapp"] } });
		expect(wa.ports).toBeUndefined();
		expect(membersOf(y, "box-ana-m")).toEqual(["box-ana-m", "caddy", "stt"]);
	});
	test("the WhatsApp session volume is mounted by the bridge alone; the box gets only the media", () => {
		const mounts = Object.entries(y.services)
			.filter(([, s]) => JSON.stringify(s.volumes ?? []).includes("whatsapp-alex-session"))
			.map(([n]) => n);
		expect(mounts).toEqual(["whatsapp-alex"]);
		expect(y.services["whatsapp-alex"].volumes).toContain("whatsapp-alex-media:/app/statics/media");
	});
	test("the bridge runs hardened, read-only, with its credential only in its env file, named after the site", () => {
		const wa = y.services["whatsapp-alex"];
		expect(wa.read_only).toBe(true);
		expect(wa.cap_drop).toEqual(["ALL"]);
		expect(wa.security_opt).toEqual(["no-new-privileges:true"]);
		expect(wa.env_file).toEqual([`${S}/whatsapp-alex.env`]);
		expect(wa.environment).toEqual({
			CHAMBERBOX_WHATSAPP_DEVICE: "alex",
			CHAMBERBOX_WHATSAPP_MEDIA: "/workspace/whatsapp/media",
			CHAMBERBOX_WHATSAPP_OS: "testbox",
		});
		expect(
			compose(mixed, siteWith({ title: "Test Box" })).services["whatsapp-alex"].environment.CHAMBERBOX_WHATSAPP_OS,
		).toBe("Test Box");
		expect(renderCompose(site, mixed)).not.toMatch(/APP_BASIC_AUTH=|WHATSAPP_MCP_TOKEN=|CHAMBERBOX_WHATSAPP_TOKEN=/);
	});
});

describe("whatsapp: more numbers in one box", () => {
	const multi = validate(
		[
			{ name: "alex", email: "alex@example.com", whatsapp: true, whatsappAccounts: ["bot"] },
			{ name: "ana-m", email: "ana@example.com", whatsapp: true },
		],
		site,
	);
	const y = compose(multi);

	test("rejects bad account lists", () => {
		expect(() => validate([{ name: "alex", email: "a@example.com", whatsappAccounts: ["bot"] }], site)).toThrow(
			/needs "whatsapp": true/,
		);
		for (const whatsappAccounts of ["bot", ["Bot"], ["my-bot"], ["bot", "bot"]])
			expect(() =>
				validate([{ name: "alex", email: "a@example.com", whatsapp: true, whatsappAccounts }], site),
			).toThrow();
	});
	test("rejects an account whose bridge would clash with another developer's", () => {
		expect(() =>
			validate(
				[
					{ name: "alex", email: "a@example.com", whatsapp: true, whatsappAccounts: ["bot"] },
					{ name: "alex-bot", email: "c@example.com", whatsapp: true },
				],
				site,
			),
		).toThrow(/whatsapp-alex-bot/);
	});
	test("the main number keeps its names, so the linked session survives adding an account", () => {
		const wa = y.services["whatsapp-alex"];
		expect(wa.environment.CHAMBERBOX_WHATSAPP_DEVICE).toBe("alex");
		expect(wa.volumes).toEqual(["whatsapp-alex-session:/app/storages", "whatsapp-alex-media:/app/statics/media"]);
		expect(wa.networks).toEqual({ "box-alex": { aliases: ["whatsapp"] } });
	});
	test("each extra number has its own bridge, session, media, secrets and alias on the owner's box only", () => {
		const bot = y.services["whatsapp-alex-bot"];
		expect(bot.environment).toEqual({
			CHAMBERBOX_WHATSAPP_DEVICE: "alex-bot",
			CHAMBERBOX_WHATSAPP_MEDIA: "/workspace/whatsapp/bot/media",
			CHAMBERBOX_WHATSAPP_OS: "testbox",
		});
		expect(bot.env_file).toEqual([`${S}/whatsapp-alex-bot.env`]);
		expect(bot.volumes).toEqual([
			"whatsapp-alex-bot-session:/app/storages",
			"whatsapp-alex-bot-media:/app/statics/media",
		]);
		expect(bot.networks).toEqual({ "box-alex": { aliases: ["whatsapp-bot"] } });
		expect(bot.read_only).toBe(true);
		expect(bot.cap_drop).toEqual(["ALL"]);
		expect(Object.keys(y.volumes)).toEqual(
			expect.arrayContaining(["whatsapp-alex-bot-session", "whatsapp-alex-bot-media"]),
		);
		const mounts = Object.entries(y.services)
			.filter(([, s]) => JSON.stringify(s.volumes ?? []).includes("whatsapp-alex-bot-session"))
			.map(([n]) => n);
		expect(mounts).toEqual(["whatsapp-alex-bot"]);
	});
	test("the box gets one URL and one media mount per number; another developer gets none of them", () => {
		const box = y.services["box-alex"];
		expect(box.environment).toEqual({
			...boxEnv("alex"),
			WHATSAPP_MCP_URL: "http://whatsapp:8080/mcp",
			WHATSAPP_BOT_MCP_URL: "http://whatsapp-bot:8080/mcp",
			CHAMBERBOX_MCP_SERVERS: "whatsapp whatsapp-bot",
		});
		expect(box.volumes).toEqual(
			expect.arrayContaining([
				"whatsapp-alex-media:/workspace/whatsapp/media",
				"whatsapp-alex-bot-media:/workspace/whatsapp/bot/media",
			]),
		);
		const ana = y.services["box-ana-m"];
		expect(ana.environment).toEqual({
			...boxEnv("ana-m"),
			WHATSAPP_MCP_URL: "http://whatsapp:8080/mcp",
			CHAMBERBOX_MCP_SERVERS: "whatsapp",
		});
		expect(JSON.stringify(ana)).not.toContain("bot");
		expect(membersOf(y, "box-ana-m")).toEqual(["box-ana-m", "caddy", "stt", "whatsapp-ana-m"]);
	});
});

describe("fastmail (opt-in)", () => {
	const mixed = validate(
		[
			{ name: "alex", email: "alex@example.com", whatsapp: true, fastmail: true },
			{ name: "ana-m", email: "ana@example.com" },
		],
		site,
	);
	const y = compose(mixed);

	test("rejects a non-boolean fastmail flag", () => {
		expect(() => validate([{ name: "alex", email: "a@example.com", fastmail: 1 }], site)).toThrow();
	});
	test("only the opted-in developer gets the gate, the MCP URL and the server list", () => {
		expect(Object.keys(y.services).filter((n) => n.startsWith("fastmail-"))).toEqual(["fastmail-alex"]);
		expect(y.services["box-alex"].environment.FASTMAIL_MCP_URL).toBe("http://fastmail:8080/mcp");
		expect(y.services["box-alex"].environment.WHATSAPP_MCP_URL).toBe("http://whatsapp:8080/mcp");
		expect(y.services["box-alex"].environment.CHAMBERBOX_MCP_SERVERS).toBe("whatsapp fastmail");
		expect(JSON.stringify(y.services["box-ana-m"])).not.toContain("fastmail");
	});
	test("the gate is reachable from its own box only, holds no volume, publishes nothing", () => {
		const fm = y.services["fastmail-alex"];
		expect(fm.networks).toEqual({ "box-alex": { aliases: ["fastmail"] } });
		expect(fm.ports).toBeUndefined();
		expect(fm.volumes).toBeUndefined();
		expect(membersOf(y, "box-ana-m")).toEqual(["box-ana-m", "caddy", "stt"]);
	});
	test("the gate runs hardened with the Fastmail token only in its env file", () => {
		const fm = y.services["fastmail-alex"];
		expect(fm.read_only).toBe(true);
		expect(fm.cap_drop).toEqual(["ALL"]);
		expect(fm.security_opt).toEqual(["no-new-privileges:true"]);
		expect(fm.env_file).toEqual([`${S}/fastmail-alex.env`]);
		expect(renderCompose(site, mixed)).not.toMatch(/FASTMAIL_API_TOKEN=|FASTMAIL_MCP_TOKEN=|fmu1-/);
	});
});

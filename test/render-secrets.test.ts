// render-secrets.sh on the host: the render input a successful manual deploy retains, and the release
// (--release check|local) that reuses it without the operator's secret source. The script runs here as the calling
// user with CHAMBERBOX_TEST_ROOT standing in for / (a run as root ignores it, so the suite is skipped as root: it
// would write the real /etc). It needs bash 4 (associative arrays), like the Linux hosts it runs on.
import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderSiteEnv, validateSite } from "../scripts/render";

const bashMajor = Number(Bun.spawnSync(["bash", "-c", "echo $BASH_VERSINFO"]).stdout.toString().trim());
const suite = bashMajor >= 4 && process.getuid?.() !== 0 ? describe : describe.skip;

const REPO = "git@github.com:example/agent-config.git";
const OTHER_REPO = "git@github.com:example/other-config.git";

let root = "";
let tree = "";
let secrets = "";

/** A fresh host: the tree with render-secrets.sh and its site.env, and the (not yet existing) secrets directory. */
function setup(agent: boolean, speech = false) {
	root = mkdtempSync(join(tmpdir(), "render-secrets-"));
	tree = join(root, "opt");
	secrets = join(root, "etc/testbox/secrets");
	mkdirSync(tree);
	copyFileSync(join(import.meta.dir, "../render-secrets.sh"), join(tree, "render-secrets.sh"));
	const site = validateSite({
		name: "testbox",
		domain: "box.example.com",
		adminUser: "admin",
		boxMemory: "6g",
		...(speech ? { stt: { container: "example-stt-1" } } : {}),
		env: { oauthClientId: "OAUTH_ID", oauthClientSecret: "OAUTH_SECRET", modelKey: "MODEL_KEY_{DEV}" },
		model: { keyEnv: "MODEL_API_KEY" },
		agent: {
			sharedRepo: "https://github.com/example/skills.git",
			...(agent ? { configRepo: REPO, layer: "box" } : {}),
		},
	});
	writeFileSync(join(tree, "site.env"), renderSiteEnv(site));
}

afterEach(() => {
	if (root) rmSync(root, { recursive: true, force: true });
	root = "";
});

/** The KEY=VALUE lines deploy.sh pipes: the shared keys and one distinct model key per developer. */
function input(devs: string[]) {
	const keys: Record<string, string> = {
		OAUTH2_PROXY_CLIENT_ID: "client-id",
		OAUTH2_PROXY_CLIENT_SECRET: "client-secret",
		RESTIC_AWS_ACCESS_KEY_ID: "access-key",
		RESTIC_AWS_SECRET_ACCESS_KEY: "secret-key",
		RESTIC_PASSWORD: "repo-password",
		RESTIC_S3_BUCKET: "bucket",
		RESTIC_S3_REGION: "eu-west-1",
	};
	devs.forEach((d, i) => {
		keys[`MODEL_KEY_${d}`] = String.fromCharCode(97 + i).repeat(40);
	});
	return `${Object.entries(keys)
		.map(([k, v]) => `${k}=${v}`)
		.join("\n")}\n`;
}

function render(args: string[], stdin?: string) {
	const r = Bun.spawnSync(["bash", join(tree, "render-secrets.sh"), ...args], {
		stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
		env: { ...process.env, CHAMBERBOX_TEST_ROOT: root },
		stdout: "pipe",
		stderr: "pipe",
	});
	return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/** A successful manual deploy: render with the operator's input, then keep it (null: the deploy failed before that). */
function deploy(agent: boolean, devs: string[], promote: string | null = agent ? REPO : "") {
	const r = render(["--agent-config", agent ? REPO : "", ...devs], input(devs));
	if (r.code !== 0) throw new Error(r.err);
	if (promote === null) return;
	const p = render(["--promote", promote]);
	if (p.code !== 0) throw new Error(p.err);
}

const mode = (path: string) => statSync(path).mode & 0o777;
const read = (name: string) => readFileSync(join(secrets, name), "utf8");
const retained = () => read("render-input.env");
/** Every file in the secrets directory, by name and content. */
const snapshot = () =>
	readdirSync(secrets)
		.sort()
		.map((f) => `${f}\n${read(f)}`)
		.join("\n--\n");

suite("retained render input", () => {
	test("a manual run keeps exactly the keys it needed, and only --promote makes them the retained input", () => {
		setup(true);
		const r = render(["--agent-config", REPO, "alex"], input(["alex"]));
		expect(r.code).toBe(0);
		const pending = read("render-input.pending");
		expect(pending.trimEnd().split("\n")).toEqual(input(["alex"]).trimEnd().split("\n"));
		expect(mode(join(secrets, "render-input.pending"))).toBe(0o600);
		expect(existsSync(join(secrets, "render-input.env"))).toBe(false);

		expect(render(["--promote", REPO]).code).toBe(0);
		expect(retained().split("\n")).toEqual([
			"# chamberbox render input v1",
			`# agent-config-registered=${REPO}`,
			...pending.trimEnd().split("\n"),
			"",
		]);
		expect(mode(join(secrets, "render-input.env"))).toBe(0o600);
		expect(existsSync(join(secrets, "render-input.pending"))).toBe(false);
	});

	test("a refused run retains nothing, and --promote has nothing to keep without a run", () => {
		setup(false);
		const refused = render(["alex"], `${input(["alex"])}UNRELATED_SECRET=value\n`);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("unexpected key");
		expect(existsSync(secrets)).toBe(false);

		const promote = render(["--promote", ""]);
		expect(promote.code).toBe(1);
		expect(existsSync(join(secrets, "render-input.env"))).toBe(false);
		expect(render(["--promote", "not-a-repository"]).code).toBe(2);
	});
});

suite("speech-to-text client", () => {
	test("site without stt: no CHAMBERBOX_STT_URL, and render-secrets writes neither stt.env nor stt-<dev>.secrets", () => {
		setup(false);
		mkdirSync(secrets, { recursive: true });
		for (const name of ["stt.env", "stt-alex.secrets"]) writeFileSync(join(secrets, name), "obsolete");
		deploy(false, ["alex"]);
		expect(readdirSync(secrets).filter((file) => file.startsWith("stt"))).toEqual([]);
		expect(read("box-alex.env")).not.toContain("CHAMBERBOX_STT_");
	});

	test("each box keeps only its own speech token across deploys", () => {
		setup(false, true);
		const devs = ["alex", "app-sam"];
		deploy(false, devs);
		const tokens = devs.map((dev) => read(`stt-${dev}.secrets`));
		expect(tokens[0]).not.toBe(tokens[1]);
		deploy(false, devs);
		expect(devs.map((dev) => read(`stt-${dev}.secrets`))).toEqual(tokens);
		for (const dev of devs) {
			const token = read(`stt-${dev}.secrets`);
			expect(token).toMatch(/^TOKEN=[0-9a-f]{64}\n$/);
			expect(read(`box-${dev}.env`)).toContain(`CHAMBERBOX_STT_${token}`);
		}
		expect(existsSync(join(secrets, "stt.env"))).toBe(false);
	});
});

suite("release", () => {
	test("check changes nothing on the host and needs no input", () => {
		setup(true);
		deploy(true, ["alex"]);
		const before = snapshot();
		const r = render(["--release", "check", "--agent-config", REPO, "alex"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain("release check ok");
		expect(snapshot()).toBe(before);
	});

	test("local renders what the manual deploy rendered, keeps the generated tokens and retains again", () => {
		setup(true, true);
		deploy(true, ["alex"]);
		const files = [
			"box-alex.env",
			"stt-alex.secrets",
			"cookie-secret",
			"oauth2-proxy.env",
			"restic.env",
			"agent-config-deploy-key",
		];
		const before = files.map(read);
		const retainedBefore = retained();
		const r = render(["--release", "local", "--agent-config", REPO, "alex"]);
		expect(r.code).toBe(0);
		expect(files.map(read)).toEqual(before);
		expect(retained()).toBe(retainedBefore);
		expect(render(["--promote", REPO]).code).toBe(0);
		expect(retained()).toBe(retainedBefore);
	});

	test("a site without a config repository needs no registration", () => {
		setup(false);
		deploy(false, ["alex"]);
		expect(retained()).not.toContain("agent-config-registered");
		expect(render(["--release", "check", "--agent-config", "", "alex"]).code).toBe(0);
		expect(render(["--release", "local", "--agent-config", "", "alex"]).code).toBe(0);
	});

	test("keys the site no longer needs are dropped from what is retained", () => {
		setup(true);
		deploy(true, ["alex", "sam"]);
		expect(retained()).toContain("MODEL_KEY_sam=");
		expect(render(["--release", "local", "--agent-config", REPO, "alex"]).code).toBe(0);
		expect(render(["--promote", REPO]).code).toBe(0);
		expect(retained()).toContain("MODEL_KEY_alex=");
		expect(retained()).not.toContain("MODEL_KEY_sam");
	});

	/** The secrets a CI job sent, in a root-only file on the host. */
	function sent(text: string, fileMode = 0o600) {
		const path = join(root, "sent.env");
		writeFileSync(path, text, { mode: fileMode });
		chmodSync(path, fileMode);
		return path;
	}

	test("--input: new and changed secrets are released without a manual deploy, and retained", () => {
		setup(true);
		deploy(true, ["alex"]);
		const file = sent(input(["alex", "sam"]).replace("client-secret", "rotated-secret"));
		const before = snapshot();
		const args = ["--input", file, "--agent-config", REPO, "alex", "sam"];
		expect(render(["--release", "check", ...args]).code).toBe(0);
		expect(snapshot()).toBe(before);
		expect(render(["--release", "local", ...args]).code).toBe(0);
		expect(read("oauth2-proxy.env")).toContain("rotated-secret");
		expect(retained()).not.toContain("rotated-secret");
		expect(render(["--promote", REPO]).code).toBe(0);
		expect(retained()).toContain("OAUTH2_PROXY_CLIENT_SECRET=rotated-secret");
		expect(retained()).toContain("MODEL_KEY_sam=");
	});

	test("--input: a bad file is refused with status 3, no value shown, nothing written", () => {
		setup(true);
		deploy(true, ["alex"]);
		const before = snapshot();
		const good = input(["alex"]);
		for (const [text, says, fileMode] of [
			[good.replace(/^RESTIC_PASSWORD=.*\n/m, ""), "RESTIC_PASSWORD is not in the secrets sent"],
			[`${good}hunter2 line\n`, "not KEY=VALUE"],
			[`${good}RESTIC_PASSWORD=hunter2\n`, "twice"],
			[good, "mode 0600", 0o640],
		] as [string, string, number?][]) {
			const file = sent(text, fileMode);
			for (const releaseMode of ["check", "local"]) {
				const r = render(["--release", releaseMode, "--input", file, "--agent-config", REPO, "alex"]);
				expect(r.code).toBe(3);
				expect(r.err).toContain(says);
				expect(r.err + r.out).not.toContain("hunter2");
			}
		}
		expect(snapshot()).toBe(before);
	});

	test("--input does not register a config repository, and goes only with --release", () => {
		setup(true);
		deploy(true, ["alex"]);
		const file = sent(input(["alex"]));
		expect(render(["--release", "check", "--input", file, "--agent-config", OTHER_REPO, "alex"]).code).toBe(3);
		expect(render(["--input", file, "alex"], input(["alex"])).code).toBe(2);
	});

	test("an unknown mode is a usage error", () => {
		setup(false);
		expect(render(["--release", "now", "alex"]).code).toBe(2);
	});

	// Each case is a site that a manual deploy must handle first. check and local both refuse with status 3, naming
	// the cause, before anything under /etc changes: in particular a release never generates agent-sync's deploy key.
	const CASES: {
		name: string;
		says: string;
		promote?: string | null;
		repo?: string;
		devs?: string[];
		prepare?: () => void;
	}[] = [
		{ name: "no manual deploy finished (nothing retained)", says: "no retained render input", promote: null },
		{
			name: "a developer was added",
			says: "MODEL_KEY_sam is not in the retained render input",
			devs: ["alex", "sam"],
		},
		{
			name: "a config repository no manual deploy registered (it changed)",
			says: "no deploy key registered",
			repo: OTHER_REPO,
		},
		{ name: "a config repository that was never registered", says: "no deploy key registered", promote: "" },
		{
			name: "the deploy key is gone",
			says: "deploy key",
			prepare: () => rmSync(join(secrets, "agent-config-deploy-key")),
		},
		{
			name: "the deploy key is not a key",
			says: "deploy key",
			prepare: () => writeFileSync(join(secrets, "agent-config-deploy-key"), "garbage\n", { mode: 0o600 }),
		},
		{
			name: "the retained input is readable by others",
			says: "mode 0600",
			prepare: () => chmodSync(join(secrets, "render-input.env"), 0o640),
		},
		{
			name: "the retained input is a symlink",
			says: "regular file",
			prepare: () => {
				const real = join(root, "elsewhere.env");
				copyFileSync(join(secrets, "render-input.env"), real);
				chmodSync(real, 0o600);
				rmSync(join(secrets, "render-input.env"));
				symlinkSync(real, join(secrets, "render-input.env"));
			},
		},
		{ name: "the secrets directory is open to others", says: "mode 0700", prepare: () => chmodSync(secrets, 0o755) },
		{
			name: "the retained input is in another format",
			says: "not in the format",
			prepare: () =>
				writeFileSync(join(secrets, "render-input.env"), retained().replace("render input v1", "render input v0"), {
					mode: 0o600,
				}),
		},
		{
			name: "the retained input has a line that is not a key",
			says: "cannot parse",
			prepare: () => writeFileSync(join(secrets, "render-input.env"), `${retained()}not a key line\n`, { mode: 0o600 }),
		},
		{
			name: "the retained input lists a key twice",
			says: "twice",
			prepare: () =>
				writeFileSync(join(secrets, "render-input.env"), `${retained()}RESTIC_PASSWORD=again\n`, { mode: 0o600 }),
		},
		{
			name: "a retained value is empty",
			says: "RESTIC_PASSWORD is not in the retained render input",
			prepare: () =>
				writeFileSync(
					join(secrets, "render-input.env"),
					retained().replace("RESTIC_PASSWORD=repo-password", "RESTIC_PASSWORD="),
					{ mode: 0o600 },
				),
		},
	];
	for (const c of CASES) {
		test(`refused with status 3, nothing written: ${c.name}`, () => {
			setup(true);
			deploy(true, ["alex"], c.promote === undefined ? REPO : c.promote);
			c.prepare?.();
			const before = snapshot();
			for (const releaseMode of ["check", "local"]) {
				const r = render(["--release", releaseMode, "--agent-config", c.repo ?? REPO, ...(c.devs ?? ["alex"])]);
				expect(r.code).toBe(3);
				expect(r.err).toContain(c.says);
			}
			expect(snapshot()).toBe(before);
		});
	}
});

// The WhatsApp extension (box/extensions/whatsapp) and its box side (box/whatsapp-extension.mjs): the package passes
// the SDK's check, the committed bundles match the sources, the service answers the panel against a fake gate, and
// reconcile installs, approves and removes it against a fake OpenChamber.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXTENSION_ID, numbersFromEnv, reconcile } from "../box/whatsapp-extension.mjs";
import { FAKE_PAIR_CODE, FAKE_TOKEN, startFakeGate } from "./fixtures/fake-whatsapp-gate";

const ROOT = join(import.meta.dir, "..");
const EXTENSION = "box/extensions/whatsapp";

const run = (cmd: string[]) => Bun.spawnSync(cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });

describe("the package", () => {
	test("the extension passes the SDK's own package check", () => {
		const r = run(["bun", "node_modules/@openchamber/sdk/scripts/check-guest.ts", EXTENSION]);
		expect(r.stderr.toString()).toBe("");
		expect(r.exitCode).toBe(0);
	});
	test("the committed bundles are what the sources build", () => {
		const r = run(["bun", "scripts/build-extensions.ts", "--check"]);
		expect(r.stderr.toString()).not.toContain("stale:");
		expect(r.exitCode).toBe(0);
	});
});

test("numbers come from the box environment: main first, accounts by name, none without its token", () => {
	const numbers = numbersFromEnv({
		WHATSAPP_ZED_MCP_URL: "http://whatsapp-zed:8080/mcp",
		WHATSAPP_ZED_MCP_TOKEN: "t-zed",
		WHATSAPP_MCP_URL: "http://whatsapp:8080/mcp",
		WHATSAPP_MCP_TOKEN: "t-main",
		WHATSAPP_BOT_MCP_URL: "http://whatsapp-bot:8080/mcp",
		WHATSAPP_BOT_MCP_TOKEN: "t-bot",
		WHATSAPP_LOST_MCP_URL: "http://whatsapp-lost:8080/mcp",
	});
	expect(numbers.map((n) => [n.account, n.server, n.label, n.media])).toEqual([
		["main", "whatsapp", "main number", "/workspace/whatsapp/media"],
		["bot", "whatsapp-bot", "'bot' number", "/workspace/whatsapp/bot/media"],
		["zed", "whatsapp-zed", "'zed' number", "/workspace/whatsapp/zed/media"],
	]);
	expect(numbers[1]).toMatchObject({ url: "http://whatsapp-bot:8080/mcp", token: "t-bot" });
	expect(numbersFromEnv({ WHATSAPP_MCP_URL: "http://whatsapp:8080/mcp", WHATSAPP_MCP_TOKEN: "" })).toEqual([]);
});

describe("the service", () => {
	const token = "service-token";
	const gate = startFakeGate();
	const gateUrl = `http://127.0.0.1:${gate.port}/mcp`;
	// A gate nobody listens on: a port taken and released.
	const closed = Bun.serve({ port: 0, fetch: () => new Response() });
	const deadUrl = `http://127.0.0.1:${closed.port}/mcp`;
	closed.stop(true);
	const dir = mkdtempSync(join(tmpdir(), "chamberbox-wa-"));
	let base = "";
	let service: Bun.Subprocess | undefined;

	const request = (method: string, path: string, body?: unknown, auth = true) =>
		fetch(`${base}${path}`, {
			method,
			headers: auth ? { Authorization: `Bearer ${token}` } : {},
			body: body === undefined ? undefined : JSON.stringify(body),
		});

	beforeAll(async () => {
		// qrencode -t ASCII draws dark modules as "##" and light ones as two spaces, and may drop trailing spaces.
		writeFileSync(join(dir, "qrencode"), '#!/bin/sh\nprintf "##  ##\\n  ##  \\n####\\n"\n');
		chmodSync(join(dir, "qrencode"), 0o755);
		const numbersFile = join(dir, "whatsapp.json");
		writeFileSync(
			numbersFile,
			JSON.stringify({
				numbers: [
					{ account: "main", server: "whatsapp", label: "main number", url: gateUrl, token: FAKE_TOKEN, media: "m" },
					{ account: "bot", server: "whatsapp-bot", label: "'bot' number", url: deadUrl, token: "t-bot", media: "b" },
				],
			}),
		);
		const free = Bun.serve({ port: 0, fetch: () => new Response() });
		const port = free.port;
		free.stop(true);
		base = `http://127.0.0.1:${port}`;
		service = Bun.spawn([process.execPath, `${EXTENSION}/service/main.js`], {
			cwd: ROOT,
			env: {
				OPENCHAMBER_SERVICE_PORT: String(port),
				OPENCHAMBER_SERVICE_TOKEN: token,
				CHAMBERBOX_WHATSAPP_NUMBERS_FILE: numbersFile,
				PATH: `${dir}:${process.env.PATH}`,
			},
			stdout: "inherit",
			stderr: "inherit",
		});
		// The service prints nothing when ready; like OpenChamber, poll its /health until it answers.
		for (let i = 0; i < 100; i++) {
			try {
				if ((await request("GET", "/health")).ok) return;
			} catch {}
			await Bun.sleep(50);
		}
		throw new Error("the service did not start");
	});
	afterAll(() => {
		service?.kill();
		gate.stop(true);
		rmSync(dir, { recursive: true, force: true });
	});

	test("the service refuses a request without its token", async () => {
		expect((await request("GET", "/numbers", undefined, false)).status).toBe(401);
	});
	test("GET /numbers reports link state and never a URL or a token", async () => {
		const res = await request("GET", "/numbers");
		expect(res.status).toBe(200);
		const text = await res.text();
		const { numbers } = JSON.parse(text);
		expect(numbers[0]).toEqual({ account: "main", label: "main number", linked: false, connected: false });
		expect(numbers[1]).toMatchObject({ account: "bot", linked: false, connected: false });
		expect(numbers[1].error).toBeString();
		expect(Object.keys(numbers[1]).sort()).toEqual(["account", "connected", "error", "label", "linked"]);
		for (const secret of [FAKE_TOKEN, "t-bot", gateUrl, deadUrl]) expect(text).not.toContain(secret);
	});
	test("POST /pair/qr answers the QR code as rows of 0 and 1", async () => {
		const res = await request("POST", "/pair/qr", { account: "main" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ rows: ["101", "010", "110"] });
	});
	test("POST /pair/code refuses a short phone number and answers the pairing code", async () => {
		const short = await request("POST", "/pair/code", { account: "main", phone: "+1 555" });
		expect(short.status).toBe(400);
		expect(await short.json()).toEqual({ error: "that does not look like a phone number" });
		const res = await request("POST", "/pair/code", { account: "main", phone: "+1 (555) 555-0100" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ code: FAKE_PAIR_CODE });
	});
	test("a number this box does not have is a 404", async () => {
		for (const path of ["/pair/qr", "/pair/code"]) {
			const res = await request("POST", path, { account: "other", phone: "15555550100" });
			expect(res.status).toBe(404);
			expect(await res.json()).toEqual({ error: "unknown number" });
		}
	});
	test("a gate that does not answer is a 502 with its error", async () => {
		const res = await request("POST", "/pair/qr", { account: "bot" });
		expect(res.status).toBe(502);
		expect((await res.json()).error).toBeString();
	});
});

describe("reconcile", () => {
	type Row = { id: string; enabled: boolean; capabilities: { requested: string[]; granted: string[] } };
	const REQUESTED = ["service", "skills"];
	const state = { rows: [] as Row[], calls: [] as string[] };
	const openchamber = Bun.serve({
		port: 0,
		async fetch(req) {
			const path = new URL(req.url).pathname;
			state.calls.push(`${req.method} ${path}`);
			if (req.method === "GET" && path === "/api/guests") return Response.json({ guests: state.rows });
			if (req.method === "POST" && path === "/api/guests") {
				const body = (await req.json()) as { path?: string; replace?: boolean };
				if (body.path !== "/ext") return Response.json({ error: "invalid-path" }, { status: 400 });
				state.rows.push({ id: EXTENSION_ID, enabled: true, capabilities: { requested: REQUESTED, granted: [] } });
				return Response.json({ guest: {} }, { status: 201 });
			}
			const row = state.rows.find((r) => path.startsWith(`/api/guests/${r.id}`));
			if (!row) return Response.json({ error: "not-found" }, { status: 404 });
			if (req.method === "PUT" && path.endsWith("/capabilities")) {
				const { granted } = (await req.json()) as { granted: string[] };
				if ([...granted].sort().join() !== [...row.capabilities.requested].sort().join())
					return Response.json({ error: "invalid-request" }, { status: 400 });
				row.capabilities.granted = granted;
				return Response.json({ guest: row });
			}
			if (req.method === "DELETE") {
				state.rows = state.rows.filter((r) => r !== row);
				return new Response(null, { status: 204 });
			}
			return Response.json({ error: "not-found" }, { status: 404 });
		},
	});
	const base = `http://127.0.0.1:${openchamber.port}`;
	const given = (rows: Row[]) => {
		state.rows = rows;
		state.calls = [];
	};
	const row = (granted: string[], enabled = true): Row => ({
		id: EXTENSION_ID,
		enabled,
		capabilities: { requested: REQUESTED, granted },
	});
	afterAll(() => openchamber.stop(true));

	test("reconcile installs and approves when the box has a number", async () => {
		given([]);
		expect(await reconcile({ base, extensionDir: "/ext", hasNumbers: true })).toBe("installed");
		expect(state.rows).toEqual([row(REQUESTED)]);
	});
	test("reconcile approves again when the package asks for more", async () => {
		given([row(["service"])]);
		expect(await reconcile({ base, extensionDir: "/ext", hasNumbers: true })).toBe("approved");
		expect(state.rows[0]?.capabilities.granted).toEqual(REQUESTED);
	});
	test("reconcile removes the extension when the box has no number", async () => {
		given([row(REQUESTED)]);
		expect(await reconcile({ base, extensionDir: "/ext", hasNumbers: false })).toBe("removed");
		expect(state.rows).toEqual([]);
	});
	test("reconcile changes nothing when it is already approved, and leaves a paused extension paused", async () => {
		given([row(["skills", "service"], false)]);
		expect(await reconcile({ base, extensionDir: "/ext", hasNumbers: true })).toBe("unchanged");
		expect(state.calls).toEqual(["GET /api/guests"]);
		given([]);
		expect(await reconcile({ base, extensionDir: "/ext", hasNumbers: false })).toBe("unchanged");
	});
});

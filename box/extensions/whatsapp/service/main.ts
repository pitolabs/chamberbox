// The WhatsApp extension's local service: link status and pairing for the box's numbers, through each number's gate.
// OpenChamber starts it with no box environment (only PATH, HOME, locale and its own OPENCHAMBER_SERVICE_*), so the
// numbers and their gate tokens come from the file box/whatsapp-extension.mjs writes at every start. Its answers to the
// panel never carry a URL or a token. Built into main.js by scripts/build-extensions.ts.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { promisify } from "node:util";
import { createServiceHost } from "@openchamber/sdk";

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!port || !token) {
	console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
	process.exit(1);
}
const NUMBERS_FILE = process.env.CHAMBERBOX_WHATSAPP_NUMBERS_FILE || "/run/chamberbox/whatsapp.json";
const STATUS_TIMEOUT_MS = 30_000;
const LOGIN_TIMEOUT_MS = 150_000;
const BODY_MAX = 64 * 1024;

type WhatsAppNumber = { account: string; server: string; label: string; url: string; token: string; media: string };
type NumberStatus = { account: string; label: string; linked: boolean; connected: boolean; error?: string };
type ToolResult = { content?: { type?: string; text?: string }[]; structuredContent?: Record<string, unknown> };

/** Read on every request: a missing or unreadable file is no number. */
async function readNumbers(): Promise<WhatsAppNumber[]> {
	try {
		const doc = JSON.parse(await readFile(NUMBERS_FILE, "utf8")) as { numbers?: unknown };
		if (!Array.isArray(doc.numbers)) return [];
		return doc.numbers.filter(
			(n): n is WhatsAppNumber =>
				typeof n?.account === "string" && typeof n.url === "string" && typeof n.token === "string",
		);
	} catch {
		return [];
	}
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One `tools/call` of the gate's `whatsapp_app`; the answer is JSON or an event stream whose first data line is JSON. */
async function whatsappApp(n: WhatsAppNumber, args: Record<string, string>, timeoutMs: number): Promise<ToolResult> {
	const res = await fetch(n.url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${n.token}`,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "whatsapp_app", arguments: args },
		}),
		signal: AbortSignal.timeout(timeoutMs),
	});
	const raw = await res.text();
	if (!res.ok) throw new Error(`the gate answered HTTP ${res.status}`);
	const json = raw.trimStart().startsWith("{")
		? raw
		: raw
				.split("\n")
				.find((line) => line.startsWith("data:"))
				?.slice(5);
	if (json === undefined) throw new Error("the gate answered without JSON");
	const msg = JSON.parse(json) as { result?: ToolResult; error?: { message?: string } };
	if (msg.error) throw new Error(msg.error.message ?? "error");
	return msg.result ?? {};
}

const textOf = (result: ToolResult) =>
	(result.content ?? [])
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join(" ")
		.trim();

async function statusOf(n: WhatsAppNumber): Promise<NumberStatus> {
	const base = { account: n.account, label: n.label };
	try {
		const s = (await whatsappApp(n, { action: "status" }, STATUS_TIMEOUT_MS)).structuredContent ?? {};
		return { ...base, linked: s.is_logged_in === true, connected: s.is_connected === true };
	} catch (error) {
		return { ...base, linked: false, connected: false, error: errorText(error) };
	}
}

/** The QR code as rows of modules: `qrencode -t ASCII` draws a dark module as `##`, a light one as two spaces. */
async function qrRows(code: string): Promise<string[]> {
	const { stdout } = await promisify(execFile)("qrencode", ["-t", "ASCII", "-m", "0", code], { timeout: 10_000 });
	const rows = stdout
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => (line.match(/.{1,2}/g) ?? []).map((cell) => (cell === "##" ? "1" : "0")).join(""));
	const width = Math.max(0, ...rows.map((r) => r.length));
	return rows.map((r) => r.padEnd(width, "0"));
}

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > BODY_MAX) throw new HttpError(413, "request too large");
		chunks.push(chunk as Buffer);
	}
	try {
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		return body && typeof body === "object" ? body : {};
	} catch {
		throw new HttpError(400, "the body is not JSON");
	}
}

async function numberFor(body: Record<string, unknown>): Promise<WhatsAppNumber> {
	const n = (await readNumbers()).find((x) => x.account === body.account);
	if (!n) throw new HttpError(404, "unknown number");
	return n;
}

/** A pairing call to the gate; a failure there is the gate's, so 502 with its message. */
async function login(n: WhatsAppNumber, args: Record<string, string>): Promise<ToolResult> {
	try {
		return await whatsappApp(n, args, LOGIN_TIMEOUT_MS);
	} catch (error) {
		throw new HttpError(502, errorText(error));
	}
}

async function route(method: string, path: string, req: http.IncomingMessage): Promise<[number, unknown]> {
	if (method === "GET" && path === "/health") return [200, { ok: true }];
	if (method === "GET" && path === "/numbers")
		return [200, { numbers: await Promise.all((await readNumbers()).map(statusOf)) }];
	if (method === "POST" && path === "/pair/qr") {
		const n = await numberFor(await readBody(req));
		const result = await login(n, { action: "login_qr" });
		const code = result.structuredContent?.qr_code;
		if (typeof code !== "string" || !code) return [502, { error: textOf(result) || "no QR code returned" }];
		return [200, { rows: await qrRows(code) }];
	}
	if (method === "POST" && path === "/pair/code") {
		const body = await readBody(req);
		const n = await numberFor(body);
		const phone = String(body.phone ?? "").replace(/\D/g, "");
		if (phone.length < 8) return [400, { error: "that does not look like a phone number" }];
		const result = await login(n, { action: "login_code", phone });
		const code = result.structuredContent?.pair_code;
		if (typeof code !== "string" || !code) return [502, { error: textOf(result) || "no pairing code returned" }];
		return [200, { code }];
	}
	return [404, { error: "not-found" }];
}

const server = http.createServer((req, res) => {
	const send = (status: number, body: unknown) => {
		res.writeHead(status, { "Content-Type": "application/json" });
		res.end(JSON.stringify(body));
	};
	if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
	const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
	route(req.method ?? "GET", path, req).then(
		([status, body]) => send(status, body),
		(error) => send(error instanceof HttpError ? error.status : 500, { error: errorText(error) }),
	);
});
server.listen(port, "127.0.0.1");

// Link watch: the extension's card in Settings says when a number lost its link, and open panels re-read on a change.
if (process.env.OPENCHAMBER_HOST_CALLBACK_URL) {
	const host = createServiceHost({ env: process.env });
	let last = "";
	const pass = async () => {
		const numbers = await Promise.all((await readNumbers()).map(statusOf));
		const unlinked = numbers.find((n) => !n.linked && !n.error);
		await host
			.needsConfiguration(
				unlinked ? `WhatsApp: the ${unlinked.label} is not linked. Open the WhatsApp panel to pair it.` : null,
			)
			.catch(() => {});
		const state = JSON.stringify(numbers.map((n) => [n.account, n.linked, n.connected]));
		if (state !== last) {
			last = state;
			await host.emit("numbers", JSON.parse(JSON.stringify({ numbers }))).catch(() => {});
		}
	};
	setTimeout(() => {
		void pass();
		setInterval(() => void pass(), 600_000);
	}, 15_000);
}

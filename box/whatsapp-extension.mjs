// The WhatsApp extension's box side, run by the entrypoint with the image's Node:
//   numbers  write the box's WhatsApp numbers and gate tokens to /run/chamberbox/whatsapp.json (0600, on no volume), the
//            extension service's only source of tokens: OpenChamber passes extensions no box environment. No number:
//            the file is removed.
//   install  once OpenChamber answers, install and approve the extension folder the image ships through OpenChamber's
//            own API on loopback (no UI password, so no token), or remove it when the box has no number. It never
//            changes `enabled`: a developer who paused the extension keeps it paused.
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const NUMBERS_FILE = "/run/chamberbox/whatsapp.json";
export const EXTENSION_DIR = "/usr/local/share/chamberbox/extensions/whatsapp";
export const EXTENSION_ID = "chamberbox-whatsapp";
export const OPENCHAMBER = "http://127.0.0.1:3000";
const REQUEST_TIMEOUT_MS = 30_000;

/** The main number first, then each extra account by name; a number without its URL and token is not there. */
export function numbersFromEnv(env) {
	const numbers = [];
	if (env.WHATSAPP_MCP_URL && env.WHATSAPP_MCP_TOKEN)
		numbers.push({
			account: "main",
			server: "whatsapp",
			label: "main number",
			url: env.WHATSAPP_MCP_URL,
			token: env.WHATSAPP_MCP_TOKEN,
			media: "/workspace/whatsapp/media",
		});
	const accounts = Object.keys(env)
		.map((k) => /^WHATSAPP_([A-Z][A-Z0-9]+)_MCP_URL$/.exec(k)?.[1])
		.filter((a) => a !== undefined)
		.sort();
	for (const a of accounts) {
		const url = env[`WHATSAPP_${a}_MCP_URL`];
		const token = env[`WHATSAPP_${a}_MCP_TOKEN`];
		if (!url || !token) continue;
		const account = a.toLowerCase();
		numbers.push({
			account,
			server: `whatsapp-${account}`,
			label: `'${account}' number`,
			url,
			token,
			media: `/workspace/whatsapp/${account}/media`,
		});
	}
	return numbers;
}

async function api(base, method, path, body) {
	const res = await fetch(`${base}${path}`, {
		method,
		headers: body === undefined ? {} : { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const text = await res.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {}
	return { status: res.status, json, text };
}

async function installedRow(base) {
	const res = await api(base, "GET", "/api/guests");
	if (res.status !== 200 || !Array.isArray(res.json?.guests))
		throw new Error(`GET /api/guests: ${res.status} ${res.text.slice(0, 200)}`);
	return res.json.guests.find((g) => g.id === EXTENSION_ID) ?? null;
}

/** @returns {Promise<"installed" | "approved" | "removed" | "unchanged">} */
export async function reconcile({ base = OPENCHAMBER, extensionDir = EXTENSION_DIR, hasNumbers }) {
	let row = await installedRow(base);
	if (!hasNumbers) {
		if (!row) return "unchanged";
		const res = await api(base, "DELETE", `/api/guests/${EXTENSION_ID}`);
		if (res.status !== 204)
			throw new Error(`DELETE /api/guests/${EXTENSION_ID}: ${res.status} ${res.text.slice(0, 200)}`);
		return "removed";
	}
	let result = "unchanged";
	if (!row) {
		let res = await api(base, "POST", "/api/guests", { path: extensionDir });
		// Another package holds the id (an earlier install from another folder): this folder replaces it.
		if (res.status === 409 && (res.json?.error === "id-taken" || res.json?.error === "already-installed"))
			res = await api(base, "POST", "/api/guests", { path: extensionDir, replace: true });
		if (res.status !== 201 && res.status !== 200)
			throw new Error(`POST /api/guests: ${res.status} ${res.text.slice(0, 200)}`);
		result = "installed";
		row = await installedRow(base);
		if (!row) throw new Error(`POST /api/guests answered ${res.status}, but ${EXTENSION_ID} is not listed`);
	}
	const requested = row.capabilities?.requested ?? [];
	const granted = new Set(row.capabilities?.granted ?? []);
	if (requested.length !== granted.size || requested.some((c) => !granted.has(c))) {
		const res = await api(base, "PUT", `/api/guests/${EXTENSION_ID}/capabilities`, { granted: requested });
		if (res.status !== 200)
			throw new Error(`PUT /api/guests/${EXTENSION_ID}/capabilities: ${res.status} ${res.text.slice(0, 200)}`);
		if (result === "unchanged") result = "approved";
	}
	return result;
}

function writeNumbers(numbers) {
	if (numbers.length === 0) {
		rmSync(NUMBERS_FILE, { force: true });
		return;
	}
	const tmp = `${NUMBERS_FILE}.tmp`;
	writeFileSync(tmp, `${JSON.stringify({ numbers }, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, NUMBERS_FILE);
}

async function waitForOpenChamber(deadlineMs) {
	const deadline = Date.now() + deadlineMs;
	for (;;) {
		try {
			const res = await fetch(`${OPENCHAMBER}/health`, { signal: AbortSignal.timeout(5000) });
			if (res.ok) return;
		} catch {}
		if (Date.now() > deadline) throw new Error("OpenChamber did not answer within 300 s");
		await new Promise((resolve) => setTimeout(resolve, 2000));
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const command = process.argv[2];
	try {
		if (command === "numbers") {
			writeNumbers(numbersFromEnv(process.env));
		} else if (command === "install") {
			await waitForOpenChamber(300_000);
			const result = await reconcile({ hasNumbers: numbersFromEnv(process.env).length > 0 });
			if (result !== "unchanged") console.error(`chamberbox: WhatsApp extension ${result}`);
		} else {
			console.error("usage: whatsapp-extension.mjs numbers|install");
			process.exit(2);
		}
	} catch (error) {
		console.error(`chamberbox: WhatsApp extension: ${error instanceof Error ? error.message : error}`);
		process.exit(1);
	}
}

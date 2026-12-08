// The WhatsApp panel: each number's link state, pairing with a QR code or a code typed on the phone. Every call goes
// to the extension's own service (service/main.ts) through the host. Built into main.js by scripts/build-extensions.ts.
import { connectHost } from "@openchamber/sdk";
import {
	applyHostReady,
	type BannerTone,
	mountBadge,
	mountBanner,
	mountButton,
	mountEmpty,
	mountSpinner,
	mountText,
	mountTextField,
	type Tone,
} from "@openchamber/sdk/ui";

type NumberStatus = { account: string; label: string; linked: boolean; connected: boolean; error?: string };

const POLL_MS = 3000;
const QR_WAIT_MS = 170_000;
const CODE_WAIT_MS = 180_000;
const MODULE_PX = 6;
const QUIET_MODULES = 4;
const EXPIRED = "The code expired. Pair again for a fresh one.";
const FOOTER =
	"Agents read and search these chats, download media, react and mark as read. Sending asks you first. " +
	"Deleting, group admin and scheduled sends are disabled.";

const host = connectHost();
const root = document.querySelector("#root");
if (!root) throw new Error("Missing #root");

function box(gap = 8): HTMLDivElement {
	const div = document.createElement("div");
	div.style.cssText = `display:flex;flex-direction:column;gap:${gap}px`;
	return div;
}

const page = box(12);
page.style.padding = "12px";
const toolbar = document.createElement("div");
const bannerArea = document.createElement("div");
const list = box(12);
const pairArea = box();
const footer = document.createElement("div");
page.append(toolbar, bannerArea, list, pairArea, footer);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function showBanner(tone: BannerTone, title: string, body?: string): void {
	bannerArea.replaceChildren();
	mountBanner(bannerArea, { tone, title, body });
}

/** A call to the service; an answer of 400 or more throws its `error`. */
async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
	const res = await host.serviceRequest({ method, path, body: body === undefined ? undefined : JSON.stringify(body) });
	let data: Record<string, unknown> = {};
	try {
		data = JSON.parse(res.body);
	} catch {}
	if (res.status >= 400) throw new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
	return data;
}

const readNumbers = async () => ((await call("GET", "/numbers")).numbers ?? []) as NumberStatus[];

function badgeOf(n: NumberStatus): { label: string; tone: Tone } {
	if (n.error) return { label: "Bridge unreachable", tone: "error" };
	if (!n.linked) return { label: "Not linked", tone: "warning" };
	return n.connected ? { label: "Linked", tone: "success" } : { label: "Linked, reconnecting", tone: "warning" };
}

function render(numbers: NumberStatus[]): void {
	list.replaceChildren();
	if (numbers.length === 0) {
		mountEmpty(list, { title: "WhatsApp is not enabled for this box." });
		return;
	}
	for (const n of numbers) {
		const block = box();
		const head = document.createElement("div");
		head.style.cssText = "display:flex;align-items:center;gap:8px";
		const title = document.createElement("strong");
		title.textContent = n.account === "main" ? "Main number" : `Number '${n.account}'`;
		head.append(title);
		mountBadge(head, badgeOf(n));
		block.append(head);
		if (n.error) mountText(block, { text: n.error });
		if (n.linked) {
			mountText(block, { text: "Unlink on the phone: WhatsApp > Settings > Linked devices." });
		} else if (!n.error) {
			const actions = document.createElement("div");
			actions.style.cssText = "display:flex;flex-wrap:wrap;gap:8px";
			mountButton(actions, { label: "Pair with QR code", onClick: () => void pairWithQr(n.account) });
			mountButton(actions, {
				label: "Pair with phone number",
				variant: "secondary",
				onClick: () => pairWithCode(n.account),
			});
			block.append(actions);
		}
		list.append(block);
	}
}

async function refresh(): Promise<void> {
	try {
		render(await readNumbers());
	} catch (error) {
		showBanner("error", "Could not read the numbers", message(error));
	}
}

// Each pairing gets a number; a newer one makes the older one's wait stop.
let pairing = 0;

function drawQr(rows: string[]): HTMLCanvasElement {
	const size = (Math.max(0, ...rows.map((r) => r.length)) + 2 * QUIET_MODULES) * MODULE_PX;
	const canvas = document.createElement("canvas");
	canvas.width = size;
	canvas.height = (rows.length + 2 * QUIET_MODULES) * MODULE_PX;
	canvas.style.cssText = "max-width:100%;align-self:flex-start;image-rendering:pixelated";
	const ctx = canvas.getContext("2d");
	if (!ctx) return canvas;
	ctx.fillStyle = "#fff";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.fillStyle = "#000";
	rows.forEach((row, y) => {
		for (let x = 0; x < row.length; x++)
			if (row[x] === "1")
				ctx.fillRect((x + QUIET_MODULES) * MODULE_PX, (y + QUIET_MODULES) * MODULE_PX, MODULE_PX, MODULE_PX);
	});
	return canvas;
}

/** Re-reads the numbers every few seconds until `account` is linked, the time is up, or another pairing started. */
async function waitLinked(run: number, account: string, ms: number): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, POLL_MS);
		await promise;
		if (run !== pairing) return;
		let numbers: NumberStatus[];
		try {
			numbers = await readNumbers();
		} catch {
			continue;
		}
		if (run !== pairing) return;
		if (numbers.find((n) => n.account === account)?.linked) {
			pairArea.replaceChildren();
			showBanner("success", "Linked. WhatsApp sends your recent history over the next minutes.");
			render(numbers);
			return;
		}
	}
	if (run !== pairing) return;
	pairArea.replaceChildren();
	showBanner("warning", EXPIRED);
}

function startPairing(): number {
	bannerArea.replaceChildren();
	pairArea.replaceChildren();
	return ++pairing;
}

function pairingFailed(run: number, error: unknown): void {
	if (run !== pairing) return;
	pairArea.replaceChildren();
	showBanner("error", "Pairing failed", message(error));
}

async function pairWithQr(account: string): Promise<void> {
	const run = startPairing();
	mountSpinner(pairArea, { label: "Requesting a QR code…" });
	try {
		const { rows } = await call("POST", "/pair/qr", { account });
		if (run !== pairing) return;
		pairArea.replaceChildren(drawQr(rows as string[]));
		mountText(pairArea, {
			text: "On that phone: WhatsApp > Settings > Linked devices > Link a device, then scan this code.",
		});
		mountSpinner(pairArea, { label: "Waiting for the scan…" });
		await waitLinked(run, account, QR_WAIT_MS);
	} catch (error) {
		pairingFailed(run, error);
	}
}

function pairWithCode(account: string): void {
	const run = startPairing();
	let phone = "";
	const field = mountTextField(pairArea, {
		label: "Phone number with country code, digits only",
		value: "",
		placeholder: "15555550100",
		onChange: (value) => {
			phone = value;
			field.update({ value });
		},
	});
	const getCode = mountButton(pairArea, {
		label: "Get code",
		onClick: () => {
			getCode.update({ loading: true });
			void (async () => {
				try {
					const { code } = await call("POST", "/pair/code", { account, phone });
					if (run !== pairing) return;
					const shown = document.createElement("div");
					shown.textContent = String(code);
					shown.style.cssText = "font:600 32px/1.2 ui-monospace,monospace;letter-spacing:0.08em";
					pairArea.replaceChildren(shown);
					mountText(pairArea, {
						text:
							"On that phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number " +
							"instead, then type this code.",
					});
					mountSpinner(pairArea, { label: "Waiting for the code…" });
					await waitLinked(run, account, CODE_WAIT_MS);
				} catch (error) {
					if (run !== pairing) return;
					getCode.update({ loading: false });
					showBanner("error", "Pairing failed", message(error));
				}
			})();
		},
	});
}

let mounted = false;
host.onReady((context) => {
	applyHostReady(context, document.documentElement);
	if (mounted) return;
	mounted = true;
	root.append(page);
	mountButton(toolbar, { label: "Refresh", variant: "ghost", size: "sm", onClick: () => void refresh() });
	mountText(footer, { text: FOOTER });
	host.onServiceEvent((event) => {
		if (event.topic === "numbers") void refresh();
	});
	void refresh();
});

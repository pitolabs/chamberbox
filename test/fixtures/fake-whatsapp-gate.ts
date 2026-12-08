// A stand-in for one number's WhatsApp gate (whatsapp/gate.py): POST /mcp with the token `t-main`, and only
// `whatsapp_app` status (never linked), login_qr and login_code. login_qr answers as an event stream, as the real
// gate may. test/whatsapp-extension.test.ts imports it; run as a script it serves the panel in a browser:
//   bun test/fixtures/fake-whatsapp-gate.ts 8099
export const FAKE_TOKEN = "t-main";
export const FAKE_QR = "2@test";
export const FAKE_PAIR_CODE = "ABCD-EFGH";

const ANSWERS: Record<string, Record<string, unknown>> = {
	status: { is_logged_in: false, is_connected: false },
	login_qr: { qr_code: FAKE_QR },
	login_code: { pair_code: FAKE_PAIR_CODE },
};

export function startFakeGate(port = 0, hostname = "127.0.0.1") {
	return Bun.serve({
		port,
		hostname,
		async fetch(req) {
			const path = new URL(req.url).pathname;
			if (req.method !== "POST" || path !== "/mcp") return new Response("not found", { status: 404 });
			if (req.headers.get("authorization") !== `Bearer ${FAKE_TOKEN}`)
				return Response.json({ error: "unauthorized" }, { status: 401 });
			const call = (await req.json()) as {
				id?: number;
				params?: { name?: string; arguments?: { action?: string } };
			};
			const action = call.params?.arguments?.action ?? "";
			const answer = call.params?.name === "whatsapp_app" ? ANSWERS[action] : undefined;
			const msg = answer
				? { jsonrpc: "2.0", id: call.id, result: { content: [], structuredContent: answer } }
				: { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: `not allowed: ${action}` } };
			if (action === "login_qr")
				return new Response(`event: message\ndata: ${JSON.stringify(msg)}\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			return Response.json(msg);
		},
	});
}

if (import.meta.main) {
	const server = startFakeGate(Number(process.argv[2] ?? 8099), "0.0.0.0");
	console.log(`fake WhatsApp gate on http://${server.hostname}:${server.port}/mcp (token ${FAKE_TOKEN})`);
}

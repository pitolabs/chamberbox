// Sync the shared login policy into standalone Caddy + oauth2-proxy projects. No runtime dependency:
// bun scripts/oauth-policy.ts [--check] <project-dir> ...
// Only the marked sections are managed. Keep the return URL, provider, session and access rules local.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A fetch, stream or asset must not start a new login. Keep the redirect for clients without Fetch Metadata.
export const backgroundGuard = `# BEGIN chamberbox/oauth-policy
@background {
	header Sec-Fetch-Mode *
	not header Sec-Fetch-Mode navigate
}
respond @background 401
# END chamberbox/oauth-policy`;

const section = /^([\t ]*)# BEGIN chamberbox\/oauth-policy\n[\s\S]*?^\1# END chamberbox\/oauth-policy$/gm;

if (import.meta.main) {
	const args = process.argv.slice(2);
	const check = args[0] === "--check";
	if (check) args.shift();
	if (!args.length) throw new Error("usage: bun scripts/oauth-policy.ts [--check] <project-dir> ...");
	const config = "oauth2-proxy/oauth2-proxy.cfg";
	const cookies = readFileSync(join(import.meta.dirname, "..", config), "utf8").match(section);
	if (!cookies?.[0] || cookies.length !== 1) throw new Error(`expected one cookie policy in ${config}`);
	for (const dir of args) {
		for (const [file, policy] of [
			[config, cookies[0]],
			["Caddyfile", backgroundGuard],
		] as const) {
			const path = join(dir, file);
			const current = readFileSync(path, "utf8");
			if (!current.match(section)) throw new Error(`no managed OAuth policy in ${path}`);
			const next = current.replace(section, (_, indent) => policy.replace(/^/gm, indent));
			if (next === current) continue;
			if (check) process.exitCode = 1;
			else writeFileSync(path, next);
			console.log(`${check ? "outdated" : "updated"}: ${path}`);
		}
	}
}

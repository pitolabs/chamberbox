// Builds the box's OpenChamber extensions with the SDK's own bundler: the panel as a browser IIFE, the service as
// Node ESM. OpenChamber never compiles and the image has no bundler, so the built main.js files are committed.
//   bun scripts/build-extensions.ts            rebuild them
//   bun scripts/build-extensions.ts --check    exit 1, naming each one, when a committed bundle is not what the sources build
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const BUNDLER = "node_modules/@openchamber/sdk/scripts/bundle-guest.ts";
const EXTENSIONS = ["box/extensions/whatsapp"];

const check = process.argv.includes("--check");
const tmp = check ? mkdtempSync(join(tmpdir(), "chamberbox-extensions-")) : "";

function bundle(args: string[]): void {
	const run = Bun.spawnSync(["bun", BUNDLER, ...args], { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
	if (run.exitCode !== 0) throw new Error(`bundling failed: ${args.join(" ")}`);
}

let stale = 0;
try {
	for (const dir of EXTENSIONS) {
		for (const [part, flags] of [
			["panel", []],
			["service", ["--node"]],
		] as const) {
			const out = `${dir}/${part}/main.js`;
			const target = check ? join(tmp, out.replaceAll("/", "_")) : out;
			bundle([...flags, `${dir}/${part}/main.ts`, target]);
			if (!check) continue;
			let committed = "";
			try {
				committed = readFileSync(join(ROOT, out), "utf8");
			} catch {}
			if (committed !== readFileSync(target, "utf8")) {
				console.error(`stale: ${out} (run bun run build:extensions)`);
				stale++;
			}
		}
	}
} finally {
	if (tmp) rmSync(tmp, { recursive: true, force: true });
}
process.exit(stale ? 1 : 0);

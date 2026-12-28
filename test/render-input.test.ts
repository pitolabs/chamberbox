// deploy.sh render-input with a stand-in `aws`: which parameters it asks for and what it prints.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(missing = "") {
	dir = mkdtempSync(join(tmpdir(), "render-input-"));
	const aws = join(dir, "aws");
	writeFileSync(
		aws,
		`#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync("${dir}/calls", JSON.stringify(args) + "\\n");
const from = args.indexOf("--names") + 1;
const names = args.slice(from, args.indexOf("--with-decryption"));
console.log(JSON.stringify({ Parameters: names.filter((n) => n !== "${missing}").map((Name) => ({ Name, Value: "v=" + Name })) }));
`,
	);
	chmodSync(aws, 0o755);
	const r = Bun.spawnSync(["bash", join(import.meta.dir, "../deploy.sh"), "render-input"], {
		env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CHAMBERBOX_SECRETS_SSM_PATH: "/example/env" },
		stdout: "pipe",
		stderr: "pipe",
	});
	return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("asks only for the site's keys, ten at a time, and prints them under render-secrets.sh's names", () => {
	const r = run();
	expect(r.err).toBe("");
	expect(r.code).toBe(0);
	const calls = readFileSync(join(dir, "calls"), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as string[]);
	const asked = calls.flatMap((c) => c.filter((a) => a.startsWith("/example/env/")));
	for (const c of calls) {
		expect(c[1]).toBe("get-parameters");
		expect(c.filter((a) => a.startsWith("/example/env/")).length).toBeLessThanOrEqual(10);
	}
	expect(new Set(asked).size).toBe(asked.length);
	const lines = r.out.trim().split("\n");
	expect(lines).toContain("RESTIC_PASSWORD=v=/example/env/RESTIC_PASSWORD");
	expect(lines.some((l) => l.startsWith("MODEL_KEY_"))).toBe(true);
	expect(new Set(lines.map((l) => l.replace(/^[^=]+=v=/, "")))).toEqual(new Set(asked));
});

test("a parameter that does not exist stops it, naming the key", () => {
	const r = run("/example/env/RESTIC_PASSWORD");
	expect(r.code).not.toBe(0);
	expect(r.err).toContain("RESTIC_PASSWORD missing or empty");
});

// Refuses Dockerfile steps that make overlayfs copy a tree from an earlier layer (base-repo-standard, `check:docker`).
// Changing or hard-linking a file of an earlier layer copies all of it and fsyncs it, even when only its mode changes:
// 60,000 small files took ten minutes on a VM's network disk. Two shapes are refused:
//   1. a recursive chmod, chown or chgrp of files another instruction wrote. Instead: COPY --chmod=a+rX --chown=…, or
//      the chmod in the RUN that creates the files;
//   2. `bun install` or `pnpm install` in one RUN and, in a later RUN of the stage, something that installs again
//      (`mastra build` does) by hard-linking the package manager's cache. Instead: both in one RUN.
// A false alarm: a comment right above the RUN, `# docker-layers: ok, <why>`.
//
//   node scripts/check-docker-layers.mjs [Dockerfile…]   (default: every tracked Dockerfile)
//
// A copy of builder-skills' skills/base-repo-standard/assets/scripts/check-docker-layers.mjs: change it there.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

const RECURSIVE = /^(?:-[A-Za-z]*R[A-Za-z]*|--recursive)$/;
const MODE_TOOLS = new Set(["chmod", "chown", "chgrp"]);
// Commands that name a path without creating what is in it.
const READERS = new Set(["cd", "test", "[", "ls", "echo", "find", "rm", ...MODE_TOOLS]);
const DOCKERFILE = /(?:^|\/)(?:[^/]+\.)?(?:Dockerfile|Containerfile)(?:[.-][^/]+)?$/i;
const INSTALL = /\b(?:bun|pnpm) (?:install|i|ci|add)\b/;
// The RUN leaves no package cache in its layer: it deletes it, or keeps it in a cache mount.
const DROPS_CACHE = /\brm -[a-z]*r[a-z]* [^;&|]*(?:\.bun\b|pnpm)|--mount=type=cache/;

/** Dockerfile instructions with continuations and here-documents joined, and the comments right above each. */
export function instructions(text) {
	const out = [];
	const lines = text.split("\n");
	let comments = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (line.startsWith("#")) {
			comments.push(line);
			continue;
		}
		if (!line) {
			comments = [];
			continue;
		}
		const at = i + 1;
		let body = lines[i];
		while (/\\\s*$/.test(body) && i + 1 < lines.length) {
			body = body.replace(/\\\s*$/, " ");
			i++;
			// Docker drops comment and blank lines inside a continued instruction.
			while (i + 1 < lines.length && /^\s*(?:#|$)/.test(lines[i])) i++;
			body += /^\s*#/.test(lines[i]) ? "" : lines[i];
		}
		for (const [, , end] of [...body.matchAll(/<<-?(["']?)([A-Za-z_]\w*)\1/g)]) {
			while (++i < lines.length && lines[i].trim() !== end) body += ` ; ${lines[i]}`;
		}
		const m = /^\s*([A-Za-z]+)\s+([\s\S]*)$/.exec(body);
		if (m) out.push({ line: at, name: m[1].toUpperCase(), args: m[2].trim(), comments });
		comments = [];
	}
	return out;
}

const words = (s) => (s.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
const resolve = (cwd, p) => posix.resolve("/", cwd, p).replace(/(.)\/$/, "$1");
const overlaps = (a, b) =>
	a === b || a.startsWith(b === "/" ? "/" : `${b}/`) || b.startsWith(a === "/" ? "/" : `${a}/`);
const isPath = (w) => /^[./$]/.test(w) || w.includes("/");

/** Simple commands of a RUN, each as its words without leading VAR=value assignments and shell keywords. */
function commands(args) {
	const shell = args.replace(/^(?:--\S+\s+)+/, "");
	return (/^\[\s*"/.test(shell) ? JSON.parse(shell).join(" ") : shell)
		.split(/&&|\|\||[;|\n]|(?<!\S)[{}()](?!\S)/)
		.map((c) => words(c))
		.map((w) => w.slice(w.findIndex((x) => !/^(?:\w+=.*|then|else|do|if|!|sudo|exec|time)$/.test(x))))
		.filter((w) => w.length);
}

/** What a mode command changes recursively: its operands after the mode or owner. */
function recursiveTargets(w) {
	if (w[0] === "find") {
		const exec = w.findIndex((x) => x === "-exec" || x === "-execdir");
		if (exec < 0 || !MODE_TOOLS.has(w[exec + 1]) || w.includes("-perm")) return [];
		return [w.slice(1).find((x) => !x.startsWith("-")) ?? "."];
	}
	if (!MODE_TOOLS.has(w[0]) || !w.some((x) => RECURSIVE.test(x))) return [];
	const operands = w.slice(1).filter((x) => !/^-(?:[A-Za-z]+$|-)/.test(x));
	return w.some((x) => x.startsWith("--reference")) ? operands : operands.slice(1);
}

/** Problems of one Dockerfile. `installs(dir, script)`: does that package.json script run `mastra build`? */
export function problems(text, installs = () => false) {
	const found = [];
	let cwd = "/";
	let copied = [];
	let cachedAt = 0;
	for (const { line, name, args, comments } of instructions(text)) {
		if (name === "FROM") {
			cwd = "/";
			copied = [];
			cachedAt = 0;
		} else if (name === "WORKDIR") cwd = resolve(cwd, words(args)[0] ?? ".");
		else if (name === "COPY" || name === "ADD") {
			const json = /\[.*\]\s*$/s.exec(args)?.[0];
			const operands = json ? JSON.parse(json) : words(args).filter((w) => !w.startsWith("--"));
			copied.push(resolve(cwd, operands.at(-1) ?? "."));
		}
		if (name !== "RUN") continue;
		const accepted = comments.some((c) => /^#\s*docker-layers: ok, \S/.test(c));
		const created = new Set();
		let here = cwd;
		let dir;
		let reinstalls = false;
		for (const w of commands(args)) {
			for (const target of recursiveTargets(w)) {
				const path = resolve(here, target);
				// What a COPY put above a folder this RUN made is not in that folder.
				const from = copied.find(
					(c) => overlaps(c, path) && !(created.has(path) && path.startsWith(c === "/" ? "/" : `${c}/`)),
				);
				if (!accepted && (from || !created.has(path)))
					found.push({
						line,
						text: `recursive ${w[0]} of ${path}, ${from ? `which holds what a COPY wrote (${from})` : "which this RUN did not create"}: every file is copied again. Use COPY --chmod=a+rX --chown=…, or do it in the RUN that creates the files`,
					});
			}
			if (w[0] === "cd") {
				dir = w[1];
				here = resolve(here, w[1] ?? "/");
			}
			if (!READERS.has(w[0])) for (const x of w.slice(1)) if (isPath(x)) created.add(resolve(here, x));
			const joined = w.join(" ");
			if (INSTALL.test(joined) || /\bnpm (?:install|i|ci)\b/.test(joined)) created.add(resolve(here, "node_modules"));
			const script = /\b(?:bun|npm|pnpm|yarn)(?: run)? ([\w:.-]+)/.exec(joined)?.[1];
			if (INSTALL.test(joined) || /\bmastra build\b/.test(joined) || (script && installs(dir, script)))
				reinstalls = true;
		}
		if (cachedAt && reinstalls && !accepted)
			found.push({
				line,
				text: `installs again by hard-linking the cache that the RUN at line ${cachedAt} left in an earlier layer: every file is copied. Put both in one RUN`,
			});
		if (INSTALL.test(args) && !DROPS_CACHE.test(args)) cachedAt ||= line;
	}
	return found;
}

/** Which package.json scripts run `mastra build`: in `dir` when the RUN changed to it, else in any tracked package. */
function scriptLookup() {
	const packages = tracked("package.json", "*/package.json").map((file) => {
		try {
			return { dir: posix.dirname(file), scripts: JSON.parse(readFileSync(file, "utf8")).scripts ?? {} };
		} catch {
			return { dir: posix.dirname(file), scripts: {} };
		}
	});
	const runs = (p, script) => /\bmastra build\b/.test(p.scripts[script] ?? "");
	return (dir, script) => {
		const own = dir && packages.find((p) => p.dir === posix.normalize(dir).replace(/\/$/, ""));
		return own ? runs(own, script) : packages.some((p) => runs(p, script));
	};
}

const tracked = (...globs) =>
	execFileSync("git", ["ls-files", "-z", "--", ...globs], { encoding: "utf8" })
		.split("\0")
		.filter((f) => f && existsSync(f));

if (import.meta.main ?? process.argv[1]?.endsWith("check-docker-layers.mjs")) {
	const named = process.argv.slice(2);
	const files = named.length ? named : tracked().filter((f) => DOCKERFILE.test(f) && !/ignore$/i.test(f));
	const installs = scriptLookup();
	let failed = 0;
	for (const file of files)
		for (const p of problems(readFileSync(file, "utf8"), installs)) {
			failed++;
			console.error(`${file}:${p.line}: ${p.text}`);
		}
	console.log(`docker layers: ${files.length} Dockerfile(s), ${failed} problem(s)`);
	process.exit(failed ? 1 : 0);
}

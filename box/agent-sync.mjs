// The agent-sync service (one for the host, never in a box): every 15 minutes, resets the clone of
// CHAMBERBOX_AGENT_SHARED_REPO (HTTPS) and, when set, the clone of CHAMBERBOX_AGENT_CONFIG_REPO (its read-only deploy
// key) to their latest main in /srv/agent, then writes /srv/agent/AGENTS.md: with a config repository, by its own
// installer (the shared instructions followed by the layer CHAMBERBOX_AGENT_LAYER); without one, the shared
// repository's instructions/AGENTS.md as they are. Every box mounts /srv/agent read-only at /etc/chamberbox/agent and
// links to it (link-agent.mjs). A failed pass keeps the last good copy.
// The log says only what changed (a repository moved, the file was rewritten) and a problem when it first appears,
// changes, or clears: a quiet pass every 15 minutes writes nothing.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SHARED_REPO = process.env.CHAMBERBOX_AGENT_SHARED_REPO;
const CONFIG_REPO = process.env.CHAMBERBOX_AGENT_CONFIG_REPO;
const LAYER = process.env.CHAMBERBOX_AGENT_LAYER;
if (!SHARED_REPO) {
	console.error("agent-sync: CHAMBERBOX_AGENT_SHARED_REPO is not set");
	process.exit(1);
}
if (CONFIG_REPO && !LAYER) {
	console.error("agent-sync: CHAMBERBOX_AGENT_LAYER is required when CHAMBERBOX_AGENT_CONFIG_REPO is set");
	process.exit(1);
}

const ROOT = "/srv/agent";
const KEY = "/run/secrets/agent-config-deploy-key";
const KNOWN_HOSTS = "/usr/local/lib/chamberbox/github_known_hosts";
const EVERY_MS = 15 * 60_000;
const shared = join(ROOT, "shared");
const config = join(ROOT, "config");
const out = join(ROOT, "AGENTS.md");

const run = (cmd, args, env = {}) =>
	execFileSync(cmd, args, {
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 120_000,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
	});

// Each clone belongs to this service alone: reset, so a force-push upstream never blocks the update.
function update(url, dir, env) {
	if (existsSync(join(dir, ".git"))) {
		run("git", ["-C", dir, "fetch", "--quiet", "--depth", "1", "origin", "main"], env);
		run("git", ["-C", dir, "reset", "--quiet", "--hard", "FETCH_HEAD"], env);
	} else {
		run("git", ["clone", "--quiet", "--depth", "1", "--branch", "main", url, dir], env);
	}
	return run("git", ["-C", dir, "rev-parse", "--short", "HEAD"]).toString().trim();
}

const heads = {}; // clone name -> commit at the last pass
let lastProblem = "";

function pass() {
	const changes = [];
	const problems = [];
	const ssh = `ssh -i ${KEY} -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${KNOWN_HOSTS}`;
	const clones = [["shared", SHARED_REPO, shared, {}]];
	if (CONFIG_REPO) clones.push(["config", CONFIG_REPO, config, { GIT_SSH_COMMAND: ssh }]);
	for (const [name, url, dir, env] of clones) {
		try {
			const head = update(url, dir, env);
			if (heads[name] !== head) changes.push(heads[name] ? `${name} ${heads[name]}..${head}` : `${name} at ${head}`);
			heads[name] = head;
		} catch (error) {
			problems.push(`${name}: ${String(error.stderr || error.message).trim()}`);
		}
	}
	if (!existsSync(join(shared, ".git"))) return { changes, problems };
	if (CONFIG_REPO) {
		if (existsSync(join(config, ".git"))) {
			// The installer prints "wrote <file>" or "<file> unchanged" (it never rewrites the same text).
			const said = run(process.execPath, [
				join(config, "scripts/install.ts"),
				LAYER,
				"--builder-skills",
				shared,
				"--out",
				out,
			])
				.toString()
				.trim();
			if (said.startsWith("wrote ")) changes.push(said);
		}
	} else {
		const text = readFileSync(join(shared, "instructions/AGENTS.md"), "utf8");
		if (!existsSync(out) || readFileSync(out, "utf8") !== text) {
			writeFileSync(`${out}.tmp`, text);
			renameSync(`${out}.tmp`, out);
			changes.push(`wrote ${out}`);
		}
	}
	return { changes, problems };
}

mkdirSync(ROOT, { recursive: true });
for (;;) {
	let result;
	try {
		result = pass();
	} catch (error) {
		result = { changes: [], problems: [String(error.stderr || error.message).trim()] };
	}
	if (result.changes.length) console.log(`agent-sync: ${result.changes.join("; ")}`);
	const problem = result.problems.join("; ");
	if (problem && problem !== lastProblem) console.error(`agent-sync: ${problem}`);
	if (!problem && lastProblem) console.log("agent-sync: back to normal");
	lastProblem = problem;
	await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
}

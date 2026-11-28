// In a box: points OpenCode at the agent instructions and shared skills the host's agent-sync service keeps in
// /etc/chamberbox/agent (mounted read-only): ~/.config/opencode/AGENTS.md and ~/.config/opencode/skills/<name> become
// links there. Local links only, no network. A file or folder the developer put at one of those paths stays, and so
// does a link of theirs to a target that exists; a link into the agent folder or to a target that is gone is ours.
// Run by the entrypoint at start, then every 30 s until agent-sync's first bundle is there (a box can start before it
// on an empty volume), then every 30 minutes (a skill added upstream gets its link). Exit 3: no bundle yet.
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const AGENT = "/etc/chamberbox/agent";
const opencode = join(homedir(), ".config/opencode");

const target = (path) => {
	try {
		return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : "";
	} catch {
		return null; // absent
	}
};
const ours = (path) => {
	const to = target(path);
	if (to === null) return true;
	if (!to) return false; // a regular file or folder: the developer's own
	const resolved = resolve(dirname(path), to); // a relative link target is read from the link's own folder
	return resolved.startsWith(`${AGENT}/`) || !existsSync(resolved);
};
const link = (to, path) => {
	if (target(path) === to) return;
	if (!ours(path)) {
		console.error(`chamberbox: ${path} is the developer's own; left as it is`);
		return;
	}
	if (target(path) !== null) unlinkSync(path);
	symlinkSync(to, path);
};

mkdirSync(join(opencode, "skills"), { recursive: true });
link(join(AGENT, "AGENTS.md"), join(opencode, "AGENTS.md"));
const skillsDir = join(AGENT, "shared/skills");
const skills = existsSync(skillsDir)
	? readdirSync(skillsDir, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name)
	: [];
for (const name of skills) link(join(skillsDir, name), join(opencode, "skills", name));
// A skill removed upstream leaves a link of ours that is not current: drop it. Not before agent-sync's first pass,
// when there is nothing to compare with.
for (const name of skills.length ? readdirSync(join(opencode, "skills")) : []) {
	const path = join(opencode, "skills", name);
	if (target(path) && ours(path) && !skills.includes(name)) unlinkSync(path);
}
if (!existsSync(join(AGENT, "AGENTS.md")) || !skills.length) process.exit(3);

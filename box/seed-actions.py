#!/usr/bin/env python3
"""Add the chamberbox project actions (box/project-actions.json) to every OpenChamber project in this box.

OpenChamber keeps one personal file per project, ~/.config/openchamber/projects/<id>.json, where
<id> is "path_" + base64url(project path) (server/lib/projects/project-id.js; ids longer than 200
characters use "path_sha256_" + sha256(id) as the file name). Projects come from settings.json, plus
$HOME and /workspace so the login action exists before the developer opens anything.

Reconciled by action id: a chamberbox action is added or updated in place; every other action, and every
other key in the file, is left exactly as the developer or OpenChamber wrote it. A seeded action with
"requiresEnv" exists only while that variable is set in the box (e.g. WhatsApp for developers who opted in);
otherwise it is removed. The key itself is never written. A file is rewritten (atomically) only when
something changed. Safe to run at every start and repeatedly in the background.
"""

import base64
import hashlib
import json
import os
import sys
import tempfile

HOME = os.environ.get("HOME", "/home/box")
OC_DIR = os.path.join(HOME, ".config", "openchamber")
PROJECTS_DIR = os.path.join(OC_DIR, "projects")
SEED = sys.argv[1] if len(sys.argv) > 1 else "/etc/chamberbox/project-actions.json"


def project_id(path: str) -> str:
    normalized = path.replace("\\", "/").rstrip("/") or path
    return "path_" + base64.urlsafe_b64encode(normalized.encode()).decode().rstrip("=")


def file_stem(pid: str) -> str:
    if len(pid) <= 200:
        return pid
    return "path_sha256_" + hashlib.sha256(pid.encode()).hexdigest()


def known_projects() -> list[str]:
    paths = [HOME, "/workspace"]
    try:
        with open(os.path.join(OC_DIR, "settings.json")) as f:
            for project in json.load(f).get("projects", []):
                if isinstance(project, dict) and isinstance(project.get("path"), str):
                    paths.append(project["path"])
    except (OSError, ValueError):
        pass
    seen, out = set(), []
    for p in paths:
        if p and p not in seen and os.path.isdir(p):
            seen.add(p)
            out.append(p)
    return out


def write_atomic(path: str, doc: dict) -> None:
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".chamberbox-", suffix=".tmp")
    with os.fdopen(fd, "w") as f:
        json.dump(doc, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def main() -> int:
    with open(SEED) as f:
        all_seeded = json.load(f)["projectActions"]
    seeded = [
        {k: v for k, v in a.items() if k != "requiresEnv"}
        for a in all_seeded
        if not a.get("requiresEnv") or os.environ.get(a["requiresEnv"])
    ]
    seeded_ids = {a["id"] for a in seeded}
    retired_ids = {a["id"] for a in all_seeded} - seeded_ids
    os.makedirs(PROJECTS_DIR, exist_ok=True)
    changed = []
    for path in known_projects():
        target = os.path.join(PROJECTS_DIR, file_stem(project_id(path)) + ".json")
        try:
            with open(target) as f:
                doc = json.load(f)
        except FileNotFoundError:
            doc = {"version": 1}
        except ValueError:
            print(f"chamberbox: skipped unreadable {target}", file=sys.stderr)
            continue
        if not isinstance(doc, dict):
            continue
        existing = doc.get("projectActions") if isinstance(doc.get("projectActions"), list) else []
        current = {a.get("id"): a for a in existing if isinstance(a, dict)}
        merged, placed = [], set()
        for action in existing:
            aid = action.get("id") if isinstance(action, dict) else None
            if aid in retired_ids:
                continue
            if aid in seeded_ids:
                merged.append(next(s for s in seeded if s["id"] == aid))
                placed.add(aid)
            else:
                merged.append(action)
        merged += [s for s in seeded if s["id"] not in placed]
        if merged != existing:
            doc["projectActions"] = merged
            write_atomic(target, doc)
            changed.append(f"{path} ({sum(1 for s in seeded if current.get(s['id']) != s)} action(s))")
    for c in changed:
        print(f"chamberbox: project actions updated for {c}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

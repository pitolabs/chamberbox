#!/usr/bin/env python3
"""Measure chamberbox speech-to-text accuracy: word error rate (WER) and vocabulary-term accuracy, raw vs corrected.

Two sets:
- dictation: audio/dictation.json, jargon-heavy pt-BR/EN sentences in synthetic voices (make-dictation.py, not
  committed);
- fleurs:    real read speech from Google FLEURS dev (pt_br, en_us), fetched by fetch-fleurs.py (not committed).

Raw transcripts come from a running stt service (STT_URL + STT_TOKEN, correction turned off there or not, see
--raw-only). Corrections run in this process through stt/server.py's own correct()/accept_fix(), with the prompt and
vocabulary of this checkout, so a prompt or vocabulary change is measured before it is deployed.

  # stt with no fix settings, so it answers raw:
  docker run -d --name stt-eval -p 127.0.0.1:18000:8000 -e CHAMBERBOX_STT_TOKEN_EVAL=$T chamberbox-stt:local
  STT_URL=http://127.0.0.1:18000/v1 STT_TOKEN=$T CHAMBERBOX_STT_FIX_URL=... CHAMBERBOX_STT_FIX_KEY=... \
    python3 stt/eval/eval.py --models claude-haiku-4-5-20251001,gpt-6-luna

Prints one JSON line per configuration; --out writes every transcript for inspection.
"""

import argparse
import concurrent.futures as cf
import importlib.util
import json
import os
import re
import sys
import time
import unicodedata
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
STT_DIR = os.path.dirname(HERE)


def load_server():
    spec = importlib.util.spec_from_file_location("stt_server", os.path.join(STT_DIR, "server.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.FIX_PROMPT = mod.fix_prompt(mod.load_vocabulary(os.path.join(STT_DIR, "vocabulary.txt")))
    mod.FIX_TIMEOUT = 60  # measure the model, not the production deadline (latency is reported separately)
    return mod


def words(s):
    return re.sub(r"[^\w\s]", " ", unicodedata.normalize("NFC", s.lower())).split()


def edits(a, b):
    d = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, d[0] = d[0], i
        for j, y in enumerate(b, 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (x != y))
    return d[len(b)]


def find_terms(text, terms):
    """Vocabulary terms in text, whole words only, longest first, each span counted once
    ("Caddyfile" is not also a "Caddy"; "CI" inside "adiciona" is not a hit)."""
    t, hits = text.lower(), []
    for term in terms:
        for m in re.finditer(r"(?<![\w.-])" + re.escape(term.lower()) + r"(?![\w-]|\.\w)", t):
            hits.append(term)
            t = t[: m.start()] + " " * (m.end() - m.start()) + t[m.end() :]
    return hits


def score(rows, field, terms):
    out = {}
    for s in sorted({r["set"] for r in rows}):
        rs = [r for r in rows if r["set"] == s]
        err = sum(edits(words(r["ref"]), words(r[field])) for r in rs)
        tot = sum(len(words(r["ref"])) for r in rs)
        got = want = 0
        for r in rs:
            ref, hyp = find_terms(r["ref"], terms), find_terms(r[field], terms)
            for term in set(ref):
                want += ref.count(term)
                got += min(ref.count(term), hyp.count(term))
        worse = sum(edits(words(r["ref"]), words(r[field])) > edits(words(r["ref"]), words(r["raw"])) for r in rs)
        out[s] = {"n": len(rs), "wer": round(err / tot, 4), "terms": f"{got}/{want}", "worse_than_raw": worse}
    return out


def transcribe(url, token, path):
    b = uuid.uuid4().hex
    body = (
        (
            f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="{os.path.basename(path)}"\r\n'
            f"Content-Type: application/octet-stream\r\n\r\n"
        ).encode()
        + open(path, "rb").read()
        + f"\r\n--{b}--\r\n".encode()
    )
    req = urllib.request.Request(
        url.rstrip("/") + "/audio/transcriptions",
        body,
        {"Content-Type": f"multipart/form-data; boundary={b}", "Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(req, timeout=600) as r:
        return json.load(r)["text"]


def load_rows(sets):
    rows = []
    if "dictation" in sets:
        index = os.path.join(HERE, "audio", "dictation.json")
        if not os.path.exists(index):
            sys.exit("eval: run make-dictation.py first (macOS), or use --sets fleurs")
        for r in json.load(open(index)):
            rows.append({**r, "set": "dictation", "path": os.path.join(HERE, r["file"])})
    if "fleurs" in sets:
        index = os.path.join(HERE, "fleurs", "fleurs.json")
        if not os.path.exists(index):
            sys.exit("eval: run fetch-fleurs.py first (or --sets dictation)")
        for r in json.load(open(index)):
            rows.append({**r, "set": "fleurs", "path": os.path.join(HERE, "fleurs", r["file"])})
    return rows


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--models", default="", help="comma-separated models for the correction pass")
    ap.add_argument("--sets", default="dictation,fleurs")
    ap.add_argument("--out", help="write every transcript to this JSON file")
    args = ap.parse_args()
    url, token = os.environ.get("STT_URL"), os.environ.get("STT_TOKEN")
    if not url or not token:
        sys.exit("eval: set STT_URL (e.g. http://127.0.0.1:18000/v1) and STT_TOKEN")

    server = load_server()
    terms = sorted(server.load_vocabulary(os.path.join(STT_DIR, "vocabulary.txt")), key=len, reverse=True)
    rows = load_rows(args.sets.split(","))
    t0 = time.time()
    for r in rows:
        r["raw"] = transcribe(url, token, r["path"])
    print(
        json.dumps(
            {"config": "raw", "sec_per_clip": round((time.time() - t0) / len(rows), 2), **score(rows, "raw", terms)},
            ensure_ascii=False,
        ),
        flush=True,
    )

    # A config is MODEL or MODEL+few-shot, optionally +budget=N (base reply tokens before the per-word allowance) and
    # +effort=LEVEL (reasoning_effort).
    configs = [m for m in args.models.split(",") if m]
    if configs and not (server.FIX_URL and server.FIX_KEY):
        sys.exit("eval: CHAMBERBOX_STT_FIX_URL and CHAMBERBOX_STT_FIX_KEY are needed for --models")
    for config in configs:
        model, *opts = config.split("+")
        server.FIX_MODEL = model
        server.FIX_FEW_SHOT = "few-shot" in opts
        server.FIX_BUDGET_BASE = next((int(o[7:]) for o in opts if o.startswith("budget=")), 400)
        server.FIX_REASONING_EFFORT = next((o[7:] for o in opts if o.startswith("effort=")), "")

        def run(r):
            t = time.time()
            text, outcome = server.correct(r["raw"])
            return text, outcome, time.time() - t

        with cf.ThreadPoolExecutor(8) as ex:
            res = list(ex.map(run, rows))
        for r, (text, outcome, sec) in zip(rows, res, strict=True):  # ex.map returns one result per row
            r[config], r[config + ":outcome"], r[config + ":sec"] = text, outcome, round(sec, 2)
        lat = sorted(s for _, _, s in res)
        outcomes = {}
        for _, o, _ in res:
            outcomes[o] = outcomes.get(o, 0) + 1
        print(
            json.dumps(
                {
                    "config": config,
                    **score(rows, config, terms),
                    "p50_s": round(lat[len(lat) // 2], 2),
                    "p90_s": round(lat[int(len(lat) * 0.9)], 2),
                    "outcomes": outcomes,
                },
                ensure_ascii=False,
            ),
            flush=True,
        )

    if args.out:
        with open(args.out, "w") as f:
            json.dump([{k: v for k, v in r.items() if k != "path"} for r in rows], f, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()

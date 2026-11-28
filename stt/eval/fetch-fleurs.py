#!/usr/bin/env python3
"""Fetch the FLEURS sample eval.py uses: real read speech from Google FLEURS dev (CC-BY-4.0), 40 pt_br + 20 en_us
clips, one recording per sentence, fixed seed, at a pinned dataset revision (the seed alone fixes the selection only
while the dataset is unchanged). Writes fleurs/ (git-ignored; ~420 MB downloaded, ~42 MB kept).

FLEURS is read news-style text, not dictation: it checks that the correction pass never damages plain speech.
"""

import csv
import io
import json
import os
import random
import shutil
import tarfile
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "fleurs")
# google/fleurs main as of 2026-10-14 ("Convert dataset to Parquet (#31)", 2026-05-15); the TSV + tar layout used here
# is still present at this revision.
REVISION = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
BASE = f"https://huggingface.co/datasets/google/fleurs/resolve/{REVISION}/data"
TAKE = {"pt_br": ("pt", 40), "en_us": ("en", 20)}


def main():
    shutil.rmtree(OUT, ignore_errors=True)
    os.makedirs(OUT)
    rows = []
    for code, (lang, n) in TAKE.items():
        tsv = urllib.request.urlopen(f"{BASE}/{code}/dev.tsv", timeout=60).read().decode()
        seen, picked = set(), []
        for r in csv.reader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE):
            if r[0] not in seen:
                seen.add(r[0])
                picked.append(r)
        random.Random(7).shuffle(picked)
        picked = picked[:n]
        want = {r[1] for r in picked}
        os.makedirs(os.path.join(OUT, code))
        with (
            urllib.request.urlopen(f"{BASE}/{code}/audio/dev.tar.gz", timeout=600) as resp,
            tarfile.open(fileobj=resp, mode="r|gz") as tar,
        ):
            for m in tar:
                name = os.path.basename(m.name)
                if m.isfile() and name in want:
                    with open(os.path.join(OUT, code, name), "wb") as f:
                        shutil.copyfileobj(tar.extractfile(m), f)
        rows += [{"id": f"{code}/{r[1][:-4]}", "file": f"{code}/{r[1]}", "lang": lang, "ref": r[2]} for r in picked]
    with open(os.path.join(OUT, "fleurs.json"), "w") as f:
        json.dump(rows, f, ensure_ascii=False, indent=1)
    print(f"fetch-fleurs: {len(rows)} clips in {OUT}")


if __name__ == "__main__":
    main()

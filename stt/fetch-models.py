#!/usr/bin/env python3
"""Build step of stt/Dockerfile: download the model files at pinned Hugging Face revisions and check each sha256.

Nothing is downloaded at run time; the service has no Hugging Face client installed at all.
"""

import hashlib
import os
import sys
import urllib.request

# Moondream's Parakeet Ultra (post-training of Parakeet TDT 0.6B v3, CC-BY-4.0) in onnx-asr's layout; see README.md.
PARAKEET = (
    "maaaaat/parakeet-ultra-onnx",
    "b21e41758e4fdcfeb90a7a9020db8728aa3a9b6d",
    "/opt/models/parakeet-ultra",
)
SILERO = ("istupakov/silero-vad-onnx", "b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6", "/opt/models/silero-vad")
FILES = [
    (PARAKEET, "config.json", "5b907bfdca11dab15c908aabc6189849bd3cec3d2f5a6fb4d9fa7af66546a652"),
    (PARAKEET, "vocab.txt", "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"),
    (PARAKEET, "encoder-model.int8.onnx", "093e6544a9c8ac0bc77a2052bfdec37757deff5ae7c854be45810b85284444d4"),
    (PARAKEET, "decoder_joint-model.int8.onnx", "5da4fbc9bc283e0a98fe23b2b5129bd723785b215408ee7151de13dfcb7eb4bc"),
    (SILERO, "config.json", "1094039d370c82889582ba739a3d1caac5754c8b3a17a66a534200c9f72086e2"),
    (SILERO, "silero_vad.onnx", "1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3"),
]

for (repo, rev, dest), name, want in FILES:
    path = os.path.join(dest, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    h = hashlib.sha256()
    with (
        urllib.request.urlopen(f"https://huggingface.co/{repo}/resolve/{rev}/{name}", timeout=60) as r,
        open(path, "wb") as f,
    ):
        while chunk := r.read(1 << 20):
            h.update(chunk)
            f.write(chunk)
    if h.hexdigest() != want:
        sys.exit(f"fetch-models: {repo}/{name}: sha256 {h.hexdigest()} != {want}")
    print(f"fetch-models: {repo}@{rev[:12]} {name} ok", flush=True)

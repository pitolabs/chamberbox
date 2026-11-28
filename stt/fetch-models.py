#!/usr/bin/env python3
"""Build step of stt/Dockerfile: download the model files at pinned Hugging Face revisions and check each sha256.

Nothing is downloaded at run time; the service has no Hugging Face client installed at all.
"""

import hashlib
import os
import sys
import urllib.request

PARAKEET = (
    "istupakov/parakeet-tdt-0.6b-v3-onnx",
    "8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce",
    "/opt/models/parakeet-tdt-0.6b-v3",
)
SILERO = ("istupakov/silero-vad-onnx", "b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6", "/opt/models/silero-vad")
FILES = [
    (PARAKEET, "config.json", "666903c76b9798caf2c210afd4f6cd60b08a8dbf9800ec8d7a3bc0d2148ac466"),
    (PARAKEET, "vocab.txt", "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"),
    (PARAKEET, "encoder-model.int8.onnx", "6139d2fa7e1b086097b277c7149725edbab89cc7c7ae64b23c741be4055aff09"),
    (PARAKEET, "decoder_joint-model.int8.onnx", "eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70"),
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

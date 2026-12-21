#!/usr/bin/env python3
"""Render sentences.json into audio/dictation/*.wav with Piper voices, on any OS (make-dictation.py needs macOS).

Open voices (rhasspy/piper-voices, pinned revision), deterministic prosody, light white noise, 16 kHz mono. Writes
audio/dictation.json, the same index make-dictation.py writes, so eval.py reads either set; scores from the two are
not comparable.

  uv run --with piper-tts==1.9.2 python3 stt/eval/make-dictation-piper.py
"""

import json
import os
import urllib.request
import wave

import numpy as np
from piper import PiperVoice, SynthesisConfig

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "audio", "dictation")
CACHE = os.path.join(HERE, "audio", "piper-voices")
REVISION = "496a42ec36e99a5b544de784a102fbbb35b9967d"
VOICES = {
    "pt": ["pt_BR-cadu-medium", "pt_BR-edresson-medium", "pt_BR-faber-medium", "pt_BR-jeff-medium"],
    "en": ["en_US-lessac-medium", "en_US-ryan-medium", "en_US-amy-medium"],
}


def voice(name):
    lang, region, speaker, quality = name.split("_")[0], *name.split("-")
    for ext in (".onnx", ".onnx.json"):
        path = os.path.join(CACHE, name + ext)
        if not os.path.exists(path):
            url = f"https://huggingface.co/rhasspy/piper-voices/resolve/{REVISION}/{lang}/{region}/{speaker}/{quality}/{name}{ext}"
            urllib.request.urlretrieve(url, path)
    return PiperVoice.load(os.path.join(CACHE, name + ".onnx"))


def main():
    spec = json.load(open(os.path.join(HERE, "sentences.json")))
    os.makedirs(OUT, exist_ok=True)
    os.makedirs(CACHE, exist_ok=True)
    for f in os.listdir(OUT):
        os.remove(os.path.join(OUT, f))
    voices = {v: voice(v) for vs in VOICES.values() for v in vs}
    rng = np.random.default_rng(7)
    rows = []
    for i, (lang, text) in enumerate(spec["sentences"]):
        for j, name in enumerate(VOICES[lang]):
            if (i + j) % 2:  # every other voice per sentence, as make-dictation.py does
                continue
            v = voices[name]
            # noise_scale 0: Piper otherwise samples the prosody, and every run would make different clips.
            chunks = v.synthesize(text, SynthesisConfig(noise_scale=0.0, noise_w_scale=0.0))
            pcm = np.concatenate([c.audio_float_array for c in chunks])
            pcm = pcm + rng.normal(0, 0.004, pcm.shape).astype(np.float32)
            n = int(len(pcm) * 16000 / v.config.sample_rate)
            pcm = np.interp(np.linspace(0, len(pcm) - 1, n), np.arange(len(pcm)), pcm)
            clip = f"{i:02d}-{j}"
            with wave.open(os.path.join(OUT, clip + ".wav"), "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(16000)
                w.writeframes((np.clip(pcm, -1, 1) * 32767).astype(np.int16).tobytes())
            rows.append({"id": clip, "file": f"audio/dictation/{clip}.wav", "lang": lang, "voice": name, "ref": text})
    with open(os.path.join(HERE, "audio", "dictation.json"), "w") as f:
        json.dump(rows, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(f"make-dictation-piper: {len(rows)} clips in {OUT}")


if __name__ == "__main__":
    main()

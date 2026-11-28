#!/usr/bin/env python3
"""Render sentences.json into audio/dictation/*.ogg with macOS voices (`say`), like a browser mic would send them:
48 kHz, light pink room noise, then 16 kHz mono (Opus). Writes audio/dictation.json with the references.

macOS only (needs `say` and ffmpeg). The clips are not committed (macOS system voices may not be redistributed): this
script regenerates stt/eval/audio/, which eval.py needs for the dictation set. Run it before the first evaluation and
after changing sentences.json.
"""

import json
import os
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "audio", "dictation")


def main():
    spec = json.load(open(os.path.join(HERE, "sentences.json")))
    os.makedirs(OUT, exist_ok=True)
    for f in os.listdir(OUT):
        os.remove(os.path.join(OUT, f))
    rows = []
    with tempfile.TemporaryDirectory() as tmp:
        for i, (lang, text) in enumerate(spec["sentences"]):
            for j, voice in enumerate(spec["voices"][lang]):
                if (i + j) % 2:  # every other voice per sentence: 3 pt-BR / 2 en voices each
                    continue
                name = f"{i:02d}-{j}"
                aiff = os.path.join(tmp, name + ".aiff")
                subprocess.run(["say", "-v", voice, "-o", aiff, text], check=True)
                subprocess.run(
                    [
                        "ffmpeg",
                        "-loglevel",
                        "error",
                        "-y",
                        "-i",
                        aiff,
                        "-f",
                        "lavfi",
                        "-i",
                        "anoisesrc=color=pink:amplitude=0.006:r=48000",
                        "-filter_complex",
                        "[0]aresample=48000[a];[a][1]amix=inputs=2:duration=first:normalize=0,aresample=16000",
                        "-ac",
                        "1",
                        "-c:a",
                        "libopus",
                        "-b:a",
                        "32k",
                        os.path.join(OUT, name + ".ogg"),
                    ],
                    check=True,
                )
                rows.append(
                    {"id": name, "file": f"audio/dictation/{name}.ogg", "lang": lang, "voice": voice, "ref": text}
                )
    with open(os.path.join(HERE, "audio", "dictation.json"), "w") as f:
        json.dump(rows, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(f"make-dictation: {len(rows)} clips in {OUT}")


if __name__ == "__main__":
    main()

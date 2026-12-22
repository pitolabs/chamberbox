# chamberbox speech-to-text (`stt/`)

How the shared transcription service came to be what it is: what was tried, what was measured, what was chosen
and why, and what is still open. Operating notes (setup, limits, security) are in the
[guide](../docs/guide.md#speech-to-text-every-box); this file is the decision log behind them.

## What runs today

```text
box-<dev>: OpenChamber dictation ("server" provider) ─┐
       chamberbox-transcribe <file> (voice notes)   ──┴─ http://stt:8000/v1, Bearer box token
                                                          │
stt: server.py ── Parakeet Ultra int8 (ONNX, CPU) ─────────┤ audio stays on the VM
               └─ an LLM on a gateway (site.json stt) ────┘ text only, own client key, raw kept on any doubt
```

| Piece | File |
|---|---|
| HTTP server, worker process, correction pass | `server.py` |
| Model files, pinned by Hugging Face revision + sha256, baked into the image | `fetch-models.py` |
| Python packages, pinned by hash (the `stt` group of the root `pyproject.toml`, locked in `uv.lock`; the Dockerfile exports it) | `../pyproject.toml`, `../uv.lock` |
| Words the correction pass should spell right | `vocabulary.txt` |
| Regression tests for the correction pass (fake model gateway; CI runs them) | `test_correct.py` |
| Accuracy evaluation: harness, sentences, clip generators (`make-dictation.py` macOS voices, `make-dictation-piper.py` open voices) | `eval/` |

## Timeline

| Date | Change |
|---|---|
| 2026-10-14 | Shared `stt` service: Parakeet v3 int8, per-box tokens, OpenChamber seeded to use it, `chamberbox-transcribe` |
| 2026-10-14 | onnx-asr 0.10.1 → 0.12.0; Silero VAD moved to `istupakov/silero-vad-onnx` (what onnx-asr 0.11+ expects) |
| 2026-10-14 | Correction pass: Parakeet transcript → claude-haiku-4-5 on the model gateway with `vocabulary.txt` |
| 2026-10-14 | Correction kept only when the reply finished (`finish_reason: stop`); token budget grows with the text |
| 2026-12-21 | Parakeet v3 → Parakeet Ultra (v3's pinned revision had left Hugging Face); VAD `batch_size` 2 → 1 |
| 2026-12-21 | `site.json` `stt.fewShot` / `stt.reasoningEffort`; correction deadline grows with the text (4 s + 0.04 s/word, ≤ 30 s) |
| 2026-12-22 | onnx-asr 0.12.0 → 0.13.0 (`batch_size` moved to `recognize`; VAD pause 500 ms, as 0.12 applied it); Silero VAD 6.2 → 6.3 |

## Decisions

### 1. One shared service, not per box

OpenChamber 2.1.1 dictates either **locally** (a sherpa-onnx Parakeet worker inside every box, ~1 GB each while in
use, English-only by default: `parakeet-tdt-0.6b-v2-int8`) or through an **OpenAI-compatible server**
(`/v1/audio/transcriptions`). A shared server holds one model for every box and also serves WhatsApp voice notes.
OpenChamber refuses non-localhost speech servers unless `OPENCHAMBER_ALLOW_REMOTE_OPENAI_COMPAT_URLS=true`, which the
boxes now set.

The plan was cross-reviewed by a second model (GPT-6.1-sol, read-only).
It confirmed the OpenChamber facts and changed three things:

- **Access:** a bare speaches container on every box network would expose model download/delete and a web UI, and one
  shared API key does not tell developers apart. Result: our own server with one route and one token per box.
- **Memory:** two 6 GB box limits plus a 2 GB STT limit already exceed the 8 GB VM; limits are ceilings, not
  reservations. Result: load on demand, stop when idle, `mem_limit: 2g`, measured peaks below.
- **Measure before choosing a model:** no turbo/small/Parakeet ranking without pt-BR samples on the real CPU.

### 2. Parakeet, not Whisper, on this CPU

Measured on the VM itself (Hetzner CAX21, Ampere Neoverse-N1, 2 threads, no GPU), one 8.6 s pt-BR clip:

| Engine / model | Time | Peak RAM |
|---|---|---|
| speaches + faster-whisper large-v3-turbo int8 | ~42 s | 2.6 GB |
| speaches + faster-whisper small int8 (4 threads, `int8_float32`) | ~9 s | ~0.7 GB |
| whisper.cpp v1.9.5 large-v3-turbo q5_0, built for this CPU | did not finish 20 clips in 30 min | n/a |
| **onnx-asr + Parakeet TDT 0.6B v3 int8** | **~0.5 s** | **~1.2 GB loaded** |

Rejected along the way:

- **speaches** (`v0.9.0-rc.3`): loads Parakeet only in fp32 (no quantization), and with turbo still resident it was
  OOM-killed at a 3 GB limit. Its model-management routes and Gradio UI were also more surface than needed.
- **Whisper, any size, on CPU:** too slow on these cores; forcing a language saved ~30% but not enough.

Parakeet's accuracy on real speech (Google FLEURS dev, read news text, VM, production limits):

| Set | Clips | Word error rate |
|---|---|---|
| pt_br | 60 | 5.5% |
| en_us | 60 | 6.5% |

NVIDIA reports 4.8% on FLEURS Portuguese. Its training data is European Portuguese; it transcribes Brazilian
Portuguese well. Its weak spot is **English jargon and product names inside Portuguese**: "pulo recuesti" (pull
request), "Cadfill" (Caddyfile), "Open Xamber" (OpenChamber), "a Pequen" (a API key). Unlike Whisper it takes no
vocabulary prompt.

### 3. Resource tuning (measured locally, arm64, same image)

| Setting | Why |
|---|---|
| Worker process, started on first request, stopped after 10 idle min | ~1.2 GB loaded, ~60 MB idle |
| `enable_cpu_mem_arena = False` | the arena kept a long note's peak (+600 MB) for the worker's lifetime |
| VAD for audio > 25 s, segments ≤ 20 s, `batch_size=1` | a batch of 8 segments reached the 2 GB limit; with Ultra, 5.5 min of audio peaked at 1.73 GB at 2 and 1.58 GB at 1, which was no slower |
| One request at a time, 503 past 4 waiting | bounded CPU and memory on a shared VM |
| `cpus: 2`, `mem_limit: 2g`, read-only, nobody, no capabilities | the boxes keep the other two cores |
| ONNX Runtime telemetry off (`ORT_DISABLE_TELEMETRY=1` and in code) | its Linux build ships Microsoft's 1DS client |

### 4. Correction pass with an LLM

Rather than a hosted Whisper with a vocabulary prompt (Groq `whisper-large-v3-turbo` $0.04/h; audio would leave the
VM), we tried fixing Parakeet's text with a small model on the site's model gateway. Measured with `eval/eval.py` (rerun
2026-10-14 on the committed harness):

| Configuration | Dictation WER (44 clips) | Vocabulary terms | FLEURS WER (60 clips) | Worse than raw | Added latency p50 / p90 |
|---|---|---|---|---|---|
| Parakeet only | 29.4% | 54/126 | 6.1% | n/a | n/a |
| **+ claude-haiku-4-5** | **12.9%** | **121/126** | **4.7%** | **0** | **1.5 s / 2.1 s** |
| + gpt-6-luna | 12.0% | 120/126 | 4.3% | 0 | 2.7 s / 5.0 s |
| + gpt-5.6-luna | 10.7% | 121/126 | 4.5% | 2 | 3.0 s / 6.3 s |
| + kimi-k2.7-code-highspeed | 20.8% | 87/126 | 6.0% | 0 | 2.5 s / 3.8 s |
| + claude-haiku-5-5 | 28.8% | 56/126 | 6.1% | 0 | 3.5 s / 4.2 s |

Haiku 4.5 was chosen: about the accuracy of the GPT models at half the latency, and it never made a FLEURS sentence
worse. **Kimi K2.7** spends its token budget on hidden reasoning (`reasoning_tokens` 419 of 420) and often returns no
text.

**Claude Haiku 5.5** scored as raw above because it reasons for 450–750 output tokens before a one-line answer
(Haiku 4.5: ~30, no reasoning); the ~400-token budget cut it short and the server discards cut-short replies. Rerun
2026-10-14 on the full corpus with that removed (`--models` variants in `eval.py`; reply budget base 3000 tokens;
`+few-shot` = the two worked examples in `server.py`'s `FEW_SHOT`, not taken from the eval sentences), same raw
transcripts for every row:

| Configuration | Dictation WER | Vocabulary terms | FLEURS WER | Worse than raw | Rejected by guard | Latency p50 / p90 |
|---|---|---|---|---|---|---|
| claude-haiku-4-5 | 13.3% | 121/126 | 5.2% | 1 | 0 | 2.0 s / 5.2 s |
| **claude-haiku-4-5 + few-shot** | **12.2%** | **121/126** | **5.1%** | **0** | **0** | **1.5 s / 2.6 s** |
| claude-haiku-5-5, budget 3000 | 17.4% | 100/126 | 6.0% | 2 | 8 | 4.3 s / 6.1 s |
| claude-haiku-5-5 + few-shot, budget 3000 | 14.6% | 112/126 | 5.3% | 0 | 6 | 2.9 s / 4.3 s |

Even with room to finish and with examples, Haiku 5.5 is less accurate and about twice as slow. Its rejected replies
are the main reason: for "Verifica se o Gite Ubiaktions passou no meio…" it answered "Não consigo consultar o GitHub
Actions daqui. Para verificar, você pode rodar: `gh run list`…", and for the "Check the STT container logs…"
dictation it explained how to run `docker logs`. The guard caught every one of these (the raw transcript went out
instead), but those clips get no correction. Where it did correct, it was about as good as 4.5 (it got "Claude"
where 4.5 wrote "Claudia"). Haiku 4.5 stays; few-shot helped 4.5 too, but is not deployed yet (FLEURS 4.7% → 5.1%
between these runs is run-to-run variation on the same model, so one run is not enough to decide). Latencies are
from a laptop through the gateway, with 8 requests in flight.

Examples (raw → corrected):

| Raw Parakeet | Corrected |
|---|---|
| Abre um pulo request no chamber box com o fixo do Cadfill | Abre um pull request no chamberbox com o fixo do Caddyfile |
| O Indpoint do Cadi está retornando erro 401, confere a Pequen | O endpoint do Caddy está retornando erro 401, confere a API key |
| configura o live sync para sincronizar o vouut pelo Thail Scali | configura o LiveSync para sincronizar o vault pelo Tailscale |
| Verifica se o Gite Ubiaktions passou no meio | Verifica se o GitHub Actions passou no meio |

Still wrong: "meio" (main), "Clórdia" (Claude), "containerbox Alex" became "chamberbox, Alex".

Safety, each found while testing:

- **The model answers instead of correcting.** Early runs returned "I'm Claude Code…" for dictated questions, and
  "OK." for "Responde só com OK". The prompt now frames the text as a `<transcript>` never addressed to the model.
- **Guard (`accept_fix`):** the raw transcript is kept if the reply is empty, much longer or shorter, or too far from
  the raw words.
- **Truncation:** a reply cut at `max_tokens` can keep 60% of the words and pass the guard, silently
  dropping the end of a long note. Only `finish_reason: stop` is accepted; the budget scales with the transcript.
  `test_correct.py` fails on the earlier code and passes now.
- **Failures:** any error or a reply slower than 4 s returns the raw transcript (tested with a revoked key).
- **Key:** `stt` has its own model-gateway client key (`CHAMBERBOX_STT_FIX_KEY`), never a developer's;
  `render-secrets.sh` refuses a reused one.

### 5. Parakeet Ultra, and a correction model per site (2026-12-21)

The pinned v3 revision (`8f23f0c…`) was gone from Hugging Face, so the image no longer built. Its replacement is
[Parakeet Ultra](https://huggingface.co/moondream/parakeet-ultra) (Moondream's post-training of v3, CC-BY-4.0,
same architecture and vocabulary) in onnx-asr's layout (`maaaaat/parakeet-ultra-onnx`, int8 encoder, float32
decoder), loaded as the generic `nemo-conformer-tdt`. Measured on an arm64 box (4 cores, 2 ONNX threads), one model
at a time, the same clips for both; dictation = `make-dictation-piper.py` (30 clips), FLEURS = the 60 below:

| Model | Dictation WER (raw) | Vocabulary terms | FLEURS WER | FLEURS pt_br / en_us | 5.5 min of pt-BR | Worker peak RSS |
|---|---|---|---|---|---|---|
| Parakeet v3 int8 | 30.9% | 35/85 | 6.1% | 4.7% / 9.2% | 35 s | 1.24 GB (`batch_size=2`) |
| **Parakeet Ultra int8** | **26.2%** | **40/85** | **4.9%** | **4.0% / 6.7%** | 44–47 s | 1.73 GB at 2, **1.58 GB at 1** |

Ultra is ~30% slower and its float32 decoder needs more memory: `batch_size=1` keeps a long note well under the
2 GB limit at no cost in speed. Short dictations are unaffected (a 5 s clip: ~0.5 s).

Correction models on Ultra's raw transcripts (`eval.py`, 3 requests in flight; 8 in flight made the gateway fail
some models' requests at once, which the harness counts as raw). `effort=none` is `reasoning_effort: none`: without
it GPT-6 Luna spends the whole ~400-token budget reasoning and returns nothing (`finish_reason: length`), and the
GPT-6.x models reason before every one-line answer. Two runs on the earlier Piper clips agree within ±1 point.

| Configuration | Dictation WER | Vocabulary terms | FLEURS WER | Worse than raw | Latency p50 / p90 | Cost per short / 380-word dictation |
|---|---|---|---|---|---|---|
| raw | 26.2% | 40/85 | 4.9% | n/a | n/a | n/a |
| gpt-6.3-astra, effort none, few-shot | 8.9% | 82/85 | 3.1% | 0 | 2.5 s / 3.4 s | $0.0050 / $0.027 |
| **gpt-6.2-sol, effort none** | **9.3%** | **80/85** | **3.3%** | **0** | **1.7 s / 2.2 s** | **$0.0012 / $0.0068** |
| gpt-6.2-sol, effort none, few-shot | 10.6% | 81/85 | 3.1% | 0 | 1.7 s / 2.1 s | $0.0012 / $0.0068 |
| gpt-6-luna, budget 3000 | 14.4% | 75/85 | 3.4% | 0 | 2.2 s / 4.5 s | $0.0001 / $0.0003 |
| claude-haiku-4-5 | 16.3% | 76/85 | 3.8% | 1 | 0.7 s / 0.7 s | $0.0008 / $0.0043 |
| claude-haiku-4-5, few-shot | 15.9% | 77/85 | 4.5% | 0 | 0.6 s / 0.7 s | $0.0008 / $0.0043 |

Costs: tokens measured on real calls (~470 prompt tokens of instructions, then ~1.3 output tokens per word) at
OpenAI and Anthropic list prices; the instructions are too short for prompt caching to apply. Also tried, on the
earlier clips: gpt-6.2-astra (as good as 6.3-astra, same price), gpt-6.1-terra 11.4%, gpt-6.1-sol 11.8%,
gpt-6-astra 12.5%, gpt-5.6-luna 14.8%, claude-sonnet-4-6 13.7%, claude-sonnet-5-5 (effort none) 16.1%;
claude-haiku-5-5 answers dictated requests even with effort none, and kimi was not retried.

GPT-6.2 Sol without examples is the choice for the reference site: within half a point of 6.3 Astra at a quarter
of its price, and a second faster. Few-shot helps 6.3 Astra and Haiku but not Sol. Long notes take longer to
correct (245 words: ~7 s on Sol), so the deadline now grows with the text instead of a fixed 4 s that sent them
out uncorrected. On v3's raw transcripts the same Sol configuration reached 12.9%: the model swap and the correction
add up.

## Evaluation (`eval/`)

```bash
python3 stt/eval/fetch-fleurs.py            # once: 40 pt_br + 20 en_us FLEURS dev clips into stt/eval/fleurs/ (git-ignored)
docker build -t chamberbox-stt:local stt
T=$(openssl rand -hex 32)
docker run -d --name stt-eval -p 127.0.0.1:18000:8000 -e CHAMBERBOX_STT_TOKEN_EVAL=$T chamberbox-stt:local   # no fix settings: raw
STT_URL=http://127.0.0.1:18000/v1 STT_TOKEN=$T CHAMBERBOX_STT_FIX_URL=<chat completions URL> \
  CHAMBERBOX_STT_FIX_KEY=<stt fix key> python3 stt/eval/eval.py --models gpt-6.2-sol+effort=none,claude-haiku-4-5-20251001+few-shot --out /tmp/stt-eval.json
docker rm -f stt-eval
```

- A `--models` entry is `MODEL`, plus any of `+few-shot`, `+effort=LEVEL` (`reasoning_effort`: none … max) and
  `+budget=N` (reply tokens before the per-word allowance; default 400), the same knobs as `site.json` `stt`.

- Corrections run through this checkout's `server.py` and `vocabulary.txt`, so a prompt or vocabulary change is
  measured before it is deployed.
- **Dictation set** (`eval/sentences.json` → `eval/audio/dictation/`): synthetic voices with light room noise, not
  committed. `eval/make-dictation.py` (macOS voices, 44 clips; they may not be redistributed) or
  `eval/make-dictation-piper.py` (open Piper voices at a pinned revision, any OS, 30 clips, identical on every
  run); scores from the two are not comparable. The sentences were written knowing the vocabulary, so
  this is the **best case** for the correction pass.
- **FLEURS set:** real speakers reading news text; it checks that the pass never damages plain speech.
  `fetch-fleurs.py` pins dataset revision `70bb2e84b976b7e960aa89f1c648e09c59f894dd` (google/fleurs `main` on
  2026-10-14), so a rerun gets the same 60 recordings as the table above.
- Terms are matched as whole words, longest first, each counted once ("CI" in "adiciona" is not a hit).

## Open issues

- **Real-world accuracy is unmeasured.** A developer reported ~65% on real dictation before the correction pass; the
  sets here are synthetic voices and read speech. A few real (said, got) pairs would show whether the gap is the
  model, the microphone/browser path, or missing vocabulary.
- **Browser resampling:** OpenChamber downsamples the mic (48 kHz) to 16 kHz with plain linear interpolation, in the
  browser; not something stt can change.
- **Cold start:** the first dictation after 10 idle minutes waits ~4–5 s for the model. Keeping it loaded costs
  ~1.4 GB of RAM all day.
- **Ultra on the VM itself:** speed and memory above are from an arm64 box, not the Hetzner CAX21; a site's verify
  transcribes its voice samples on the VM.
- **Hosted fallback, if needed:** Groq `whisper-large-v3-turbo` ($0.04/h, vocabulary prompt) or OpenAI
  `gpt-transcribe` ($0.27/h, `keywords`). OpenAI's `whisper-1` and `gpt-4o-*-transcribe` are removed 2027-02-26.

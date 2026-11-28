# chamberbox speech-to-text: server.py (OpenAI-compatible /v1/audio/transcriptions) with NVIDIA Parakeet TDT 0.6B v3
# int8 on CPU through onnx-asr + ONNX Runtime. Python packages pinned by hash, model files by revision + sha256 and
# baked in, so the running service downloads nothing. Built on the VM; one container shared by every box.
# Build from the repository root: docker build -f stt/Dockerfile -t chamberbox-stt:local .
# The packages come from uv.lock (the stt dependency group): uv (pinned, the version CI uses) exports them with hashes
# and pip installs that with --require-hashes. uv itself is only mounted for that step, so the image is the same as
# one built from a committed requirements.txt (which would drift from uv.lock and from Renovate's updates).
FROM ghcr.io/astral-sh/uv:0.13.7@sha256:96f40d3904aad8d0bd010539001d36c8e2188b981e1334471a90c4a1d93bb490 AS uv

FROM python:3.14-slim@sha256:9aaa474097d094040649f2162a627c0049b408f52138d980916788d80f04802f
COPY stt/fetch-models.py /tmp/fetch/
RUN --mount=type=bind,from=uv,source=/uv,target=/usr/local/bin/uv \
    --mount=type=bind,source=pyproject.toml,target=/tmp/build/pyproject.toml \
    --mount=type=bind,source=uv.lock,target=/tmp/build/uv.lock \
    UV_PYTHON_DOWNLOADS=never uv export --project /tmp/build --locked --no-dev --no-emit-project --only-group stt \
        --format requirements-txt -o /tmp/requirements.txt \
    && pip install --no-cache-dir --require-hashes -r /tmp/requirements.txt \
    && python3 /tmp/fetch/fetch-models.py \
    && rm -rf /tmp/fetch /tmp/requirements.txt
COPY stt/server.py stt/vocabulary.txt /usr/local/lib/chamberbox/
RUN chmod 0644 /usr/local/lib/chamberbox/server.py /usr/local/lib/chamberbox/vocabulary.txt \
    && chmod -R a+rX /opt/models
# ONNX Runtime's Linux build ships Microsoft's 1DS telemetry client; server.py also switches it off in code.
ENV ORT_DISABLE_TELEMETRY=1
USER 65534:65534
EXPOSE 8000
ENTRYPOINT ["python3", "-u", "/usr/local/lib/chamberbox/server.py"]

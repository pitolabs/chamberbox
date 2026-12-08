# chamberbox WhatsApp bridge: GOWA (aldinokemal/go-whatsapp-web-multidevice, MIT; whatsmeow linked device with an MCP
# endpoint) from its pinned multi-arch image, plus gate.py, the allowlist the box talks to. Built on the VM.
# Runs as uid 1000 (not GOWA's root entrypoint, which only chowns bind mounts): the directories below start out
# owned by 1000, so new named volumes copy that ownership.
FROM aldinokemal2104/go-whatsapp-web-multidevice:v9.12.0@sha256:8169b5ae308ef44bebd1c19ca869049e9862512a9e3cc0b451eedc76e43ad62e
USER root
RUN apk add --no-cache python3=3.12.16-r0 libexpat=2.10.0-r0 \
    && install -d -o 1000 -g 1000 /app/storages /app/statics /app/statics/qrcode /app/statics/senditems /app/statics/media
COPY gate.py /usr/local/lib/chamberbox/gate.py
COPY entrypoint.sh /usr/local/bin/chamberbox-whatsapp
RUN chmod 0644 /usr/local/lib/chamberbox/gate.py && chmod 0755 /usr/local/bin/chamberbox-whatsapp
USER 1000:1000
WORKDIR /app
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/chamberbox-whatsapp"]

# OpenChamber + OpenCode developer box: OpenChamber 2.9.0 + OpenCode 2.4.4 (arm64 Debian bookworm).
# Built on the Docker host by deploy.sh; one container per developer, each with its own volumes and network.
# Versions: keep in step with versions.env (test/static.sh checks).
FROM node:26-bookworm@sha256:b7087bc4d973034b30854b378ba107f9fab622b47514cb7e2592e41b8bab8d49

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      locales=2.36-9+deb12u14 nano=7.2-1+deb12u1 less=590-2.1~deb12u2 \
      ca-certificates=20250419~deb12u2 sqlite3=3.40.1-2+deb12u2 \
      iproute2=6.1.0-3 dnsutils=1:9.18.49-1~deb12u3 qrencode=4.1.1-1; \
    rm -rf /var/lib/apt/lists/*; \
    sed -i 's/^# *en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen; \
    locale-gen en_US.UTF-8; \
    npm install --global --omit=dev @openchamber/web@2.9.0 @opencode/cli@2.4.4; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v2.102.1/gh_2.102.1_linux_arm64.tar.gz" -o /tmp/gh.tar.gz; \
    tar -xzf /tmp/gh.tar.gz -C /tmp; \
    install -m 0755 /tmp/gh_2.102.1_linux_arm64/bin/gh /usr/local/bin/gh; \
    rm -rf /tmp/gh.tar.gz /tmp/gh_2.102.1_linux_arm64; \
    curl -fsSL "https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-linux-arm64" -o /usr/local/bin/jq; \
    chmod 0755 /usr/local/bin/jq; \
    curl -fsSL "https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-aarch64-unknown-linux-gnu.tar.gz" -o /tmp/rg.tar.gz; \
    tar -xzf /tmp/rg.tar.gz -C /tmp; \
    install -m 0755 /tmp/ripgrep-15.2.0-aarch64-unknown-linux-gnu/rg /usr/local/bin/rg; \
    rm -rf /tmp/rg.tar.gz /tmp/ripgrep-15.2.0-aarch64-unknown-linux-gnu; \
    userdel -r node 2>/dev/null || true; \
    groupadd -g 1000 box; \
    useradd -M -u 1000 -g 1000 -d /home/box -s /bin/bash box; \
    mkdir -p /home/box/.config/opencode /workspace; \
    chown -R box:box /home/box /workspace; \
    mkdir -p /run/chamberbox; \
    chown box:box /run/chamberbox; \
    chmod 0700 /run/chamberbox

COPY entrypoint.sh /usr/local/bin/chamberbox-entrypoint
COPY github-login.sh /usr/local/bin/chamberbox-github-login
COPY whatsapp.py /usr/local/bin/chamberbox-whatsapp
COPY transcribe.sh /usr/local/bin/chamberbox-transcribe
# agent-sync.mjs and github_known_hosts run in the host's agent-sync service (same image, /srv/agent its volume);
# link-agent.mjs runs in every box.
COPY seed-actions.py seed-voice.py link-agent.mjs agent-sync.mjs github_known_hosts whatsapp-extension.mjs /usr/local/lib/chamberbox/
# The WhatsApp extension, installed from this folder by whatsapp-extension.mjs (built bundles only, no sources).
COPY extensions/whatsapp /usr/local/share/chamberbox/extensions/whatsapp
COPY opencode.json retired-models.json project-actions.json /etc/chamberbox/
RUN chmod 0755 /usr/local/bin/chamberbox-entrypoint /usr/local/bin/chamberbox-github-login \
      /usr/local/bin/chamberbox-whatsapp /usr/local/bin/chamberbox-transcribe \
    && chmod 0644 /usr/local/lib/chamberbox/seed-actions.py /usr/local/lib/chamberbox/seed-voice.py \
      /usr/local/lib/chamberbox/link-agent.mjs /usr/local/lib/chamberbox/agent-sync.mjs \
      /usr/local/lib/chamberbox/github_known_hosts /usr/local/lib/chamberbox/whatsapp-extension.mjs \
      /etc/chamberbox/opencode.json /etc/chamberbox/retired-models.json /etc/chamberbox/project-actions.json

# The box listens on its private network, reachable only by Caddy, which admits only the box's owner
# after Google login (see scripts/render.ts). OpenChamber's own UI password would be a second login.
ENV HOME=/home/box \
    OPENCHAMBER_HOST=0.0.0.0 \
    OPENCHAMBER_ALLOW_UNAUTHENTICATED_LAN=true \
    OPENCODE_DISABLE_AUTOUPDATE=1 \
    LANG=en_US.UTF-8 \
    LC_ALL=en_US.UTF-8

WORKDIR /workspace

EXPOSE 3000

USER box

ENTRYPOINT ["/usr/local/bin/chamberbox-entrypoint"]

CMD ["openchamber", "serve", "--foreground", "--host", "0.0.0.0", "--port", "3000"]

# OpenChamber + OpenCode developer box: OpenChamber 2.11.0 + OpenCode 2.6.4 (arm64 Debian bookworm).
# Built on the Docker host by deploy.sh; one container per developer, each with its own volumes and network.
# Versions: keep in step with versions.env (test/static.sh checks).
# /tmp/opencode: OpenCode's npm postinstall creates it as root, and OpenCode sends agents there for temporary files.
# Without it in the image, OpenCode creates it at start as the box's user.
FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      locales=2.36-9+deb12u15 nano=7.2-1+deb12u1 less=590-2.1~deb12u2 \
      ca-certificates=20250419~deb12u2 sqlite3=3.40.1-2+deb12u2 \
      iproute2=6.1.0-3 dnsutils=1:9.18.49-1~deb12u3 qrencode=4.1.1-1; \
    rm -rf /var/lib/apt/lists/*; \
    sed -i 's/^# *en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen; \
    locale-gen en_US.UTF-8; \
    npm install --global --omit=dev @openchamber/web@2.11.0 @opencode/cli@2.6.4; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_arm64.tar.gz" -o /tmp/gh.tar.gz; \
    tar -xzf /tmp/gh.tar.gz -C /tmp; \
    install -m 0755 /tmp/gh_2.108.0_linux_arm64/bin/gh /usr/local/bin/gh; \
    rm -rf /tmp/gh.tar.gz /tmp/gh_2.108.0_linux_arm64; \
    curl -fsSL "https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-linux-arm64" -o /usr/local/bin/jq; \
    chmod 0755 /usr/local/bin/jq; \
    curl -fsSL "https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-unknown-linux-gnu.tar.gz" -o /tmp/rg.tar.gz; \
    tar -xzf /tmp/rg.tar.gz -C /tmp; \
    install -m 0755 /tmp/ripgrep-16.0.0-aarch64-unknown-linux-gnu/rg /usr/local/bin/rg; \
    rm -rf /tmp/rg.tar.gz /tmp/ripgrep-16.0.0-aarch64-unknown-linux-gnu; \
    userdel -r node 2>/dev/null || true; \
    groupadd -g 1000 box; \
    useradd -M -u 1000 -g 1000 -d /home/box -s /bin/bash box; \
    mkdir -p /home/box/.config/opencode /workspace; \
    chown -R box:box /home/box /workspace; \
    mkdir -p /run/chamberbox; \
    chown box:box /run/chamberbox; \
    chmod 0700 /run/chamberbox; \
    rm -rf /tmp/opencode

# The toolchains repositories expect: Bun, uv, mise and Pulumi, each checked against its release's sha256. A copy a
# developer installed in the home (~/.local/bin, ~/.bun/bin) wins when it comes first on their PATH.
RUN set -eux; \
    mkdir /tmp/tools; cd /tmp/tools; \
    fetch() { curl -fsSL --retry 5 --retry-all-errors "$1" -o "$2"; echo "$3  $2" | sha256sum -c -; }; \
    fetch "https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-aarch64.zip" bun.zip \
      24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159; \
    unzip -q bun.zip; \
    install -m 0755 bun-linux-aarch64/bun /usr/local/bin/bun; \
    ln -s bun /usr/local/bin/bunx; \
    fetch "https://github.com/astral-sh/uv/releases/download/0.14.0/uv-aarch64-unknown-linux-gnu.tar.gz" uv.tar.gz \
      8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef; \
    tar -xzf uv.tar.gz; \
    install -m 0755 uv-aarch64-unknown-linux-gnu/uv uv-aarch64-unknown-linux-gnu/uvx /usr/local/bin/; \
    fetch "https://github.com/jdx/mise/releases/download/v2026.12.16/mise-v2026.12.16-linux-arm64.tar.gz" mise.tar.gz \
      884853a17131ca2ea2de6c418d5ac1c7307ac298203d18cb2e3444226ea297fc; \
    tar -xzf mise.tar.gz; \
    install -m 0755 mise/bin/mise /usr/local/bin/mise; \
    fetch "https://github.com/pulumi/pulumi/releases/download/v3.280.0/pulumi-v3.280.0-linux-arm64.tar.gz" pulumi.tar.gz \
      8fb82055a68840ff14fa65360817a5b68985bec4c3b0019c1a2cacd0963141d9; \
    tar -xzf pulumi.tar.gz; \
    install -m 0755 pulumi/* /usr/local/bin/; \
    cd /; rm -rf /tmp/tools

COPY entrypoint.sh /usr/local/bin/chamberbox-entrypoint
COPY transcribe.sh /usr/local/bin/chamberbox-transcribe
# agent-sync.mjs and github_known_hosts run in the host's agent-sync service (same image, /srv/agent its volume);
# link-agent.mjs runs in every box.
COPY seed-voice.py link-agent.mjs agent-sync.mjs github_known_hosts whatsapp-extension.mjs /usr/local/lib/chamberbox/
# The WhatsApp extension, installed from this folder by whatsapp-extension.mjs (built bundles only, no sources).
COPY extensions/whatsapp /usr/local/share/chamberbox/extensions/whatsapp
COPY opencode.json retired-models.json /etc/chamberbox/
RUN chmod 0755 /usr/local/bin/chamberbox-entrypoint /usr/local/bin/chamberbox-transcribe \
    && chmod 0644 /usr/local/lib/chamberbox/seed-voice.py \
      /usr/local/lib/chamberbox/link-agent.mjs /usr/local/lib/chamberbox/agent-sync.mjs \
      /usr/local/lib/chamberbox/github_known_hosts /usr/local/lib/chamberbox/whatsapp-extension.mjs \
      /etc/chamberbox/opencode.json /etc/chamberbox/retired-models.json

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

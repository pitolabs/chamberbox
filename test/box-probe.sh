#!/bin/sh
# Runs INSIDE a box (verify.sh pipes it to `docker compose exec -T box-<dev> sh -s`). One result per line:
# uid, effective capabilities, docker socket, host sshd via the gateway, oauth2-proxy reachable, model key count
# (the box's env holds exactly one variable named by CHAMBERBOX_MODEL_KEY_ENV).
id -u
awk '/^CapEff/ {print $2}' /proc/self/status
if [ -S /var/run/docker.sock ]; then echo sock; else echo nosock; fi
gw=$(ip route | awk '/^default/ {print $3; exit}')
if timeout 4 bash -c "exec 3<>/dev/tcp/$gw/22" 2>/dev/null; then echo "host=reachable($gw)"; else echo "host=blocked($gw)"; fi
if timeout 4 bash -c "exec 3<>/dev/tcp/oauth2-proxy/4180" 2>/dev/null; then echo oauth2=reachable; else echo oauth2=blocked; fi
env | grep -c "^${CHAMBERBOX_MODEL_KEY_ENV}="

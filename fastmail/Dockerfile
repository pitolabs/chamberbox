# chamberbox Fastmail gate: gate.py (standard library only) in front of https://api.fastmail.com/mcp. Holds the
# developer's Fastmail API token; the box reaches only this gate. Built on the VM.
FROM python:3.14-alpine@sha256:9d944bbbe74e157fd2489f44c5217fdf29c5edde90a11f1a99626570ae0ce193
COPY gate.py /usr/local/lib/chamberbox/gate.py
RUN chmod 0644 /usr/local/lib/chamberbox/gate.py
USER 65534:65534
EXPOSE 8080
ENTRYPOINT ["python3", "-u", "/usr/local/lib/chamberbox/gate.py"]

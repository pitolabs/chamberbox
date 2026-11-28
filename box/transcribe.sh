#!/bin/bash
# chamberbox-transcribe FILE...: print the transcript of each audio file (WhatsApp voice notes, recordings; any format
# ffmpeg reads, up to 25 MB / 30 min), using this box's shared speech-to-text. English, Brazilian Portuguese and
# 23 more languages are detected per file. With several files, each transcript follows a "== FILE" line.
set -euo pipefail

if [ $# -eq 0 ] || [ "$1" = -h ] || [ "$1" = --help ]; then
	sed -n '2,4s/^# \{0,1\}//p' "$0" >&2
	exit 2
fi
: "${CHAMBERBOX_STT_URL:?chamberbox-transcribe: CHAMBERBOX_STT_URL is not set in this box}"
: "${CHAMBERBOX_STT_TOKEN:?chamberbox-transcribe: CHAMBERBOX_STT_TOKEN is not set in this box}"

rc=0
for f in "$@"; do
	[ $# -gt 1 ] && printf '== %s\n' "$f"
	if [ ! -f "$f" ]; then
		echo "chamberbox-transcribe: $f: no such file" >&2
		rc=1
		continue
	fi
	# Token through a header file on stdin, never in argv (visible in ps to every process in the box).
	out=$(printf 'Authorization: Bearer %s\n' "$CHAMBERBOX_STT_TOKEN" | curl -sS --max-time 600 -H @- \
		-F "file=@$f" -F response_format=text -w '\n%{http_code}' "$CHAMBERBOX_STT_URL/audio/transcriptions") || {
		rc=1
		continue
	}
	code=${out##*$'\n'}
	body=${out%$'\n'*}
	if [ "$code" = 200 ]; then
		printf '%s\n' "${body%$'\n'}"
	else
		echo "chamberbox-transcribe: $f: HTTP $code $(jq -r '.error.message // empty' <<<"$body" 2>/dev/null)" >&2
		rc=1
	fi
done
exit $rc

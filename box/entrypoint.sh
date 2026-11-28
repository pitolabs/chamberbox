#!/bin/bash
# Box entrypoint: seed per-developer state on first start, then run OpenChamber.
# Seeds only when a file is absent, so the developer's own edits survive restarts and upgrades.
set -euo pipefail

mkdir -p "$HOME/.config/opencode" /workspace
if [ ! -s "$HOME/.config/opencode/opencode.json" ]; then
	cp /etc/chamberbox/opencode.json "$HOME/.config/opencode/opencode.json"
	echo "chamberbox: seeded OpenCode config (model providers)" >&2
fi
cfg="$HOME/.config/opencode/opencode.json"
# Models the template no longer seeds (retired-models.json: old "provider/id" -> its replacement, both in the seeded
# config). Configs seeded earlier lose the old entry and get the replacement from the template; a default model or
# small_model on the old id moves to the new one. Models the developer added themselves are left alone.
retired_args=(--slurpfile r /etc/chamberbox/retired-models.json --slurpfile t /etc/chamberbox/opencode.json)
# shellcheck disable=SC2016 # $r, $t, $e, $op, … are jq variables, not shell ones
retired_filter='reduce ($r[0] | to_entries[]) as $e (.;
	($e.key | split("/")) as [$op, $oid] | ($e.value | split("/")) as [$np, $nid]
	| if .providers[$op].models[$oid] != null then
		del(.providers[$op].models[$oid])
		| if $t[0].providers[$np].models[$nid] != null then .providers[$np].models[$nid] //= $t[0].providers[$np].models[$nid] else . end
	else . end
	| if .model == $e.key then .model = $e.value else . end
	| if .small_model == $e.key then .small_model = $e.value else . end)'
if jq -e "${retired_args[@]}" "($retired_filter) != ." "$cfg" >/dev/null 2>&1; then
	if jq "${retired_args[@]}" "$retired_filter" "$cfg" > "$cfg.tmp"; then
		mv "$cfg.tmp" "$cfg"
		echo "chamberbox: replaced retired models in OpenCode config" >&2
	else
		rm -f "$cfg.tmp"
		echo "chamberbox: WARNING could not replace retired models in OpenCode config" >&2
	fi
fi
# Remote MCP servers (CHAMBERBOX_MCP_SERVERS: space-separated names, e.g. fastmail and the developer's own): no
# pairing, so they are configured here. For each name whose <NAME>_MCP_URL and <NAME>_MCP_TOKEN are set, the server is
# added when absent, URL and token by {env:} reference only. A server of this shape that is no longer listed (the
# developer opted out) is removed again; one the developer edited, and the whatsapp servers, are kept.
mcp_have=""
for name in ${CHAMBERBOX_MCP_SERVERS:-}; do
	url_var="${name^^}_MCP_URL"
	token_var="${name^^}_MCP_TOKEN"
	if [ -n "$(printenv "$url_var" || true)" ] && [ -n "$(printenv "$token_var" || true)" ]; then
		mcp_have="$mcp_have $name"
	fi
done
# shellcheck disable=SC2016 # $k, $n, $list, $have are jq variables (--arg), not shell ones
mcp_filter='def entry($k): ($k | ascii_upcase) as $n | {
		"type": "remote",
		"url": "{env:\($n)_MCP_URL}",
		"headers": {"Authorization": "Bearer {env:\($n)_MCP_TOKEN}"},
		"oauth": false
	};
	[$list | scan("[^ ]+")] as $listed
	| reduce [$have | scan("[^ ]+")][] as $k (.;
		if (.mcp.servers[$k] // null) == null then .mcp.servers[$k] = entry($k) else . end)
	| if (.mcp.servers | type) == "object" then
		.mcp.servers |= with_entries(select(
			(.value == entry(.key) and (.key | IN($listed[]) | not) and (.key | startswith("whatsapp") | not)) | not))
	else . end'
mcp_args=(--arg list "${CHAMBERBOX_MCP_SERVERS:-}" --arg have "$mcp_have")
if jq -e "${mcp_args[@]}" "($mcp_filter) != ." "$cfg" >/dev/null 2>&1; then
	if jq "${mcp_args[@]}" "$mcp_filter" "$cfg" > "$cfg.tmp"; then
		mv "$cfg.tmp" "$cfg"
		echo "chamberbox: updated the MCP servers in OpenCode config" >&2
	else
		rm -f "$cfg.tmp"
		echo "chamberbox: WARNING could not update the MCP servers in OpenCode config" >&2
	fi
fi
if [ ! -f "$HOME/.bashrc" ]; then
	printf '%s\n' 'export PS1="\u@\h:\w\$ "' 'cd /workspace 2>/dev/null || true' > "$HOME/.bashrc"
fi
if [ -z "${CHAMBERBOX_MODEL_KEY_ENV:-}" ]; then
	echo "chamberbox: WARNING CHAMBERBOX_MODEL_KEY_ENV is not set; cannot tell which variable holds the model key" >&2
elif [ -z "$(printenv "$CHAMBERBOX_MODEL_KEY_ENV" || true)" ]; then
	echo "chamberbox: WARNING $CHAMBERBOX_MODEL_KEY_ENV is not set; models will fail" >&2
fi

# Dictation through the shared speech-to-text (stt): set once, the key kept current; a developer's own choice stays.
python3 /usr/local/lib/chamberbox/seed-voice.py || echo "chamberbox: WARNING could not set up OpenChamber dictation" >&2

# OpenChamber project actions (GitHub login). A project opened later gets them on the next pass, so re-run
# for a while in the background; each pass changes nothing once every project has them.
python3 /usr/local/lib/chamberbox/seed-actions.py || echo "chamberbox: WARNING could not seed project actions" >&2
(for _ in $(seq 1 40); do sleep 30; python3 /usr/local/lib/chamberbox/seed-actions.py >/dev/null 2>&1 || true; done) &

# Agent instructions and shared skills: the host's agent-sync service keeps them in /etc/chamberbox/agent (read-only
# here); this only links OpenCode's paths to them. The box does not wait for agent-sync (GitHub down must not keep
# boxes from starting): until its first bundle is there (exit 3) it retries every 30 s, then every 30 minutes.
link_agent() { node /usr/local/lib/chamberbox/link-agent.mjs; }
link_agent || echo "chamberbox: agent instructions not linked yet (agent-sync pending?); retrying every 30 s" >&2
(while :; do if link_agent >/dev/null 2>&1; then sleep 1800; else sleep 30; fi; done) &

exec "$@"

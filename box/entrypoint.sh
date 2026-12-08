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
# Remote MCP servers (CHAMBERBOX_MCP_SERVERS: space-separated names, the WhatsApp numbers first, then fastmail and the
# developer's own): configured here. For each name whose <NAME>_MCP_URL and <NAME>_MCP_TOKEN are set (the name
# upper-cased, `-` as `_`: whatsapp-bot reads WHATSAPP_BOT_MCP_URL), the server is added when absent, URL and token by
# {env:} reference only. A server of this shape that is no longer listed (the developer opted out, a number was
# removed) is removed again; one the developer edited is kept.
mcp_have=""
for name in ${CHAMBERBOX_MCP_SERVERS:-}; do
	prefix=${name^^}
	prefix=${prefix//-/_}
	if [ -n "$(printenv "${prefix}_MCP_URL" || true)" ] && [ -n "$(printenv "${prefix}_MCP_TOKEN" || true)" ]; then
		mcp_have="$mcp_have $name"
	fi
done
# shellcheck disable=SC2016 # $k, $n, $list, $have are jq variables (--arg), not shell ones
mcp_filter='def entry($k): ($k | ascii_upcase | gsub("-"; "_")) as $n | {
		"type": "remote",
		"url": "{env:\($n)_MCP_URL}",
		"headers": {"Authorization": "Bearer {env:\($n)_MCP_TOKEN}"},
		"oauth": false
	};
	[$list | scan("[^ ]+")] as $listed
	| reduce [$have | scan("[^ ]+")][] as $k (.;
		if (.mcp.servers[$k] // null) == null then .mcp.servers[$k] = entry($k) else . end)
	| if (.mcp.servers | type) == "object" then
		.mcp.servers |= with_entries(select((.value == entry(.key) and (.key | IN($listed[]) | not)) | not))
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
# WhatsApp sends ask first: one OpenCode 2 permission rule covers every number's whatsapp_send. The V1 key earlier
# images wrote (permission.<server>_whatsapp_send) moves to a rule with the developer's own choice; the "ask" rule is
# added only when the box has a number and no WhatsApp send rule exists, so a developer's own rule stays.
# shellcheck disable=SC2016 # $old, $have are jq variables, not shell ones
wa_filter='def wa_send: test("^whatsapp.*_whatsapp_send$");
	((.permission // {}) | if type == "object" then to_entries else [] end
		| map(select((.key | wa_send) and (.value == "allow" or .value == "ask" or .value == "deny")))) as $old
	| if ($old | length) > 0 then
		.permissions = ((.permissions // []) + ($old | map({action: .key, resource: "*", effect: .value})))
		| .permission |= with_entries(select(.key | wa_send | not))
		| if .permission == {} then del(.permission) else . end
	else . end
	| if ([$have | scan("[^ ]+")] | any(startswith("whatsapp")))
		and (((.permissions // []) | map(select((.action? // "") | wa_send)) | length) == 0)
	then .permissions = ((.permissions // []) + [{action: "whatsapp*_whatsapp_send", resource: "*", effect: "ask"}])
	else . end'
wa_args=(--arg have "$mcp_have")
if jq -e "${wa_args[@]}" "($wa_filter) != ." "$cfg" >/dev/null 2>&1; then
	if jq "${wa_args[@]}" "$wa_filter" "$cfg" > "$cfg.tmp"; then
		mv "$cfg.tmp" "$cfg"
		echo "chamberbox: WhatsApp sends ask first (permissions in OpenCode config)" >&2
	else
		rm -f "$cfg.tmp"
		echo "chamberbox: WARNING could not set the WhatsApp send permission in OpenCode config" >&2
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

# Project actions earlier images seeded (ids chamberbox-*) are gone: GitHub is connected in OpenChamber, WhatsApp
# is its extension. OpenChamber is not running yet, so nothing else writes these files.
for f in "$HOME"/.config/openchamber/projects/*.json; do
	[ -f "$f" ] || continue
	jq -e '(.projectActions | type) == "array" and any(.projectActions[]; (.id? // "" | tostring) | startswith("chamberbox-"))' "$f" >/dev/null 2>&1 || continue
	if jq '.projectActions |= map(select(((.id? // "" | tostring) | startswith("chamberbox-")) | not))' "$f" > "$f.tmp"; then
		mv "$f.tmp" "$f"
		echo "chamberbox: removed retired project actions from $f" >&2
	else
		rm -f "$f.tmp"
	fi
done

# Agent instructions and shared skills: the host's agent-sync service keeps them in /etc/chamberbox/agent (read-only
# here); this only links OpenCode's paths to them. The box does not wait for agent-sync (GitHub down must not keep
# boxes from starting): until its first bundle is there (exit 3) it retries every 30 s, then every 30 minutes.
link_agent() { node /usr/local/lib/chamberbox/link-agent.mjs; }
link_agent || echo "chamberbox: agent instructions not linked yet (agent-sync pending?); retrying every 30 s" >&2
(while :; do if link_agent >/dev/null 2>&1; then sleep 1800; else sleep 30; fi; done) &

# The WhatsApp extension (box/extensions/whatsapp): the numbers and their gate tokens for its service, then, once
# OpenChamber answers, the extension installed and approved, or removed when the box has no number.
node /usr/local/lib/chamberbox/whatsapp-extension.mjs numbers \
	|| echo "chamberbox: WARNING could not write the WhatsApp numbers file" >&2
(node /usr/local/lib/chamberbox/whatsapp-extension.mjs install \
	|| echo "chamberbox: WARNING could not set up the WhatsApp extension" >&2) &

exec "$@"

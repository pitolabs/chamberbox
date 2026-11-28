#!/bin/bash
# OpenChamber action "GitHub login": gh device flow. The token stays in this developer's home volume
# (~/.config/gh), never on the VM or with the operator.
set -euo pipefail

host=github.com

if gh auth status --hostname "$host" >/dev/null 2>&1; then
	echo "Already signed in to GitHub:"
	gh auth status --hostname "$host"
	echo
	echo "To switch accounts: gh auth logout --hostname $host, then run this action again."
else
	echo "Signing in to GitHub. When the code appears, open https://github.com/login/device"
	echo "(the action's link opens it), paste the code and approve."
	echo
	# No browser or clipboard inside the box, and an interactive gh would stop at its own prompts in the action
	# terminal: with prompts off it prints the code and the URL, then waits for the approval.
	GH_PROMPT_DISABLED=1 BROWSER=true gh auth login --hostname "$host" --git-protocol https --web --clipboard=false \
		--scopes 'repo,read:org,workflow'
fi

gh auth setup-git --hostname "$host"

if [ -z "$(git config --global user.name 2>/dev/null)" ] || [ -z "$(git config --global user.email 2>/dev/null)" ]; then
	user=$(gh api user --jq '[.login, (.name // ""), (.id|tostring), (.email // "")] | @tsv')
	IFS=$'\t' read -r login name id email <<<"$user"
	[ -n "$email" ] || email="${id}+${login}@users.noreply.github.com"
	[ -n "$(git config --global user.name 2>/dev/null)" ] || git config --global user.name "${name:-$login}"
	[ -n "$(git config --global user.email 2>/dev/null)" ] || git config --global user.email "$email"
fi

echo
echo "Done. git identity: $(git config --global user.name) <$(git config --global user.email)>"
gh auth status --hostname "$host"

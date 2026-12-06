#!/usr/bin/env bash
# Fails when the tree references Claude-subscription OAuth. Workflare reaches Anthropic only
# through AI Gateway with an API key (plan doc: AI routing). Scans tracked and untracked,
# non-ignored files; this script is the one place the patterns may appear.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
pattern='sk-ant-oat|claude\.ai/oauth|anthropic\.com/oauth|CLAUDE_CODE_OAUTH_TOKEN'
if git grep --untracked -nIiE "$pattern" -- . ':!scripts/no-subscription-oauth.sh'; then
  echo "no-subscription-oauth: Claude-subscription OAuth reference found (lines above)." >&2
  exit 1
fi
echo "no-subscription-oauth: clean"

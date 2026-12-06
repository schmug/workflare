#!/usr/bin/env bash
# Spike 4: deploy the throwaway worker, set its key, and start the 2-hour driver in the background.
# Logs land in runs/. Teardown of sandboxes happens automatically at the end; ./teardown.sh removes the worker.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p runs
echo "== installing"; npm install --no-audit --no-fund --silent
echo "== wrangler account"; npx wrangler whoami | tail -5
echo "== deploying wf-spike-longrun (lite sandbox, docker.io/cloudflare/sandbox:0.12.10)"
npx wrangler deploy 2>&1 | tee runs-deploy.log
BASE=$(grep -oE 'https://wf-spike-longrun\.[a-z0-9-]+\.workers\.dev' runs-deploy.log | head -1)
[ -n "$BASE" ] || { echo "could not find workers.dev URL in deploy output"; exit 1; }
echo "$BASE" > .base-url
[ -f .spike-key ] || openssl rand -hex 24 > .spike-key
printf '%s' "$(cat .spike-key)" | npx wrangler secret put SPIKE_KEY
echo "== waiting 20s for secret to propagate"; sleep 20
BASE="$BASE" K="$(cat .spike-key)" DURATION_MIN="${DURATION_MIN:-120}" nohup node driver.mjs > runs/driver-console.log 2>&1 &
echo "== driver started (pid $!). It runs ${DURATION_MIN:-120} min, then destroys the sandboxes."
echo "== keep the Mac awake (caffeinate is running); Claude reads runs/ directly."
caffeinate -i -t $(( (${DURATION_MIN:-120} + 10) * 60 )) &

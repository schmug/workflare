#!/usr/bin/env bash
# Spike 5: everything runs locally (vitest-pool-workers and Node); nothing is deployed, so there is no teardown.
set -euo pipefail
cd "$(dirname "$0")"
echo "== installing"; npm install --no-audit --no-fund --legacy-peer-deps --silent
echo "== criteria 1-5 under vitest-pool-workers (about 70 s: one test idles for 60 s)"; npx vitest run --reporter=verbose
echo "== criterion 5 in a ProseMirror editor (jsdom)"; node pm-suggest.mjs

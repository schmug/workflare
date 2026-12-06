#!/usr/bin/env bash
# Removes everything spike 4d created. Safe to run twice. The container delete asks for confirmation.
set -u
cd "$(dirname "$0")"
npx wrangler delete --name wf-spike-4d --force || true
for id in $(npx wrangler containers list --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{for(const c of JSON.parse(s)) if((c.name||"").startsWith("wf-spike-4d")) console.log(c.id)}catch{}})'); do
  npx wrangler containers delete "$id" || true
done
npx wrangler containers list

// SPDX-License-Identifier: Apache-2.0
//
// Wrangler config lints, ported from loomwiki's scripts/lint-wrangler.ts, lint-wrangler-devdep.ts and
// lint-deploy-scripts.ts (Apache-2.0) for workflare's layout (issue #53). They catch the foot-guns loomwiki hit on its
// first deploy, before wf-app's first `wrangler deploy`:
// - apps/*/wrangler.jsonc: `<TBD>` placeholders; a JSONC parse error; an R2 binding with an empty bucket_name, at the
//   top level or under `previews` (adapted from loomwiki's D1/KV id check: workflare has no D1 or KV bindings, so that
//   check was dropped); a comment-disabled binding block with no "uncomment" / "re-enable" / "to enable" note within
//   5 lines.
// - apps/*/package.json: a `deploy` script without `wrangler` in devDependencies or dependencies.
// - the root and apps/*/package.json: `pnpm --filter <pkg> <verb>` where verb isn't run or exec, and bare
//   `pnpm deploy`, both of which run pnpm's builtin deploy instead of the package script.
// Usage: node scripts/lint-wrangler.mjs
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "./previews-bindings.mjs";

const BINDING_KEYS = ["ai", "ai_search", "artifacts", "d1_databases", "kv_namespaces", "r2_buckets", "durable_objects",
  "services", "vectorize", "queues", "hyperdrive"];
const REENABLE = ["uncomment", "re-enable", "to enable"];

export function wranglerProblems(raw) {
  const out = [];
  const tbd = raw.match(/<TBD>/g);
  if (tbd) out.push(`<TBD> placeholder still present (${tbd.length}x)`);
  let cfg;
  try {
    cfg = parseJsonc(raw);
  } catch (e) {
    return [...out, `JSONC parse error: ${e instanceof Error ? e.message : String(e)}`];
  }
  for (const [where, list] of [["r2_buckets", cfg.r2_buckets], ["previews.r2_buckets", cfg.previews?.r2_buckets]]) {
    for (const b of list ?? []) {
      if (typeof b.bucket_name !== "string" || b.bucket_name.trim() === "") out.push(`${where}[${b.binding}] has an empty bucket_name`);
    }
  }
  const lines = raw.split(/\r?\n/);
  lines.forEach((line, i) => {
    const key = /^\s*\/\/\s*"([a-z_]+)"\s*:/.exec(line)?.[1];
    if (!key || !BINDING_KEYS.includes(key)) return;
    const near = lines.slice(Math.max(0, i - 5), i + 6).join("\n").toLowerCase();
    if (!REENABLE.some((p) => near.includes(p))) out.push(`comment-disabled "${key}" block @ line ${i + 1} lacks re-enable instructions`);
  });
  return out;
}

export function devdepProblems(pkg) {
  const name = typeof pkg.name === "string" ? pkg.name : "(unnamed)";
  if (typeof pkg.scripts?.deploy !== "string") return [];
  return typeof pkg.devDependencies?.wrangler === "string" || typeof pkg.dependencies?.wrangler === "string"
    ? [] : [`${name}: has a "deploy" script but no "wrangler" in devDependencies`];
}

export function deployScriptProblems(pkg) {
  const name = typeof pkg.name === "string" ? pkg.name : "(unnamed)";
  const out = [];
  for (const [script, value] of Object.entries(pkg.scripts ?? {})) {
    const t = String(value).split(/\s+/).filter(Boolean);
    t.forEach((tok, i) => {
      if (tok !== "pnpm" && tok !== "pnpx") return;
      if (t[i + 1] === "--filter" || t[i + 1] === "-F") {
        const verb = t[i + 3];
        if (verb !== undefined && verb !== "run" && verb !== "exec") {
          out.push(`${name}: script "${script}": pnpm --filter <pkg> "${verb}" needs "run" or "exec" before the script name`);
        }
      } else if (t[i + 1] === "deploy") {
        out.push(`${name}: script "${script}": bare "pnpm deploy" runs pnpm's builtin deploy, not a package script`);
      }
    });
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = new URL("..", import.meta.url).pathname;
  const apps = readdirSync(`${root}apps`, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => `${root}apps/${d.name}`);
  const found = [];
  let configs = 0;
  for (const dir of apps) {
    for (const f of ["wrangler.jsonc", "wrangler.json"]) {
      if (!existsSync(`${dir}/${f}`)) continue;
      configs++;
      for (const p of wranglerProblems(readFileSync(`${dir}/${f}`, "utf8"))) found.push(`${dir}/${f}: ${p}`);
    }
    if (existsSync(`${dir}/package.json`)) {
      const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
      for (const p of [...devdepProblems(pkg), ...deployScriptProblems(pkg)]) found.push(`${dir}/package.json: ${p}`);
    }
  }
  for (const p of deployScriptProblems(JSON.parse(readFileSync(`${root}package.json`, "utf8")))) found.push(`${root}package.json: ${p}`);
  if (found.length > 0) {
    for (const f of found) console.error(`lint-wrangler: ${f}`);
    process.exit(1);
  }
  console.log(`lint-wrangler: clean (${configs} wrangler config(s), ${apps.length} app package(s), root package.json)`);
}

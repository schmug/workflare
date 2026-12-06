// Fails CI when apps/workflare/wrangler.jsonc's `previews` block misses something a Preview needs (issue #52).
// Previews inherit nothing from the top level, so every binding the code reads from env is redeclared there:
// - each Durable Object binding, same name and class (classes and migrations stay top-level; each Preview gets its
//   own DO namespace, so it can't touch production rooms);
// - the ai binding, and each R2 binding, pointed at a bucket other than production's;
// - every top-level var, with WF_FIXTURES "1" (fixtures are for dev and previews only).
// And the top level, which is production, keeps WF_FIXTURES and ACCESS_SERVICE_TOKENS empty: no fixture route and no
// service-token sign-in there. Previews list at least one service-token Client ID, for the end-to-end suite.
// durable_objects.code_update_strategy is deliberately not one of these (issue #79): wrangler's PreviewsConfig
// schema only allows "bindings" under previews.durable_objects, so it can't be mirrored there.
// Service bindings are refused outright: from a Preview they call production.
// Usage: node scripts/previews-bindings.mjs [path/to/wrangler.jsonc]
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** JSONC to JSON: drops // and /* *\/ comments outside strings, and trailing commas. */
export function parseJsonc(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** Everything wrong with `config`'s previews block, in a fixed order; empty when it is complete. */
export function problems(config) {
  const out = [];
  if ((config.services ?? []).length > 0) out.push("services: a service binding reaches production from a preview");
  const p = config.previews;
  if (p === undefined) return [...out, "no previews block"];
  const pDos = p.durable_objects?.bindings ?? [];
  for (const b of config.durable_objects?.bindings ?? []) {
    if (!pDos.some((x) => x.name === b.name && x.class_name === b.class_name && x.script_name === undefined)) {
      out.push(`previews.durable_objects: ${b.name} -> ${b.class_name} missing`);
    }
  }
  const pR2 = p.r2_buckets ?? [];
  for (const b of config.r2_buckets ?? []) {
    const x = pR2.find((y) => y.binding === b.binding);
    if (!x) out.push(`previews.r2_buckets: ${b.binding} missing`);
    else if (x.bucket_name === b.bucket_name) out.push(`previews.r2_buckets: ${b.binding} uses the production bucket ${b.bucket_name}`);
  }
  if (config.ai && p.ai?.binding !== config.ai.binding) out.push(`previews.ai: binding ${config.ai.binding} missing`);
  for (const k of Object.keys(config.vars ?? {})) if (!(k in (p.vars ?? {}))) out.push(`previews.vars: ${k} missing`);
  if (p.vars?.WF_FIXTURES !== "1") out.push('previews.vars: WF_FIXTURES must be "1"');
  const tokens = (p.vars?.ACCESS_SERVICE_TOKENS ?? "").split(",").map((t) => t.trim());
  if (tokens.some((t) => !/^[0-9a-f]{32}\.access$/.test(t))) {
    out.push("previews.vars: ACCESS_SERVICE_TOKENS must list Access Client IDs (<32 hex>.access), comma-separated");
  }
  for (const k of ["WF_FIXTURES", "ACCESS_SERVICE_TOKENS"]) {
    const v = config.vars?.[k];
    if (v !== undefined && v !== "") out.push(`vars: ${k} must be empty in production`);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = process.argv[2] ?? new URL("../apps/workflare/wrangler.jsonc", import.meta.url).pathname;
  const found = problems(parseJsonc(readFileSync(path, "utf8")));
  if (found.length > 0) {
    for (const f of found) console.error(`previews-bindings: ${path}: ${f}`);
    process.exit(1);
  }
  console.log("previews-bindings: clean");
}

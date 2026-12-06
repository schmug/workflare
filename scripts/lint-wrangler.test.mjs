// node --test: each wrangler lint fails on a seeded bad input and passes on a clean one (issue #53).
import { test } from "node:test";
import assert from "node:assert/strict";
import { deployScriptProblems, devdepProblems, wranglerProblems } from "./lint-wrangler.mjs";

const clean = `{
  // a comment with a "quote" and // slashes
  "name": "wf-app",
  "r2_buckets": [{ "binding": "ANCHORS", "bucket_name": "wf-anchors" }],
  "previews": { "r2_buckets": [{ "binding": "ANCHORS", "bucket_name": "wf-anchors-preview" }] }
}`;

test("wrangler.jsonc: a clean config passes", () => {
  assert.deepEqual(wranglerProblems(clean), []);
});

test("wrangler.jsonc: <TBD>, an unparseable file, an empty bucket name and an unexplained disabled binding fail", () => {
  assert.deepEqual(wranglerProblems(clean.replace("wf-anchors-preview", "<TBD>")), ["<TBD> placeholder still present (1x)"]);
  assert.match(wranglerProblems("{ nope")[0], /^JSONC parse error/);
  assert.deepEqual(wranglerProblems(clean.replace('"wf-anchors"', '""')), ["r2_buckets[ANCHORS] has an empty bucket_name"]);
  assert.deepEqual(wranglerProblems(clean.replace('"previews": {', '"previews": {\n  // "ai": { "binding": "AI" },\n')),
    ['comment-disabled "ai" block @ line 6 lacks re-enable instructions']);
  assert.deepEqual(wranglerProblems(clean.replace('"previews": {', '"previews": {\n  // Uncomment to re-enable Workers AI here.\n  // "ai": { "binding": "AI" },\n')), []);
});

test("package.json: a deploy script needs wrangler as a dependency", () => {
  assert.deepEqual(devdepProblems({ name: "a", scripts: { deploy: "wrangler deploy" }, devDependencies: { wrangler: "4" } }), []);
  assert.deepEqual(devdepProblems({ name: "a", scripts: { build: "vite build" } }), []);
  assert.deepEqual(devdepProblems({ name: "a", scripts: { deploy: "wrangler deploy" } }), ['a: has a "deploy" script but no "wrangler" in devDependencies']);
});

test("package.json: pnpm --filter needs run or exec, and bare pnpm deploy is refused", () => {
  assert.deepEqual(deployScriptProblems({ name: "root", scripts: { ci: "pnpm -r --if-present run test", d: "pnpm --filter @workflare/app run deploy" } }), []);
  assert.deepEqual(deployScriptProblems({ name: "root", scripts: { d: "pnpm --filter @workflare/app deploy" } }),
    ['root: script "d": pnpm --filter <pkg> "deploy" needs "run" or "exec" before the script name']);
  assert.deepEqual(deployScriptProblems({ name: "root", scripts: { d: "pnpm deploy" } }),
    ['root: script "d": bare "pnpm deploy" runs pnpm\'s builtin deploy, not a package script']);
});

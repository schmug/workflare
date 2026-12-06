// node --test: previews-bindings.mjs fails on each gap it guards against (issue #52).
import { test } from "node:test";
import assert from "node:assert/strict";
import { problems } from "./previews-bindings.mjs";

const top = {
  vars: { ACCESS_AUD: "a", WF_FIXTURES: "" },
  ai: { binding: "AI" },
  r2_buckets: [{ binding: "ANCHORS", bucket_name: "wf-anchors" }],
  durable_objects: { bindings: [{ name: "ROOM", class_name: "RoomDO" }, { name: "AGENT", class_name: "AgentDO" }] },
};
const CLIENT = "0123456789abcdef0123456789abcdef.access";
const previews = {
  vars: { ACCESS_AUD: "a", WF_FIXTURES: "1", ACCESS_SERVICE_TOKENS: CLIENT },
  ai: { binding: "AI" },
  r2_buckets: [{ binding: "ANCHORS", bucket_name: "wf-anchors-preview" }],
  durable_objects: { bindings: [{ name: "ROOM", class_name: "RoomDO" }, { name: "AGENT", class_name: "AgentDO" }] },
};

test("a previews block that redeclares everything passes", () => {
  assert.deepEqual(problems({ ...top, previews }), []);
});

test("a missing previews block fails", () => {
  assert.deepEqual(problems(top), ["no previews block"]);
});

test("each missing or changed binding, a shared bucket, a missing var and fixtures off fail", () => {
  const bad = {
    ...previews,
    vars: { ACCESS_AUD: "a" },
    ai: undefined,
    r2_buckets: [{ binding: "ANCHORS", bucket_name: "wf-anchors" }],
    durable_objects: { bindings: [{ name: "ROOM", class_name: "OtherDO" }] },
  };
  assert.deepEqual(problems({ ...top, previews: bad }), [
    "previews.durable_objects: ROOM -> RoomDO missing",
    "previews.durable_objects: AGENT -> AgentDO missing",
    "previews.r2_buckets: ANCHORS uses the production bucket wf-anchors",
    "previews.ai: binding AI missing",
    "previews.vars: WF_FIXTURES missing",
    'previews.vars: WF_FIXTURES must be "1"',
    "previews.vars: ACCESS_SERVICE_TOKENS must list Access Client IDs (<32 hex>.access), comma-separated",
  ]);
});

test("a top-level service binding fails, since previews would reach production through it", () => {
  assert.deepEqual(problems({ ...top, services: [{ binding: "X", service: "y" }], previews }), ["services: a service binding reaches production from a preview"]);
});

test("a top-level code_update_strategy isn't required under previews (wrangler's schema doesn't allow it there)", () => {
  const withCUS = { ...top, durable_objects: { ...top.durable_objects, code_update_strategy: { mode: "deferred", max_delay: 60 } } };
  assert.deepEqual(problems({ ...withCUS, previews }), []);
});

test("fixtures or service-token sign-in turned on in production fails", () => {
  const prod = { ...top, vars: { ...top.vars, WF_FIXTURES: "1", ACCESS_SERVICE_TOKENS: "abc.access" } };
  assert.deepEqual(problems({ ...prod, previews }), [
    "vars: WF_FIXTURES must be empty in production",
    "vars: ACCESS_SERVICE_TOKENS must be empty in production",
  ]);
});

test("an empty or malformed previews service-token list fails", () => {
  for (const bad of ["", "abc.access", `${CLIENT},`, CLIENT.toUpperCase()]) {
    assert.deepEqual(problems({ ...top, previews: { ...previews, vars: { ...previews.vars, ACCESS_SERVICE_TOKENS: bad } } }),
      ["previews.vars: ACCESS_SERVICE_TOKENS must list Access Client IDs (<32 hex>.access), comma-separated"], bad);
  }
  assert.deepEqual(problems({ ...top, previews: { ...previews, vars: { ...previews.vars, ACCESS_SERVICE_TOKENS: `${CLIENT}, ${CLIENT}` } } }), []);
});

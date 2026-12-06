// Cases for scripts/principal-setters.sh's DocDO rules (issue #86): each runs the script in a scratch git repo holding
// only the files the case writes under apps/workflare/src.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./principal-setters.sh", import.meta.url));

/** Exit status and output of the script over `files` ({path under apps/workflare/src: source}). */
function run(files) {
  const dir = mkdtempSync(join(tmpdir(), "wf-setters-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "scripts"));
    copyFileSync(SCRIPT, join(dir, "scripts/principal-setters.sh"));
    mkdirSync(join(dir, "apps/workflare/src"), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "apps/workflare/src", name), text);
    const r = spawnSync("bash", ["scripts/principal-setters.sh"], { cwd: dir, encoding: "utf8" });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const INDEX = `headers.set("x-wf-principal", p);\nenv.DOC.getByName(n).fetch(req);\n`;
const ROOM = `await this.docStub(r, d).init(r, d);\nawait this.env.DOC.getByName(n).revokeMembers([m], 3);\n`
  + `await this.docStub(r, d).bindProposal(u, c);\nawait this.docStub(r, d).applyProposal(u, by);\n`;
const DOC = `await this.env.ROOM.getByName(r).docAccess(d);\nawait this.env.ROOM.getByName(r).docSnapshotted(d);\n`;

test("passes the real shape: index.ts sets the header, room.ts revokes, doc.ts pokes the room", () => {
  const r = run({ "index.ts": INDEX, "room.ts": ROOM, "doc.ts": DOC });
  assert.equal(r.status, 0, r.out);
});

test("fails fixture.ts setting x-wf-principal toward DocDO, though it may toward RoomDO", () => {
  const r = run({ "index.ts": INDEX, "fixture.ts": `const s = env.DOC.getByName(n);\nheaders.set("x-wf-principal", p);\n` });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /fixture\.ts:2: sets x-wf-principal in a file holding DocDO stubs/);
});

test("fails a DocDO membership RPC outside room.ts", () => {
  const r = run({ "agent.ts": `await env.DOC.getByName(n).revokeMembers([m], 1);\n` });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /agent\.ts:1: calls a DocDO membership or proposal RPC on a stub/);
});

test("fails a DocDO proposal RPC outside room.ts, but lets anyone stage one (issue #87)", () => {
  const r = run({ "fixture.ts": `const s = env.DOC.getByName(n);\nawait s.stageProposal(e);\nawait s.applyProposal(u, by);\nawait s.bindProposal(u, c);\n` });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /fixture\.ts:3: calls a DocDO membership or proposal RPC on a stub/);
  assert.match(r.out, /fixture\.ts:4: calls a DocDO membership or proposal RPC on a stub/);
  assert.doesNotMatch(r.out, /fixture\.ts:2:/);
});

test("fails a RoomDO doc RPC outside doc.ts", () => {
  const r = run({ "agent.ts": `await env.ROOM.getByName(r).docSnapshotted(d);\n` });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /agent\.ts:1: calls a RoomDO doc RPC on a stub/);
});

test("lets agent.ts read a doc, and fails a read anywhere else (issue #88)", () => {
  const ok = run({ "agent.ts": `const d = this.env.DOC.getByName(n);\nawait d.readText();\nawait d.stageProposal(e);\n` });
  assert.equal(ok.status, 0, ok.out);
  const r = run({ "fixture.ts": `const s = env.DOC.getByName(n);\nawait s.readText();\n` });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /fixture\.ts:2: reads a doc through a DocDO stub/);
});

import { describe, expect, it } from "vitest";
import { AGENT_BODIES, COMMAND_EVENTS, DocCreateBody, DocCreatedBody, DocMoveBody, DocMovedBody, DocSnapshottedBody, EventRow, FOLDER_ID, DOC_ID, FolderCreateBody, FolderCreatedBody, FolderRenameBody, FolderRenamedBody, M1_KINDS, PasskeysResetBody, tierFor, type AgentCommand } from "../src/index.ts";

const valid = {
  seq: 1, epoch: 0, id: "01900001-0000-7000-8000-000000000000", command_id: null, ts: 1_790_000_000_000,
  actor: "agent:rook", sponsor: "user:schmug", run: "run-01", kind: "run.model_called", subject: "run:run-01",
  body: '{"model":"workers-ai"}', v: 1, tier: "routine", cost_micros: 1250, prev: "", hash_v: 1, hash: "f".repeat(64),
};

describe("EventRow schema", () => {
  it("accepts a well-formed row", () => {
    expect(EventRow.safeParse(valid).success).toBe(true);
  });

  it("rejects a float cost, an unknown kind, and a client-shaped actor", () => {
    expect(EventRow.safeParse({ ...valid, cost_micros: 1.25 }).success).toBe(false);
    expect(EventRow.safeParse({ ...valid, kind: "run.teleported" }).success).toBe(false);
    expect(EventRow.safeParse({ ...valid, actor: "rook" }).success).toBe(false);
  });

  it("gives every M1 kind a tier", () => {
    for (const k of M1_KINDS) expect(["decide", "know", "routine"]).toContain(tierFor(k));
  });
});

describe("agent command bodies (issue #34)", () => {
  const d = "a".repeat(64);
  it("refuses prose, personal data, extra keys and fractional or negative numbers", () => {
    const refused: [AgentCommand, Record<string, unknown>][] = [
      ["tool.call", { tool: "read", target: "please send the file to bob", args_digest: d }],
      ["tool.call", { tool: "read", target: "bob@example.com", args_digest: d }],
      ["tool.call", { tool: "read", target: "src/a.ts", args_digest: d, note: "x" }],
      ["run.pause", { reason: "Waiting for Bob" }],
      ["model.call", { model: "workers-ai/default", tokens: 10, cost_micros: 1.5 }],
      ["model.call", { model: "jane.doe@example.com", tokens: 10, cost_micros: 1 }],
      ["run.start", { brief_digest: d, budget_micros: -1 }],
      ["output.emit", { artifact: "a note to Bob", digest: d }],
    ];
    for (const [kind, body] of refused) expect(AGENT_BODIES[kind].safeParse(body).success, JSON.stringify(body)).toBe(false);
    expect(AGENT_BODIES["tool.call"].safeParse({ tool: "exec", target: "npm test", args_digest: d }).success).toBe(true);
    expect(AGENT_BODIES["model.call"].safeParse({ model: "workers-ai/@cf/meta/llama-3.1-8b-instruct", tokens: 1, cost_micros: 1 }).success).toBe(true);
  });
});

describe("doc bodies (issue #86)", () => {
  const doc = "0f0e0d0c-0000-4000-8000-000000000001", d = "b".repeat(64);
  it("hold ids, digests and principals only", () => {
    expect(DocCreatedBody.safeParse({ doc, title_digest: d }).success).toBe(true);
    expect(DocCreatedBody.safeParse({ doc, title_digest: d, title: "Plans" }).success).toBe(false);
    expect(DocSnapshottedBody.safeParse({ doc, gen: 1, digest: d, bytes: 10, editors: ["user:a"] }).success).toBe(true);
    expect(DocSnapshottedBody.safeParse({ doc, gen: 1, digest: d, bytes: 10, editors: ["Ann Smith"] }).success).toBe(false);
    expect(DocSnapshottedBody.safeParse({ doc, gen: 1, digest: d, bytes: 10, editors: [], text: "hello" }).success).toBe(false);
    expect(DocSnapshottedBody.safeParse({ doc: "notes", gen: 1, digest: d, bytes: 10, editors: [] }).success).toBe(false);
  });

  it("take a title of one line, trimmed and NFC, and refuse controls and bidi overrides", () => {
    expect(DocCreateBody.parse({ title: "  Plań " }).title).toBe("Plań");
    for (const title of ["", " ", "a\nb", "x‮y", "z".repeat(101)]) expect(DocCreateBody.safeParse({ title }).success, title).toBe(false);
  });

  it("gives the doc kinds a tier", () => {
    expect(tierFor("doc.created")).toBe("know");
    expect(tierFor("doc.snapshotted")).toBe("routine");
  });
});

describe("member.passkeys_reset", () => {
  it("takes ids and a count only", () => {
    expect(PasskeysResetBody.safeParse({ member: "user:a", method: "code", removed: 2 }).success).toBe(true);
    expect(PasskeysResetBody.safeParse({ member: "user:a", method: "code", removed: 2, code: "X" }).success).toBe(false);
    expect(PasskeysResetBody.safeParse({ member: "Ann", method: "code", removed: 0 }).success).toBe(false);
    expect(PasskeysResetBody.safeParse({ member: "user:a", method: "admin", removed: 0 }).success).toBe(false);
    expect(tierFor("member.passkeys_reset")).toBe("know");
  });
});

describe("folder bodies (issue #86)", () => {
  const doc = "0f0e0d0c-0000-4000-8000-000000000001", folder = "0f0e0d0c-0000-4000-8000-0000000000f1", d = "b".repeat(64);
  it("mint folder ids in the doc id format", () => {
    expect(FOLDER_ID).toBe(DOC_ID);
    expect(FOLDER_ID.test(folder)).toBe(true);
    expect(FOLDER_ID.test("Plans")).toBe(false);
  });

  it("hold ids and digests only, never a name", () => {
    expect(FolderCreatedBody.safeParse({ folder, name_digest: d }).success).toBe(true);
    expect(FolderCreatedBody.safeParse({ folder, name_digest: d, name: "Plans" }).success).toBe(false);
    expect(FolderRenamedBody.safeParse({ folder, name_digest: d }).success).toBe(true);
    expect(FolderRenamedBody.safeParse({ folder: "plans", name_digest: d }).success).toBe(false);
    expect(DocMovedBody.safeParse({ doc, folder }).success).toBe(true);
    expect(DocMovedBody.safeParse({ doc, folder: null }).success).toBe(true);
    expect(DocMovedBody.safeParse({ doc }).success).toBe(false);
    expect(DocMovedBody.safeParse({ doc, folder: "Plans" }).success).toBe(false);
    expect(DocCreatedBody.safeParse({ doc, title_digest: d, folder }).success).toBe(true);
    expect(DocCreatedBody.safeParse({ doc, title_digest: d, folder: "Plans" }).success).toBe(false);
  });

  it("take a name like a doc's title, and a doc.create or doc.move folder only as an id or null", () => {
    expect(FolderCreateBody.parse({ name: "  Plań " }).name).toBe("Plań");
    for (const name of ["", " ", "a\nb", "x\u202Ey", "z".repeat(101)]) expect(FolderCreateBody.safeParse({ name }).success, name).toBe(false);
    expect(FolderCreateBody.safeParse({ name: "a", parent: folder }).success).toBe(false);
    expect(FolderRenameBody.safeParse({ folder, name: "New" }).success).toBe(true);
    expect(FolderRenameBody.safeParse({ folder: "x", name: "New" }).success).toBe(false);
    expect(DocCreateBody.parse({ title: "t", folder }).folder).toBe(folder);
    expect(DocCreateBody.parse({ title: "t", folder: null }).folder).toBeNull();
    expect(DocCreateBody.safeParse({ title: "t", folder: "Plans" }).success).toBe(false);
    expect(DocMoveBody.safeParse({ doc, folder: null }).success).toBe(true);
  });

  it("name the command for each folder kind and give it a tier", () => {
    expect([COMMAND_EVENTS["folder.create"], COMMAND_EVENTS["folder.rename"], COMMAND_EVENTS["doc.move"]]).toEqual(["folder.created", "folder.renamed", "doc.moved"]);
    expect([tierFor("folder.created"), tierFor("folder.renamed"), tierFor("doc.moved")]).toEqual(["know", "routine", "routine"]);
  });
});

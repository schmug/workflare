// Agent proposals in the doc (issue #87): positions match ProseMirror's, the bytes are checked against the digest and
// against what they claim to do, Accept follows the DocDO's stale and held rules, and the plugin draws the change.
import { describe, expect, it } from "vitest";
import { EditorState } from "prosemirror-state";
import type { DecorationSet } from "prosemirror-view";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { buildEdit, FRAGMENT, texts, type ProposalMeta } from "../../src/proposal.ts";
import { docSchema } from "../src/doc-schema.ts";
import { pendingProposals } from "../src/docs.ts";
import { loadProposal, standing, trackedChanges, verify, type Proposal } from "../src/proposals.ts";
import { acceptBlocked } from "../src/components/DocPane.tsx";
import type { Decision } from "@workflare/views";

const s = docSchema;
/** A doc with structure around the target: a heading, nested quotes, code, a rule and a hard break before "draft". */
function richDoc(): Y.Doc {
  const pm = s.node("doc", null, [
    s.node("heading", { level: 1 }, [s.text("Weekly plan")]),
    s.node("blockquote", null, [s.node("blockquote", null, [s.node("paragraph", null, [s.text("one")])]), s.node("paragraph", null, [s.text("two")])]),
    s.node("code_block", null, [s.text("let x = 1")]),
    s.node("blockquote", null, [s.node("paragraph", null, [s.text("quoted")])]),
    s.node("horizontal_rule"),
    s.node("paragraph", null, [s.text("Line"), s.node("hard_break"), s.text("Ship the "), s.text("draft", [s.marks.strong!.create()]), s.text(" on Friday.")]),
  ]);
  const doc = new Y.Doc();
  prosemirrorToYXmlFragment(pm, doc.getXmlFragment(FRAGMENT));
  return doc;
}

const build = (doc: Y.Doc, find: string, replace: string): Proposal => {
  const b = buildEdit(doc, { find, replace });
  if (!b.ok) throw new Error(b.reason);
  return { update: b.update, meta: b.meta, state: "staged" };
};
const hex = async (b: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(b))), (x) => x.toString(16).padStart(2, "0")).join("");
const cursorAt = (t: Y.XmlText, from: number, to = from) => ({ cursor: {
  anchor: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, from)),
  head: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, to)),
} });

describe("proposal positions (issue #87)", () => {
  it("puts the span exactly over the replaced text in the editor's ProseMirror doc", () => {
    const doc = richDoc();
    const p = build(doc, "draft", "final draft");
    const st = standing(doc, p, [], "user:me");
    if (st.state !== "live") throw new Error(st.state);
    const pm = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(FRAGMENT), s);
    expect(pm.textBetween(st.start, st.end)).toBe("draft");
    expect(pm.textBetween(st.start - 9, st.start)).toBe("Ship the ");
  });
});

describe("verify (issue #87)", () => {
  it("accepts bytes that make exactly the proposed paragraph, and refuses bytes that do something else", () => {
    const doc = richDoc();
    const honest = build(doc, "draft", "plan");
    expect(verify(doc, honest)).toBe(true);
    const other = build(doc, "quoted", "said");
    expect(verify(doc, { update: other.update, meta: honest.meta, state: "staged" })).toBe(false);
    // Stale: can't be told, so null.
    texts(doc.getXmlFragment(FRAGMENT)).at(-1)!.insert(0, "x");
    expect(verify(doc, honest)).toBeNull();
  });
});

describe("standing (issue #87)", () => {
  it("is live and unheld, held by a peer whose selection touches the span but not by the viewer, and stale after an edit", () => {
    const doc = new Y.Doc();
    prosemirrorToYXmlFragment(s.node("doc", null, [s.node("paragraph", null, [s.text("Ship the draft on Friday.")])]), doc.getXmlFragment(FRAGMENT));
    const p = build(doc, "draft", "plan");
    const t = texts(doc.getXmlFragment(FRAGMENT))[0]!;
    expect(standing(doc, p, [], "user:me")).toMatchObject({ state: "live", heldBy: [] });
    const peers = [
      { principal: "user:me", state: cursorAt(t, 10) },
      { principal: "user:carol", state: cursorAt(t, 14) },
      { principal: "user:dan", state: cursorAt(t, 20) },
      { principal: null, state: cursorAt(t, 10) },
    ];
    expect(standing(doc, p, peers, "user:me")).toMatchObject({ state: "live", heldBy: ["user:carol"] });
    t.insert(0, "Please ");
    expect(standing(doc, p, peers, "user:me")).toEqual({ state: "stale" });
  });

  it("is stale for good once the DocDO says so, even with the text restored", () => {
    const doc = new Y.Doc();
    prosemirrorToYXmlFragment(s.node("doc", null, [s.node("paragraph", null, [s.text("Ship the draft on Friday.")])]), doc.getXmlFragment(FRAGMENT));
    const p = build(doc, "draft", "plan");
    expect(standing(doc, { ...p, state: "stale" }, [], "user:me")).toEqual({ state: "stale" });
    expect(standing(doc, { ...p, state: "applied" }, [], "user:me")).toEqual({ state: "stale" });
  });

  it("says why Accept is off, naming who holds the span", () => {
    const name = (id: string) => id.slice(5);
    expect(acceptBlocked({ state: "live", start: 1, end: 2, heldBy: [] }, name)).toBeNull();
    expect(acceptBlocked({ state: "live", start: 1, end: 2, heldBy: ["user:carol"] }, name)).toBe("carol is editing this part. Accept unlocks when they move.");
    expect(acceptBlocked({ state: "live", start: 1, end: 2, heldBy: ["user:carol", "user:dan"] }, name)).toMatch(/^carol and dan are editing/);
    expect(acceptBlocked({ state: "stale" }, name)).toMatch(/changed after the suggestion was made, so it.s being rejected/);
    expect(acceptBlocked({ state: "unverified" }, name)).toMatch(/doesn't match/);
  });
});

describe("loadProposal (issue #87)", () => {
  it("returns the bytes and meta only when the bytes hash to the digest the decision names", async () => {
    const doc = richDoc();
    const p = build(doc, "draft", "plan");
    const digest = await hex(p.update);
    const body = { digest, update: btoa(String.fromCharCode(...p.update)), state: "staged", ...p.meta };
    const fake = (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
    const got = await loadProposal("r", "d", digest, fake);
    expect([...got.update]).toEqual([...p.update]);
    expect(got.meta).toEqual(p.meta satisfies ProposalMeta);
    await expect(loadProposal("r", "d", "0".repeat(64), fake)).rejects.toThrow("digest mismatch");
    await expect(loadProposal("r", "d", digest, (async () => new Response("no", { status: 404 })) as unknown as typeof fetch)).rejects.toThrow("404");
  });
});

describe("tracked changes (issue #87)", () => {
  it("strikes through the replaced text and adds the replacement after it", () => {
    const doc = s.node("doc", null, [s.node("paragraph", null, [s.text("Ship the draft on Friday.")])]);
    const plugin = trackedChanges(() => [{ id: "p1", start: 10, end: 15, insert: "plan", by: "Quill" }, { id: "bad", start: 0, end: 999, insert: "x", by: "Quill" }]);
    const state = EditorState.create({ doc, plugins: [plugin] });
    const decos = (plugin.props.decorations!.call(plugin, state) as DecorationSet).find();
    expect(decos.map((d) => [d.from, d.to, (d as unknown as { type: { attrs?: { class?: string } } }).type.attrs?.class ?? "widget"])).toEqual([
      [10, 15, "suggest-del"], [15, 15, "widget"],
    ]);
  });

  it("lists only the pending doc.edit decisions on this doc", () => {
    const d = (id: string, extra: Partial<Decision>): Decision => ({ id, run: "r", agent: "agent:quill", agentName: "Quill", sponsor: "user:a", sponsorName: "a",
      action: "doc.edit", blastRadius: 1, reversible: true, tier: 0, payloadDigest: "0", grantRev: 1, requestedAt: 0, payload: { doc: "D", update: "u" },
      state: "pending", resolved: null, ...extra });
    const ds = [d("1", {}), d("2", { state: "approved" }), d("3", { action: "mail.send" }), d("4", { payload: { doc: "E", update: "u" } }), d("5", { payload: null })];
    expect(pendingProposals(ds, "D").map((x) => x.id)).toEqual(["1"]);
  });
});

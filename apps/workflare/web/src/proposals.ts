// Agent proposals in the doc (issue #87): each pending doc.edit decision for the open doc, rendered as tracked changes.
// - Its bytes and what they replace come from GET .../proposals/<update>, and are used only if they hash to the digest
//   the decision's payload names, so what renders is what the approval is bound to. Once, against the doc as loaded,
//   the bytes are applied to a fork and must produce exactly the proposed paragraph and touch no other ("verified").
// - The span, stale and held rules are the DocDO's own (../../src/proposal.ts), run here on the local Y.Doc and the
//   peers' awareness, so Accept is disabled exactly when the server would refuse it: stale, or held by a peer whose
//   principal isn't the viewer's. The server decides; this only spares a refused round trip.
import { Plugin, PluginKey, type EditorState } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import * as Y from "yjs";
import { FRAGMENT, overlaps, plain, proposed, selectionOf, spanOf, texts, type ProposalMeta } from "../../src/proposal.ts";

/** `state` is the DocDO's when it was fetched: staged, or stale or applied, which never turn back to staged. */
export type Proposal = { meta: ProposalMeta; update: Uint8Array; state: string };
/** How a pending proposal stands against the doc now. */
export type Standing =
  | { state: "loading" } | { state: "failed" } | { state: "unverified" } | { state: "stale" }
  | { state: "live"; start: number; end: number; heldBy: string[] };

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

/** The proposal's bytes and meta, refused unless the bytes hash to `digest`. */
export async function loadProposal(room: string, doc: string, digest: string, fetchImpl: typeof fetch = fetch): Promise<Proposal> {
  const res = await fetchImpl(`/rooms/${encodeURIComponent(room)}/docs/${encodeURIComponent(doc)}/proposals/${digest}`, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`proposal ${res.status}`);
  const body = await res.json() as ProposalMeta & { update: string; state: unknown };
  const update = Uint8Array.from(atob(body.update), (c) => c.charCodeAt(0));
  if (hex(await crypto.subtle.digest("SHA-256", update)) !== digest) throw new Error("proposal digest mismatch");
  const { from, to, base, shape, at, find, insert, state } = body;
  if (typeof base !== "string" || typeof shape !== "string" || typeof find !== "string" || typeof insert !== "string"
    || typeof at !== "number" || typeof state !== "string") throw new Error("bad proposal");
  return { update, meta: { from, to, base, shape, at, find, insert }, state };
}

/** Whether the bytes do what the meta says against `doc` now: on a fork, the proposal's paragraph becomes exactly the
 *  proposed text and no other paragraph changes. Null when the proposal is already stale, so it can't be told. */
export function verify(doc: Y.Doc, p: Proposal): boolean | null {
  const span = spanOf(doc, p.meta);
  if (span === null) return null;
  const before = texts(doc.getXmlFragment(FRAGMENT));
  const i = before.indexOf(span.text);
  const fork = new Y.Doc();
  try {
    Y.applyUpdate(fork, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(fork, p.update);
    const after = texts(fork.getXmlFragment(FRAGMENT)).map(plain);
    return after.length === before.length && after.every((t, j) => t === (j === i ? proposed(p.meta) : plain(before[j]!)));
  } catch {
    return false;
  } finally {
    fork.destroy();
  }
}

/** Where a verified proposal stands now: stale, or live at its span with the principals (not `viewer`) holding it.
 *  The DocDO's stale is final, so a proposal it fetched as anything but staged is stale here too. */
export function standing(doc: Y.Doc, p: Proposal, peers: Iterable<{ principal: string | null; state: unknown }>, viewer: string): Standing {
  const span = p.state === "staged" ? spanOf(doc, p.meta) : null;
  if (span === null) return { state: "stale" };
  const heldBy = new Set<string>();
  for (const peer of peers) {
    if (peer.principal === null || peer.principal === viewer) continue;
    const sel = selectionOf(doc, peer.state);
    if (sel && overlaps(sel, span)) heldBy.add(peer.principal);
  }
  return { state: "live", start: span.start, end: span.end, heldBy: [...heldBy] };
}

export const trackedKey = new PluginKey<number>("tracked-changes");
export type Tracked = { id: string; start: number; end: number; insert: string; by: string };

/** Draws each live proposal: the replaced text struck through and the replacement after it, marked as the agent's.
 *  `get` is read on every redraw; dispatch a transaction with trackedKey's meta to redraw when it changes. */
export function trackedChanges(get: () => Tracked[]): Plugin<number> {
  return new Plugin<number>({
    key: trackedKey,
    state: { init: () => 0, apply: (tr, n) => (tr.getMeta(trackedKey) !== undefined ? n + 1 : n) },
    props: {
      decorations(state: EditorState) {
        const size = state.doc.content.size;
        const decos: Decoration[] = [];
        for (const t of get()) {
          if (!(t.start >= 0 && t.end <= size && t.start <= t.end)) continue;
          const attrs = { class: "suggest-del", "data-proposal": t.id, title: `${t.by} suggests removing this` };
          if (t.end > t.start) decos.push(Decoration.inline(t.start, t.end, attrs));
          if (t.insert.length > 0) {
            decos.push(Decoration.widget(t.end, () => {
              const ins = document.createElement("ins");
              ins.className = "suggest-ins";
              ins.dataset["proposal"] = t.id;
              ins.title = `${t.by} suggests adding this`;
              ins.textContent = t.insert;
              return ins;
            }, { side: 1, key: `ins-${t.id}-${t.insert.length}`, ignoreSelection: true }));
          }
        }
        return DecorationSet.create(state.doc, decos);
      },
    },
  });
}

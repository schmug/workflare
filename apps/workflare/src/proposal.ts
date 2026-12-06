// Agent proposals as tracked changes (issue #87, M2 W6), shared by DocDO, which builds, stores and applies them, and the
// browser, which renders them. Yjs 13 only: no attributions and no second suggestion Y.Doc (see the PR for why).
// - A proposal is one text replacement inside one paragraph: `find` must occur exactly once in the doc, within a single
//   Y.XmlText whose element is a paragraph (not a heading or code block), and is replaced by `replace` with the formatting of its first character. buildEdit makes it on a fork of
//   the doc, so the doc itself never changes, and keeps the fork's update: the exact bytes an approval applies.
// - It also keeps what the doc looked like: `base`, the paragraph's plain text, `shape`, its formatting (shapeOf), and
//   `at`, where `find` started, plus Yjs relative positions for both ends of `find`, which follow concurrent edits.
// - Stale (no merge algorithm): a proposal applies only while its paragraph is still a paragraph holding exactly `base`
//   with the same formatting and `find` at `at`. Any edit to that paragraph since, its text or its formatting, or its
//   deletion makes it stale for good; the agent must propose again.
// - Held: a person holds the proposal while their selection (y-prosemirror's awareness `cursor` {anchor, head}, as
//   relative positions) overlaps its span, inclusive of both ends, so a caret touching the span holds it. Positions are
//   compared in document order (flatPos), which matches ProseMirror's positions for docSchema.
import * as Y from "yjs";

/** The XmlFragment y-prosemirror binds the editor to. */
export const FRAGMENT = "prosemirror";
export const MAX_FIND = 1_000;
export const MAX_REPLACE = 4_000;
/** ProseMirror leaf nodes of docSchema: one position each, with no open and close. */
const LEAF = new Set(["hard_break", "horizontal_rule"]);

export type Edit = { find: string; replace: string };
/** What DocDO keeps beside a proposal's bytes, and the browser gets with them. */
export type ProposalMeta = { from: unknown; to: unknown; base: string; shape: string; at: number; find: string; insert: string };
export type Built = { ok: true; update: Uint8Array; meta: ProposalMeta }
  | { ok: false; reason: "not_found" | "ambiguous" | "not_in_paragraph" | "bad_edit" };
/** Where a live proposal is: its paragraph and its span there, and the span in document order. */
export type Span = { text: Y.XmlText; from: number; to: number; start: number; end: number };

/** The edit's text limits: a non-empty find, no longer than MAX_FIND, and a replacement no longer than MAX_REPLACE. */
export function validEdit(e: unknown): e is Edit {
  if (typeof e !== "object" || e === null) return false;
  const { find, replace } = e as Record<string, unknown>;
  return typeof find === "string" && typeof replace === "string" && find.length > 0 && find.length <= MAX_FIND
    && replace.length <= MAX_REPLACE && find !== replace;
}

/** Every Y.XmlText under `root`, in document order. */
export function texts(root: Y.XmlFragment | Y.XmlElement): Y.XmlText[] {
  const out: Y.XmlText[] = [];
  for (const c of root.toArray()) {
    if (c instanceof Y.XmlText) out.push(c);
    else if (c instanceof Y.XmlElement) out.push(...texts(c));
  }
  return out;
}

/** A paragraph's plain text: its string inserts, without formatting. */
export function plain(t: Y.XmlText): string {
  return (t.toDelta() as { insert: unknown }[]).map((d) => (typeof d.insert === "string" ? d.insert : "")).join("");
}

/** Whether `t` is a paragraph's text, the only text a proposal may change. */
const inParagraph = (t: Y.XmlText): boolean => t.parent instanceof Y.XmlElement && t.parent.nodeName === "paragraph";

/** JSON with object keys sorted, so equal values give equal strings whatever order their keys were set in. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** A paragraph's formatting: its element's attributes and, per run, the run's length and marks. */
export function shapeOf(t: Y.XmlText): string {
  const runs = (t.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[])
    .map((d) => [typeof d.insert === "string" ? d.insert.length : 1, d.attributes ?? {}]);
  return canonical({ p: t.parent instanceof Y.XmlElement ? t.parent.getAttributes() : {}, r: runs });
}

/** The formatting of the character at `index`, so the replacement keeps it. */
function attrsAt(t: Y.XmlText, index: number): Record<string, unknown> | undefined {
  let pos = 0;
  for (const d of t.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
    const len = typeof d.insert === "string" ? d.insert.length : 1;
    if (index < pos + len) return d.attributes;
    pos += len;
  }
  return undefined;
}

/** The proposal for `edit` against `doc`, built on a fork so `doc` doesn't change. */
export function buildEdit(doc: Y.Doc, edit: Edit): Built {
  if (!validEdit(edit)) return { ok: false, reason: "bad_edit" };
  const all = texts(doc.getXmlFragment(FRAGMENT));
  let hit: { i: number; at: number } | null = null;
  for (let i = 0; i < all.length; i++) {
    const s = plain(all[i]!);
    for (let at = s.indexOf(edit.find); at !== -1; at = s.indexOf(edit.find, at + 1)) {
      if (hit) return { ok: false, reason: "ambiguous" };
      hit = { i, at };
    }
  }
  if (!hit) return { ok: false, reason: "not_found" };
  const original = all[hit.i]!;
  if (!inParagraph(original)) return { ok: false, reason: "not_in_paragraph" };
  const fork = new Y.Doc({ gc: false });
  while (doc.store.clients.has(fork.clientID)) fork.clientID = Math.floor(Math.random() * 2 ** 32);
  Y.applyUpdate(fork, Y.encodeStateAsUpdate(doc));
  const t = texts(fork.getXmlFragment(FRAGMENT))[hit.i]!;
  let update: Uint8Array | null = null;
  fork.on("update", (u: Uint8Array) => { update = u; });
  const attrs = attrsAt(t, hit.at);
  fork.transact(() => {
    t.delete(hit.at, edit.find.length);
    if (edit.replace.length > 0) t.insert(hit.at, edit.replace, attrs);
  });
  fork.destroy();
  if (update === null) return { ok: false, reason: "bad_edit" };
  return {
    ok: true, update,
    meta: {
      from: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(original, hit.at, 0)),
      to: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(original, hit.at + edit.find.length, -1)),
      base: plain(original), shape: shapeOf(original), at: hit.at, find: edit.find, insert: edit.replace,
    },
  };
}

/** Where `json` (a relative position) is in `doc` now, or null if it names nothing there. */
function resolve(doc: Y.Doc, json: unknown): Y.AbsolutePosition | null {
  try {
    return Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(json), doc);
  } catch {
    return null;
  }
}

/** The proposal's span, or null when it is stale: its paragraph is gone or no longer holds exactly `base`, formatted
 *  as `shape`. */
export function spanOf(doc: Y.Doc, meta: ProposalMeta): Span | null {
  const at = anchored(doc, meta);
  if (at === null) return null;
  const { text, a, b } = at;
  const start = flatPos(doc.getXmlFragment(FRAGMENT), text, a.index);
  const end = flatPos(doc.getXmlFragment(FRAGMENT), text, b.index);
  return start === null || end === null ? null : { text, from: a.index, to: b.index, start, end };
}

/** Whether the proposal is stale, without spanOf's walk of the whole doc. */
export function isStale(doc: Y.Doc, meta: ProposalMeta): boolean {
  return anchored(doc, meta) === null;
}

/** The proposal's paragraph text and its two ends, or null when it is stale. */
function anchored(doc: Y.Doc, meta: ProposalMeta): { text: Y.XmlText; a: { index: number }; b: { index: number } } | null {
  const a = resolve(doc, meta.from), b = resolve(doc, meta.to);
  if (!a || !b || a.type !== b.type || !(a.type instanceof Y.XmlText)) return null;
  const text = a.type;
  if (deleted(text) || !inParagraph(text) || plain(text) !== meta.base || shapeOf(text) !== meta.shape || a.index !== meta.at || b.index !== meta.at + meta.find.length) return null;
  return { text, a, b };
}

/** Whether `t` or any type above it was deleted. */
function deleted(t: Y.AbstractType<any>): boolean {
  for (let x: Y.AbstractType<any> | null = t; x !== null; x = x._item?.parent as Y.AbstractType<any> | null ?? null) {
    if (x._item?.deleted) return true;
  }
  return false;
}

/** The position of (`type`, `index`) in document order: ProseMirror's position for docSchema, where an element opens
 *  and closes with one position each (a leaf takes one), text takes one per character, and an element's index counts
 *  its children. Null when `type` isn't under `root`. */
export function flatPos(root: Y.XmlFragment, type: Y.AbstractType<any>, index: number): number | null {
  let pos = 0;
  const size = (n: unknown): number => {
    if (n instanceof Y.XmlText) return n.length;
    if (n instanceof Y.XmlElement) return LEAF.has(n.nodeName) ? 1 : 2 + n.toArray().reduce((s: number, c) => s + size(c), 0);
    return 0;
  };
  const walk = (node: Y.XmlFragment | Y.XmlElement): boolean => {
    const children = node.toArray();
    if (node === type) {
      for (let i = 0; i < Math.min(index, children.length); i++) pos += size(children[i]);
      return true;
    }
    for (const c of children) {
      if (c === type && c instanceof Y.XmlText) { pos += Math.min(index, c.length); return true; }
      if (c instanceof Y.XmlElement && !LEAF.has(c.nodeName)) {
        pos += 1;
        if (walk(c)) return true;
        pos += 1;
      } else {
        pos += size(c);
      }
    }
    return false;
  };
  return walk(root) ? pos : null;
}

/** A peer's selection from its awareness state, in document order, or null if it has none that resolves here. */
export function selectionOf(doc: Y.Doc, state: unknown): { lo: number; hi: number } | null {
  const cursor = typeof state === "object" && state !== null ? (state as { cursor?: unknown }).cursor : undefined;
  if (typeof cursor !== "object" || cursor === null) return null;
  const { anchor, head } = cursor as { anchor?: unknown; head?: unknown };
  const root = doc.getXmlFragment(FRAGMENT);
  const at = (json: unknown) => {
    const p = resolve(doc, json);
    return p === null ? null : flatPos(root, p.type, p.index);
  };
  const a = at(anchor), h = at(head);
  if (a === null || h === null) return null;
  return { lo: Math.min(a, h), hi: Math.max(a, h) };
}

/** Whether a selection overlaps the span, both ends included. */
export const overlaps = (sel: { lo: number; hi: number }, span: Span): boolean => sel.lo <= span.end && sel.hi >= span.start;

/** The paragraph's text after the proposal applies: what its bytes must produce. */
export const proposed = (meta: ProposalMeta): string => meta.base.slice(0, meta.at) + meta.insert + meta.base.slice(meta.at + meta.find.length);

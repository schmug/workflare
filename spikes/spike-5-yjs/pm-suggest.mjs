// Criterion 5, editor level: two ProseMirror editors (jsdom) bound by @y/prosemirror 2.0 in suggestion mode, whose
// Yjs 14 rc docs talk only through Yjs 13 docs that do what DocDO does with a frame: Y.applyUpdate into its doc, then
// fan out the update its "update" event re-encodes. The wire framing itself is covered by test/suggest.test.ts.
// Run: node pm-suggest.mjs
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
for (const k of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "MutationObserver", "getComputedStyle", "DOMParser"]) {
  if (globalThis[k] === undefined) globalThis[k] = k === "getComputedStyle" ? dom.window.getComputedStyle.bind(dom.window) : dom.window[k];
}
globalThis.requestAnimationFrame ??= (f) => setTimeout(f, 0);

const Y = await import("@y/y");
const Y13 = await import("yjs");
const { Schema } = await import("prosemirror-model");
const { EditorState } = await import("prosemirror-state");
const { EditorView } = await import("prosemirror-view");
const basic = await import("prosemirror-schema-basic");
const ypm = await import("@y/prosemirror");

const attributed = (cls) => ({ attrs: { userIds: { default: null }, timestamp: { default: null }, userIdsByAttr: { default: null } }, excludes: "", toDOM: () => ["span", { class: cls }, 0] });
const schema = new Schema({
  // Every node that can hold attributed content must allow the attribution marks (the binding warns otherwise).
  nodes: basic.schema.spec.nodes.update("doc", { ...basic.schema.spec.nodes.get("doc"), marks: "_" })
    .update("blockquote", { ...basic.schema.spec.nodes.get("blockquote"), marks: "_" })
    .update("code_block", { ...basic.schema.spec.nodes.get("code_block"), marks: "_" }),
  marks: basic.schema.spec.marks.append({ "y-attributed-insert": attributed("ins"), "y-attributed-delete": attributed("del"), "y-attributed-format": attributed("fmt") }),
});

/** One Yjs 13 doc per DocDO, relaying between the editors' Yjs 14 docs. */
function server() {
  const doc = new Y13.Doc();
  const peers = new Set();
  doc.on("update", (u, origin) => { for (const p of peers) if (p !== origin) Y.applyUpdate(p, u, "remote"); });
  return {
    join(peer) {
      peers.add(peer);
      Y.applyUpdate(peer, Y13.encodeStateAsUpdate(doc, Y.encodeStateVector(peer)), "remote");
      Y13.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y13.encodeStateVector(doc)), peer);
      peer.on("update", (u, origin) => { if (origin !== "remote") Y13.applyUpdate(doc, u, peer); });
    },
    doc,
  };
}
const MAIN = server(), SUGG = server();

function editor(clientID) {
  const main = new Y.Doc({ gc: false });
  const suggest = new Y.Doc({ gc: false, isSuggestionDoc: true });
  main.clientID = clientID;
  suggest.clientID = clientID + 1000;
  MAIN.join(main);
  SUGG.join(suggest);
  const renderer = Y.createDiffRenderer(main, suggest);
  const view = new EditorView(document.body.appendChild(document.createElement("div")), {
    state: EditorState.create({ schema, plugins: [ypm.syncPlugin({ onInternalError: (e, c) => console.log("internal", c, e?.message) })] }),
  });
  ypm.configureYProsemirror({ ytype: suggest.get("prosemirror"), renderer })(view.state, view.dispatch);
  const run = (cmd) => cmd(view.state, view.dispatch);
  return { main, suggest, renderer, view, run };
}

const plain = (doc) => {
  // Text of the Yjs doc as a ProseMirror doc would hold it: walk the YNode tree.
  const walk = (n) => typeof n === "string" ? n : (n.children ?? []).map(walk).join("");
  return walk(doc.get("prosemirror").toJSON());
};
const marks = (view) => {
  const out = [];
  view.state.doc.descendants((n) => { if (n.isText) out.push([n.text, n.marks.map((m) => m.type.name).join(",")]); });
  return out;
};

/** Attribution marks as @y/prosemirror's own converter renders the suggestion doc: [text, mark] for marked runs. */
const rendered = (e) => {
  const out = [];
  ypm.ynodeToPmnode(e.suggest.get("prosemirror"), schema, { renderer: e.renderer }).descendants((n) => {
    if (n.isText && n.marks.length) out.push([n.text, n.marks.map((m) => m.type.name).join(",")]);
  });
  return out;
};

const author = editor(81);
const reviewer = editor(82);

// 1. Base text, typed with suggestion mode off, so it goes straight to the doc.
author.renderer.suggestionMode = false;
author.view.dispatch(author.view.state.tr.insert(0, schema.node("paragraph", null, schema.text("hello world"))));
author.renderer.suggestionMode = true;
assert.equal(plain(reviewer.main), "hello world", "base text reached the reviewer's doc");
console.log("base:", plain(reviewer.main));

// 2. The author suggests an insert and a delete through the editor.
author.view.dispatch(author.view.state.tr.insertText(" brave", 6));
author.view.dispatch(author.view.state.tr.delete(1, 2));
assert.equal(plain(reviewer.main), "hello world", "suggestions stay out of the doc");
assert.equal(reviewer.view.state.doc.textContent, "hello brave world", "reviewer's editor shows the suggested text");
console.log("reviewer renders:", JSON.stringify(rendered(reviewer)));
assert.deepEqual(rendered(reviewer), [["h", "y-attributed-delete"], ["brave ", "y-attributed-insert"]], "both suggestions render as marks");
console.log("reviewer's live view marks (observation):", JSON.stringify(marks(reviewer.view)));

// 3. The reviewer accepts the insert only, by range, with the editor command.
const from = 1 + reviewer.view.state.doc.textContent.indexOf("brave ");
assert.ok(reviewer.run(ypm.acceptChanges(from, from + 6)), "acceptChanges ran");
assert.equal(plain(author.main), "hello brave world", "accepted insert reached the author's doc");
assert.deepEqual(rendered(author), [["h", "y-attributed-delete"]], "only the delete is still pending");
console.log("after accept:", plain(author.main), JSON.stringify(rendered(author)));

// 4. The reviewer rejects the remaining delete.
assert.ok(reviewer.run(ypm.rejectChanges(1, 2)), "rejectChanges ran");
assert.equal(plain(author.main), "hello brave world", "rejected delete left the doc alone");
assert.deepEqual(rendered(author), [], "nothing pending at the author");
assert.equal(author.view.state.doc.textContent, "hello brave world");
console.log("after reject:", plain(author.main), JSON.stringify(rendered(author)));

// 5. A late editor built from the Yjs 13 server state alone.
const late = editor(83);
assert.equal(plain(late.main), "hello brave world");
assert.equal(late.view.state.doc.textContent, "hello brave world");
assert.deepEqual(rendered(late), [], "late editor sees nothing pending");
console.log("late editor:", plain(late.main), "PASS");

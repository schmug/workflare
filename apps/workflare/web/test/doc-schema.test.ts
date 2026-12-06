import { describe, expect, it } from "vitest";
import type { DOMOutputSpec, Mark, Node as PMNode } from "prosemirror-model";
import { schema as basic } from "prosemirror-schema-basic";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { EditorState } from "prosemirror-state";
import { ySyncPluginKey } from "y-prosemirror";
import { docSchema, sizeGuard } from "../src/doc-schema.ts";

/** Every attribute value an output spec would put on a DOM element. */
function attrValues(spec: DOMOutputSpec): string[] {
  if (!Array.isArray(spec)) return [];
  const out: string[] = [];
  for (const part of spec.slice(1)) {
    if (part !== null && typeof part === "object" && !Array.isArray(part)) out.push(...Object.values(part as Record<string, unknown>).map(String));
    else if (Array.isArray(part)) out.push(...attrValues(part as unknown as DOMOutputSpec));
  }
  return out;
}

/** What the editor would write into the DOM for `doc`: each node's and mark's toDOM attributes. */
function rendered(doc: PMNode): string[] {
  const values: string[] = [];
  doc.descendants((node) => {
    if (node.type.spec.toDOM) values.push(...attrValues(node.type.spec.toDOM(node)));
    node.marks.forEach((m: Mark) => { if (m.type.spec.toDOM) values.push(...attrValues(m.type.spec.toDOM(m, true))); });
  });
  return values;
}

describe("doc schema (issue #86)", () => {
  it("has no link mark or image node, the two that render a URL", () => {
    expect(docSchema.marks.link).toBeUndefined();
    expect(docSchema.nodes.image).toBeUndefined();
  });

  it("never renders a javascript: href or src that a member wrote into the shared doc", () => {
    const hostile = basic.node("doc", null, [
      basic.node("paragraph", null, [
        basic.text("click me", [basic.marks.link!.create({ href: "javascript:alert(document.cookie)" })]),
        basic.node("image", { src: "javascript:alert(1)" }),
        basic.text(" plain"),
      ]),
    ]);
    // The hostile doc does render the URLs with the stock schema; that is the attack.
    expect(rendered(hostile).some((v) => v.startsWith("javascript:"))).toBe(true);
    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment("prosemirror");
    prosemirrorToYXmlFragment(hostile, fragment);
    const ours = yXmlFragmentToProseMirrorRootNode(fragment, docSchema);
    const values = rendered(ours);
    expect(values.some((v) => /javascript:/i.test(v))).toBe(false);
    let marks = 0, images = 0;
    ours.descendants((n) => { marks += n.marks.length; if (n.type.name === "image") images++; });
    expect(marks).toBe(0);
    expect(images).toBe(0);
  });

  it("blocks a local edit the doc can't hold before it is applied, and passes changes from the shared doc", () => {
    let blocked = 0;
    const state = EditorState.create({ schema: docSchema, plugins: [sizeGuard((bytes) => bytes < 1_000, () => blocked++)] });
    const small = state.applyTransaction(state.tr.insertText("hello", 1)).state;
    expect(small.doc.textContent).toBe("hello");
    const big = small.applyTransaction(small.tr.insertText("x".repeat(2_000), 1)).state;
    expect(big.doc.textContent).toBe("hello");
    expect(blocked).toBe(1);
    const remote = small.applyTransaction(small.tr.insertText("y".repeat(2_000), 1).setMeta(ySyncPluginKey, { isChangeOrigin: true })).state;
    expect(remote.doc.textContent).toHaveLength(2_005);
    expect(blocked).toBe(1);
  });
});

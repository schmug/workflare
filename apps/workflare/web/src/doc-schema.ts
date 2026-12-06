// The doc editor's ProseMirror schema (issue #86): prosemirror-schema-basic without the link mark and the image node,
// the two that render a URL. Their toDOM writes href/src unchecked, so a member could put a javascript: link into the
// shared Yjs doc and run script in another member's session. Yjs content naming either is not rendered: y-prosemirror
// drops an element or mark the schema doesn't know.
import { Schema } from "prosemirror-model";
import { schema as basic } from "prosemirror-schema-basic";
import { Plugin } from "prosemirror-state";
import { ySyncPluginKey } from "y-prosemirror";

export const docSchema = new Schema({
  nodes: basic.spec.nodes.remove("image"),
  marks: basic.spec.marks.remove("link"),
});

/** Blocks a local edit that would take the doc past the server's cap, before it is applied, so the user never sees
 *  an edit that can't be saved; onBlocked says why. The size is an estimate (the steps' JSON, which is larger than
 *  their Yjs encoding). Changes y-prosemirror applies from the shared doc carry its meta and always pass. */
export function sizeGuard(fits: (bytes: number) => boolean, onBlocked: () => void): Plugin {
  return new Plugin({
    filterTransaction(tr) {
      if (!tr.docChanged || tr.getMeta(ySyncPluginKey) !== undefined) return true;
      if (fits(new TextEncoder().encode(JSON.stringify(tr.steps.map((s) => s.toJSON()))).byteLength)) return true;
      onBlocked();
      return false;
    },
  });
}

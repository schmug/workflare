// Criterion 5: Yjs 14 rc clients in suggestion mode, through the unchanged (Yjs 13) DocDO.
// Suggestion mode in @y/prosemirror 2.0 binds two Y.Docs: the doc itself and a suggestion doc holding the doc plus the
// pending suggestions. Its acceptChanges/rejectChanges commands (src/commands.js) map a ProseMirror range to Yjs items
// and call DiffRenderer.acceptChanges/rejectChanges; the *All variants call those directly. ProseMirror's view needs a
// DOM, which workerd lacks, so this drives the DiffRenderer the commands call. See README for the editor-level check.
import * as awareness from "@y/protocols/awareness";
import * as sync from "@y/protocols/sync";
import * as Y from "@y/y";
import { describe, expect, it } from "vitest";
import { open, stub, sv, until } from "./helpers";

const room = "r5";
const MAIN = `${room}:spec`, SUGG = `${room}:spec-suggest`;

async function editor(principal: string, client: number) {
  const main = new Y.Doc({ gc: false });
  const suggest = new Y.Doc({ gc: false, isSuggestionDoc: true });
  main.clientID = client;
  suggest.clientID = client + 1_000;
  const renderer = Y.createDiffRenderer(main, suggest);
  const mods = { Y, sync: sync as any, awareness: awareness as any, name: principal };
  const m = await open(MAIN, room, principal, client, { ...mods, doc: main });
  const s = await open(SUGG, room, principal, client + 1_000, { ...mods, doc: suggest });
  await Promise.all([m.synced, s.synced]);
  const rendered = () => suggest.get("pm").toDelta({ renderer }).toJSON();
  return { main, suggest, renderer, rendered, close: () => { m.close(); s.close(); } };
}

const text = (d: Y.Doc) => JSON.stringify(d.get("pm").toJSON());

describe("criterion 5: Yjs 14 rc suggestion mode through the unchanged server", () => {
  it("round-trips a suggestion, its accept, and a later reject", async () => {
    for (const d of [MAIN, SUGG]) for (const p of ["user:author", "user:reviewer", "user:late"]) await stub(d).addMember(p);
    const author = await editor("user:author", 71);
    const reviewer = await editor("user:reviewer", 72);

    author.main.get("pm").insert(0, "hello world");
    await until(() => text(reviewer.main) === text(author.main) && text(reviewer.suggest) === text(author.main), "base text at the reviewer");

    // Suggestion mode is DiffRenderer's default: these edits stay in the suggestion doc.
    author.suggest.get("pm").insert(5, " brave");
    author.suggest.get("pm").delete(0, 1);
    await until(() => text(reviewer.suggest) === text(author.suggest), "the suggestion at the reviewer");
    expect(text(reviewer.main)).toBe(JSON.stringify({ children: ["hello world"] }));
    const pending = JSON.stringify(reviewer.rendered());
    expect(pending).toContain('"insert":" brave","attribution":{"insert"');
    expect(pending).toContain('"insert":"h","attribution":{"delete"');

    reviewer.renderer.acceptAllChanges();
    const accepted = JSON.stringify({ children: ["ello brave world"] });
    await until(() => text(author.main) === accepted, "the accept at the author");
    expect(JSON.stringify(author.rendered())).not.toContain("attribution");

    author.suggest.get("pm").insert(16, "!");
    await until(() => text(reviewer.suggest).includes("!"), "the second suggestion at the reviewer");
    reviewer.renderer.rejectAllChanges();
    await until(() => !text(author.suggest).includes("!"), "the reject at the author");
    expect(text(author.main)).toBe(accepted);

    // A late joiner loads both docs from the server alone and sees the same thing with nothing pending.
    author.close(); reviewer.close();
    const late = await editor("user:late", 73);
    expect(text(late.main)).toBe(accepted);
    expect(text(late.suggest)).toBe(accepted);
    expect(JSON.stringify(late.rendered())).not.toContain("attribution");
    for (const [d, doc] of [[MAIN, late.main], [SUGG, late.suggest]] as const) {
      const server = await stub(d).measure();
      expect(sv(server.stateVector).filter(([c]) => c !== 73 && c !== 1_073)).toEqual(
        sv(Y.encodeStateVector(doc)).filter(([c]) => c !== 73 && c !== 1_073));
    }
    late.close();
  });
});

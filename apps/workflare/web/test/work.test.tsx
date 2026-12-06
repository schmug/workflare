// The work pane's Docs and Agents tabs, the doc browser with its folders, and the folding behind them (issue #86).
// Rendered to static markup in Node: what each state shows and how it is labelled for assistive tech.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { docList, folderList } from "../src/docs.ts";
import { DocBrowser, docsIn, refusalText, resync } from "../src/components/DocBrowser.tsx";
import { WORK_TABS, WorkPane, tabKey } from "../src/components/WorkPane.tsx";
import type { UiEvent } from "../src/types.ts";

const F1 = "0f0e0d0c-0000-4000-8000-0000000000f1", F2 = "0f0e0d0c-0000-4000-8000-0000000000f2";
const D1 = "0f0e0d0c-0000-4000-8000-0000000000d1", D2 = "0f0e0d0c-0000-4000-8000-0000000000d2", D3 = "0f0e0d0c-0000-4000-8000-0000000000d3";
const ev = (seq: number, kind: string, body: unknown, extra: Partial<UiEvent> = {}): UiEvent =>
  ({ seq, ts: seq * 1000, kind, actor: "user:a", run: null, subject: "doc:x", body: JSON.stringify(body), cost_micros: null, ...extra });

const LOG = [
  ev(1, "folder.created", { folder: F1, name_digest: "0" }, { name: "Plans" }),
  ev(2, "doc.created", { doc: D1, title_digest: "0" }, { title: "Top doc" }),
  ev(3, "doc.created", { doc: D2, title_digest: "0", folder: F1 }, { title: "Q4 plan" }),
  ev(4, "folder.created", { folder: F2, name_digest: "0" }, { name: "Notes" }),
  ev(5, "folder.renamed", { folder: F1, name_digest: "1" }, { name: "Roadmap" }),
  ev(6, "doc.created", { doc: D3, title_digest: "0" }, { title: "Loose" }),
  ev(7, "doc.moved", { doc: D3, folder: F2 }),
  ev(8, "doc.moved", { doc: D2, folder: null }),
  ev(9, "doc.moved", { doc: D2, folder: F1 }),
];

describe("folder folding (issue #86)", () => {
  it("lists folders with their latest name, oldest first", () => {
    expect(folderList(LOG)).toEqual([{ id: F1, name: "Roadmap", createdAt: 1000 }, { id: F2, name: "Notes", createdAt: 4000 }]);
  });

  it("places each doc where its latest doc.created or doc.moved says, null for the top level", () => {
    expect(docList(LOG).map((d) => [d.title, d.folder])).toEqual([["Top doc", null], ["Q4 plan", F1], ["Loose", F2]]);
    expect(docsIn(docList(LOG), null).map((d) => d.id)).toEqual([D1]);
  });

  it("keeps a name when a rename carries none, and ignores a rename or move of something never created", () => {
    const log = [...LOG, ev(10, "folder.renamed", { folder: F2, name_digest: "2" }), ev(11, "folder.renamed", { folder: "nope", name_digest: "2" }, { name: "x" }),
      ev(12, "doc.moved", { doc: "nope", folder: F1 })];
    expect(folderList(log).map((f) => f.name)).toEqual(["Roadmap", "Notes"]);
    expect(docList(log)).toHaveLength(3);
  });
});

describe("work pane tabs (issue #86)", () => {
  it("moves with the arrows (wrapping), Home and End, and leaves other keys alone", () => {
    expect([tabKey("ArrowRight", 0, 2), tabKey("ArrowRight", 1, 2), tabKey("ArrowLeft", 0, 2), tabKey("Home", 1, 2), tabKey("End", 0, 2)]).toEqual([1, 0, 1, 0, 1]);
    expect(tabKey("Enter", 0, 2)).toBeNull();
    expect(WORK_TABS.map((t) => t.label)).toEqual(["Docs", "Agents"]);
  });

  it("renders ARIA tabs: one selected and focusable, each controlling its panel, and only the selected panel's content", () => {
    const html = renderToStaticMarkup(<WorkPane tab="agents" onTab={() => {}} docs={<p>DOCS</p>} agents={<p>AGENTS</p>} />);
    expect(html).toContain('role="tablist"');
    expect(html).toMatch(/<button[^>]*role="tab"[^>]*id="work-tab-docs"[^>]*aria-selected="false"[^>]*aria-controls="work-panel-docs"[^>]*tabindex="-1"[^>]*>Docs</);
    expect(html).toMatch(/<button[^>]*role="tab"[^>]*id="work-tab-agents"[^>]*aria-selected="true"[^>]*aria-controls="work-panel-agents"[^>]*tabindex="0"[^>]*>Agents</);
    expect(html).toMatch(/<div role="tabpanel" id="work-panel-docs" aria-labelledby="work-tab-docs"[^>]*hidden=""/);
    expect(html).toMatch(/<div role="tabpanel" id="work-panel-agents" aria-labelledby="work-tab-agents"[^>]*tabindex="0"><p>AGENTS<\/p>/);
    expect(html).not.toContain("DOCS");
  });
});

describe("doc browser (issue #86)", () => {
  const folders = folderList(LOG), docs = docList(LOG);
  const all = { onCreateDoc: async () => null, onCreateFolder: async () => null, onRenameFolder: async () => null, onMoveDoc: async () => null };
  const render = (folder: string | null, actions = all) =>
    renderToStaticMarkup(<DocBrowser folders={folders} docs={docs} folder={folder} onFolder={() => {}} onOpen={() => {}} {...actions} />);

  it("shows folders first with their doc counts, then the top-level docs, with create forms at the top level", () => {
    const html = render(null);
    expect(html).toContain('<span aria-current="page">All docs</span>');
    expect(html.indexOf('aria-label="Folders"')).toBeLessThan(html.indexOf('aria-label="Docs"'));
    expect(html).toMatch(/Roadmap<\/button><span class="browser-meta">1 doc</);
    expect(html).toMatch(/Notes<\/button><span class="browser-meta">1 doc</);
    expect(html).toContain(">Top doc</button>");
    expect(html).not.toContain("Q4 plan");
    expect(html).toContain("Create doc");
    expect(html).toContain("Create folder");
    expect(html).not.toContain("Rename folder");
  });

  it("opens a folder to its docs under a breadcrumb back to All docs, with rename and no folder create", () => {
    const html = render(F1);
    expect(html).toMatch(/<button type="button" class="link">All docs<\/button>.*<span aria-current="page">Roadmap<\/span>/);
    expect(html).toContain('aria-label="Docs in Roadmap"');
    expect(html).toContain(">Q4 plan</button>");
    expect(html).not.toContain("Top doc");
    expect(html).not.toContain('aria-label="Folders"');
    expect(html).toContain("Rename folder");
    expect(html).toContain('value="Roadmap"');
    expect(html).not.toContain("Create folder");
  });

  it("offers each doc a Move to… select naming every place it isn't", () => {
    const html = render(F1);
    const select = html.slice(html.indexOf('aria-label="Move Q4 plan to"'), html.indexOf("</select>"));
    expect(select).toContain('<option value="" disabled="" selected="">Move to…</option>');
    expect(select).toContain('<option value="top">Top level</option>');
    expect(select).toContain(`<option value="${F2}">Notes</option>`);
    expect(select).not.toContain(`value="${F1}"`);
    expect(render(null)).not.toContain(">Top level</option>");
  });

  it("is read-only without actions, and says so when the room has nothing yet", () => {
    const html = render(null, {} as typeof all);
    expect(html).not.toMatch(/Create doc|Create folder|Move .* to/);
    expect(renderToStaticMarkup(<DocBrowser folders={[]} docs={[]} folder={null} onFolder={() => {}} onOpen={() => {}} />)).toContain("No docs yet.");
    expect(render(F2.replace("f2", "ff"))).toContain('<span aria-current="page">All docs</span>');
  });

  it("reads the room's refusals in words", () => {
    expect(refusalText("folder_limit")).toBe("This room holds as many folders as it can.");
    expect(refusalText("unknown_folder")).toBe("That folder isn't in this room.");
    expect(refusalText("something_new")).toBe("something_new");
  });
});

describe("rename field resync (#86)", () => {
  it("follows another member's rename while untouched, and keeps an edit in progress", () => {
    expect(resync("Plans", "Plans", "Roadmap")).toBe("Roadmap");
    expect(resync("Plans v2", "Plans", "Roadmap")).toBe("Plans v2");
  });
});

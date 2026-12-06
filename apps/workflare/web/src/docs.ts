// The room's docs (issue #86), folded from its log: each doc.created, with the title that rode along beside it (never in
// the event body), the newest doc.snapshotted for it, and the folder its latest doc.created or doc.moved names. Oldest
// first. Folders fold the same way: folder.created and folder.renamed, each with the name that rode beside it.
import type { Decision } from "@workflare/views";
import type { UiEvent } from "./types.ts";

/** `folder` is null for the room's top level. */
export interface DocItem { id: string; title: string; createdAt: number; savedAt: number | null; folder: string | null }
export interface FolderItem { id: string; name: string; createdAt: number }

const field = (body: string, key: string): unknown => {
  try { return (JSON.parse(body) as Record<string, unknown>)[key]; } catch { return undefined; }
};

export function docList(log: UiEvent[]): DocItem[] {
  const docs = new Map<string, DocItem>();
  for (const e of log) {
    const id = field(e.body, "doc");
    if (typeof id !== "string") continue;
    const into = field(e.body, "folder");
    if (e.kind === "doc.created") docs.set(id, { id, title: e.title ?? "Untitled", createdAt: e.ts, savedAt: null, folder: typeof into === "string" ? into : null });
    else if (e.kind === "doc.snapshotted") { const d = docs.get(id); if (d) d.savedAt = e.ts; }
    else if (e.kind === "doc.moved") { const d = docs.get(id); if (d) d.folder = typeof into === "string" ? into : null; }
  }
  return [...docs.values()];
}

export function folderList(log: UiEvent[]): FolderItem[] {
  const folders = new Map<string, FolderItem>();
  for (const e of log) {
    if (e.kind !== "folder.created" && e.kind !== "folder.renamed") continue;
    const id = field(e.body, "folder");
    if (typeof id !== "string") continue;
    const held = folders.get(id);
    if (e.kind === "folder.created") folders.set(id, { id, name: e.name ?? "Untitled folder", createdAt: e.ts });
    else if (held && e.name !== undefined) held.name = e.name;
  }
  return [...folders.values()];
}

/** A person's colour for carets and presence: one of a few muted tones, the same for a principal everywhere. */
const TONES = ["#46566B", "#2E6F6A", "#7A4E8C", "#9A5B1E", "#2F5E9E", "#8C3B4A"];
export function toneOf(principal: string): string {
  let h = 0;
  for (const ch of principal) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return TONES[h % TONES.length]!;
}

/** The pending doc.edit decisions on `doc` (issue #87), oldest first: the proposals its editor shows as tracked changes. */
export const pendingProposals = (ds: readonly Decision[], doc: string): Decision[] =>
  ds.filter((d) => d.state === "pending" && d.action === "doc.edit" && d.payload?.["doc"] === doc && typeof d.payload["update"] === "string");

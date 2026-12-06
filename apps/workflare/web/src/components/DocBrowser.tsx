// The room's doc browser in the work pane's Docs tab (issue #86): folders first, then the top-level docs; a folder opens
// to its docs with a breadcrumb back. One level of folders for now. Creates docs and folders, renames a folder, and
// moves a doc between folders and the top level. Names and titles are free text the room keeps beside its log.
import { useId, useState } from "react";
import type { DocItem, FolderItem } from "../docs.ts";

/** What a refusal from the room reads as; any other shows as its code. */
const REFUSED: Record<string, string> = {
  bad_title: "Use one line of up to 100 characters.",
  bad_name: "Use one line of up to 100 characters.",
  doc_limit: "This room holds as many docs as it can.",
  folder_limit: "This room holds as many folders as it can.",
  unknown_folder: "That folder isn't in this room.",
  unknown_doc: "That doc isn't in this room.",
  unchanged: "Nothing to change.",
};
export const refusalText = (reason: string) => REFUSED[reason] ?? reason;

export interface BrowserActions {
  /** Each resolves with null once the room applied it, or the reason it didn't. */
  onCreateDoc?: (title: string, folder: string | null) => Promise<string | null>;
  onCreateFolder?: (name: string) => Promise<string | null>;
  onRenameFolder?: (folder: string, name: string) => Promise<string | null>;
  onMoveDoc?: (doc: string, folder: string | null) => Promise<string | null>;
}

/** The docs at `folder` (null: the top level), in log order. */
export const docsIn = (docs: DocItem[], folder: string | null) => docs.filter((d) => d.folder === folder);

export function DocBrowser(props: {
  folders: FolderItem[];
  docs: DocItem[];
  /** The open folder, or null for the top level. An id the log doesn't hold (yet) shows the top level. */
  folder: string | null;
  onFolder: (folder: string | null) => void;
  onOpen: (doc: string) => void;
} & BrowserActions) {
  const current = props.folder === null ? null : props.folders.find((f) => f.id === props.folder) ?? null;
  const here = docsIn(props.docs, current?.id ?? null);
  const { onCreateDoc, onCreateFolder, onRenameFolder, onMoveDoc } = props;
  return (
    <div className="browser">
      <header className="pane-head browser-head">
        <Crumbs folder={current} onFolder={props.onFolder} />
      </header>
      {current && onRenameFolder && (
        <div className="browser-forms">
          <InlineForm key={current.id} label="Folder name" button="Rename folder" busyButton="Renaming…" initial={current.name}
            onSubmit={(name) => onRenameFolder(current.id, name)} keep />
        </div>
      )}
      {!current && props.folders.length > 0 && (
        <ul className="browser-list" aria-label="Folders">
          {props.folders.map((f) => {
            const n = docsIn(props.docs, f.id).length;
            return (
              <li key={f.id} className="browser-row">
                <button type="button" className="browser-item browser-folder" onClick={() => props.onFolder(f.id)}>
                  <span className="browser-icon" aria-hidden="true" />{f.name}
                </button>
                <span className="browser-meta">{n === 1 ? "1 doc" : `${n} docs`}</span>
              </li>
            );
          })}
        </ul>
      )}
      {here.length > 0
        ? (
          <ul className="browser-list" aria-label={current ? `Docs in ${current.name}` : "Docs"}>
            {here.map((d) => (
              <li key={d.id} className="browser-row">
                <button type="button" className="browser-item" onClick={() => props.onOpen(d.id)}>{d.title}</button>
                {onMoveDoc && props.folders.length > 0 && <MoveTo doc={d} folders={props.folders} onMove={onMoveDoc} />}
              </li>
            ))}
          </ul>
        )
        : <p className="empty">{current ? "No docs in this folder yet." : props.folders.length > 0 ? "No docs at the top level." : "No docs yet."}</p>}
      {(onCreateDoc || (!current && onCreateFolder)) && (
        <div className="browser-forms">
          {onCreateDoc && <InlineForm label="New doc title" button="Create doc" busyButton="Creating…" onSubmit={(t) => onCreateDoc(t, current?.id ?? null)} />}
          {!current && onCreateFolder && <InlineForm label="New folder name" button="Create folder" busyButton="Creating…" onSubmit={onCreateFolder} />}
        </div>
      )}
    </div>
  );
}

/** "All docs", then the open folder's name. The last crumb is the current page. */
export function Crumbs(props: { folder: { id: string; name: string } | null; onFolder: (folder: string | null) => void; doc?: string }) {
  const f = props.folder;
  return (
    <nav className="browser-crumbs" aria-label="Breadcrumb">
      <ol>
        <li>{f || props.doc !== undefined ? <button type="button" className="link" onClick={() => props.onFolder(null)}>All docs</button> : <span aria-current="page">All docs</span>}</li>
        {f && <li>{props.doc !== undefined ? <button type="button" className="link" onClick={() => props.onFolder(f.id)}>{f.name}</button> : <span aria-current="page">{f.name}</span>}</li>}
      </ol>
    </nav>
  );
}

/** A doc's "Move to…" select: every place it isn't. Picking one sends doc.move at once. */
function MoveTo({ doc, folders, onMove }: { doc: DocItem; folders: FolderItem[]; onMove: (doc: string, folder: string | null) => Promise<string | null> }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const TOP = "top";
  return (
    <span className="browser-move-wrap">
      <select className="browser-move" aria-label={`Move ${doc.title} to`} value="" disabled={busy} onChange={(ev) => {
        const v = ev.target.value;
        if (v === "") return;
        setBusy(true); setNote(null);
        void onMove(doc.id, v === TOP ? null : v).then((refused) => { if (refused !== null) setNote(`Not moved: ${refusalText(refused)}`); },
          () => setNote("Not moved: the room didn't answer. Try again.")).finally(() => setBusy(false));
      }}>
        <option value="" disabled>Move to…</option>
        {doc.folder !== null && <option value={TOP}>Top level</option>}
        {folders.filter((f) => f.id !== doc.folder).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
      </select>
      {note && <span className="browser-note" role="alert">{note}</span>}
    </span>
  );
}

/** One labelled input and its button. Clears on success unless `keep`; shows the room's refusal otherwise. */
/** A form field's value once its initial value changes from \`base\` to \`next\`: it follows unless it was edited. */
export const resync = (value: string, base: string, next: string): string => (value === base ? next : value);

function InlineForm(props: { label: string; button: string; busyButton: string; initial?: string; keep?: boolean; onSubmit: (value: string) => Promise<string | null> }) {
  const id = useId();
  const [value, setValue] = useState(props.initial ?? "");
  // The value \`initial\` last held: when another member renames the folder, an untouched field follows it, and an edit
  // in progress is kept, so submitting never silently reverts their rename.
  const [base, setBase] = useState(props.initial ?? "");
  const next = props.initial ?? "";
  if (next !== base) { setBase(next); setValue(resync(value, base, next)); }
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form className="browser-form" onSubmit={(ev) => {
      ev.preventDefault();
      const v = value.trim();
      if (!v) return;
      setBusy(true); setNote(null);
      void props.onSubmit(v).then((refused) => {
        if (refused === null) { if (!props.keep) setValue(""); } else setNote(`Not done: ${refusalText(refused)}`);
      }, () => setNote("Not done: the room didn't answer. Try again.")).finally(() => setBusy(false));
    }}>
      <label className="visually-hidden" htmlFor={id}>{props.label}</label>
      <input id={id} value={value} onChange={(ev) => setValue(ev.target.value)} placeholder={props.label} maxLength={100} />
      <button type="submit" className="btn" disabled={busy}>{busy ? props.busyButton : props.button}</button>
      {note && <p className="browser-note" role="alert">{note}</p>}
    </form>
  );
}

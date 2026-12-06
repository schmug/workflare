// Live docs (issue #86). A doc's content is a Yjs document held by its own DocDO; the room's log records only that a
// doc was created and that its state was snapshotted, as ids, pointers and digests (ADR-3). Its title is free text,
// kept beside the log in RoomDO's docs table and committed to by title_digest, like a message's text.
// - doc.created: actor the member who sent doc.create, subject doc:<id>, body {doc, title_digest}.
// - doc.snapshotted: actor system:doc, subject doc:<id>, body {doc, gen, digest, bytes, editors}. gen is the DocDO's
//   snapshot generation, digest the sha256 of that generation's Yjs-encoded state (opaque bytes, not text), bytes its
//   size, editors the principals whose sockets sent updates folded into it (sorted, at most MAX_SNAPSHOT_EDITORS).
//   The digest can be checked against the DocDO only while that generation is still its current snapshot.
// - doc.created may also carry {folder}: the folder it was created in; absent means the room's top level.
// Folders (issue #86, after the owner's review): one level for now, a doc in at most one folder. A folder's name is free
// text kept beside the log in RoomDO's folder_names (one row per event that set it), committed to by name_digest.
// - folder.created: actor the member who sent folder.create, subject folder:<id>, body {folder, name_digest}.
// - folder.renamed: actor the member who sent folder.rename, subject folder:<id>, body {folder, name_digest}.
// - doc.moved: actor the member who sent doc.move, subject doc:<id>, body {doc, folder}; folder null is the top level.
import { z } from "zod";
import { Actor } from "./schema.ts";

/** A doc id: a UUIDv4 RoomDO mints at doc.create. It names the DocDO (`${room}:${doc}`), so never client-chosen. */
export const DOC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** A folder id: minted by RoomDO at folder.create, in the same format as a doc id. */
export const FOLDER_ID = DOC_ID;
export const MAX_DOC_TITLE = 100;
export const MAX_FOLDER_NAME = 100;
export const MAX_SNAPSHOT_EDITORS = 16;
/** Largest stored live doc (DocDO snapshot plus log bytes); the browser checks its edits against it before sending. */
export const MAX_DOC_BYTES = 8 * 1_048_576;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const docId = z.string().regex(DOC_ID);
const folderId = z.string().regex(FOLDER_ID);

/** One line of display text, no control, separator or bidi characters (as a room's name). */
const displayLine = (max: number) => z.string().transform((s) => s.normalize("NFC").trim())
  .pipe(z.string().min(1).max(max).regex(/^[^\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]*$/u));

/** doc.create's body: the title, and the folder to create it in (absent or null: the room's top level). */
export const DocCreateBody = z.strictObject({ title: displayLine(MAX_DOC_TITLE), folder: folderId.nullable().optional() });

export const DocCreatedBody = z.strictObject({ doc: docId, title_digest: hex64, folder: folderId.optional() });

export const FolderCreateBody = z.strictObject({ name: displayLine(MAX_FOLDER_NAME) });
export const FolderRenameBody = z.strictObject({ folder: folderId, name: displayLine(MAX_FOLDER_NAME) });
export const DocMoveBody = z.strictObject({ doc: docId, folder: folderId.nullable() });

export const FolderCreatedBody = z.strictObject({ folder: folderId, name_digest: hex64 });
export const FolderRenamedBody = FolderCreatedBody;
export const DocMovedBody = DocMoveBody;

/** What a DocDO reports about its current snapshot; RoomDO asks for it, so nobody hands it a digest. */
export const DocSnapshotInfo = z.strictObject({
  gen: z.int().positive(),
  digest: hex64,
  bytes: z.int().nonnegative(),
  editors: z.array(Actor).max(MAX_SNAPSHOT_EDITORS),
});
export type DocSnapshotInfo = z.infer<typeof DocSnapshotInfo>;

export const DocSnapshottedBody = DocSnapshotInfo.extend({ doc: docId });

// Proposals (issue #87, M2 W6): an agent proposes a doc edit as a decision.request with action doc.edit. Its payload is
// {doc, update}: the doc, and the sha256 of the Yjs update the DocDO built and stores for it (the bytes stay there,
// outside the log). So the decision's payload_digest binds the exact update bytes an approval applies.
export const DOC_EDIT_ACTION = "doc.edit";
export const DocEditPayload = z.strictObject({ doc: docId, update: hex64 });
export type DocEditPayload = z.infer<typeof DocEditPayload>;

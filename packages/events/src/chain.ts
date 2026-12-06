import { eventHash, HASH_V, jcs, type UnsealedEvent } from "./hash.ts";
import { EventRow, GENESIS, tierFor, type Kind } from "./schema.ts";

export interface Head { epoch: number; seq: number; hash: string }

/** What a RoomDO supplies; seq, epoch, tier, prev and hash are assigned here. */
export interface NewEvent {
  id: string;
  command_id: string | null;
  ts: number;
  actor: string;
  sponsor: string | null;
  run: string | null;
  kind: Kind;
  subject: string;
  body: Record<string, unknown>;
  v: number;
  cost_micros: number | null;
}

/** Position of the first event of a new epoch; prev is the epoch's snapshot hash. */
export interface EpochStart { epoch: number; seq: number; prev: string }

export async function sealEvent(
  roomId: string,
  previous: Head | null,
  ev: NewEvent,
  cmdDigest: string | null,
  start?: EpochStart,
): Promise<EventRow> {
  const pos = start ?? (previous
    ? { epoch: previous.epoch, seq: previous.seq + 1, prev: previous.hash }
    : { epoch: 0, seq: 1, prev: GENESIS });
  const row: UnsealedEvent = {
    seq: pos.seq, epoch: pos.epoch, id: ev.id, command_id: ev.command_id, ts: ev.ts, actor: ev.actor,
    sponsor: ev.sponsor, run: ev.run, kind: ev.kind, subject: ev.subject, body: jcs(ev.body), v: ev.v,
    tier: tierFor(ev.kind), cost_micros: ev.cost_micros, prev: pos.prev, hash_v: HASH_V,
  };
  return EventRow.parse({ ...row, hash: await eventHash(roomId, cmdDigest, row) });
}

export interface ChainBreak { seq: number; field: "seq" | "prev" | "hash" | "anchor"; stored: string; expected: string }
export type VerifyResult = { ok: true; head: Head | null } | { ok: false; break: ChainBreak };
export interface VerifyOptions {
  /** Latest head published outside the RoomDO. Without it, verify only proves internal consistency. */
  anchor?: Head;
  /** Snapshot hash for each epoch after 0. */
  epochRoots?: Record<number, string>;
}

/** Walks rows in seq order and returns the first break. cmdDigestOf maps a command_id to its stored digest. */
export async function verifyChain(
  roomId: string,
  rows: readonly EventRow[],
  cmdDigestOf: (commandId: string | null) => string | null,
  opts: VerifyOptions = {},
): Promise<VerifyResult> {
  const fail = (seq: number, field: ChainBreak["field"], stored: string, expected: string): VerifyResult =>
    ({ ok: false, break: { seq, field, stored, expected } });
  let prev: EventRow | undefined;
  for (const row of rows) {
    if (prev && row.seq !== prev.seq + 1) return fail(row.seq, "seq", String(row.seq), String(prev.seq + 1));
    const expectedPrev = prev && prev.epoch === row.epoch
      ? prev.hash
      : row.epoch === 0 ? GENESIS : opts.epochRoots?.[row.epoch];
    if (expectedPrev === undefined) return fail(row.seq, "prev", row.prev, `<no root for epoch ${row.epoch}>`);
    if (row.prev !== expectedPrev) return fail(row.seq, "prev", row.prev, expectedPrev);
    const { hash, ...unsealed } = row;
    let recomputed: string;
    try { recomputed = await eventHash(roomId, cmdDigestOf(row.command_id), unsealed); }
    catch { recomputed = "<unhashable row>"; }
    if (recomputed !== hash) return fail(row.seq, "hash", hash, recomputed);
    prev = row;
  }
  const anchor = opts.anchor;
  if (anchor) {
    const at = rows.find((r) => r.epoch === anchor.epoch && r.seq === anchor.seq);
    if (!at || at.hash !== anchor.hash) return fail(anchor.seq, "anchor", at?.hash ?? "<row missing>", anchor.hash);
  }
  return { ok: true, head: prev ? { epoch: prev.epoch, seq: prev.seq, hash: prev.hash } : null };
}

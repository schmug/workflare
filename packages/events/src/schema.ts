// ADR-3 (amended 2026-09-25) row shapes. The plan doc's SQL is authoritative; keep these in step with it.
import { z } from "zod";

export const GENESIS = "";

/** Kinds M1 writes. ADR-3 lists ~46; add the rest with the milestones that write them. */
export const M1_KINDS = [
  "room.created", "member.joined", "member.left", "member.passkeys_reset",
  "message.posted", "message.edited", "message.deleted",
  "run.started", "run.model_called", "run.tool_called", "run.tool_returned", "run.output",
  "run.paused", "run.resumed", "run.stopped", "run.finished",
  "drift.suspected", "drift.cleared",
  "decision.requested", "decision.resolved",
  "command.rejected",
  "grant.issued", "grant.revoked",
  "doc.created", "doc.snapshotted",
  "folder.created", "folder.renamed", "doc.moved",
] as const;
export type Kind = (typeof M1_KINDS)[number];

/** Commands clients send (imperative) and the event each one appends when applied (past tense). */
export const COMMAND_EVENTS = {
  "member.add": "member.joined",
  "member.remove": "member.left",
  "message.post": "message.posted",
  "run.start": "run.started",
  "model.call": "run.model_called",
  "tool.call": "run.tool_called",
  "tool.return": "run.tool_returned",
  "output.emit": "run.output",
  "run.pause": "run.paused",
  "run.resume": "run.resumed",
  "run.stop": "run.stopped",
  "run.finish": "run.finished",
  "decision.request": "decision.requested",
  "decision.resolve": "decision.resolved",
  "doc.create": "doc.created",
  "folder.create": "folder.created",
  "folder.rename": "folder.renamed",
  "doc.move": "doc.moved",
} as const satisfies Record<string, Kind>;
export type CommandKind = keyof typeof COMMAND_EVENTS;

export const TIERS = ["decide", "know", "routine"] as const;
export type Tier = (typeof TIERS)[number];

/** v0 tier rule table (ADR-3 rule 3). Tier is fixed at write time, so a change here affects new rows only. */
const TIER: Record<Kind, Tier> = {
  "decision.requested": "decide", "decision.resolved": "know",
  "room.created": "know", "member.joined": "know", "member.left": "know", "member.passkeys_reset": "know",
  "message.posted": "know", "message.edited": "routine", "message.deleted": "routine",
  "run.started": "know", "run.output": "know", "run.paused": "know", "run.stopped": "know", "run.finished": "know",
  "run.model_called": "routine", "run.tool_called": "routine", "run.tool_returned": "routine", "run.resumed": "routine",
  "drift.suspected": "know", "drift.cleared": "know",
  "command.rejected": "know",
  "grant.issued": "know", "grant.revoked": "know",
  "doc.created": "know", "doc.snapshotted": "routine",
  "folder.created": "know", "folder.renamed": "routine", "doc.moved": "routine",
};
export const tierFor = (kind: Kind): Tier => TIER[kind];

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** Principal ids. Always derived server-side (Access JWT, agent sign-in, or system:<name>). */
export const Actor = z.string().regex(/^(user|agent|system):[A-Za-z0-9._@:-]+$/);

export const EventRow = z.object({
  seq: z.int().positive(),
  epoch: z.int().nonnegative(),
  id: z.string().min(1),
  command_id: z.string().min(1).nullable(),
  ts: z.int().nonnegative(),
  actor: Actor,
  sponsor: z.string().min(1).nullable(),
  run: z.string().min(1).nullable(),
  kind: z.enum(M1_KINDS),
  subject: z.string().regex(/^[a-z]+:.+$/),
  body: z.string(),
  v: z.int().positive(),
  tier: z.enum(TIERS),
  cost_micros: z.int().nonnegative().nullable(),
  prev: z.union([z.literal(GENESIS), hex64]),
  hash_v: z.int().positive(),
  hash: hex64,
});
export type EventRow = z.infer<typeof EventRow>;

export const CommandRow = z.object({
  command_id: z.string().min(1),
  received_at: z.int().nonnegative(),
  actor: Actor,
  cmd_digest: hex64,
  key_id: z.string().min(1).nullable(),
  grant_id: z.string().min(1).nullable(),
  grant_rev: z.int().nonnegative().nullable(),
  sig: z.string().min(1).nullable(),
  outcome: z.enum(["applied", "rejected", "held"]),
});
export type CommandRow = z.infer<typeof CommandRow>;

// Agent commands (issue #34): the ten kinds only an agent: principal may send, each signed and grant-checked by
// RoomDO, and the strict body schema each must pass before it is applied.
// - Bodies hold ids, pointers, digests, codes and numbers only (ADR-3); a strict object refuses any other key.
// - A pointer allows at most one inner space ("npm test" is a fixture target), so prose can't pass as one.
// - The event body is the command body. model.call's cost_micros is also copied to the event's cost_micros column.
// - model.call's tokens and cost_micros are null when the provider reported no usage, never a guess; gateway_log_id is
//   AI Gateway's cf-aig-log-id for the call (issue #38).
// - output.emit may carry the output's text beside its body (issue #38); RoomDO keeps it outside the chain, like a
//   message's, and the body schema below never sees it.
// - Tightening a schema later only refuses new commands; events already in a log are never re-validated.
import { z } from "zod";
import type { CommandKind } from "./schema.ts";

export const AGENT_COMMANDS = [
  "run.start", "model.call", "tool.call", "tool.return", "output.emit",
  "run.pause", "run.resume", "run.stop", "run.finish", "decision.request",
] as const satisfies readonly CommandKind[];
export type AgentCommand = (typeof AGENT_COMMANDS)[number];

export const isAgentCommand = (kind: string): kind is AgentCommand => (AGENT_COMMANDS as readonly string[]).includes(kind);

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.int().nonnegative();
/** A reason or tool name: snake_case, like the reason codes on command.rejected. */
const code = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
/** A dotted action name, e.g. mail.send. */
const action = z.string().regex(/^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){1,3}$/);
/** A model id as the AI Gateway names it, e.g. workers-ai/default or workers-ai/@cf/meta/llama-3.1-8b-instruct.
 *  @ may only open a path segment, so an email address is not a model id. */
const model = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\/@?[A-Za-z0-9][A-Za-z0-9._:-]*)*$/);
/** What a tool acted on: a path, doc anchor or command line of at most two tokens. */
const target = z.string().max(128).regex(/^[A-Za-z0-9._:#+/-]+(?: [A-Za-z0-9._:#+/-]+)?$/);
/** What an output produced: <scheme>:<id>, e.g. deck:quarterly-review. */
const artifact = z.string().regex(/^[a-z]{1,16}:[A-Za-z0-9._#/-]{1,120}$/);
/** AI Gateway's log id for one call (the cf-aig-log-id header). */
const gatewayLogId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const AGENT_BODIES = {
  "run.start": z.strictObject({ brief_digest: hex64, budget_micros: count }),
  "model.call": z.strictObject({ model, tokens: count.nullable(), cost_micros: count.nullable(), gateway_log_id: gatewayLogId.nullable().optional() }),
  "tool.call": z.strictObject({ tool: code, target, args_digest: hex64 }),
  "tool.return": z.strictObject({ ok: z.boolean() }),
  "output.emit": z.strictObject({ artifact, digest: hex64 }),
  "run.pause": z.strictObject({ reason: code }),
  "run.resume": z.strictObject({}),
  "run.stop": z.strictObject({ reason: code }),
  "run.finish": z.strictObject({}),
  "decision.request": z.strictObject({ action, payload_digest: hex64, blast_radius: count, reversible: z.boolean() }),
} as const satisfies Record<AgentCommand, z.ZodType>;

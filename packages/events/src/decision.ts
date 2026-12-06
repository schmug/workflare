// Decisions (issue #83, M2 W2): an agent's decision.request pauses its run until the run's sponsor resolves it.
// - The agent sends the payload it wants approved beside the decision.request body; RoomDO keeps the payload outside the
//   chain and checks the body's payload_digest against decisionDigest() over {room, action, subject, payload}, where
//   subject is the command's subject (run:<id>). An approval names that digest and the grant revision the agent asked
//   under, so it approves exactly what was asked, under exactly that grant.
// - RoomDO computes the risk tier (riskTier) and stores it in the decision.requested body; neither the agent nor the
//   client sets it. Approving tier 1+ needs passkey step-up (issue #84): decision.resolve carries `step_up`, a WebAuthn
//   assertion over a challenge RoomDO bound to (sponsor, decision, payload_digest), and for tier 2 also the typed phrase.
// - decision.resolved {decision, outcome, payload_digest, grant_rev, step_up}: approved or denied by the sponsor,
//   expired by the room's alarm, or withdrawn when the run ends some other way while the decision waits. step_up is
//   "passkey" for an approval that passed step-up, else false. The assertion and phrase never enter the body.
import { z } from "zod";
import { jcs, sha256Hex } from "./hash.ts";

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

/** What a sponsor may answer. expired and withdrawn are the room's, never a person's. */
export const RESOLVE_OUTCOMES = ["approved", "denied"] as const;
export const DECISION_OUTCOMES = [...RESOLVE_OUTCOMES, "expired", "withdrawn"] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

/** decision.resolve's body. decision is the decision.request's command_id, as in its subject decision:<id>. */
export const DecisionResolveBody = z.strictObject({
  decision: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  outcome: z.enum(RESOLVE_OUTCOMES),
  payload_digest: hex64,
  grant_rev: z.int().positive(),
  // AuthenticationResponseJSON, parsed and checked by @simplewebauthn/server; the frame cap bounds its size.
  step_up: z.strictObject({ assertion: z.record(z.string(), z.unknown()), phrase: z.string().max(200).optional() }).optional(),
});
export type DecisionResolveBody = z.infer<typeof DecisionResolveBody>;

/** The payload an agent asks to act on: a JSON object, kept beside the chain like a message's text. */
export const DecisionPayload = z.record(z.string(), z.unknown());

/** sha256(JCS {room, action, subject, payload}): what an approval is bound to. */
export const decisionDigest = (d: { room: string; action: string; subject: string; payload: Record<string, unknown> }): Promise<string> =>
  sha256Hex(jcs({ room: d.room, action: d.action, subject: d.subject, payload: d.payload }));

export type RiskTier = 0 | 1 | 2;

/**
 * Risk tier v0, fixed at request time. 0: reversible and touching at most one thing. 2: irreversible and touching more
 * than one. 1: everything between. `action` doesn't raise the tier yet; a per-action floor can come with the policy
 * engine (M6), and a change here affects new requests only.
 */
export function riskTier(d: { action: string; blast_radius: number; reversible: boolean }): RiskTier {
  if (d.reversible && d.blast_radius <= 1) return 0;
  if (!d.reversible && d.blast_radius > 1) return 2;
  return 1;
}

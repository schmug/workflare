import type { UiEvent } from "./types.ts";

/** The log events the thread shows, in log order. An agent's reply is a run.output whose text rode along (#38); a
 *  run.output without text is an artifact, not a reply. A run.stopped shows only when it has a sponsor notice (issue #50);
 *  `notices` holds their `${run}@${ts}` keys. A member.passkeys_reset shows to everyone, so the room hears when a
 *  member's passkeys were replaced with their recovery code (issue #110). */
export function threadItems(log: UiEvent[], notices: Set<string>): UiEvent[] {
  return log.filter((e) => e.kind === "message.posted" || e.kind === "decision.requested"
    || (e.kind === "run.output" && e.text !== undefined)
    || (e.kind === "run.stopped" && notices.has(`${e.run}@${e.ts}`))
    || e.kind === "member.passkeys_reset");
}

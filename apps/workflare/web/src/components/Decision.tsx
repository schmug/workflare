import { useState } from "react";
import type { Decision } from "@workflare/views";
import { actionText, time } from "../format.ts";

export type Resolve = (d: Decision, outcome: "approved" | "denied", phrase?: string) => Promise<string>;

/** What a closed decision reads as. */
const CLOSED: Record<Exclude<Decision["state"], "pending">, string> = {
  approved: "Approved", denied: "Denied", expired: "Expired unanswered", withdrawn: "Withdrawn when the run ended",
};

/** What a refusal's reason code reads as; any other shows as the room's code. */
const REFUSED: Record<string, string> = {
  not_sponsor: "only its sponsor can decide",
  decision_closed: "it was already decided",
  decision_expired: "it expired",
  stale_grant_rev: "the agent's grant changed since it asked",
  grant_not_live: "the agent's grant is no longer live",
  step_up_required: "approving it needs a passkey",
  no_passkey: "you have no passkey yet. Add one under Passkeys in the left rail",
  passkeys_changed: "your passkeys just changed. Try again",
  cancelled: "the passkey prompt was cancelled",
  passkey_failed: "this browser couldn't use a passkey",
  step_up_invalid: "the passkey check didn't pass. Try again",
  step_up_mismatch: "the passkey check didn't pass. Try again",
  phrase_mismatch: "the typed phrase didn't match",
  step_up_unconfigured: "passkeys aren't set up on this server",
  no_step_up: "it doesn't need a passkey",
  range_held: "someone is editing that part of the doc. Try again when they move",
  proposal_stale: "that part of the doc changed after it was suggested, so it's being rejected",
  proposal_mismatch: "the suggested change doesn't match this decision",
  decision_applying: "its approval is still being applied to the doc. Try again in a minute",
  not_in_paragraph: "only paragraph text can be suggested",
  no_such_proposal: "the suggested change is gone",
  doc_unavailable: "the doc couldn't be reached. Try again",
  doc_too_large: "the doc is too large to take it",
};

/** What a refusal's reason code reads as; any other shows as the room's code. */
export const refusalText = (reason: string) => REFUSED[reason] ?? reason;

export const decisionTitle = (d: Decision) => `${d.agentName} wants to ${actionText(d.action || "act")}`;

/** The decision's risk in a few words: blast radius, reversibility and tier. */
export function riskText(d: Decision): string {
  return [
    d.blastRadius !== null ? `${d.blastRadius} affected` : null,
    d.reversible === false ? "can't be undone" : d.reversible ? "reversible" : null,
    d.tier !== null ? `tier ${d.tier}` : null,
  ].filter((x) => x !== null).join(" · ");
}

/** Why the viewer can't approve or deny, or null when they can. Only the sponsor gets live buttons; the room enforces
 *  the same rules, so this only spares a refused round trip. Approving tier 2 waits on the typed phrase (issue #84). */
export function blocked(d: Decision, canSend: boolean, phrase = ""): { approve: string | null; deny: string | null } {
  const both = !canSend ? "Read-only in demo mode"
    : d.grantRev === null ? "Asked before the room logged its grant revision; it will expire unanswered" : null;
  if (both) return { approve: both, deny: both };
  return { approve: d.tier === 2 && phrase !== d.action ? `Type ${d.action} to approve` : null, deny: null };
}

/** Whether approving needs the sponsor's passkey: anything but a recorded tier 0 (issue #84). */
export const needsPasskey = (d: Decision) => d.tier !== 0;

/** The doc a pending doc.edit decision would change (issue #87), or null for any other decision. */
export const editedDoc = (d: Decision): string | null => d.action === "doc.edit" && typeof d.payload?.["doc"] === "string" ? d.payload["doc"] : null;

/** Approve and Deny for the decision's sponsor; for anyone else, the decision's state only. A doc edit is approved only
 *  in the doc, where its digest-checked change shows as tracked changes (issue #88): here it gets Review in the doc and
 *  Deny, so an agent's summary alone never applies an edit nobody looked at. A tier 2 one keeps the typed phrase and
 *  passkey here, since the doc sends its sponsor back to this card for them. */
export function DecisionActions(props: { decision: Decision; viewer: string; onResolve?: Resolve; size?: "card" | "pane"; onOpenDoc?: (doc: string) => void }) {
  const d = props.decision;
  const [busy, setBusy] = useState<"approved" | "denied" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [phrase, setPhrase] = useState("");
  if (d.state !== "pending") {
    // The room rejects a doc edit whose part of the doc changed (issue #87); no person denied it.
    if (d.state === "denied" && d.resolved?.by === "system:decision") {
      return <p className="decision-state" role="status">Rejected automatically at {time(d.resolved.at)}: that part of the doc changed after it was suggested.</p>;
    }
    return <p className="decision-state" role="status">{CLOSED[d.state]}{d.resolved ? ` by ${d.resolved.by} at ${time(d.resolved.at)}` : ""}.</p>;
  }
  if (d.sponsor !== props.viewer) {
    return <p className="decision-state" role="status">Waiting on {d.sponsorName ?? "its sponsor"} to decide.</p>;
  }
  const why = blocked(d, props.onResolve !== undefined, phrase);
  const act = (outcome: "approved" | "denied") => {
    if (!props.onResolve || busy) return;
    setBusy(outcome);
    setNote(null);
    void props.onResolve(d, outcome, outcome === "approved" && d.tier === 2 ? phrase : undefined).then((r) => {
      setBusy(null);
      if (r !== "added") setNote(`Not ${outcome}: ${refusalText(r)}`);
    });
  };
  const btn = props.size === "pane" ? "btn" : "btn btn-small";
  const doc = editedDoc(d);
  if (doc !== null && d.tier !== 2) {
    return (
      <div className="decision-actions">
        {props.onOpenDoc && <button type="button" className={`${btn} btn-primary`} onClick={() => props.onOpenDoc!(doc)}>Review in the doc</button>}
        <button type="button" className={btn} disabled={why.deny !== null || busy !== null} onClick={() => act("denied")}
          {...(why.deny ? { title: why.deny } : {})}>{busy === "denied" ? "Denying…" : "Deny"}</button>
        <p className="decision-note" role="status">{note ?? "Deny stops the run. Accept the edit in the doc, where it shows as a tracked change."}</p>
      </div>
    );
  }
  return (
    <div className="decision-actions">
      {d.tier === 2 && (
        <label className="decision-phrase">
          <span>Can't be undone and reaches {d.blastRadius ?? "many"}. Type <code>{d.action}</code> to approve.</span>
          <input type="text" value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" spellCheck={false} disabled={busy !== null} />
        </label>
      )}
      <button type="button" className={`${btn} btn-primary`} disabled={why.approve !== null || busy !== null} onClick={() => act("approved")}
        {...(why.approve ? { title: why.approve } : {})}>{busy === "approved" ? "Approving…" : needsPasskey(d) ? "Approve with passkey" : "Approve"}</button>
      <button type="button" className={btn} disabled={why.deny !== null || busy !== null} onClick={() => act("denied")}
        {...(why.deny ? { title: why.deny } : {})}>{busy === "denied" ? "Denying…" : "Deny"}</button>
      <p className="decision-note" role="status">{note ?? (needsPasskey(d) ? "Deny stops the run. Approve asks for your passkey, then lets it go on as asked."
        : "Deny stops the run. Approve lets it go on as asked.")}</p>
    </div>
  );
}

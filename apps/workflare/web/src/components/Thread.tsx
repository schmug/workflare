import { useEffect, useState } from "react";
import type { Decision, lapsedGrants, Roster, stopNotices } from "@workflare/views";
import type { UiEvent } from "../types.ts";
import { time } from "../format.ts";
import { RENEWABLE_AGENT } from "../api.ts";
import { MAX_TEXT_BYTES, textBytes } from "../message.ts";
import { threadItems } from "../thread.ts";
import { DecisionActions, decisionTitle, riskText, type Resolve } from "./Decision.tsx";

/** What the sender reads when a message isn't sent; other reasons show as the room's code, as AddMember does. */
const REFUSED: Record<string, string> = {
  text_too_long: `it's over the ${MAX_TEXT_BYTES.toLocaleString()}-byte limit`,
  frame_too_large: "it's too long once encoded; try fewer quotes, backslashes or control characters",
};

/** Whether `text` @mentions Lark as a whole word, as the agent reads its mentions. */
const LARK = new RegExp(`(?<![A-Za-z0-9_@.-])@${RENEWABLE_AGENT.slice(6)}(?![A-Za-z0-9_-])`);

/** What a stop's reason code reads as in the sponsor's notice. */
const STOP_REASONS: Record<string, string> = { stopped_by_member: "", member_left: " when a member left the room" };

export function Thread(props: {
  room: string; log: UiEvent[]; roster: Roster; notices: ReturnType<typeof stopNotices>; lapsed: ReturnType<typeof lapsedGrants>; live: boolean;
  onSend?: (text: string, doc?: string) => Promise<string>; onRenew?: () => Promise<void>;
  /** The doc open in the work pane: each message names it, so Lark can read and edit it (issue #88). */
  openDoc?: { id: string; title: string } | null;
  decisions: Decision[]; viewer: string; onResolve?: Resolve; onOpen: (decision: Decision) => void; onOpenDoc?: (doc: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [renew, setRenew] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  // Renew stays pending after a 204 until the fresh grant.issued arrives on the socket and the notice goes, so a
  // second press can't issue a second grant. Only a refusal re-enables it here.
  const lapsedNow = props.lapsed.length > 0;
  useEffect(() => { if (!lapsedNow) setRenew({ busy: false, error: null }); }, [lapsedNow]);
  const renewNow = () => {
    if (!props.onRenew || renew.busy) return;
    setRenew({ busy: true, error: null });
    props.onRenew().catch((e: unknown) => setRenew({ busy: false, error: e instanceof Error ? e.message : String(e) }));
  };
  const size = textBytes(draft.trim());
  const submit = () => {
    const text = draft.trim();
    if (!text || !props.onSend || size > MAX_TEXT_BYTES) return;
    setDraft("");
    setNote(null);
    // On refusal, put the text back unless something new has been typed since.
    void props.onSend(text, props.openDoc?.id).then((outcome) => {
      if (outcome === "added") return;
      setNote(`Not sent: ${REFUSED[outcome] ?? outcome}`);
      setDraft((d) => (d === "" ? text : d));
    });
  };
  const nameOf = (id: string) => props.roster.people.find((p) => p.id === id)?.name ?? props.roster.agents.find((a) => a.id === id)?.name ?? id;
  // A run.stopped shows only as the sponsor's notice (issue #50), never to the person who stopped it.
  const notice = new Map(props.notices.map((n) => [`${n.run}@${n.ts}`, n]));
  const items = threadItems(props.log, new Set(notice.keys()));
  const decision = new Map(props.decisions.map((d) => [`decision:${d.id}`, d]));
  return (
    <section className="thread" aria-label={`Conversation in ${props.room}`}>
      <header className="pane-head"><h1>{props.room}</h1><span className="pane-meta">{props.live ? "live" : "demo"}</span></header>
      <ol className="thread-items">
        {items.length === 0 && <li className="empty">No messages yet. Say something to start the room's log.</li>}
        {items.map((e) => {
          if (e.kind === "run.stopped") {
            const n = notice.get(`${e.run}@${e.ts}`)!;
            return (
              <li key={e.seq} className="card card-notice" role="note">
                <span className="dot dot-idle" aria-hidden="true" />
                <div>
                  <p className="card-title">{n.by} stopped {n.agent}'s run{STOP_REASONS[n.reason] ?? ` (${n.reason})`}</p>
                  <p className="card-meta">You sponsor {n.agent} · stopped {time(n.ts)}</p>
                </div>
              </li>
            );
          }
          if (e.kind === "member.passkeys_reset") {
            const removed = (() => { try { return (JSON.parse(e.body) as { removed?: unknown }).removed; } catch { return undefined; } })();
            return (
              <li key={e.seq} className="card card-notice" role="note">
                <span className="dot dot-idle" aria-hidden="true" />
                <div>
                  <p className="card-title">{nameOf(e.subject)} replaced their passkeys using their recovery code</p>
                  <p className="card-meta">
                    {typeof removed === "number" ? `${removed} old passkey${removed === 1 ? "" : "s"} removed · ` : ""}{time(e.ts)}
                  </p>
                </div>
              </li>
            );
          }
          const d = e.kind === "decision.requested" ? decision.get(e.subject) : undefined;
          if (d) {
            return (
              <li key={e.seq} className={`card card-decision${d.state === "pending" ? "" : " is-closed"}`} aria-label={`Decision: ${decisionTitle(d)}`}>
                <span className={`dot ${d.state === "pending" ? "dot-needs" : "dot-idle"}`} aria-hidden="true" />
                <div>
                  <p className="card-title">{decisionTitle(d)}</p>
                  <p className="card-meta">{riskText(d)}</p>
                  <DecisionActions decision={d} viewer={props.viewer} {...(props.onResolve ? { onResolve: props.onResolve } : {})}
                    {...(props.onOpenDoc ? { onOpenDoc: props.onOpenDoc } : {})} />
                  <p className="card-meta card-foot">
                    {d.sponsorName ? `authorized by ${d.sponsorName} · ` : ""}asked {time(d.requestedAt)}
                    {" · "}<button type="button" className="link" onClick={() => props.onOpen(d)}>Open it</button>
                  </p>
                </div>
              </li>
            );
          }
          const agent = e.actor.startsWith("agent:");
          return (
            <li key={e.seq} className={agent ? "card card-agent" : "message"}>
              <span className={`avatar ${agent ? "avatar-agent" : "avatar-person"}`} aria-hidden="true" />
              <div>
                <p className="message-who">{nameOf(e.actor)} <time dateTime={new Date(e.ts).toISOString()}>{time(e.ts)}</time></p>
                <p className="message-text">{e.text ?? ""}</p>
              </div>
            </li>
          );
        })}
      </ol>
      {props.lapsed.map((g) => (
        <div key={g.agent} className="grant-lapsed" role="alert">
          <p>{g.name}'s permission to act here lapsed at {time(g.lapsedAt)}, so it won't answer your mentions until you renew it.{renew.error && ` Couldn't renew: ${renew.error}.`}</p>
          {props.onRenew && <button type="button" onClick={renewNow} disabled={renew.busy}>{renew.busy ? "Renewing…" : `Renew ${g.name}`}</button>}
        </div>
      ))}
      <form className="composer" onSubmit={(ev) => { ev.preventDefault(); submit(); }}>
        <label className="visually-hidden" htmlFor="composer-input">Message</label>
        <input id="composer-input" value={draft} onChange={(ev) => { setDraft(ev.target.value); setNote(null); }} placeholder={props.onSend ? "Message, or @ an agent…" : "Demo mode is read-only"} disabled={!props.onSend} aria-invalid={size > MAX_TEXT_BYTES} aria-describedby="composer-note" />
        <p id="composer-note" className="composer-note" role="status">
          {size > MAX_TEXT_BYTES ? `Too long to send: ${size.toLocaleString()} of ${MAX_TEXT_BYTES.toLocaleString()} bytes.`
            : note ?? (props.openDoc && LARK.test(draft) ? `Lark will see: ${props.openDoc.title}` : null)}
        </p>
      </form>
    </section>
  );
}

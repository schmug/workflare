import { useState } from "react";
import type { Decision, runDetail } from "@workflare/views";
import { clip, minutes, time, usd } from "../format.ts";
import { DecisionActions, decisionTitle, editedDoc, type Resolve } from "./Decision.tsx";

type Detail = ReturnType<typeof runDetail>;

export function RunDetail(props: {
  detail: Detail | null; now: number; onStop?: (run: string) => Promise<string>;
  /** The run's latest decision, if it has one (issue #85). */
  decision: Decision | null; viewer: string; onResolve?: Resolve;
  /** For a doc.edit decision (issue #87): the doc's title, and opening the doc where it shows as tracked changes. */
  docTitle?: (doc: string) => string | null; onOpenDoc?: (doc: string) => void;
}) {
  const d = props.detail;
  const [stopping, setStopping] = useState<{ run: string; note: string | null } | null>(null);
  if (!d) {
    return (
      <section className="run-pane" aria-label="Agents">
        <header className="pane-head"><h2>Agents</h2></header>
        <p className="empty">Select an agent in the rail or a lane in the timeline to see what it's doing.</p>
      </section>
    );
  }
  const stop = () => {
    if (!props.onStop) return;
    const run = d.run;
    setStopping({ run, note: null });
    void props.onStop(run).then((outcome) => setStopping(outcome === "added" ? null : { run, note: `Not stopped: ${outcome}` }));
  };
  const busy = stopping?.run === d.run && stopping.note === null;
  const lastOutput = d.lastOutputAt === null ? "no output yet" : `last output ${minutes(props.now - d.lastOutputAt)} ago`;
  const spent = d.unreportedCost > 0 ? `${usd(d.spentMicros)} + unreported` : usd(d.spentMicros);
  return (
    <section className="run-pane" aria-label={`${d.agent}'s run`}>
      <header className="pane-head">
        <h2>{d.agent}</h2>
        <span className="pane-meta">{d.startedAt !== null ? `started ${time(d.startedAt)}` : ""}{d.sponsor ? ` by ${d.sponsor}` : ""}{d.ended ? ` · ${d.ended.kind} ${time(d.ended.at)}` : ""}</span>
      </header>
      {props.decision && <DecisionPane decision={props.decision} viewer={props.viewer} {...(props.onResolve ? { onResolve: props.onResolve } : {})}
        {...(props.docTitle ? { docTitle: props.docTitle } : {})} {...(props.onOpenDoc ? { onOpenDoc: props.onOpenDoc } : {})} />}
      <dl className={`run-stats${d.state === "drift" ? " is-drift" : ""}`}>
        <div><dt>Calls</dt><dd title={`${d.toolCalls} tool, ${d.modelCalls} model`}>{d.calls}</dd></div>
        <div><dt>Outputs</dt><dd>{d.outputs}</dd></div>
        <div><dt>Spent</dt><dd>{spent}</dd></div>
        <div className="run-last-output"><dt>Output</dt><dd>{lastOutput}</dd></div>
      </dl>
      {d.repeated.length > 0 && (
        <div className="run-block">
          <h3>Repeated calls</h3>
          <ul className="run-repeats">
            {d.repeated.map((r) => <li key={r.target}><code>{r.target}</code> {r.count}×</li>)}
          </ul>
        </div>
      )}
      {d.lastOutputText !== null && (
        <div className="run-block">
          <h3>Last output</h3>
          <p className="run-output">{clip(d.lastOutputText)}</p>
        </div>
      )}
      {(d.toolCalls > 0 || d.modelCalls === 0) && (
        <div className="run-block">
          <h3>Last three tool calls</h3>
          <ol className="run-calls">
            {d.lastCalls.map((c) => <li key={c.ts}><time>{time(c.ts)}</time> <span>{c.tool}</span> <code>{c.target}</code></li>)}
          </ol>
        </div>
      )}
      {d.modelCalls > 0 && (
        <div className="run-block">
          <h3>Last three model calls</h3>
          <ol className="run-calls run-models">
            {d.lastModelCalls.map((c) => <li key={c.ts}><time>{time(c.ts)}</time> <code>{c.model}</code> <span>{c.costMicros === null ? "cost not reported" : usd(c.costMicros)}</span></li>)}
          </ol>
        </div>
      )}
      {d.actions.length > 0 && (
        <div className="run-actions">
          <button type="button" className="btn btn-primary" disabled title="Arrives with agent wiring">Watch it</button>
          <button type="button" className="btn" disabled title="Arrives with agent wiring">Ask what it's doing</button>
          <button type="button" className="btn btn-stop" disabled={!props.onStop || busy} onClick={stop} {...(props.onStop ? {} : { title: "Read-only in demo mode" })}>{busy ? "Stopping…" : "Stop it"}</button>
          <p className="run-note" role="status">{stopping?.run === d.run && stopping.note ? stopping.note : `${d.sponsor ?? "Its sponsor"} authorized this run and will be told if you stop it.`}</p>
        </div>
      )}
      {d.stopped && <p className="run-stopped" role="status">Stopped by {d.stopped.by} at {time(d.stopped.at)}.</p>}
    </section>
  );
}

/** The full decision: what the agent asked, how far it reaches, and exactly what an approval is bound to. */
function DecisionPane(props: { decision: Decision; viewer: string; onResolve?: Resolve; docTitle?: (doc: string) => string | null; onOpenDoc?: (doc: string) => void }) {
  const d = props.decision;
  const doc = editedDoc(d);
  return (
    <div className={`run-block decision-pane${d.state === "pending" ? " is-pending" : ""}`} aria-label="Decision">
      <h3>{d.state === "pending" ? "Waiting on a decision" : "Decision"}</h3>
      <p className="decision-title">{decisionTitle(d)}</p>
      <dl className="decision-facts">
        <div><dt>Action</dt><dd><code>{d.action}</code></dd></div>
        <div><dt>Tier</dt><dd>{d.tier ?? "not recorded"}</dd></div>
        <div><dt>Blast radius</dt><dd>{d.blastRadius === null ? "not given" : `${d.blastRadius} affected`}</dd></div>
        <div><dt>Reversible</dt><dd className={d.reversible === false ? "is-attention" : ""}>{d.reversible === null ? "not given" : d.reversible ? "yes" : "no, can't be undone"}</dd></div>
        <div><dt>Payload digest</dt><dd><code className="digest">{d.payloadDigest}</code></dd></div>
        <div><dt>Grant revision</dt><dd>{d.grantRev ?? "not recorded"}</dd></div>
        <div><dt>Asked</dt><dd>{time(d.requestedAt)}{d.sponsorName ? `, of ${d.sponsorName}` : ""}</dd></div>
      </dl>
      {doc !== null && (
        <p className="decision-doc">
          A suggested edit to <strong>{props.docTitle?.(doc) ?? "a doc"}</strong>. It shows in the doc as tracked changes.
          {props.onOpenDoc && <> <button type="button" className="link" onClick={() => props.onOpenDoc!(doc)}>Open the doc</button></>}
        </p>
      )}
      <DecisionActions decision={d} viewer={props.viewer} size="pane" {...(props.onResolve ? { onResolve: props.onResolve } : {})}
        {...(props.onOpenDoc ? { onOpenDoc: props.onOpenDoc } : {})} />
    </div>
  );
}

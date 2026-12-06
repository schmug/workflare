import type { statusLine, timeline } from "@workflare/views";
import { minutes, time, usd } from "../format.ts";

type Status = ReturnType<typeof statusLine>;
const SEGMENT_TITLE = { output: "produced output", running: "working", activity: "ran without producing", waiting: "waiting on a decision", idle: "idle" } as const;
type Lanes = ReturnType<typeof timeline>;

export function Drawer(props: {
  status: Status;
  lanes: Lanes;
  people: number[];
  now: number;
  open: boolean;
  onToggle: () => void;
  selected: string | null;
  onSelect: (agentId: string) => void;
}) {
  const s = props.status;
  return (
    <section className={`drawer${props.open ? " is-open" : ""}`} aria-label="Status and timeline">
      <button type="button" className="statusline" onClick={props.onToggle} aria-expanded={props.open}>
        <span className="dot dot-running" aria-hidden="true" />
        <span>{s.running} running</span>
        <span className="status-attention">{s.waiting} waiting on you</span>
        <span className="status-quiet">{usd(s.spentMicros)} today</span>
        <span className="status-quiet">Supervising {s.supervising} of {s.budget}</span>
        <span className="meter" aria-hidden="true"><span style={{ width: `${Math.min(100, (s.supervising / s.budget) * 100)}%` }} /></span>
        <span className="status-toggle">{props.open ? "Hide timeline" : "Timeline"}</span>
      </button>
      {props.open && <Timeline {...props} />}
    </section>
  );
}

function Timeline(props: { lanes: Lanes; people: number[]; now: number; selected: string | null; onSelect: (id: string) => void }) {
  const starts = props.lanes.flatMap((l) => l.segments.map((g) => g.from));
  const t0 = starts.length ? Math.min(...starts) : props.now - 3_600_000;
  const span = Math.max(60_000, props.now - t0);
  const x = (ts: number) => `${((ts - t0) / span) * 100}%`;
  const w = (a: number, b: number) => `${Math.max(0.4, ((b - a) / span) * 100)}%`;
  const step = span > 3 * 3_600_000 ? 3_600_000 : span > 45 * 60_000 ? 15 * 60_000 : 5 * 60_000;
  const axis: number[] = [];
  for (let t = Math.ceil(t0 / step) * step; t <= props.now; t += step) axis.push(t);
  return (
    <div className="timeline">
      <ul className="lanes">
        {props.lanes.map((lane) => (
          <li key={lane.id} className={`lane${props.selected === lane.id ? " is-selected" : ""}`}>
            <button type="button" className="lane-name" onClick={() => props.onSelect(lane.id)}>{lane.name}</button>
            <div className="lane-track">
              {lane.segments.map((g) => (
                <span
                  key={`${g.kind}-${g.from}`}
                  className={`seg seg-${g.kind}`}
                  style={{ left: x(g.from), width: w(g.from, g.to) }}
                  title={`${SEGMENT_TITLE[g.kind]} · ${time(g.from)}–${time(g.to)}`}
                >
                  {g.ticks.map((t) => <i key={t} className="tick" style={{ left: `${((t - g.from) / Math.max(1, g.to - g.from)) * 100}%` }} />)}
                </span>
              ))}
              {lane.segments.filter((g) => g.kind === "activity" && g.to - g.from >= 10 * 60_000).map((g) => (
                <span key={`label-${g.from}`} className="seg-label" style={{ left: `calc(${x(g.to)} + 6px)` }}>{minutes(g.to - g.from)}, no output</span>
              ))}
            </div>
          </li>
        ))}
        <li className="lane lane-people">
          <span className="lane-name">People</span>
          <div className="lane-track">{props.people.map((t) => <i key={t} className="person-mark" style={{ left: x(t) }} />)}</div>
        </li>
      </ul>
      <div className="axis" aria-hidden="true">
        {axis.map((t) => <span key={t} style={{ left: x(t) }}>{time(t)}</span>)}
        <span className="axis-now" style={{ left: "100%" }}>now</span>
      </div>
      <p className="legend">Solid bars produced output. Hollow bars with ticks ran without producing anything.</p>
    </div>
  );
}

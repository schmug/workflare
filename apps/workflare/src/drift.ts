// Drift scoring on RoomDO's alarm (issue #37; plan doc M1 "Drift scorer v0"). Reads the room's SQL only: RoomDO calls
// this inside its queue, then seals, commits and broadcasts the result, so scoring never interleaves with an append.
// - Only runs in state 'running' are scored. A paused run is waiting on someone else (Kestrel and Thrush wait on a
//   decision), so it isn't drifting; its DriftState is kept and scoring resumes with the run.
// - Each run's DriftState lives in the `drift` table, so hysteresis survives eviction.
// - Emitted events are actor system:drift, command_id null, the run's run and its agent's sponsor, subject run:<id>,
//   and evaluate()'s body: the score and its four signals, numbers only.
// - Reads are capped by DRIFT_RUNS_PER_ALARM and DRIFT_EVENTS_PER_RUN (limits.ts). Runs are picked off RoomDO's
//   drift_queue index (running runs only, least recently scored first), so selection never sorts every running run.
import { evaluate } from "@workflare/drift";
import type { NewEvent } from "@workflare/events";
import { uuidv7 } from "./ids.ts";
import { DRIFT_EVENTS_PER_RUN, DRIFT_RUNS_PER_ALARM } from "./limits.ts";

/** Up to `?` running runs, least recently scored first, read in order off the drift_queue_at index. */
export const DRIFT_SELECT = `SELECT r.id, a.sponsor, d.flagged, d.high_streak, d.last_eval_at FROM drift_queue q
  JOIN runs r ON r.id = q.run JOIN agents a ON a.principal = r.principal LEFT JOIN drift d ON d.run = q.run
  ORDER BY q.at, q.rowid LIMIT ?`;

export interface DriftRow { run: string; flagged: 0 | 1; high_streak: number; last_eval_at: number }

/** Scores up to DRIFT_RUNS_PER_ALARM running runs at `now`, least recently scored first, each on its latest
 *  DRIFT_EVENTS_PER_RUN events. Returns every scored run's next DriftState and the drift.* events to append. */
export function scoreRunning(sql: SqlStorage, now: number): { states: DriftRow[]; events: NewEvent[] } {
  const runs = sql.exec<{ id: string; sponsor: string; flagged: number | null; high_streak: number | null; last_eval_at: number | null }>(
    DRIFT_SELECT, DRIFT_RUNS_PER_ALARM).toArray();
  const states: DriftRow[] = [];
  const events: NewEvent[] = [];
  for (const r of runs) {
    const evs = sql.exec<{ kind: string; ts: number; body: string; cost_micros: number | null }>(
      "SELECT kind, ts, body, cost_micros FROM events WHERE run = ? ORDER BY seq DESC LIMIT ?", r.id, DRIFT_EVENTS_PER_RUN).toArray().reverse();
    const out = evaluate({ flagged: r.flagged === 1, highStreak: r.high_streak ?? 0, lastEvalAt: r.last_eval_at }, evs, now);
    states.push({ run: r.id, flagged: out.state.flagged ? 1 : 0, high_streak: out.state.highStreak, last_eval_at: now });
    if (out.emit) {
      events.push({ command_id: null, actor: "system:drift", sponsor: r.sponsor, run: r.id, v: 1, cost_micros: null,
        id: uuidv7(now), ts: now, kind: out.emit.kind, subject: `run:${r.id}`, body: out.emit.body });
    }
  }
  return { states, events };
}

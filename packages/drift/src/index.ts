// Drift scorer v0 (plan doc, M1 "Drift scorer v0"). Pure: a run's events in, a score and at most one
// drift.* event out. The caller evaluates every 60 s per active run and writes the emit as system:drift.
// Drift is measured against productive events only, never against activity (ADR-3 rule 1).
// Time a run spends paused (run.paused or decision.requested, until run.resumed) doesn't count toward no-output.
// Cost-since-output needs no discount: a paused run makes no model calls, so it spends nothing.

export interface RunEvent { kind: string; ts: number; body: string; cost_micros: number | null }

export interface Signals { noOutput: number; repetition: number; cost: number; errorLoop: number }

export interface DriftConfig {
  weights: Signals;
  noOutputMs: number;          // no-output reaches 1 after this long without a productive event
  costPerStepMicros: number;   // "cost of a normal step"; cost reaches 1 at this much spend without output
  repetitionWindow: number;    // last N tool calls inspected for repeated args digests
  errorLoopLen: number;        // this many trailing failed tool returns saturates the error loop
  flagAt: number;              // score at or above this counts toward flagging
  flagStreak: number;          // consecutive evaluations at or above flagAt before drift.suspected
  clearBelow: number;          // a flagged run clears on one evaluation below this
}

/** v0 defaults; they become per-project settings seeded from these values. */
export const DEFAULTS: DriftConfig = {
  weights: { noOutput: 0.35, repetition: 0.3, cost: 0.2, errorLoop: 0.15 },
  noOutputMs: 15 * 60_000,
  costPerStepMicros: 2_000_000,
  repetitionWindow: 10,
  errorLoopLen: 5,
  flagAt: 0.6,
  flagStreak: 2,
  clearBelow: 0.35,
};

export const PRODUCTIVE_KINDS: ReadonlySet<string> = new Set(["run.output", "proposal.created", "artifact.versioned", "message.posted"]);
/** A run is paused from one of these until run.resumed: it is waiting on someone else, so that time isn't drift. */
export const PAUSE_KINDS: ReadonlySet<string> = new Set(["run.paused", "decision.requested"]);

/** Milliseconds in [from, now] the run spent paused, by its pause and resume events (in ts order). */
function pausedSince(events: readonly RunEvent[], from: number, now: number): number {
  let total = 0;
  let pausedAt: number | null = null;
  for (const e of events) {
    if (PAUSE_KINDS.has(e.kind) && pausedAt === null) pausedAt = e.ts;
    else if (e.kind === "run.resumed" && pausedAt !== null) {
      total += Math.max(0, e.ts - Math.max(pausedAt, from));
      pausedAt = null;
    }
  }
  if (pausedAt !== null) total += Math.max(0, now - Math.max(pausedAt, from));
  return total;
}

const cap = (x: number) => Math.min(1, Math.max(0, x));
const field = (body: string, key: string): unknown => {
  try { return (JSON.parse(body) as Record<string, unknown>)[key]; } catch { return undefined; }
};

/** Scores one run's events (in ts order) as of `now`. */
export function scoreRun(events: readonly RunEvent[], now: number, cfg: DriftConfig = DEFAULTS): { score: number; signals: Signals } {
  let since = events[0]?.ts ?? now;
  for (const e of events) if (PRODUCTIVE_KINDS.has(e.kind)) since = e.ts;

  const spent = events.reduce((sum, e) => (e.ts > since && e.cost_micros ? sum + e.cost_micros : sum), 0);

  const calls = events.filter((e) => e.kind === "run.tool_called").map((e) => String(field(e.body, "args_digest") ?? ""));
  const seen = new Set<string>();
  const repeated = calls.map((d) => { const r = seen.has(d); seen.add(d); return r; });
  const window = repeated.slice(-cfg.repetitionWindow);

  let failures = 0;
  const returns = events.filter((e) => e.kind === "run.tool_returned");
  for (let i = returns.length - 1; i >= 0 && field(returns[i]!.body, "ok") === false; i--) failures++;

  const signals: Signals = {
    noOutput: cap((now - since - pausedSince(events, since, now)) / cfg.noOutputMs),
    repetition: window.length ? window.filter(Boolean).length / window.length : 0,
    cost: cap(spent / cfg.costPerStepMicros),
    errorLoop: cap(failures / cfg.errorLoopLen),
  };
  const w = cfg.weights;
  const score = signals.noOutput * w.noOutput + signals.repetition * w.repetition + signals.cost * w.cost + signals.errorLoop * w.errorLoop;
  return { score, signals };
}

export interface DriftState { flagged: boolean; highStreak: number; lastEvalAt: number | null }
export const initialState = (): DriftState => ({ flagged: false, highStreak: 0, lastEvalAt: null });

export type DriftKind = "drift.suspected" | "drift.cleared";

/** One hysteresis step: flag after flagStreak evaluations at or above flagAt; clear below clearBelow or on output. */
export function step(
  state: DriftState,
  input: { score: number; productiveSinceLastEval: boolean },
  cfg: DriftConfig = DEFAULTS,
): { state: DriftState; emit: DriftKind | null } {
  const next = { ...state };
  let emit: DriftKind | null = null;
  if (input.productiveSinceLastEval) {
    next.highStreak = 0;
    if (state.flagged) { next.flagged = false; emit = "drift.cleared"; }
  } else if (state.flagged) {
    if (input.score < cfg.clearBelow) { next.flagged = false; next.highStreak = 0; emit = "drift.cleared"; }
  } else if (input.score >= cfg.flagAt) {
    next.highStreak = state.highStreak + 1;
    if (next.highStreak >= cfg.flagStreak) { next.flagged = true; emit = "drift.suspected"; }
  } else {
    next.highStreak = 0;
  }
  return { state: next, emit };
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** Scores the run at `now`, advances the hysteresis state, and returns the drift event to write, if any. */
export function evaluate(state: DriftState, events: readonly RunEvent[], now: number, cfg: DriftConfig = DEFAULTS) {
  const { score, signals } = scoreRun(events, now, cfg);
  const productiveSinceLastEval = state.lastEvalAt !== null
    && events.some((e) => PRODUCTIVE_KINDS.has(e.kind) && e.ts > state.lastEvalAt! && e.ts <= now);
  const r = step(state, { score, productiveSinceLastEval }, cfg);
  const body = {
    score: round3(score),
    signals: { noOutput: round3(signals.noOutput), repetition: round3(signals.repetition), cost: round3(signals.cost), errorLoop: round3(signals.errorLoop) },
  };
  return { state: { ...r.state, lastEvalAt: now }, score, emit: r.emit ? { kind: r.emit, body } : null };
}

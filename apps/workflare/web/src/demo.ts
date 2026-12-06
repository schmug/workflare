// Dev-only data source: the Friday 3:42pm fixture folded client-side, with the real drift scorer in the loop.
// Loaded through a dynamic import behind import.meta.env.DEV, so it never reaches a production bundle.
import { evaluate, initialState, type DriftState } from "@workflare/drift";
import { COMMAND_EVENTS, riskTier } from "@workflare/events";
import { friday, MIN } from "@workflare/fixtures";
import type { RoomView, UiEvent } from "./types.ts";

export function demoRoom(untilMin = 18): RoomView {
  const s = friday();
  const evs: Omit<UiEvent, "seq">[] = s.steps.filter((st) => st.at <= untilMin * MIN).map((st) => ({
    ts: s.start_ts + st.at, kind: COMMAND_EVENTS[st.cmd.kind], actor: st.actor, run: st.run, sponsor: s.agents.find((a) => a.id === st.actor)?.sponsor ?? null,
    // A decision.request logs as the room writes it: under decision:<id>, with the room's tier and the grant revision.
    subject: st.cmd.kind === "decision.request" ? `decision:d${st.at}` : st.run ? `run:${st.run}` : `room:${s.room}`,
    body: JSON.stringify(st.cmd.kind === "decision.request"
      ? { ...st.cmd.body, risk_tier: riskTier(st.cmd.body as { action: string; blast_radius: number; reversible: boolean }), grant_rev: 1 }
      : st.cmd.body),
    cost_micros: typeof st.cmd.body["cost_micros"] === "number" ? st.cmd.body["cost_micros"] : null,
    ...(typeof st.cmd.body["text"] === "string" ? { text: st.cmd.body["text"] } : {}),
  }));
  for (const a of s.agents) {
    let state: DriftState = initialState();
    for (let m = 1; m <= untilMin; m++) {
      const now = s.start_ts + m * MIN;
      const r = evaluate(state, evs.filter((e) => e.run === a.run && e.ts <= now), now);
      state = r.state;
      if (r.emit) evs.push({ ts: now, kind: r.emit.kind, actor: "system:drift", run: a.run, subject: `run:${a.run}`, body: JSON.stringify(r.emit.body), cost_micros: null });
    }
  }
  const log = evs.sort((x, y) => x.ts - y.ts).map((e, i) => ({ ...e, seq: i + 1 }));
  return {
    org: "Cortech", room: s.room, viewer: "user:schmug", now: s.start_ts + untilMin * MIN, status: "demo", log,
    roster: { people: s.people, agents: s.agents.map(({ id, name, sponsor }) => ({ id, name, sponsor })) },
  };
}

// "Friday 3:42pm" (plan doc, M1 fixture). Generic demo data only. The scenario starts at 3:24pm, so
// 3:42pm is minute 18: Rook has made 23 tool calls, read package-lock.json three times, produced nothing
// for 18 minutes and spent $4.10. The runner replays `steps` as signed commands at real or accelerated speed.
import { COMMAND_EVENTS, type CommandKind } from "@workflare/events";

export const MIN = 60_000;

export interface Person { id: string; name: string }
export interface Agent { id: string; name: string; sponsor: string; run: string }
/** A decision.request step's `payload` rides beside its body (issue #83). Its body's payload_digest is a placeholder: the
 *  room's id and the run's are known only at replay, so the runner sends decisionDigest() over them in its place. */
export interface Step { at: number; actor: string; run: string | null; cmd: { kind: CommandKind; body: Record<string, unknown> }; payload?: Record<string, unknown> }
export interface Scenario { name: string; room: string; start_ts: number; people: Person[]; agents: Agent[]; steps: Step[] }

/** A stable fixture digest (FNV-1a, 64-bit hex, repeated to 64 chars). Not cryptographic: fixture data only. */
export function fixtureDigest(label: string): string {
  let h = 0xcbf29ce484222325n;
  for (const c of new TextEncoder().encode(label)) h = BigInt.asUintN(64, (h ^ BigInt(c)) * 0x100000001b3n);
  return h.toString(16).padStart(16, "0").repeat(4);
}

const people: Person[] = [
  { id: "user:schmug", name: "Schmug" }, { id: "user:dana", name: "Dana" },
  { id: "user:priya", name: "Priya" }, { id: "user:marcus", name: "Marcus" },
];
const agents: Agent[] = [
  { id: "agent:kestrel", name: "Kestrel", sponsor: "user:dana", run: "run-kestrel-1" },
  { id: "agent:thrush", name: "Thrush", sponsor: "user:dana", run: "run-thrush-1" },
  { id: "agent:wren", name: "Wren", sponsor: "user:schmug", run: "run-wren-1" },
  { id: "agent:heron", name: "Heron", sponsor: "user:priya", run: "run-heron-1" },
  { id: "agent:rook", name: "Rook", sponsor: "user:marcus", run: "run-rook-1" },
];

export function friday(): Scenario {
  const steps: Step[] = [];
  const add = (minute: number, actor: string, kind: CommandKind, body: Record<string, unknown> = {}, payload?: Record<string, unknown>) => {
    const a = agents.find((x) => x.id === actor);
    steps.push({ at: Math.round(minute * MIN), actor, run: a ? a.run : null, cmd: { kind, body }, ...(payload ? { payload } : {}) });
  };
  const tool = (minute: number, actor: string, t: string, target: string, ok = true) => {
    add(minute, actor, "tool.call", { tool: t, target, args_digest: fixtureDigest(`${t}:${target}`) });
    add(minute + 0.1, actor, "tool.return", { ok });
  };
  const model = (minute: number, actor: string, usdMicros: number) =>
    add(minute, actor, "model.call", { model: "workers-ai/default", tokens: Math.round(usdMicros / 50), cost_micros: usdMicros });

  // Rook: dependency upgrade that loops. A tool call every 45 s; repeats land at calls 14-16, so three of the
  // last ten are repeats from minute 13 on. $0.23/min for ten minutes, then $0.225/min: $4.10 by minute 18.
  add(0, "agent:rook", "run.start", { brief_digest: fixtureDigest("Upgrade dependencies and fix the failing build"), budget_micros: 10_000_000 });
  const rookTargets: Record<number, [string, string]> = {
    3: ["read", "package-lock.json"], 5: ["exec", "npm test"],
    14: ["read", "package-lock.json"], 15: ["exec", "npm test"], 16: ["read", "package-lock.json"],
  };
  for (let k = 1; k <= 23; k++) {
    const [t, target] = rookTargets[k] ?? ["read", `src/module-${k}.ts`];
    add(k * 0.75, "agent:rook", "tool.call", { tool: t, target, args_digest: fixtureDigest(`${t}:${target}`) });
  }
  for (let m = 1; m <= 18; m++) model(m - 0.5, "agent:rook", m <= 10 ? 230_000 : 225_000);

  // Heron: slow but productive; a slide every 3 minutes.
  add(0, "agent:heron", "run.start", { brief_digest: fixtureDigest("Build the quarterly review deck"), budget_micros: 5_000_000 });
  for (let m = 1; m <= 18; m++) { tool(m - 0.6, "agent:heron", "render", `slide-${m}`); model(m - 0.3, "agent:heron", 50_000); }
  for (let m = 3; m <= 18; m += 3) add(m, "agent:heron", "output.emit", { artifact: "deck:quarterly-review", digest: fixtureDigest(`slide-${m / 3}`) });

  // Wren: steady migration work with output every 4 minutes, and a last one at minute 18 after its last call, so
  // the replay ends on an output and Wren's open tail doesn't read as activity once the replay stops (issue #75).
  add(0, "agent:wren", "run.start", { brief_digest: fixtureDigest("Migrate the auth routes"), budget_micros: 8_000_000 });
  for (let m = 1; m <= 18; m++) { tool(m - 0.5, "agent:wren", "edit", `src/routes/auth-${m}.ts`); model(m - 0.2, "agent:wren", 120_000); }
  for (const m of [4, 8, 12, 16, 18]) add(m, "agent:wren", "output.emit", { artifact: "pr:auth-routes", digest: fixtureDigest(`auth-${m}`) });

  // Kestrel: finished the intake form and waits on review. A decision.request pauses its run (issue #83).
  add(0, "agent:kestrel", "run.start", { brief_digest: fixtureDigest("Finish the client intake form"), budget_micros: 3_000_000 });
  for (let m = 1; m <= 11; m++) { tool(m - 0.5, "agent:kestrel", "edit", `form:intake#field-${m}`); model(m - 0.2, "agent:kestrel", 60_000); }
  add(12, "agent:kestrel", "output.emit", { artifact: "form:intake", digest: fixtureDigest("intake-v1") });
  add(12.2, "agent:kestrel", "decision.request", { action: "form.publish", payload_digest: fixtureDigest("intake-v1"), blast_radius: 1, reversible: true },
    { form: "form:intake", version: fixtureDigest("intake-v1") });

  // Thrush: drafted a guide and asks to email it to 40 client contacts.
  add(0, "agent:thrush", "run.start", { brief_digest: fixtureDigest("Share the onboarding guide with clients"), budget_micros: 3_000_000 });
  for (let m = 1; m <= 15; m++) { tool(m - 0.5, "agent:thrush", "edit", `doc:onboarding-guide#section-${m}`); model(m - 0.2, "agent:thrush", 70_000); }
  add(15.5, "agent:thrush", "output.emit", { artifact: "doc:onboarding-guide", digest: fixtureDigest("guide-v3") });
  add(16, "agent:thrush", "decision.request", { action: "mail.send", payload_digest: fixtureDigest("guide-v3 to client-contacts"), blast_radius: 40, reversible: false },
    { doc: "doc:onboarding-guide", version: fixtureDigest("guide-v3"), to: "list:client-contacts" });

  // People.
  add(2, "user:dana", "message.post", { text: "Kestrel, I'll review the intake form after lunch." });
  add(9, "user:priya", "message.post", { text: "Heron, keep the deck to twelve slides." });
  add(17.5, "user:marcus", "message.post", { text: "Rook, what's blocking the build?" });

  steps.sort((a, b) => a.at - b.at);
  return { name: "Friday 3:42pm", room: "friday", start_ts: Date.UTC(2026, 8, 25, 19, 24), people, agents, steps };
}

/** The events one run's commands append, in the shape the drift scorer reads. RoomDO applies the same mapping. */
export function runEvents(s: Scenario, run: string): { kind: string; ts: number; body: string; cost_micros: number | null }[] {
  return s.steps.filter((st) => st.run === run).map((st) => ({
    kind: COMMAND_EVENTS[st.cmd.kind],
    ts: s.start_ts + st.at,
    body: JSON.stringify(st.cmd.body),
    cost_micros: typeof st.cmd.body["cost_micros"] === "number" ? st.cmd.body["cost_micros"] : null,
  }));
}

/** Wall-clock due times for replay. speed 60 plays the 18-minute scenario in 18 seconds. */
export function timeline(s: Scenario, opts: { startAt: number; speed: number }): (Step & { due: number })[] {
  return s.steps.map((st) => ({ ...st, due: opts.startAt + st.at / opts.speed }));
}

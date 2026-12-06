// Drives spike 4d for DURATION_MIN minutes. Usage: BASE=https://wf-spike-4d.<sub>.workers.dev K=<key> node driver.mjs
// Three sandboxes, all sleepAfter 3m:
//   d0  no process (control: proves sleepAfter fires in this setup)
//   d1  startProcess heartbeat, keepAlive off (the open question)
//   d2  startProcess heartbeat, keepAlive on
// Probes are >= 9 min apart, so any container that relies on request activity sleeps between them.
import fs from "node:fs";
const BASE = process.env.BASE, K = process.env.K;
const DURATION_MIN = +(process.env.DURATION_MIN || 60);
if (!BASE || !K) { console.error("set BASE and K"); process.exit(1); }
fs.mkdirSync("runs", { recursive: true });
const RUN = `runs/run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const out = fs.createWriteStream(RUN + ".jsonl", { flags: "a" });
const T0 = Date.now();
const t = () => +((Date.now() - T0) / 60000).toFixed(2);
const rec = (kind, data) => { const line = JSON.stringify({ tMin: t(), at: new Date().toISOString(), kind, ...data }); out.write(line + "\n"); console.log(line.slice(0, 400)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SB = {
  d0: { sleepAfter: "3m", process: false },
  d1: { sleepAfter: "3m", process: true },
  d2: { sleepAfter: "3m", keepAlive: "1", process: true },
};
const url = (op, name) => {
  const u = new URL("/" + op, BASE);
  u.searchParams.set("k", K); u.searchParams.set("sb", name); u.searchParams.set("sleepAfter", SB[name].sleepAfter);
  if (SB[name].keepAlive) u.searchParams.set("keepAlive", "1");
  return u.toString();
};

// One request, with a client-side timeout. The Worker may keep running after an abort.
async function call(op, name, timeoutMs = 90000) {
  const t0 = Date.now();
  try {
    const r = await fetch(url(op, name), { signal: AbortSignal.timeout(timeoutMs) });
    const txt = await r.text(); let body; try { body = JSON.parse(txt); } catch { body = txt.slice(0, 300); }
    return { status: r.status, ms: Date.now() - t0, body };
  } catch (e) { return { status: 0, ms: Date.now() - t0, err: String(e) }; }
}

// Retry with backoff until success or a 6-minute deadline. Records every attempt.
const BACKOFF_S = [5, 10, 20, 40, 60, 60, 60];
async function withRetry(op, name) {
  const t0 = Date.now(); const attempts = [];
  for (let i = 0; ; i++) {
    const r = await call(op, name);
    attempts.push({ status: r.status, ms: r.ms, err: r.err || (r.status !== 200 ? r.body?.error || r.body : undefined) });
    if (r.status === 200) return { ok: true, totalMs: Date.now() - t0, attempts, body: r.body };
    if (Date.now() - t0 > 6 * 60000 || i >= BACKOFF_S.length) return { ok: false, totalMs: Date.now() - t0, attempts };
    await sleep(BACKOFF_S[i] * 1000);
  }
}

const probes = { d0: [], d1: [], d2: [] };
async function probeAll(label) {
  for (const name of Object.keys(SB)) {
    const r = await withRetry("probe", name);
    const b = r.body || {};
    const p = { label, tMin: t(), ok: r.ok, totalMs: r.totalMs, tries: r.attempts.length, boot: b.boot, pid1Start: b.pid1Start, lastHb: b.lastHb, hbLines: b.hbLines, processes: b.processes, now: b.now };
    probes[name].push(p);
    rec("probe-" + name, { ...p, attempts: r.attempts.length > 1 ? r.attempts : undefined });
  }
}

function summarize() {
  const s = {};
  for (const [name, list] of Object.entries(probes)) {
    const boots = [...new Set(list.map((p) => p.boot).filter(Boolean))];
    const last = list[list.length - 1] || {};
    const [lastN, lastTs] = String(last.lastHb || "").split(" ").map(Number);
    s[name] = {
      config: SB[name],
      distinctBoots: boots.length,
      bootPerProbe: list.map((p) => `${p.label}@${p.tMin}:${(p.boot || "?").slice(0, 8)}`),
      hbLinesPerProbe: list.map((p) => p.hbLines),
      // heartbeat ran continuously iff the last file's count ~= its lifetime / 5 s
      lastFile: last.lastHb ? { lastN, lines: last.hbLines, secondsBehindNow: last.now - lastTs } : null,
      processesAtEnd: last.processes,
    };
  }
  return s;
}

let tornDown = false;
async function teardown() {
  if (tornDown) return; tornDown = true;
  for (const name of Object.keys(SB)) rec("destroy-" + name, await call("destroy", name));
}

async function main() {
  rec("run", { BASE: BASE.replace(/\/\/.*?\./, "//<worker>."), DURATION_MIN, file: RUN, SB });
  for (const name of Object.keys(SB)) rec("boot-" + name, await withRetry("boot", name));
  for (const name of Object.keys(SB)) if (SB[name].process) rec("pstart-" + name, await withRetry("pstart", name));
  const at = [1]; for (let m = 10; m < DURATION_MIN; m += 10) at.push(m);
  for (const m of at) {
    while (t() < m) await sleep(5000);
    await probeAll("m" + m);
  }
  while (t() < DURATION_MIN) await sleep(5000);
  await probeAll("final");
  const summary = summarize();
  fs.writeFileSync(RUN + "-summary.json", JSON.stringify({ probes, summary }, null, 2));
  rec("summary-written", { file: RUN + "-summary.json", summary });
  if (process.env.NO_TEARDOWN !== "1") await teardown();
  process.exit(0);
}
process.on("SIGINT", async () => { rec("sigint", {}); await teardown(); process.exit(1); });
main().catch(async (e) => { rec("fatal", { e: String(e && e.stack || e) }); await teardown(); process.exit(1); });

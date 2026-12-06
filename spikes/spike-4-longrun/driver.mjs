// Drives spike 4 for DURATION_MIN minutes. Usage: BASE=https://wf-spike-longrun.<sub>.workers.dev K=<key> node driver.mjs
import WebSocket from "ws";
import fs from "node:fs";
const BASE = process.env.BASE, K = process.env.K;
const DURATION_MIN = +(process.env.DURATION_MIN || 120);
if (!BASE || !K) { console.error("set BASE and K"); process.exit(1); }
fs.mkdirSync("runs", { recursive: true });
const RUN = `runs/run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const out = fs.createWriteStream(RUN + ".jsonl", { flags: "a" });
const T0 = Date.now();
const t = () => +((Date.now() - T0) / 60000).toFixed(2);
const rec = (kind, data) => { const line = JSON.stringify({ tMin: t(), at: new Date().toISOString(), kind, ...data }); out.write(line + "\n"); console.log(line.slice(0, 300)); };
const url = (p, q = {}) => { const u = new URL(p, BASE); u.searchParams.set("k", K); for (const [a, b] of Object.entries(q)) u.searchParams.set(a, b); return u.toString(); };
async function call(p, q, method = "GET") {
  const t0 = Date.now();
  try { const r = await fetch(url(p, q), { method }); const txt = await r.text(); let body; try { body = JSON.parse(txt); } catch { body = txt.slice(0, 500); } return { status: r.status, ms: Date.now() - t0, body }; }
  catch (e) { return { status: 0, ms: Date.now() - t0, err: String(e) }; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- terminal clients for room C ----
const clients = {};
function connect(name) {
  const ws = new WebSocket(url(`/t/c/ws`, { name }).replace(/^http/, "ws"));
  ws.binaryType = "arraybuffer";
  const st = clients[name] = clients[name] || { name, bytes: 0, frames: 0, ctl: [], closes: [], connects: 0, id: null, writer: null, lastByteAt: 0 };
  st.ws = ws;
  ws.on("open", () => { st.connects++; st.openAt = Date.now(); rec("client-open", { name, connects: st.connects }); });
  ws.on("message", (data, isBinary) => {
    if (isBinary) { st.bytes += data.byteLength; st.frames++; st.lastByteAt = Date.now(); return; }
    const m = JSON.parse(data.toString());
    if (m.type === "hello") { st.id = m.id; st.writer = m.writer; }
    if (m.type === "writer" || m.type === "roster") st.writer = m.writer;
    if (m.type === "denied" || m.type === "pty-closed" || m.type === "writer") rec("client-ctl", { name, m });
  });
  ws.on("close", (code, reason) => { const alive = Math.round((Date.now() - (st.openAt || Date.now())) / 1000); st.closes.push({ tMin: t(), code, aliveSec: alive }); rec("client-close", { name, code, reason: reason.toString(), aliveSec: alive }); if (!stopping) setTimeout(() => connect(name), 2000); });
  ws.on("error", (e) => rec("client-error", { name, e: String(e) }));
}
const send = (name, obj) => { const c = clients[name]; if (c && c.ws.readyState === 1) c.ws.send(JSON.stringify(obj)); };
const snap = () => Object.fromEntries(Object.values(clients).map((c) => [c.name, { bytes: c.bytes, frames: c.frames, connects: c.connects, closes: c.closes.length }]));

async function burst(label, n) {
  const before = snap(); const t0 = Date.now();
  const w = Object.values(clients).find((c) => c.id && c.id === c.writer) || clients.marcus;
  send(w.name, { type: "input", data: `seq 1 ${n}\r` });
  // wait until no bytes for 5s (or 180s max)
  let last = Date.now();
  while (Date.now() - t0 < 180000) { await sleep(1000); const mx = Math.max(...Object.values(clients).map((c) => c.lastByteAt)); if (mx > last) last = mx; if (Date.now() - last > 5000) break; }
  const after = snap();
  const delta = Object.fromEntries(Object.keys(after).map((k) => [k, { bytes: after[k].bytes - before[k].bytes, frames: after[k].frames - before[k].frames, closes: after[k].closes - before[k].closes }]));
  rec("burst", { label, n, writer: w.name, drainMs: last - t0, delta });
}

// ---- idle hibernation clients ----
const idle = {};
function idleConnect(mode) {
  const ws = new WebSocket(url(`/i/idle1/ws`, { mode }).replace(/^http/, "ws"));
  const st = idle[mode] = { mode, openAt: 0, closed: null, pongs: 0 };
  ws.on("open", () => { st.openAt = Date.now(); rec("idle-open", { mode }); });
  ws.on("message", (d) => { if (d.toString() === "pong") st.pongs++; });
  ws.on("pong", () => st.pongs++);
  ws.on("close", (code) => { st.closed = { tMin: t(), code, aliveSec: Math.round((Date.now() - st.openAt) / 1000) }; rec("idle-close", { mode, code, aliveSec: st.closed.aliveSec }); });
  ws.on("error", (e) => rec("idle-error", { mode, e: String(e) }));
  if (mode === "app") st.timer = setInterval(() => ws.readyState === 1 && ws.send("ping"), 60000);
  if (mode === "proto") st.timer = setInterval(() => ws.readyState === 1 && ws.ping(), 30000);
  st.ws = ws;
}

let stopping = false;
const schedule = [];
const at = (min, label, fn) => schedule.push({ min, label, fn, done: false });

async function main() {
  rec("run", { BASE: BASE.replace(/\/\/.*?\./, "//<worker>."), DURATION_MIN, file: RUN });
  rec("cold-1", await call("/cold", { sandbox: "sbx-cold" }));
  rec("cold-2-warm", await call("/cold", { sandbox: "sbx-cold" }));
  rec("start-A", await call("/t/a/start", { keepalive: "1", alarmSec: "30", sandbox: "sbx-a" }, "POST"));
  rec("start-B", await call("/t/b/start", { keepalive: "0", sandbox: "sbx-b" }, "POST"));
  rec("start-C", await call("/t/c/start", { keepalive: "1", alarmSec: "30", sandbox: "sbx-c" }, "POST"));
  rec("start-D", await call("/pstart", { sandbox: "sbx-d", sleepAfter: "5m" }));
  for (const m of ["silent", "app", "proto"]) idleConnect(m);
  for (const n of ["marcus", "schmug", "dana"]) { connect(n); await sleep(500); }
  await sleep(8000);
  rec("clients", { writer: clients.marcus.writer, ids: Object.fromEntries(Object.values(clients).map((c) => [c.name, c.id])) });
  send("dana", { type: "input", data: "echo dana-should-be-denied\r" });
  await burst("start", 200000);
  send("marcus", { type: "input", data: "echo typed-by-marcus\r" });

  for (const m of [3, 6, 12, 20, 30, 45, 60, 75, 90, 105, 118]) at(m, "probe-D", async () => rec("probe-D", await call("/pprobe", { sandbox: "sbx-d", sleepAfter: "5m" })));
  for (const m of [5, 11, 20, 35, 50, 65, 80, 95, 110]) at(m, "probe-B", async () => rec("probe-B", await call("/t/b/probe", { reason: "driver" }, "POST")));
  for (let m = 5; m < DURATION_MIN; m += 5) at(m, "report", async () => { for (const r of ["a", "b", "c"]) { const x = await call(`/t/${r}/report`); const b = x.body || {}; rec("report-" + r, { ms: x.ms, counts: b.counts, hb: b.hb && { count: b.hb.count, lastN: b.hb.lastN, secondsSinceLast: b.hb.secondsSinceLast, shellPids: b.hb.shellPids, gaps: (b.hb.gaps || []).length }, scroll: b.scroll, dbBytes: b.dbBytes }); } });
  for (let m = 7; m < DURATION_MIN; m += 5) at(m, "type", async () => { const w = Object.values(clients).find((c) => c.id && c.id === c.writer); if (w) send(w.name, { type: "input", data: `echo "keystroke from ${w.name} at ${t()}"\r` }); });
  for (const m of [20, 40, 60, 80, 100]) at(m, "handoff", async () => { const order = ["schmug", "dana", "marcus"]; const who = order[(m / 20 - 1) % 3]; send(who, { type: "claim" }); rec("claim", { who }); });
  for (const m of [15, 45, 75, 105]) at(m, "agentexec", async () => rec("agentexec-C", await call("/t/c/agentexec")));
  for (const m of [15, 30, 60, 90, 115]) at(m, "idle-report", async () => rec("idle-report", (await call("/i/idle1/report")).body));
  at(DURATION_MIN - 8, "burst-end", async () => burst("end", 200000));

  while (t() < DURATION_MIN) {
    for (const s of schedule) if (!s.done && t() >= s.min) { s.done = true; try { await s.fn(); } catch (e) { rec("sched-err", { label: s.label, e: String(e) }); } }
    await sleep(5000);
  }
  stopping = true;
  const finals = {};
  for (const r of ["a", "b", "c"]) finals[r] = (await call(`/t/${r}/report`)).body;
  finals.idle = (await call("/i/idle1/report")).body;
  finals.clients = Object.fromEntries(Object.values(clients).map((c) => [c.name, { bytes: c.bytes, frames: c.frames, connects: c.connects, closes: c.closes }]));
  finals.idleClients = Object.fromEntries(Object.values(idle).map((c) => [c.mode, { closed: c.closed, pongs: c.pongs }]));
  finals.finalProbeD = await call("/pprobe", { sandbox: "sbx-d", sleepAfter: "5m" });
  fs.writeFileSync(RUN + "-final.json", JSON.stringify(finals, null, 2));
  rec("final-written", { file: RUN + "-final.json" });
  if (process.env.NO_TEARDOWN !== "1") await teardown();
  process.exit(0);
}
async function teardown() {
  for (const r of ["a", "b", "c"]) rec("stop-" + r, await call(`/t/${r}/stop`, {}, "POST"));
  for (const s of ["sbx-d", "sbx-cold"]) rec("destroy-" + s, await call("/destroy", { sandbox: s }));
  for (const c of Object.values(clients)) try { c.ws.close(); } catch {}
  for (const c of Object.values(idle)) { clearInterval(c.timer); try { c.ws.close(); } catch {} }
}
process.on("SIGINT", async () => { stopping = true; rec("sigint", {}); await teardown(); process.exit(1); });
main();

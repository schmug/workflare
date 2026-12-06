// Spike 4 — long-running Sandbox sessions with a shared PTY (one writer, many watchers).
// Throwaway. Every endpoint requires ?k=<SPIKE_KEY>. Rooms self-reap after HARD_STOP_MIN.
import { getSandbox, Sandbox, proxyTerminal } from "@cloudflare/sandbox";
export { Sandbox };

const HARD_STOP_MIN = 150;
const SCROLL_CAP = 20 * 1024 * 1024;
const enc = new TextEncoder();
const dec = new TextDecoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BOOT_CMD = "cat /proc/sys/kernel/random/boot_id; cut -d' ' -f22 /proc/1/stat; date +%s";

async function containerId(sb) {
  const t0 = Date.now();
  const r = await sb.exec(BOOT_CMD);
  const [boot, pid1Start, now] = r.stdout.trim().split("\n");
  return { boot, pid1Start, now: +now, execMs: Date.now() - t0 };
}

export class TermRoom {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS ev (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, what TEXT, detail TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS hb (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, n INTEGER, ts INTEGER, pid TEXT, lpid TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS scroll (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, bytes INTEGER, chunk BLOB)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
    this.pty = null; this.ptyReady = false; this.lineBuf = ""; this.connecting = null; this.lastAttach = null;
    this.scrollBytes = this.get("scrollBytes") || 0;
    this.outFrames = 0; this.fanFrames = 0;
    this.log("DO-boot");
  }
  get(k) { const r = [...this.sql.exec("SELECT v FROM kv WHERE k=?", k)][0]; return r ? JSON.parse(r.v) : undefined; }
  set(k, v) { this.sql.exec("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, JSON.stringify(v)); }
  log(what, detail) { try { this.sql.exec("INSERT INTO ev(at,what,detail) VALUES(?,?,?)", Date.now(), what, detail == null ? null : String(detail).slice(0, 500)); } catch {} }
  sandbox() { const c = this.get("cfg"); return getSandbox(this.env.Sandbox, c.sandbox, c.sbOpts || {}); }
  clients() { return this.ctx.getWebSockets(); }
  broadcast(obj) { const s = typeof obj === "string" ? obj : JSON.stringify(obj); for (const ws of this.clients()) { try { ws.send(s); } catch {} } }
  roster() { return this.clients().map((w) => { try { return w.deserializeAttachment(); } catch { return null; } }).filter(Boolean); }

  async ensurePty(reason) {
    if (this.pty) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const cfg = this.get("cfg");
      if (!cfg) throw new Error("room not started");
      const sb = this.sandbox();
      if (!this.get("sessionCreated")) {
        try { await sb.createSession({ id: cfg.sessionId }); } catch (e) { this.log("createSession-err", e.message); }
        this.set("sessionCreated", true);
      }
      const t0 = Date.now();
      const res = await proxyTerminal(sb, cfg.sessionId,
        new Request("https://sandbox/ws/pty", { headers: { Upgrade: "websocket", Connection: "Upgrade" } }),
        { cols: 120, rows: 34 });
      if (!res.webSocket) throw new Error("proxyTerminal: no webSocket, status " + res.status);
      const ws = res.webSocket; ws.accept(); ws.binaryType = "arraybuffer";
      this.pty = ws; this.ptyReady = false;
      ws.addEventListener("message", (ev) => this.onPty(ev.data));
      ws.addEventListener("close", (e) => { this.log("pty-close", `code=${e.code} reason=${e.reason || ""}`); if (this.pty === ws) { this.pty = null; this.ptyReady = false; } this.broadcast({ type: "pty-closed", code: e.code }); });
      ws.addEventListener("error", (e) => this.log("pty-error", String((e && e.message) || e)));
      for (let i = 0; i < 150 && !this.ptyReady; i++) await sleep(100);
      this.log("pty-open", JSON.stringify({ reason, ms: Date.now() - t0, ready: this.ptyReady }));
    })();
    try { await this.connecting; } finally { this.connecting = null; }
  }

  onPty(data) {
    if (typeof data === "string") {
      if (data.includes('"ready"')) { try { this.pty.send(JSON.stringify({ type: "resize", cols: 120, rows: 34 })); } catch {} this.ptyReady = true; }
      else this.log("pty-ctl", data.slice(0, 200));
      return;
    }
    const bytes = data.byteLength || 0;
    this.outFrames++;
    if (this.scrollBytes < SCROLL_CAP) { try { this.sql.exec("INSERT INTO scroll(at,bytes,chunk) VALUES(?,?,?)", Date.now(), bytes, data); } catch (e) { this.log("scroll-err", e.message); } }
    this.scrollBytes += bytes;
    for (const ws of this.clients()) { try { ws.send(data); this.fanFrames++; } catch {} }
    const txt = this.lineBuf + dec.decode(data);
    const lines = txt.split("\n");
    this.lineBuf = lines.pop().slice(-2000);
    for (const line of lines) {
      let m = line.match(/HB (\d+) (\d+) (\d+) (\d+)/);
      if (m) { try { this.sql.exec("INSERT INTO hb(at,n,ts,pid,lpid) VALUES(?,?,?,?,?)", Date.now(), +m[1], +m[2], m[3], m[4]); } catch {} continue; }
      m = line.match(/ATTACH (\d+) (\S*) (\S+)/);
      if (m) { this.lastAttach = { at: Date.now(), shellPid: m[1], lastHbInFile: m[2], boot: m[3] }; this.log("attach-echo", JSON.stringify(this.lastAttach)); }
    }
  }

  async start(url, room) {
    const q = url.searchParams;
    const cfg = {
      room, sandbox: q.get("sandbox") || "sbx-" + room, sessionId: "human",
      keepalive: q.get("keepalive") === "1", alarmMs: (+q.get("alarmSec") || 30) * 1000,
      sbOpts: q.get("sleepAfter") ? { sleepAfter: q.get("sleepAfter") } : {},
    };
    this.set("cfg", cfg); this.set("startedAt", Date.now()); this.set("scrollBytes", 0);
    this.log("start", JSON.stringify(cfg));
    const t0 = Date.now();
    const cid = await containerId(this.sandbox());
    this.set("container0", cid); this.log("container", JSON.stringify({ ...cid, firstExecMs: Date.now() - t0 }));
    await this.ensurePty("start");
    await sleep(300);
    this.pty.send(enc.encode(`(n=0; while true; do n=$((n+1)); echo "HB $n $(date +%s) $$ $BASHPID"; echo "$n,$(date +%s),$$" >> /workspace/hb-${room}.log; sleep 5; done) &\r`));
    await this.ctx.storage.setAlarm(Date.now() + (cfg.keepalive ? cfg.alarmMs : HARD_STOP_MIN * 60000));
    return { cfg, container: cid, firstExecMs: Date.now() - t0 };
  }

  async probe(reason) {
    const cfg = this.get("cfg");
    const hadPty = !!this.pty; const t0 = Date.now();
    this.lastAttach = null;
    await this.ensurePty(reason);
    const ptyMs = Date.now() - t0;
    this.pty.send(enc.encode(`echo "ATTACH $$ $(tail -1 /workspace/hb-${cfg.room}.log 2>/dev/null || echo none) $(cat /proc/sys/kernel/random/boot_id)"\r`));
    for (let i = 0; i < 80 && !this.lastAttach; i++) await sleep(100);
    let cid = null; try { cid = await containerId(this.sandbox()); } catch (e) { cid = { err: e.message }; }
    const out = { reason, hadPty, ptyMs, attach: this.lastAttach, container: cid, container0: this.get("container0") };
    this.log("probe", JSON.stringify(out));
    return out;
  }

  async stop(why) {
    const cfg = this.get("cfg"); if (!cfg) return { stopped: false };
    cfg.stopped = true; this.set("cfg", cfg);
    await this.ctx.storage.deleteAlarm();
    try { this.pty && this.pty.close(1000, "stop"); } catch {}
    let destroyed = false; try { await this.sandbox().destroy(); destroyed = true; } catch (e) { this.log("destroy-err", e.message); }
    this.log("stop", `${why} destroyed=${destroyed}`);
    return { stopped: true, destroyed };
  }

  async alarm() {
    const cfg = this.get("cfg"); if (!cfg || cfg.stopped) return;
    const started = this.get("startedAt");
    if (Date.now() - started > HARD_STOP_MIN * 60000) { await this.stop("hard-stop"); return; }
    this.log("alarm", this.pty ? "pty-up" : "pty-down");
    if (!this.pty) { try { await this.probe("alarm-reattach"); } catch (e) { this.log("reattach-err", e.message); } }
    if (cfg.keepalive) await this.ctx.storage.setAlarm(Date.now() + cfg.alarmMs);
    else await this.ctx.storage.setAlarm(started + HARD_STOP_MIN * 60000 + 1000);
  }

  report() {
    const cfg = this.get("cfg"); const startedAt = this.get("startedAt"); const now = Date.now();
    const rel = (t) => (startedAt ? Math.round((t - startedAt) / 1000) : null);
    const evs = [...this.sql.exec("SELECT at, what, detail FROM ev ORDER BY seq")];
    const counts = {}; for (const e of evs) counts[e.what] = (counts[e.what] || 0) + 1;
    const hb = [...this.sql.exec("SELECT at, n, ts, pid, lpid FROM hb ORDER BY seq")];
    const gaps = []; for (let i = 1; i < hb.length; i++) { const g = Math.round((hb[i].at - hb[i - 1].at) / 1000); if (g > 20) gaps.push({ afterSec: rel(hb[i - 1].at), gapSec: g, nBefore: hb[i - 1].n, nAfter: hb[i].n }); }
    const scroll = [...this.sql.exec("SELECT count(*) c, coalesce(sum(bytes),0) b FROM scroll")][0];
    return {
      cfg, startedAt, elapsedMin: startedAt ? +((now - startedAt) / 60000).toFixed(1) : null,
      ptyUpInThisIsolate: !!this.pty, clients: this.roster(), writer: this.get("writer"),
      counts,
      events: evs.filter((e) => e.what !== "alarm" && e.what !== "input").slice(-120).map((e) => ({ t: rel(e.at), what: e.what, d: e.detail })),
      hb: { count: hb.length, firstN: hb[0] && hb[0].n, lastN: hb.length ? hb[hb.length - 1].n : null, lastAtSec: hb.length ? rel(hb[hb.length - 1].at) : null, secondsSinceLast: hb.length ? Math.round((now - hb[hb.length - 1].at) / 1000) : null, shellPids: [...new Set(hb.map((h) => h.pid))], loopPids: [...new Set(hb.map((h) => h.lpid))], gaps: gaps.slice(0, 40) },
      scroll: { rows: scroll.c, bytesStored: scroll.b, bytesSeen: this.scrollBytes },
      dbBytes: this.ctx.storage.sql.databaseSize,
      isolateFrames: { ptyOut: this.outFrames, fanOut: this.fanFrames },
    };
  }

  async fetch(req) {
    const url = new URL(req.url);
    const [, , room, op] = url.pathname.split("/");
    try {
      if (op === "start") return Response.json(await this.start(url, room));
      if (op === "report") { this.set("scrollBytes", this.scrollBytes); return Response.json(this.report()); }
      if (op === "probe") return Response.json(await this.probe(url.searchParams.get("reason") || "manual"));
      if (op === "stop") return Response.json(await this.stop("manual"));
      if (op === "agentexec") {
        const sb = this.sandbox(); const t0 = Date.now();
        try { await sb.createSession({ id: "agent" }); } catch {}
        const s = await sb.getSession("agent");
        const r = await s.exec("echo $$; ls /workspace | wc -l; uptime");
        const out = { ms: Date.now() - t0, stdout: r.stdout, ptyUp: !!this.pty };
        this.log("agentexec", JSON.stringify(out)); return Response.json(out);
      }
      if (op === "ws") return this.join(url);
    } catch (e) { this.log("error", `${op}: ${e.message}`); return Response.json({ error: e.message, stack: String(e.stack).slice(0, 800) }, { status: 500 }); }
    return new Response("unknown op", { status: 404 });
  }

  async join(url) {
    const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
    const id = crypto.randomUUID().slice(0, 8); const name = url.searchParams.get("name") || id;
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id, name, joined: Date.now() });
    const ids = this.roster().map((r) => r.id);
    let writer = this.get("writer");
    if (!writer || !ids.includes(writer)) { writer = id; this.set("writer", id); }
    this.log("join", name);
    try { await this.ensurePty("client-join"); } catch (e) { this.log("ensurePty-err", e.message); }
    server.send(JSON.stringify({ type: "hello", id, writer }));
    this.broadcast({ type: "roster", clients: this.roster(), writer });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, msg) {
    const me = ws.deserializeAttachment();
    if (typeof msg !== "string") return;
    let m; try { m = JSON.parse(msg); } catch { return; }
    if (m.type === "ping") { ws.send(JSON.stringify({ type: "pong", t: m.t })); return; }
    const writer = this.get("writer");
    if (m.type === "claim") {
      const prev = this.roster().find((r) => r.id === writer);
      this.set("writer", me.id); this.log("handoff", `${prev ? prev.name : "none"} -> ${me.name}`);
      this.broadcast({ type: "writer", writer: me.id, name: me.name }); return;
    }
    if (m.type === "input") {
      if (me.id !== writer) { ws.send(JSON.stringify({ type: "denied", reason: "not the writer" })); this.log("denied", me.name); return; }
      this.log("input", JSON.stringify({ by: me.name, data: String(m.data).slice(0, 200) }));
      try { await this.ensurePty("input"); this.pty.send(enc.encode(m.data)); } catch (e) { this.log("input-err", e.message); }
      return;
    }
    if (m.type === "resize" && me.id === writer && this.pty) { try { this.pty.send(JSON.stringify({ type: "resize", cols: m.cols, rows: m.rows })); } catch {} }
  }

  async webSocketClose(ws, code, reason) {
    const me = ws.deserializeAttachment() || {};
    this.log("leave", `${me.name} code=${code} ${reason || ""} after=${Math.round((Date.now() - (me.joined || Date.now())) / 1000)}s`);
    try { ws.close(code, reason); } catch {}
    if (this.get("writer") === me.id) { const next = this.roster().find((r) => r.id !== me.id); this.set("writer", next ? next.id : null); this.broadcast({ type: "writer", writer: next ? next.id : null }); }
  }
  async webSocketError(ws, err) { this.log("ws-error", String(err)); }
}

// Idle, hibernatable room with no PTY: tests which client keepalive styles survive,
// and how often the DO has to wake (setWebSocketAutoResponse should absorb "ping").
export class IdleRoom {
  constructor(ctx, env) {
    this.ctx = ctx; this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS ev (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, what TEXT, detail TEXT)");
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.log("DO-boot");
  }
  log(what, detail) { try { this.sql.exec("INSERT INTO ev(at,what,detail) VALUES(?,?,?)", Date.now(), what, detail == null ? null : String(detail)); } catch {} }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/report")) {
      const evs = [...this.sql.exec("SELECT at, what, detail FROM ev ORDER BY seq")];
      const t0 = evs.length ? evs[0].at : Date.now();
      return Response.json({ events: evs.map((e) => ({ t: Math.round((e.at - t0) / 1000), what: e.what, d: e.detail })), sockets: this.ctx.getWebSockets().map((w) => w.deserializeAttachment()) });
    }
    const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
    const mode = url.searchParams.get("mode") || "silent";
    this.ctx.acceptWebSocket(server, [mode]);
    server.serializeAttachment({ mode, joined: Date.now() });
    this.log("join", mode);
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, msg) { const a = ws.deserializeAttachment(); this.log("msg-woke-DO", `${a.mode}: ${String(msg).slice(0, 40)}`); }
  async webSocketClose(ws, code, reason) { const a = ws.deserializeAttachment() || {}; this.log("close", `${a.mode} code=${code} after=${Math.round((Date.now() - a.joined) / 1000)}s ${reason || ""}`); try { ws.close(code, reason); } catch {} }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const key = url.searchParams.get("k") || req.headers.get("x-spike-key");
    if (!env.SPIKE_KEY || key !== env.SPIKE_KEY) return new Response("forbidden", { status: 403 });
    const parts = url.pathname.split("/");
    if (parts[1] === "t" && parts[2]) return env.TERM.get(env.TERM.idFromName(parts[2])).fetch(req);
    if (parts[1] === "i" && parts[2]) return env.IDLE.get(env.IDLE.idFromName(parts[2])).fetch(req);
    const name = url.searchParams.get("sandbox") || "sbx-proc";
    const opts = url.searchParams.get("sleepAfter") ? { sleepAfter: url.searchParams.get("sleepAfter") } : {};
    const sb = getSandbox(env.Sandbox, name, opts);
    try {
      if (parts[1] === "cold") { const t0 = Date.now(); const c = await containerId(sb); return Response.json({ totalMs: Date.now() - t0, ...c }); }
      if (parts[1] === "pstart") {
        const t0 = Date.now(); const c = await containerId(sb);
        await sb.startProcess(`sh -c 'n=0; while true; do n=$((n+1)); echo "$n $(date +%s)" >> /workspace/hb-proc.log; sleep 5; done'`, { processId: "hb" });
        return Response.json({ totalMs: Date.now() - t0, ...c });
      }
      if (parts[1] === "pprobe") {
        const t0 = Date.now();
        const r = await sb.exec("cat /proc/sys/kernel/random/boot_id; tail -1 /workspace/hb-proc.log 2>/dev/null || echo none; wc -l < /workspace/hb-proc.log 2>/dev/null || echo 0; date +%s");
        return Response.json({ ms: Date.now() - t0, out: r.stdout.trim().split("\n") });
      }
      if (parts[1] === "destroy") { await sb.destroy(); return Response.json({ destroyed: name }); }
    } catch (e) { return Response.json({ error: e.message }, { status: 500 }); }
    return new Response("wf-spike-longrun", { status: 200 });
  },
};

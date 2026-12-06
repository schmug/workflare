// Spike 4d — does a startProcess job with no PTY keep a Sandbox awake past sleepAfter?
// Throwaway. Every endpoint requires ?k=<SPIKE_KEY>. Sandbox options come from the query:
//   sb=<name> sleepAfter=<dur> keepAlive=1
import { getSandbox, Sandbox } from "@cloudflare/sandbox";
export { Sandbox };

const BOOT_CMD = "cat /proc/sys/kernel/random/boot_id; cut -d' ' -f22 /proc/1/stat; date +%s";
const HB_CMD = `sh -c 'n=0; while true; do n=$((n+1)); echo "$n $(date +%s)" >> /workspace/hb-proc.log; sleep 5; done'`;
const PROBE_CMD = "cat /proc/sys/kernel/random/boot_id; cut -d' ' -f22 /proc/1/stat; date +%s; tail -1 /workspace/hb-proc.log 2>/dev/null || echo none; wc -l < /workspace/hb-proc.log 2>/dev/null || echo 0";

function sandboxFor(env, q) {
  const opts = {};
  if (q.get("sleepAfter")) opts.sleepAfter = q.get("sleepAfter");
  if (q.get("keepAlive") === "1") opts.keepAlive = true;
  return getSandbox(env.Sandbox, q.get("sb"), opts);
}

const procView = (p) => p && { id: p.id, pid: p.pid, status: p.status, startTime: p.startTime, exitCode: p.exitCode };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const q = url.searchParams;
    if (!env.SPIKE_KEY || q.get("k") !== env.SPIKE_KEY) return new Response("forbidden", { status: 403 });
    if (!q.get("sb")) return new Response("sb required", { status: 400 });
    const sb = sandboxFor(env, q);
    const op = url.pathname.slice(1);
    const t0 = Date.now();
    try {
      if (op === "boot") {
        const r = await sb.exec(BOOT_CMD);
        const [boot, pid1Start, now] = r.stdout.trim().split("\n");
        return Response.json({ ms: Date.now() - t0, boot, pid1Start, now: +now });
      }
      if (op === "pstart") {
        const p = await sb.startProcess(HB_CMD, { processId: "hb" });
        return Response.json({ ms: Date.now() - t0, process: procView(p) });
      }
      if (op === "probe") {
        const r = await sb.exec(PROBE_CMD);
        const [boot, pid1Start, now, lastHb, hbLines] = r.stdout.trim().split("\n");
        let processes;
        try { processes = (await sb.listProcesses()).map(procView); } catch (e) { processes = { err: e.message }; }
        return Response.json({ ms: Date.now() - t0, boot, pid1Start, now: +now, lastHb, hbLines: +hbLines, processes });
      }
      if (op === "destroy") { await sb.destroy(); return Response.json({ ms: Date.now() - t0, destroyed: q.get("sb") }); }
    } catch (e) {
      return Response.json({ ms: Date.now() - t0, error: e.message }, { status: 500 });
    }
    return new Response("unknown op", { status: 404 });
  },
};

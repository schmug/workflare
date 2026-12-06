import { describe, expect, it } from "vitest";
import { threadItems } from "../src/thread.ts";
import type { UiEvent } from "../src/types.ts";

let seq = 0;
const ev = (kind: string, extra: Partial<UiEvent> = {}) =>
  ({ seq: ++seq, kind, actor: "user:b0097897-d6f8-4a9f-acc9-80c6e475f873", ts: 1_790_000_000_000 + seq, run: null, body: "{}", ...extra }) as unknown as UiEvent;

describe("threadItems", () => {
  it("shows an agent's reply (run.output carrying text) in the thread, and hides run.output without text", () => {
    // Seen live on 2026-09-28: @lark answered (run detail showed 1 output) but the thread never showed the reply.
    const mention = ev("message.posted", { text: "@lark what's 2+2?" });
    const reply = ev("run.output", { actor: "agent:lark", run: "r1", text: "4" } as Partial<UiEvent>);
    const bare = ev("run.output", { actor: "agent:lark", run: "r1" } as Partial<UiEvent>);
    const call = ev("run.model_called", { actor: "agent:lark", run: "r1" } as Partial<UiEvent>);
    expect(threadItems([mention, call, reply, bare], new Set()).map((e) => e.seq)).toEqual([mention.seq, reply.seq]);
  });

  it("shows a run.stopped only when it has a sponsor notice", () => {
    const stop = ev("run.stopped", { run: "r2" } as Partial<UiEvent>);
    expect(threadItems([stop], new Set())).toEqual([]);
    expect(threadItems([stop], new Set([`r2@${stop.ts}`]))).toEqual([stop]);
  });

  it("shows everyone a member.passkeys_reset (issue #110)", () => {
    const reset = ev("member.passkeys_reset", { body: '{"member":"x","method":"code","removed":2}' } as Partial<UiEvent>);
    expect(threadItems([reset], new Set())).toEqual([reset]);
  });
});

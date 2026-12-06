import { describe, expect, it } from "vitest";
import { callModel, costMicros, PRICES, type AiEnv } from "../src/index.ts";

function fakeWorkersAi(reply: unknown, logId = "log-wai-1") {
  const calls: { model: string; input: unknown; options: unknown }[] = [];
  const ai = {
    aiGatewayLogId: null as string | null,
    async run(model: string, input: unknown, options: unknown) {
      calls.push({ model, input, options });
      ai.aiGatewayLogId = logId;
      return reply;
    },
  };
  return { ai, calls };
}

function fakeAnthropicFetch(body: unknown, status = 200) {
  const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ url: req.url, headers: req.headers, body: (await req.json()) as Record<string, unknown> });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "cf-aig-log-id": "log-aig-9", "request-id": "req_1" },
    });
  };
  return { fetch, seen };
}

const base: AiEnv = { AI: undefined as never, AIG_GATEWAY_ID: "wf-gw", AIG_ACCOUNT_ID: "acct123", AIG_TOKEN: "gw-token" };
const ask = { system: "You are Wren, a helpful teammate.", messages: [{ role: "user" as const, content: "@wren what's left on auth?" }] };

describe("cost", () => {
  it("prices per million tokens in integer micro-dollars", () => {
    expect(costMicros("@cf/meta/llama-3.3-70b-instruct-fp8-fast", 1_000_000, 1_000_000)).toBe(293_000 + 2_253_000);
    expect(costMicros("claude-opus-5", 1_000, 2_000)).toBe(5_000 + 50_000);
    expect(costMicros("some/unknown-model", 10, 10)).toBeNull();
    for (const p of Object.values(PRICES)) expect(p.source).toMatch(/^https:\/\//);
  });
});

describe("Workers AI (default provider)", () => {
  it("runs the default model through the gateway binding and reports usage, cost and the gateway log id", async () => {
    const { ai, calls } = fakeWorkersAi({ response: "Two routes left.", usage: { prompt_tokens: 1200, completion_tokens: 80 } });
    const r = await callModel({ ...base, AI: ai as unknown as AiEnv["AI"] }, ask);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(calls[0]!.options).toMatchObject({ gateway: { id: "wf-gw" } });
    expect(calls[0]!.input).toMatchObject({ messages: [{ role: "system", content: ask.system }, ...ask.messages] });
    expect(r).toEqual({
      provider: "workers-ai", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", text: "Two routes left.",
      input_tokens: 1200, output_tokens: 80, cost_micros: costMicros("@cf/meta/llama-3.3-70b-instruct-fp8-fast", 1200, 80),
      gateway_log_id: "log-wai-1", stop_reason: "end_turn", tool_calls: [],
    });
  });

  it("attributes the call to its agent and grant, skips the gateway cache, and refuses to queue when busy (issue #88)", async () => {
    // The gateway caches for 5 minutes, so a cached reply would still be costed in cost_micros; never let one through.
    const { ai, calls } = fakeWorkersAi({ response: "ok" });
    await callModel({ ...base, AI: ai as unknown as AiEnv["AI"] }, { ...ask, attribution: { agent_id: "agent:lark", grant_id: "g-1" } });
    expect(calls[0]!.options).toEqual({
      gateway: { id: "wf-gw", skipCache: true, metadata: { agent_id: "agent:lark", grant_id: "g-1" } },
      rejectIfBusy: true,
    });
    const { ai: ai2, calls: calls2 } = fakeWorkersAi({ response: "ok" });
    await callModel({ ...base, AI: ai2 as unknown as AiEnv["AI"] }, ask);
    expect(calls2[0]!.options).toEqual({ gateway: { id: "wf-gw", skipCache: true }, rejectIfBusy: true });
  });

  it("offers tools in the function shape and returns the model's calls from either reply shape (issue #88)", async () => {
    const tool = { name: "request_decision", description: "Ask first.", parameters: { type: "object", properties: { plan: { type: "string" } }, required: ["plan"] } };
    const { ai, calls } = fakeWorkersAi({ response: null, tool_calls: [{ name: "request_decision", arguments: { plan: "Draft it." } }] });
    const r = await callModel({ ...base, AI: ai as unknown as AiEnv["AI"] }, { ...ask, tools: [tool] });
    expect((calls[0]!.input as { tools: unknown }).tools).toEqual([{ type: "function", function: tool }]);
    expect([r.text, r.stop_reason, r.tool_calls]).toEqual(["", "tool_use", [{ name: "request_decision", arguments: { plan: "Draft it." } }]]);

    const { ai: ai2 } = fakeWorkersAi({ choices: [{ message: { role: "assistant", content: null, tool_calls: [
      { id: "c1", type: "function", function: { name: "request_decision", arguments: "{\"plan\":\"Draft it.\"}" } },
      { id: "c2", type: "function", function: { name: "request_decision", arguments: "{not json" } },
      { id: "c3", type: "function", function: { arguments: "{}" } },
    ] } }] });
    const r2 = await callModel({ ...base, AI: ai2 as unknown as AiEnv["AI"] }, { ...ask, tools: [tool] });
    expect(r2.tool_calls).toEqual([{ name: "request_decision", arguments: { plan: "Draft it." } }]);

    // No tools asked for: none are sent.
    const { ai: ai3, calls: calls3 } = fakeWorkersAi({ response: "ok" });
    await callModel({ ...base, AI: ai3 as unknown as AiEnv["AI"] }, ask);
    expect(calls3[0]!.input).not.toHaveProperty("tools");
  });

  it("reports null cost rather than a guess when the model returns no usage", async () => {
    const { ai } = fakeWorkersAi({ response: "ok" });
    const r = await callModel({ ...base, AI: ai as unknown as AiEnv["AI"] }, ask);
    expect([r.input_tokens, r.output_tokens, r.cost_micros]).toEqual([null, null, null]);
  });

  it("returns the reply as text when Workers AI parses a JSON-looking reply into a number or object", async () => {
    // Seen live on 2026-09-28: the model said "4" and the binding returned response: 4 (a number).
    const { ai } = fakeWorkersAi({ response: 4, choices: [{ message: { role: "assistant", content: "4" } }] });
    expect((await callModel({ ...base, AI: ai as unknown as AiEnv["AI"] }, ask)).text).toBe("4");
    const { ai: ai2 } = fakeWorkersAi({ response: { done: true } });
    expect((await callModel({ ...base, AI: ai2 as unknown as AiEnv["AI"] }, ask)).text).toBe('{"done":true}');
  });
});

describe("Anthropic through AI Gateway (by config)", () => {
  const msg = {
    id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5", stop_reason: "end_turn", stop_sequence: null,
    content: [{ type: "text", text: "Two routes left: " }, { type: "text", text: "login and refresh." }],
    usage: { input_tokens: 900, output_tokens: 40 },
  };

  it("calls the gateway's anthropic endpoint with the gateway token, no provider key, and server-side fallbacks", async () => {
    const { fetch, seen } = fakeAnthropicFetch(msg);
    const r = await callModel({ ...base, AI_PROVIDER: "anthropic" }, ask, { fetch });
    expect(seen).toHaveLength(1);
    const req = seen[0]!;
    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe("https://gateway.ai.cloudflare.com/v1/acct123/wf-gw/anthropic/v1/messages");
    expect(req.headers.get("cf-aig-authorization")).toBe("Bearer gw-token");
    expect(req.headers.get("x-api-key")).not.toMatch(/^sk-ant-/);
    expect(req.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(req.body).toMatchObject({ model: "claude-opus-5", system: ask.system, messages: ask.messages, fallbacks: "default" });
    expect(r).toEqual({
      provider: "anthropic", model: "claude-opus-5", text: "Two routes left: login and refresh.",
      input_tokens: 900, output_tokens: 40, cost_micros: costMicros("claude-opus-5", 900, 40),
      gateway_log_id: "log-aig-9", stop_reason: "end_turn", tool_calls: [],
    });
  });

  it("surfaces a refusal as stop_reason with no text", async () => {
    const { fetch } = fakeAnthropicFetch({ ...msg, stop_reason: "refusal", content: [], stop_details: { type: "refusal", category: null, explanation: null } });
    const r = await callModel({ ...base, AI_PROVIDER: "anthropic" }, ask, { fetch });
    expect([r.stop_reason, r.text]).toEqual(["refusal", ""]);
  });

  it("fails closed without the gateway account, id or token instead of calling a provider directly", async () => {
    const { fetch, seen } = fakeAnthropicFetch(msg);
    for (const missing of [{ AIG_ACCOUNT_ID: "" }, { AIG_TOKEN: "" }, { AIG_GATEWAY_ID: "" }]) {
      await expect(callModel({ ...base, AI_PROVIDER: "anthropic", ...missing }, ask, { fetch })).rejects.toThrow(/gateway/i);
    }
    expect(seen).toHaveLength(0);
  });
});

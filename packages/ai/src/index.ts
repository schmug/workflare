// Model calls for agents, always through Cloudflare AI Gateway (plan doc: AI routing).
// - Workers AI is the default provider: env.AI.run(model, input, { gateway: { id, skipCache, metadata }, rejectIfBusy }).
//   skipCache: the gateway caches replies (cache_ttl 300), and a cached reply would still be costed here.
//   metadata: the caller's attribution (agent and grant), so each gateway log names who spent it.
//   rejectIfBusy: a busy model throws (429, code 3040) instead of queueing; callers don't retry an uncertain call.
// - Anthropic by config (AI_PROVIDER=anthropic): the Anthropic SDK pointed at the gateway's anthropic
//   endpoint. The provider key is stored on the gateway (BYOK), so no Worker holds it; the request carries
//   the gateway token in cf-aig-authorization and a placeholder api key, per Cloudflare's BYOK example.
//   UNVERIFIED until the first live call: Cloudflare's credential-precedence page says a provider key on the
//   request is forwarded unchanged, which conflicts with the placeholder being ignored. If the live call
//   fails with an Anthropic auth error, drop the placeholder header (custom fetch) rather than add a key.
// - Tools (issue #88), Workers AI route only: the request's tools go to the model in the OpenAI function shape, and
//   the model's calls come back in tool_calls, from either reply shape the binding returns. The Anthropic route ignores
//   tools and returns none, so an agent on it simply answers in text.
// - No Claude-subscription OAuth, ever (scripts/no-subscription-oauth.sh).
// Cost is integer micro-dollars from PRICES; an unknown model or missing usage gives null, never a guess.
import Anthropic from "@anthropic-ai/sdk";

/** The slice of the Workers AI binding this package uses. */
export interface AiBinding {
  run(model: string, input: unknown, options?: unknown): Promise<unknown>;
  aiGatewayLogId: string | null;
}

export interface AiEnv {
  AI: AiBinding;
  AIG_GATEWAY_ID: string;
  AIG_ACCOUNT_ID?: string;
  AIG_TOKEN?: string;                       // gateway token (authenticated gateway); a Worker secret
  AI_PROVIDER?: "workers-ai" | "anthropic";
  AI_MODEL?: string;
}

export interface ModelRequest {
  system?: string;
  messages: { role: "user" | "assistant"; content: string }[];
  maxTokens?: number;
  /** Gateway log metadata naming who the call is for. Workers AI route only. */
  attribution?: { agent_id: string; grant_id: string };
  /** Tools the model may call. Workers AI route only; parameters is a JSON Schema object. */
  tools?: ToolSpec[];
}

export interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }
/** One call the model asked for. arguments is whatever object the model produced: the caller validates it. */
export interface ToolCall { name: string; arguments: unknown }

export interface ModelResult {
  provider: "workers-ai" | "anthropic";
  model: string;
  text: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_micros: number | null;
  gateway_log_id: string | null;
  stop_reason: string;
  tool_calls: ToolCall[];
}

export const DEFAULT_MODELS = {
  "workers-ai": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  anthropic: "claude-opus-5",
} as const;

/** Micro-dollars per million tokens. Update with the source page when a price changes. As of 2026-09-26. */
export const PRICES: Record<string, { inPerM: number; outPerM: number; source: string }> = {
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { inPerM: 293_000, outPerM: 2_253_000, source: "https://developers.cloudflare.com/workers-ai/platform/pricing/" },
  "claude-opus-5": { inPerM: 5_000_000, outPerM: 25_000_000, source: "https://docs.anthropic.com/en/docs/about-claude/pricing" },
};

export function costMicros(model: string, inputTokens: number, outputTokens: number): number | null {
  const p = PRICES[model];
  if (!p) return null;
  return Math.round((inputTokens * p.inPerM + outputTokens * p.outPerM) / 1_000_000);
}

export interface CallDeps { fetch?: typeof globalThis.fetch }

export async function callModel(env: AiEnv, req: ModelRequest, deps: CallDeps = {}): Promise<ModelResult> {
  if (!env.AIG_GATEWAY_ID) throw new Error("AI Gateway id is not configured; refusing to call a provider directly");
  const provider = env.AI_PROVIDER ?? "workers-ai";
  const model = env.AI_MODEL || DEFAULT_MODELS[provider];
  return provider === "anthropic" ? viaAnthropic(env, model, req, deps) : viaWorkersAi(env, model, req);
}

async function viaWorkersAi(env: AiEnv, model: string, req: ModelRequest): Promise<ModelResult> {
  const messages = [...(req.system ? [{ role: "system", content: req.system }] : []), ...req.messages];
  const tools = req.tools?.map((t) => ({ type: "function", function: t }));
  const out = (await env.AI.run(model, { messages, max_tokens: req.maxTokens ?? 2048, ...(tools?.length ? { tools } : {}) }, {
    gateway: { id: env.AIG_GATEWAY_ID, skipCache: true, ...(req.attribution ? { metadata: req.attribution } : {}) },
    rejectIfBusy: true,
  })) as {
    response?: unknown;
    choices?: { message?: { content?: string | null; tool_calls?: unknown } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    tool_calls?: unknown;
  };
  // The binding parses a JSON-looking reply ("4") into `response` (4), so prefer the chat choice's string content.
  const raw = out.choices?.[0]?.message?.content ?? out.response ?? "";
  const tool_calls = toolCalls(out.choices?.[0]?.message?.tool_calls ?? out.tool_calls);
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  const inTok = out.usage?.prompt_tokens ?? null;
  const outTok = out.usage?.completion_tokens ?? null;
  return {
    provider: "workers-ai", model, text, input_tokens: inTok, output_tokens: outTok,
    cost_micros: inTok !== null && outTok !== null ? costMicros(model, inTok, outTok) : null,
    gateway_log_id: env.AI.aiGatewayLogId ?? null, stop_reason: tool_calls.length > 0 ? "tool_use" : "end_turn", tool_calls,
  };
}

/** The model's tool calls from either Workers AI shape: [{name, arguments}] (arguments an object) or the OpenAI
 *  [{function: {name, arguments}}] (arguments a JSON string). A call with no name or unparseable arguments is dropped. */
function toolCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((c: unknown): ToolCall[] => {
    const f = (c as { function?: unknown })?.function ?? c;
    const { name, arguments: args } = (f ?? {}) as { name?: unknown; arguments?: unknown };
    if (typeof name !== "string" || name === "") return [];
    if (typeof args !== "string") return [{ name, arguments: args ?? {} }];
    try { return [{ name, arguments: JSON.parse(args) as unknown }]; } catch { return []; }
  });
}

async function viaAnthropic(env: AiEnv, model: string, req: ModelRequest, deps: CallDeps): Promise<ModelResult> {
  if (!env.AIG_ACCOUNT_ID || !env.AIG_TOKEN) throw new Error("AI Gateway account and token are required for the Anthropic route");
  const client = new Anthropic({
    apiKey: "byok-on-gateway", // ignored by AI Gateway when the key is stored on the gateway (BYOK)
    baseURL: `https://gateway.ai.cloudflare.com/v1/${env.AIG_ACCOUNT_ID}/${env.AIG_GATEWAY_ID}/anthropic`,
    defaultHeaders: { "cf-aig-authorization": `Bearer ${env.AIG_TOKEN}` },
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  const { data, response } = await client.beta.messages.create({
    model,
    max_tokens: req.maxTokens ?? 16_000,
    ...(req.system ? { system: req.system } : {}),
    messages: req.messages,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  }).withResponse();
  const text = data.stop_reason === "refusal" ? "" : data.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  return {
    provider: "anthropic", model: data.model, text,
    input_tokens: data.usage.input_tokens, output_tokens: data.usage.output_tokens,
    cost_micros: costMicros(data.model, data.usage.input_tokens, data.usage.output_tokens),
    gateway_log_id: response.headers.get("cf-aig-log-id"), stop_reason: data.stop_reason ?? "end_turn", tool_calls: [],
  };
}

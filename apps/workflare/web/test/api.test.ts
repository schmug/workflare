import { describe, expect, it, vi } from "vitest";
import { addPasskey, createRoom, newRecoveryCode, recoverPasskeys, removePasskey, renewAgent } from "../src/api.ts";

vi.mock("@simplewebauthn/browser", () => ({
  startAuthentication: async () => ({ id: "assertion" }),
  startRegistration: async () => ({ id: "registration" }),
}));

describe("createRoom", () => {
  it("sends one Idempotency-Key per attempt and reuses it on every retry of that attempt", async () => {
    const seen: { key: string | null; body: unknown }[] = [];
    const answers: (() => Response)[] = [
      () => { throw new TypeError("network down"); },
      () => new Response("unavailable", { status: 503 }),
      () => Response.json({ room: "r1" }, { status: 201 }),
      () => Response.json({ room: "r2" }, { status: 201 }),
    ];
    const fetch = (async (_url: string, init: RequestInit) => {
      seen.push({ key: new Headers(init.headers).get("Idempotency-Key"), body: JSON.parse(String(init.body)) });
      return answers.shift()!();
    }) as unknown as typeof globalThis.fetch;
    const sleep = async () => {};
    expect(await createRoom("Planning", { fetch, sleep })).toBe("r1");
    expect(await createRoom(null, { fetch, sleep })).toBe("r2");
    expect(seen.map((s) => s.body)).toEqual([{ name: "Planning" }, { name: "Planning" }, { name: "Planning" }, {}]);
    const [a, b, c, d] = seen.map((s) => s.key);
    expect(a).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect([b, c]).toEqual([a, a]);
    expect(d).not.toBe(a);
  });

  it("does not retry a refusal", async () => {
    let calls = 0;
    const fetch = (async () => { calls++; return new Response("room_rate", { status: 429 }); }) as unknown as typeof globalThis.fetch;
    expect(await createRoom(null, { fetch, sleep: async () => {} }).then(() => "ok", (e: Error) => e.message)).toBe("room_rate");
    expect(calls).toBe(1);
  });
});

describe("renewAgent (issue #93)", () => {
  it("POSTs the room's agent route once and resolves on 204, or rejects with the Worker's reason", async () => {
    const seen: string[] = [];
    let answer = new Response(null, { status: 204 });
    const fetch = (async (url: string, init: RequestInit) => { seen.push(`${init.method} ${url}`); return answer; }) as unknown as typeof globalThis.fetch;
    await renewAgent("r-1", fetch);
    expect(seen).toEqual(["POST /rooms/r-1/agent"]);
    answer = new Response("not_sponsor", { status: 409 });
    expect(await renewAgent("r-1", fetch).then(() => "ok", (e: Error) => e.message)).toBe("not_sponsor");
  });
});


describe("addPasskey", () => {
  it("never follows a redirect with the new passkey and the assertion in the body", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return url === "/passkeys/options"
        ? Response.json({ registration: { challenge: "c" }, authentication: { challenge: "a" } })
        : new Response(null, { status: 201 });
    }) as unknown as typeof globalThis.fetch;
    await addPasskey(fetch);
    const post = seen.find((s) => s.url === "/passkeys")!;
    expect(post.init?.redirect).toBe("error");
    expect(JSON.parse(String(post.init?.body))).toEqual({ registration: { id: "registration" }, assertion: { id: "assertion" } });
  });
});

describe("passkey recovery calls (issue #110)", () => {
  const recording = (answers: Record<string, () => Response>) => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return answers[url]?.() ?? new Response("unexpected", { status: 500 });
    }) as unknown as typeof globalThis.fetch;
    return { seen, f };
  };

  it("hands back a first passkey's code, and null after a later one", async () => {
    const first = recording({ "/passkeys/options": () => Response.json({ registration: {}, authentication: null }), "/passkeys": () => Response.json({ id: "p", recovery_code: "C" }, { status: 201 }) });
    expect(await addPasskey(first.f)).toBe("C");
    const later = recording({ "/passkeys/options": () => Response.json({ registration: {}, authentication: {} }), "/passkeys": () => Response.json({ id: "p", recovery_code: null }, { status: 201 }) });
    expect(await addPasskey(later.f)).toBeNull();
  });

  it("confirms a removal for that passkey, and never follows a redirect with the assertion", async () => {
    const { seen, f } = recording({ "/passkeys/confirm": () => Response.json({ authentication: {} }), "/passkeys/remove": () => new Response(null, { status: 204 }) });
    await removePasskey("k1", f);
    expect(JSON.parse(String(seen[0]!.init?.body))).toEqual({ purpose: "remove", id: "k1" });
    expect([seen[1]!.init?.redirect, JSON.parse(String(seen[1]!.init?.body))]).toEqual(["error", { id: "k1", assertion: { id: "assertion" } }]);
  });

  it("makes a new code, and recovers with one, rejecting with the Worker's reason", async () => {
    const code = recording({ "/passkeys/confirm": () => Response.json({ authentication: {} }), "/passkeys/recovery-code": () => Response.json({ recovery_code: "N" }, { status: 201 }) });
    expect(await newRecoveryCode(code.f)).toBe("N");
    expect(JSON.parse(String(code.seen[0]!.init?.body))).toEqual({ purpose: "code" });
    const ok = recording({ "/passkeys/recover/options": () => Response.json({ registration: {} }), "/passkeys/recover": () => Response.json({ id: "p", recovery_code: "R", removed: 2 }, { status: 201 }) });
    expect(await recoverPasskeys("abc", ok.f)).toBe("R");
    expect([ok.seen[1]!.init?.redirect, JSON.parse(String(ok.seen[1]!.init?.body))]).toEqual(["error", { code: "abc", registration: { id: "registration" } }]);
    const wrong = recording({ "/passkeys/recover/options": () => Response.json({ registration: {} }), "/passkeys/recover": () => new Response("wrong_code", { status: 409 }) });
    await expect(recoverPasskeys("abc", wrong.f)).rejects.toThrow("wrong_code");
    const stale = recording({ "/passkeys/recover/options": () => new Response("reauth_required", { status: 409 }) });
    await expect(recoverPasskeys("abc", stale.f)).rejects.toThrow("reauth_required");
  });
});

// HTTP calls the shell makes beside the room socket: GET /me, GET /rooms, POST /rooms, POST /rooms/:id/agent, and the passkey
// routes (issue #84). All same-origin, so Access's cookie rides along and the Worker's Origin check passes.
import {
  startAuthentication, startRegistration, type AuthenticationResponseJSON, type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";

export interface ListedRoom { room: string; name: string | null }

const TRIES = 4;

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const me = (f: typeof fetch = fetch) => f("/me").then((r) => json<{ principal: string }>(r)).then((b) => b.principal);
export const listRooms = (f: typeof fetch = fetch) => f("/rooms").then((r) => json<{ rooms: ListedRoom[] }>(r)).then((b) => b.rooms);

/** POST /rooms with one Idempotency-Key for this attempt, reused on each retry, so a lost 201 can't mint a second
 *  room or spend a second slot (issue #18). Retries network errors and 5xx; any other answer is final. */
export async function createRoom(name: string | null, opts: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): Promise<string> {
  const f = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const key = crypto.randomUUID();
  const body = JSON.stringify(name === null ? {} : { name });
  for (let i = 1; ; i++) {
    let res: Response | null = null;
    try {
      res = await f("/rooms", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body });
    } catch (e) {
      if (i === TRIES) throw e;
    }
    if (res !== null && (res.status < 500 || i === TRIES)) return (await json<{ room: string }>(res)).room;
    await sleep(500 * 2 ** (i - 1));
  }
}

/** The one agent POST /rooms/:id/agent admits: REAL_AGENT in apps/workflare/src/agent.ts. */
export const RENEWABLE_AGENT = "agent:lark";

/** POST /rooms/:id/agent: re-admits the real agent with the caller as sponsor, which issues it a fresh grant (issue #93).
 *  Resolves on 204; otherwise rejects with the Worker's reason. Not retried: the sponsor can press Renew again. */
export async function renewAgent(room: string, f: typeof fetch = fetch): Promise<void> {
  const res = await f(`/rooms/${encodeURIComponent(room)}/agent`, { method: "POST" });
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
}


/** The viewer's passkeys, oldest first, and whether they hold a live recovery code (issues #84, #110). */
export interface PasskeyState { passkeys: { id: string; created_at: number }[]; recovery_code: boolean }

/** GET /passkeys. */
export const listPasskeys = (f: typeof fetch = fetch) => f("/passkeys").then((r) => json<PasskeyState>(r));

/** A browser passkey prompt; a dismissed or timed-out prompt rejects as "cancelled", anything else as "passkey_failed". */
async function ceremony<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw new Error(e instanceof Error && e.name === "NotAllowedError" ? "cancelled" : "passkey_failed");
  }
}

/** A POST answer's recovery code, if it carries one (issue #110). */
async function codeOf(res: Response): Promise<string | null> {
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
  const text = await res.text();
  const code = text === "" ? null : (JSON.parse(text) as { recovery_code?: unknown }).recovery_code;
  return typeof code === "string" ? code : null;
}

/** Adds a passkey on this device for the viewer (issue #84). When they already hold one, the browser asks for it first,
 *  then makes the new one. Resolves with the recovery code when it was their first (issue #110), else null. Rejects with
 *  the Worker's reason, "cancelled" or "passkey_failed". */
export async function addPasskey(f: typeof fetch = fetch): Promise<string | null> {
  const opts = await json<{ registration: PublicKeyCredentialCreationOptionsJSON; authentication: PublicKeyCredentialRequestOptionsJSON | null }>(
    await f("/passkeys/options", { method: "POST" }));
  const auth = opts.authentication;
  const assertion = auth ? await ceremony(() => startAuthentication({ optionsJSON: auth })) : undefined;
  const registration = await ceremony(() => startRegistration({ optionsJSON: opts.registration }));
  // redirect "error": a 307/308 would resend the assertion to wherever it points, so never follow one.
  const res = await f("/passkeys", {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ registration, ...(assertion ? { assertion } : {}) }),
  });
  return codeOf(res);
}

/** The viewer's assertion confirming `purpose` (issue #110): the Worker's options, then the browser prompt. */
async function confirmWith(purpose: { purpose: "code" } | { purpose: "remove"; id: string }, f: typeof fetch): Promise<AuthenticationResponseJSON> {
  const o = await json<{ authentication: PublicKeyCredentialRequestOptionsJSON }>(
    await f("/passkeys/confirm", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(purpose) }));
  return ceremony(() => startAuthentication({ optionsJSON: o.authentication }));
}

/** Replaces the viewer's recovery code after a passkey confirms it; resolves with the new code (issue #110). */
export async function newRecoveryCode(f: typeof fetch = fetch): Promise<string> {
  const assertion = await confirmWith({ purpose: "code" }, f);
  const code = await codeOf(await f("/passkeys/recovery-code", {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ assertion }),
  }));
  if (code === null) throw new Error("no_code");
  return code;
}

/** Removes the viewer's passkey `id` after one of their passkeys confirms it (issue #110). */
export async function removePasskey(id: string, f: typeof fetch = fetch): Promise<void> {
  const assertion = await confirmWith({ purpose: "remove", id }, f);
  const res = await f("/passkeys/remove", {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, assertion }),
  });
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
}

/** Replaces every passkey the viewer holds with a new one on this device, using their recovery `code` (issue #110).
 *  Resolves with the new recovery code. Needs a fresh sign-in (rejects "reauth_required" otherwise). */
export async function recoverPasskeys(code: string, f: typeof fetch = fetch): Promise<string> {
  const opts = await json<{ registration: PublicKeyCredentialCreationOptionsJSON }>(await f("/passkeys/recover/options", { method: "POST" }));
  const registration = await ceremony(() => startRegistration({ optionsJSON: opts.registration }));
  const next = await codeOf(await f("/passkeys/recover", {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, registration }),
  }));
  if (next === null) throw new Error("no_code");
  return next;
}

/** The viewer's passkey assertion approving `decision` in `room` (issue #84): the room's step-up options, then the
 *  browser prompt. Rejects with the Worker's reason (no_passkey, not_sponsor, …), "cancelled" or "passkey_failed". */
export async function stepUp(room: string, decision: string, f: typeof fetch = fetch): Promise<AuthenticationResponseJSON> {
  const o = await json<{ options: PublicKeyCredentialRequestOptionsJSON }>(
    await f(`/rooms/${encodeURIComponent(room)}/decisions/${encodeURIComponent(decision)}/step-up`, { method: "POST" }));
  return ceremony(() => startAuthentication({ optionsJSON: o.options }));
}

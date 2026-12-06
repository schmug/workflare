// The e2e member's passkey (issue #84). Previews keep their DO namespace across runs, so the service token's member
// keeps its passkeys, and a passkey made fresh in each run's browser couldn't be added once one exists. Instead the key
// is derived from the service token's secret: the first run registers it through the API, and every run puts the same
// key into Chromium's virtual authenticator, which then answers the app's step-up prompts.
import { createECDH, createPrivateKey, hkdfSync } from "node:crypto";
import { request, type Page } from "@playwright/test";
import { newPasskey, type KeyPair } from "../test/webauthn.ts";

/** The RP ID every preview shares with production (wrangler.jsonc WF_RP_ID). */
export const RP_ID = "work.cortech.online";

const derive = (secret: string, info: string, n: number) => new Uint8Array(hkdfSync("sha256", secret, "workflare-e2e", info, n));

/** The member's P-256 key and credential id, the same on every run for the same service token. */
export async function e2eKey(secret: string) {
  const d = derive(secret, "passkey key", 32);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
  const jwk = { kty: "EC", crv: "P-256", d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) };
  const keys = {
    privateKey: await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]),
    publicKey: await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]),
  } as KeyPair;
  const rawId = derive(secret, "passkey id", 16);
  const pkcs8 = createPrivateKey({ key: jwk, format: "jwk" }).export({ type: "pkcs8", format: "der" });
  return { keys, rawId, id: b64u(rawId), pkcs8: Buffer.from(pkcs8).toString("base64") };
}

/** Registers the member's passkey through the API unless it is already there. Fails if the member holds another one,
 *  since adding beside it would need that one's assertion. Uses its own context with no cookies, so Access mints a token
 *  now: a first passkey needs a sign-in from the last few minutes, and the suite's shared cookie dates from its start. */
export async function ensureRegistered(preview: { baseURL: string; headers: Record<string, string> }, secret: string): Promise<void> {
  const { baseURL } = preview;
  const api = await request.newContext({ baseURL, extraHTTPHeaders: preview.headers, storageState: { cookies: [], origins: [] }, maxRedirects: 0 });
  try {
    await register(api, baseURL, secret);
  } finally {
    await api.dispose();
  }
}

async function register(api: Awaited<ReturnType<typeof request.newContext>>, baseURL: string, secret: string): Promise<void> {
  const k = await e2eKey(secret);
  const held = ((await (await api.get("/passkeys")).json()) as { passkeys: { id: string }[] }).passkeys.map((p) => p.id);
  if (held.includes(k.id)) return;
  if (held.length > 0) throw new Error(`the e2e member holds passkeys that aren't the suite's (${held.length}); delete the preview to reset it`);
  const opts = await api.post("/passkeys/options", { headers: { Origin: baseURL } });
  if (!opts.ok()) throw new Error(`passkey options: ${opts.status()} ${await opts.text()}`);
  const pk = await newPasskey({ keys: k.keys, rawId: k.rawId });
  const registration = await pk.register(((await opts.json()) as { registration: never }).registration, baseURL);
  const added = await api.post("/passkeys", { headers: { Origin: baseURL }, data: { registration } });
  if (added.status() !== 201) throw new Error(`passkey register: ${added.status()} ${await added.text()}`);
}

/** Gives `page` a virtual authenticator holding the member's passkey, with user verification that always succeeds. */
export async function withPasskey(page: Page, secret: string): Promise<void> {
  const k = await e2eKey(secret);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: {
    credentialId: Buffer.from(k.rawId).toString("base64"), isResidentCredential: false, rpId: RP_ID, privateKey: k.pkcs8, signCount: 0,
  } });
}

// A software passkey for tests (issue #84): an ES256 key that answers WebAuthn registration and authentication options
// the way a browser and an authenticator would, with user presence and verification set. Attestation is "none".
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import type {
  AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON,
} from "@simplewebauthn/server";

const enc = new TextEncoder();
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const b64 = (b: Uint8Array) => isoBase64URL.fromBuffer(b as Uint8Array<ArrayBuffer>);

/** A raw P-256 signature (r || s) as DER, which WebAuthn's ES256 uses. */
function der(raw: Uint8Array): Uint8Array {
  const int = (x: Uint8Array) => {
    let i = 0;
    while (i < x.length - 1 && x[i] === 0) i++;
    const v = x.slice(i);
    return v[0]! & 0x80 ? concat(new Uint8Array([0]), v) : v;
  };
  const r = int(raw.slice(0, 32));
  const s = int(raw.slice(32));
  const body = concat(new Uint8Array([2, r.length]), r, new Uint8Array([2, s.length]), s);
  return concat(new Uint8Array([0x30, body.length]), body);
}

/** A P-256 key pair, typed without DOM globals so the e2e suite (Node types) can share this file. */
export interface KeyPair { privateKey: Parameters<typeof crypto.subtle.sign>[1]; publicKey: Parameters<typeof crypto.subtle.exportKey>[1] }

export interface Passkey {
  id: string;
  register(opts: PublicKeyCredentialCreationOptionsJSON, origin: string): Promise<RegistrationResponseJSON>;
  assert(opts: PublicKeyCredentialRequestOptionsJSON, origin: string, tweak?: { rpId?: string; uv?: boolean }): Promise<AuthenticationResponseJSON>;
}

/** A new passkey, or with `fixed` one made from a given P-256 key pair and credential id (the e2e suite's, e2e/passkey.ts). */
export async function newPasskey(fixed?: { keys: KeyPair; rawId: Uint8Array }): Promise<Passkey> {
  const keys = fixed?.keys ?? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as KeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey) as { x?: string; y?: string };
  const rawId = fixed?.rawId ?? crypto.getRandomValues(new Uint8Array(16));
  const id = b64(rawId);
  let counter = 0;
  const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, -7], [-1, 1], [-2, isoBase64URL.toBuffer(jwk.x!)], [-3, isoBase64URL.toBuffer(jwk.y!)],
  ]));
  const clientData = (type: string, challenge: string, origin: string) => enc.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const flags = (uv: boolean, at: boolean) => new Uint8Array([0x01 | (uv ? 0x04 : 0) | (at ? 0x40 : 0)]);
  return {
    id,
    async register(opts, origin) {
      const authData = concat(await sha256(enc.encode(opts.rp.id!)), flags(true, true), u32(counter), new Uint8Array(16),
        new Uint8Array([0, rawId.length]), rawId, cose);
      const attestationObject = isoCBOR.encode(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]) as never);
      return {
        id, rawId: id, type: "public-key", clientExtensionResults: {},
        response: { clientDataJSON: b64(clientData("webauthn.create", opts.challenge, origin)), attestationObject: b64(attestationObject), transports: ["internal"] },
      };
    },
    async assert(opts, origin, tweak = {}) {
      counter++;
      const authData = concat(await sha256(enc.encode(tweak.rpId ?? opts.rpId!)), flags(tweak.uv ?? true, false), u32(counter));
      const cd = clientData("webauthn.get", opts.challenge, origin);
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, concat(authData, await sha256(cd))));
      return {
        id, rawId: id, type: "public-key", clientExtensionResults: {},
        response: { clientDataJSON: b64(cd), authenticatorData: b64(authData), signature: b64(der(sig)) },
      };
    },
  };
}

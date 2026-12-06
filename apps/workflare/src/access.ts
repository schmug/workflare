// Cloudflare Access gate for human connections. Ported from loomwiki lib/auth.ts with three changes:
// RS256 is pinned; jose's remote JWKS refetches on an unknown kid (loomwiki's 24h KV cache did not);
// the principal is user:<sub>, never the email, so no personal data enters the hash-chained log.
// The team domain must be https://<team>.cloudflareaccess.com, or every route fails closed with 503.
// ACCESS_AUD may list several AUD tags, comma-separated: previews accept production's application and the previews one.
// Service tokens (previews only): a token whose Client ID is in ACCESS_SERVICE_TOKENS signs in as a test member,
// user:<a UUID hashed from the Client ID>, so the end-to-end suite can drive a preview with no Google sign-in.
// ACCESS_SERVICE_TOKENS is empty in production (scripts/previews-bindings.mjs fails CI otherwise), so there any
// service-token JWT has an empty sub and fails closed like before.
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { sha256Hex } from "@workflare/events";

/** iat is the Access token's issue time in ms: when the person last signed in through Access (issue #84). */
export type AccessResult = { ok: true; principal: string; iat: number } | { ok: false; status: 401 | 503; reason: string };

const jwksByTeam = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
// Access user subs are UUIDs. Anything else (an email, an empty service-token sub) fails closed.
const SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TEAM = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
// An Access service token's Client ID: 32 hex characters and ".access".
const CLIENT_ID = /^[0-9a-f]{32}\.access$/;

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");

export async function accessPrincipal(req: Request, env: Env): Promise<AccessResult> {
  const team = env.ACCESS_TEAM_DOMAIN;
  const aud = list(env.ACCESS_AUD);
  if (!team || aud.length === 0 || !TEAM.test(team)) return { ok: false, status: 503, reason: "access_unconfigured" };
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return { ok: false, status: 401, reason: "missing_token" };
  let jwks = jwksByTeam.get(team);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`), { cooldownDuration: 30_000, cacheMaxAge: 600_000 });
    jwksByTeam.set(team, jwks);
  }
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: team, audience: aud, algorithms: ["RS256"], requiredClaims: ["exp", "sub"] });
    // No iat reads as an old sign-in: it only ever withholds a first passkey (issue #84).
    const iat = typeof payload.iat === "number" ? payload.iat * 1000 : 0;
    if (typeof payload.sub === "string" && SUB.test(payload.sub)) return { ok: true, principal: `user:${payload.sub}`, iat };
    // Access documents a service token's app token as sub "" and common_name = the token's Client ID.
    const cn = payload["common_name"];
    if (payload.sub === "" && payload["type"] === "app" && typeof cn === "string" && CLIENT_ID.test(cn) && list(env.ACCESS_SERVICE_TOKENS).includes(cn)) {
      return { ok: true, principal: await serviceUser(cn), iat };
    }
    return { ok: false, status: 401, reason: "bad_sub" };
  } catch (e) {
    return { ok: false, status: 401, reason: e instanceof errors.JWTExpired ? "expired" : "invalid_token" };
  }
}

/** user:<UUIDv8> for a service token: stable per Client ID, shaped like an Access sub so RoomDO takes it as a person. */
export async function serviceUser(clientId: string): Promise<string> {
  const h = await sha256Hex(`wf-service-token:${clientId}`);
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `user:${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

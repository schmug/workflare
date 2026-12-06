// Signs in once with the service token and saves Access's CF_Authorization cookie for the browser. Browsers can't put
// headers on a WebSocket, so the room socket rides on that cookie, scoped by Access to the preview's own hostname.
import { fileURLToPath } from "node:url";
import { request } from "@playwright/test";
import { preview } from "./preview.ts";

export const STATE = fileURLToPath(new URL("./.auth/state.json", import.meta.url));

export default async function globalSetup(): Promise<void> {
  const { baseURL, headers } = preview();
  // No redirects: a redirect to another host would carry the CF-Access-* headers with it.
  const ctx = await request.newContext({ baseURL, extraHTTPHeaders: headers, maxRedirects: 0 });
  try {
    const res = await ctx.get("/me");
    if (res.status() !== 200) {
      // Access passed but the Worker refused: name the token's audience (not the token) so a wrong ACCESS_AUD is obvious.
      const jwt = (await ctx.storageState()).cookies.find((c) => c.name === "CF_Authorization")?.value;
      const aud = jwt ? (JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as { aud?: unknown }).aud : undefined;
      // A 302 is Access refusing the token: its login URL's kid names the Access application that matched.
      const login = res.headers()["location"];
      throw new Error(`service token sign-in: GET /me answered ${res.status()}${login ? ` to ${login}` : ""}${aud ? ` (token aud ${JSON.stringify(aud)})` : ""}`);
    }
    const state = await ctx.storageState({ path: STATE });
    if (!state.cookies.some((c) => c.name === "CF_Authorization")) throw new Error("Access answered without a CF_Authorization cookie");
  } finally {
    await ctx.dispose();
  }
}

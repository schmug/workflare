// Where the end-to-end suite may run, and how it signs in. The service token opens previews only, so the suite refuses
// any base URL that isn't a preview: it never sends the token to production or anywhere else.
export const PREVIEW_URL = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.preview\.work\.cortech\.online$/;

export interface Preview { baseURL: string; headers: Record<string, string> }

/** E2E_BASE_URL and the service token from the environment, or a thrown reason. */
export function preview(env: NodeJS.ProcessEnv = process.env): Preview {
  const baseURL = (env["E2E_BASE_URL"] ?? "").replace(/\/+$/, "");
  if (!PREVIEW_URL.test(baseURL)) throw new Error(`E2E_BASE_URL must be https://<name>.preview.work.cortech.online, got ${JSON.stringify(baseURL)}`);
  const id = env["E2E_ACCESS_CLIENT_ID"] ?? "";
  const secret = env["E2E_ACCESS_CLIENT_SECRET"] ?? "";
  if (id === "" || secret === "") throw new Error("E2E_ACCESS_CLIENT_ID and E2E_ACCESS_CLIENT_SECRET must be set (the previews service token)");
  return { baseURL, headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } };
}

// End-to-end suite against a deployed preview, signed in with the previews service token (e2e/README.md).
// Run: E2E_BASE_URL=https://<name>.preview.work.cortech.online E2E_ACCESS_CLIENT_ID=… E2E_ACCESS_CLIENT_SECRET=… pnpm run e2e
import { defineConfig, devices } from "@playwright/test";
import { STATE } from "./e2e/global-setup.ts";

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  // One room per run: the suite's steps share it, and the creator's room limits (limits.ts) bound how many a run spends.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  // "github" turns each failure into a check-run annotation, readable through the API where the job log isn't.
  reporter: process.env["CI"] ? [["list"], ["github"], ["html", { open: "never" }]] : "list",
  use: {
    ...devices["Desktop Chrome"],
    // Read here rather than from preview() so `playwright test --list` works without the secrets.
    baseURL: (process.env["E2E_BASE_URL"] ?? "").replace(/\/+$/, ""),
    storageState: STATE,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});

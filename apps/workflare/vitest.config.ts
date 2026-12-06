import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
  plugins: [cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Never reach Cloudflare from tests: the AI binding would otherwise open a remote proxy session and run live,
      // metered calls. Tests stand in for it (test/agent.test.ts).
      remoteBindings: false,
      miniflare: { bindings: { ACCESS_TEAM_DOMAIN: "https://wf-test.cloudflareaccess.com", ACCESS_AUD: "wf-test-aud", AIG_GATEWAY_ID: "wf-test-gateway", LARK_TOOLS: "1", WF_RP_ID: "wf.example" } },
    })],
});

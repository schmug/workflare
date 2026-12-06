import { defineConfig } from "vitest/config";

// Browser-side unit tests (room client, pure logic). Run in Node; the Worker suite uses ../vitest.config.ts.
export default defineConfig({ test: { include: ["web/test/**/*.test.{ts,tsx}"], environment: "node" } });

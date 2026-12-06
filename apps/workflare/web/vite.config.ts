import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The front end builds into ../dist/client, which wrangler serves as wf-app's static assets.
// In dev, /rooms, /me, /health and /passkeys proxy to `wrangler dev` on :8787; ?demo=friday needs neither.
export default defineConfig({
  root: __dirname,
  plugins: [react()],
  build: { outDir: "../dist/client", emptyOutDir: true },
  server: { port: 5173, proxy: { "/rooms": { target: "http://localhost:8787", ws: true }, "/me": "http://localhost:8787", "/health": "http://localhost:8787", "/passkeys": "http://localhost:8787" } },
});

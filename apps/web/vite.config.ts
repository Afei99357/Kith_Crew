import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

function envPort(name: string): number | null {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) ? value : null;
}

// Kith's app frames pages from the pages port and nothing else, in development too (the server
// sends the same policy on its own HTML: see `appFramePolicy`).
const pagesPort = envPort("KITH_PAGES_PORT") ?? (envPort("KITH_PORT") ?? 8787) + 1;
const appFramePolicy = `frame-src 'self' http://127.0.0.1:${pagesPort} http://localhost:${pagesPort}; frame-ancestors 'self'`;

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    // Kith's API answers the dev server only on 5173 (KITH_WEB_DEV=1): never move to another port.
    strictPort: true,
    headers: {
      "Content-Security-Policy": appFramePolicy,
    },
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});

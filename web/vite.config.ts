import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const DEFAULT_DS_UI_URL = "http://127.0.0.1:7777";
const DEFAULT_DEV_PORT = 5173;

function resolveTargetOrigin(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      `Invalid DS_UI_URL "${rawUrl}". Expected an HTTP URL such as ${DEFAULT_DS_UI_URL}.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid DS_UI_URL "${rawUrl}": protocol must be http: or https:.`,
    );
  }
  return parsed.origin;
}

function resolveDevPort(rawPort: string | undefined): number {
  if (rawPort === undefined || rawPort.trim() === "") {
    return DEFAULT_DEV_PORT;
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      `Invalid VITE_PORT "${rawPort}". Expected an integer port between 1 and 65535.`,
    );
  }
  return port;
}

const dsUiUrl = process.env.DS_UI_URL ?? DEFAULT_DS_UI_URL;
const dsUiOrigin = resolveTargetOrigin(dsUiUrl);
const devPort = resolveDevPort(process.env.VITE_PORT);
const devOrigin = `http://127.0.0.1:${devPort}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // Bind to 127.0.0.1 (not localhost) so the browser shares `ds_session_<port>`
    // cookies set by `ds ui` across ports on 127.0.0.1 (RFC 6265).
    host: "127.0.0.1",
    port: devPort,
    strictPort: true,
    proxy: {
      "/api": {
        target: dsUiOrigin,
        changeOrigin: true,
        ws: true,
        configure(proxy) {
          // `datascript-server` enforces an exact `Origin` match (`http://127.0.0.1:<ds_port>`)
          // on mutating HTTP routes and `WS /api/ws`. Rewrite `Origin` only when the request
          // actually came from this Vite dev server so cross-site origins are still rejected.
          proxy.on("proxyReq", (proxyReq, req) => {
            if (req.headers.origin === devOrigin) {
              proxyReq.setHeader("origin", dsUiOrigin);
            }
          });
          proxy.on("proxyReqWs", (proxyReq, req) => {
            if (req.headers.origin === devOrigin) {
              proxyReq.setHeader("origin", dsUiOrigin);
            }
          });
        },
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Keep source maps out of embedded `web/dist/` bundles by default to avoid bloating `ds`
    // release binaries. Set `VITE_SOURCEMAP=1` when debugging a production build locally.
    sourcemap: process.env.VITE_SOURCEMAP === "1",
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});

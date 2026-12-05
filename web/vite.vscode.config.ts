import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Builds the standalone VS Code results panel webview bundle (`results.js` + `results.css`)
 * directly into `editors/vscode/dist/webview/`, reusing `web/src/components/results/` and
 * `web/src/components/diagnostics/` (M3-06).
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  publicDir: false,
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: path.resolve(import.meta.dirname, "../editors/vscode/dist/webview"),
    emptyOutDir: true,
    cssCodeSplit: false,
    sourcemap: false,
    lib: {
      entry: path.resolve(import.meta.dirname, "src/vscode/main.tsx"),
      name: "DataScriptResultsWebview",
      formats: ["iife"],
      fileName: () => "results.js",
    },
    rollupOptions: {
      output: {
        assetFileNames: (assetInfo) => {
          if (assetInfo.name?.endsWith(".css")) {
            return "results.css";
          }
          return "[name][extname]";
        },
      },
    },
  },
});

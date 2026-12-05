import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { VsCodeApi } from "./protocol.ts";
import { ResultsWebviewApp } from "./ResultsWebviewApp.tsx";
import "./resultsWebview.css";

declare function acquireVsCodeApi(): VsCodeApi;

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root mount element in VS Code results webview");
}

const vscodeApi =
  typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : undefined;

createRoot(rootEl).render(
  <StrictMode>
    <ResultsWebviewApp vscodeApi={vscodeApi} />
  </StrictMode>,
);

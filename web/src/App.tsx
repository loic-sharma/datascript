import { useEffect, useState } from "react";
import {
  ServerRuntime,
  isRuntimeError,
  type WorkspaceInfo,
} from "./runtime/index.ts";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; info: WorkspaceInfo }
  | { status: "error"; message: string; kind: string };

const runtime = new ServerRuntime();

export function App() {
  const [state, setState] = useState<LoadState>({ status: "loading" });

  useEffect(() => {
    let active = true;
    runtime
      .getInfo()
      .then((info) => {
        if (active) {
          setState({ status: "ready", info });
        }
      })
      .catch((err: unknown) => {
        if (!active) {
          return;
        }
        if (isRuntimeError(err)) {
          setState({ status: "error", message: err.message, kind: err.kind });
        } else {
          setState({
            status: "error",
            message: err instanceof Error ? err.message : String(err),
            kind: "unknown",
          });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="p-6 font-sans">
      <h1 className="text-xl font-semibold">DataScript UI</h1>
      {state.status === "loading" && (
        <p data-testid="session-status">Connecting to workspace…</p>
      )}
      {state.status === "ready" && (
        <div data-testid="session-status" data-status="ready">
          <p>
            Connected to workspace:{" "}
            <strong data-testid="workspace-root">{state.info.rootName}</strong>
          </p>
        </div>
      )}
      {state.status === "error" && (
        <div
          data-testid="session-status"
          data-status="error"
          data-error-kind={state.kind}
        >
          <p>Failed to connect: {state.message}</p>
        </div>
      )}
    </main>
  );
}

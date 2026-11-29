import { useEffect, useState } from "react";
import { Badge, Banner, FileIcon } from "./components/ui/index.ts";
import {
  ServerRuntime,
  isRuntimeError,
  type WorkspaceInfo,
} from "./runtime/index.ts";
import { useTheme } from "./theme/index.ts";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; info: WorkspaceInfo }
  | { status: "error"; message: string; kind: string };

const runtime = new ServerRuntime();

export function App() {
  const { setTheme } = useTheme();
  const [state, setState] = useState<LoadState>({ status: "loading" });

  useEffect(() => {
    let active = true;
    runtime
      .getInfo()
      .then((info) => {
        if (active) {
          setTheme(info.prefs.theme);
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
  }, [setTheme]);

  return (
    <main className="min-h-full bg-surface-base text-text-primary p-6 font-sans">
      <div className="max-w-xl flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <FileIcon kind="notebook" className="text-text-tertiary" />
          <h1 className="m-0 text-[16px] font-semibold leading-6 text-text-primary">
            DataScript UI
          </h1>
        </div>
        {state.status === "loading" && (
          <p
            data-testid="session-status"
            className="m-0 text-[13px] text-text-secondary"
          >
            Connecting to workspace…
          </p>
        )}
        {state.status === "ready" && (
          <div
            data-testid="session-status"
            data-status="ready"
            className="flex items-center gap-2 text-[13px] text-text-secondary"
          >
            <span>Connected to workspace:</span>
            <strong
              data-testid="workspace-root"
              className="font-mono text-[12px] font-medium text-text-primary"
            >
              {state.info.rootName}
            </strong>
            <Badge variant="success">Ready</Badge>
          </div>
        )}
        {state.status === "error" && (
          <div
            data-testid="session-status"
            data-status="error"
            data-error-kind={state.kind}
          >
            <Banner
              severity="error"
              title="Failed to connect."
              description={state.message}
            />
          </div>
        )}
      </div>
    </main>
  );
}

import { ServerRuntime } from "./runtime/index.ts";
import { WorkspaceShell } from "./workspace/WorkspaceShell.tsx";

const runtime = new ServerRuntime();

export function App() {
  return <WorkspaceShell runtime={runtime} />;
}

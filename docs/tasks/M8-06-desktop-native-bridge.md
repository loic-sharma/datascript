# M8-06 — Desktop: native bridge, downloads and external links

**Status:** todo
**Depends on:** M8-05
**Crates:** `datascript-desktop`, `datascript-server` (a public path check), `web/`
**Diagnostic codes:** none

## Goal
Give the desktop app the native touches a user expects (native save dialogs, reveal in
Finder/Explorer, links opening in the default browser) through a small, locked-down bridge,
without changing how the UI talks to the engine. Native menus are M8-16.

## Scope
- **`runtime.host`**: an optional object on the runtime (absent in `ds ui` and the WASM
  playground) with `openFolder()`, `revealInFileManager(path)`, `openExternal(url)`,
  `saveChartFile(file)` (the existing `ChartExportFile`, `{ filename, mimeType, base64 }`), plus, for M8-07, an open-file event for windows already open and a mount-time
  `takePendingOpenFile()` call.
  M8-14 adds a close-requested hook to the same object. Components check for it and hide or fall back when
  it is missing.
  It is separate from the engine-facing `Runtime` methods (guardrail 2, README § M8).
- **Export** (M4-14): if M4-14 has not landed, skip this item and add it as a "Carried over" item
  to M4-14 instead (so this task doesn't wait for it). Keep M4-14's flow unchanged. The SPA still
  triggers `<a download>` on the one-shot `/api/export/<ticket>` URL and the server streams
  straight to disk with no JS buffering (D-066). The desktop side intercepts it in
  `WebviewWindowBuilder::on_download`, which is synchronous and must set the destination before
  it returns. Implement the flow M8-01 found safe: a blocking dialog inside the callback only if it
  didn't deadlock on any OS; otherwise choose the path in Rust before the download starts and keep
  it in Rust state for `on_download`. Report cancel or failure. Only accept downloads whose URL is
  the window's own `http://127.0.0.1:<port>/api/export/…`. Do not hand an OS path to the
  page or to an HTTP endpoint (it would break guardrail 2 and the D-016 sandbox). Use what M8-01
  found about downloads in each webview.
- **Chart PNG/SVG downloads** are `blob:` URLs revoked after 1 s (`ChartResultsView.tsx`), which
  webviews handle inconsistently. Wire the existing `onExportChartFile` callback (added for VS Code
  in M3-06 and today passed only by `CellResultsView.tsx`/`ResultsWebviewApp.tsx`; thread it
  through `NotebookCanvas.tsx`/`WorkspaceShell.tsx`) to `runtime.host.saveChartFile`: Rust shows the save dialog and writes the bytes. The
  chosen path is never returned to the page.
- **External links** in Markdown cells and docs open in the default browser, never in the app
  window. M8-03's navigation lockdown already denies them in the app; here, denied `http:`/`https:`
  navigations and `target="_blank"` popups are handed to `openExternal` instead of dropped.
- **Security of the bridge** (a `.dsnb` file is untrusted content):
  - `saveChartFile(file)`: Rust reduces `filename` to a plain base name, allows only `.png` and
    `.svg` (matching `mimeType`), and caps the decoded size.
  - `openExternal(url)`: Rust parses the URL and allows only `http:`, `https:` and `mailto:` (the
    schemes `sanitizeMarkdown.ts` already allows), so a Markdown cell can't launch `file://`,
    `smb://` or custom OS URL handlers.
  - `revealInFileManager(path)`: `path` is workspace-relative (POSIX). Rust resolves it against the
    calling window's own workspace root, looked up from the window it came from on the Rust side
    (never a label or root sent by the page), and checks it with `datascript-server`'s path guard
    (D-016, no symlinks out) before revealing it. The path-guard functions are all `pub(crate)`
    today (e.g. `parse_workspace_path`, `verify_existing_dir` in `path_guard.rs`): export one
    documented public function that resolves and verifies a workspace-relative path, rather than
    copying the checks.
- Document the bridge in WEB_UI.md §6.

## Acceptance criteria
- [ ] Unit tests in `web/` that components work with and without `runtime.host`.
- [ ] Rust tests for the URL allowlist and for `revealInFileManager` refusing `..`, absolute paths
      and symlinks that leave the workspace.
- [ ] Manual check on macOS and Windows in the PR: export, chart download, reveal, external link.

## Follow-ups

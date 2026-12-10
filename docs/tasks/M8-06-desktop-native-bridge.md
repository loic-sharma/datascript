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
  `chooseExportDestination(suggestedName)`, `bindExportReservation(id, url)`, `saveChartFile(file)` (the existing `ChartExportFile`, `{ filename, mimeType, base64 }`), plus, for M8-07, an open-file event for windows already open and a mount-time
  `takePendingOpenFiles()` call (a queue, M8-07).
  M8-14 adds a close-requested hook to the same object. Components check for it and hide or fall back when
  it is missing.
  It is separate from the engine-facing `Runtime` methods (guardrail 2, README § M8).
- **Export** (M4-14): the server still streams straight to disk with no JS buffering (D-066).
  Today `ServerRuntime.exportResult()` (`serverRuntime.ts`) calls `POST /api/export`, which starts
  the query and a ticket that expires after 60 s (`DEFAULT_EXPORT_TICKET_TTL`, `export.rs`), then
  triggers `<a download>` on `/api/export/<ticket>` and resolves at once. In the desktop app:
  - **Choose the destination first.** When `runtime.host` exists, `exportResult()` first calls
    `runtime.host.chooseExportDestination(suggestedName)`. Rust shows the save dialog and keeps
    the path in its own state, keyed by an opaque `reservationId` that it returns; the page only
    learns the id or "cancelled", never the path.
    Cancel ends the export with no `POST`. Choosing first keeps a slow dialog from eating the 60 s
    ticket and avoids blocking inside `on_download`. Suggest the same filename the server derives
    (share the derivation, or approximate it client-side).
  - Then `POST /api/export`. If it fails (diagnostics, `429`, disposed runtime), release the
    reservation in `catch`/`finally`. If it succeeds, bind the reservation to the ticket's exact URL
    (`runtime.host.bindExportReservation(reservationId, ticketUrl)`), then trigger `<a download>`.
    `WebviewWindowBuilder::on_download` (synchronous) sets the destination only for a URL bound to
    a reservation of this window (`http://127.0.0.1:<port>/api/export/…`); anything else is
    refused. Several exports can run at once (`useCellExport.ts` allows one per
    `(runId, statementIndex)`), so nothing is matched by "the next download". Reservations that
    are never used expire.
  - **Reporting:** `useCellExport.ts` only hears mid-stream `exportFailed` events today. Rust
    sends a `runtime.host` event on `DownloadEvent::Finished` carrying the `reservationId` (saved,
    or failed with a plain reason such as a disk error), so the page can match it to
    `(runId, statementIndex)`. A mid-stream query error sends both `exportFailed` (with its
    `CellDiagnostic`) and a failed `Finished`: the diagnostic wins, and the generic failure must
    not overwrite it. In desktop mode the cell stays "exporting" until `Finished` arrives.
  - If M8-01 found a blocking dialog inside `on_download` safe on every OS, still prefer the flow
    above because of the ticket TTL. Do not hand an OS path to the
  page or to an HTTP endpoint (it would break guardrail 2 and the D-016 sandbox). Use what M8-01
  found about downloads in each webview.
- **Chart PNG/SVG downloads** are `blob:` URLs revoked after 1 s (`ChartResultsView.tsx`), which
  webviews handle inconsistently. Wire the existing `onExportChartFile` callback (added for VS Code
  in M3-06 and today passed only by `CellResultsView.tsx`/`ResultsWebviewApp.tsx`; thread it
  through `NotebookCanvas.tsx`/`WorkspaceShell.tsx`) to `runtime.host.saveChartFile`: Rust shows the save dialog and writes the bytes. The
  chosen path is never returned to the page.
- **External links** in Markdown cells and docs open in the default browser, never in the app
  window. M8-03's navigation lockdown already denies them in the app; here, denied `http:`/`https:`
  navigations and `target="_blank"` popups, and `mailto:` navigations (Markdown `mailto:` links
  have no `target`, so they arrive in `on_navigation`), are handed to `openExternal` instead of
  dropped.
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
- **Where users reach the bridge:** "Reveal in Finder" / "Show in File Explorer" in the File
  Explorer's context menu for files and folders (`revealInFileManager`), and "Open Folder…" in the
  Command Palette (`openFolder`; M8-16 adds the menu item). Hidden when `runtime.host` is absent.
- Document the bridge in WEB_UI.md §6.

## Acceptance criteria
- [ ] Unit tests in `web/` that components work with and without `runtime.host`.
- [ ] Rust tests for the URL allowlist and for `revealInFileManager` refusing `..`, absolute paths
      and symlinks that leave the workspace.
- [ ] Manual check on macOS and Windows in the PR: export, chart download, reveal, external link.

## Carried over
- [ ] Keep Tauri behind one adapter: import `@tauri-apps/api` in exactly one module (e.g. `web/src/runtime/tauriHost.ts`) that implements `runtime.host`, and check that with a lint rule or a test. The `runtime.host` interface uses only plain promises, callbacks and JSON-serializable values, never Tauri types (`Event`, `UnlistenFn`, `invoke` options). This keeps `ds ui` and tests able to run without a host or with a fake one, and keeps a later change of shell to a rewrite of one file.
- [ ] (from M8-01) Keep the pre-choose-destination export flow (`chooseExportDestination` → `POST /api/export` → `bindExportReservation` → `<a download>`): `tauri-plugin-dialog`'s `blocking_save_file()` dispatches via `run_on_main_thread` and deadlocks if called synchronously inside `on_download`.
- [ ] (from M8-01) Match `DownloadEvent::Finished` by `url` / `reservationId` in Rust state — never assume `DownloadEvent::Finished.path` is `Some`, because `wry 0.58` always passes `None` on macOS WKWebView.
- [ ] (from M8-01) Forward denied external `http:`/`https:`/`mailto:` links to `openExternal` from **both** `on_navigation` and `on_new_window`: on macOS WKWebView, `<a target="_blank" rel="noopener noreferrer">` hits `on_navigation` first, while on Windows WebView2 it hits `on_new_window` and `mailto:` hits `on_navigation`. Also intercept `mailto:` clicks in JS (calling `runtime.host.openExternal` + `preventDefault()`) or add `target="_blank"`, because on WebView2 clicking `mailto:` without `target="_blank"` fires `window.beforeunload` *before* `on_navigation` cancels it (which can trigger a spurious "Leave site?" dialog when a Scratchpad is dirty).
- [ ] (from M8-01) On Windows WebView2, handle `PermissionRequested` for `COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS` (granting it for the workspace's own `http://127.0.0.1:<port>` origin, since `on_download` already enforces the export reservation allowlist): live WebView2 probing showed that a second programmatic `<a download>` without fresh user activation (which expires while `chooseExportDestination` awaits the native save dialog) is otherwise silently suppressed, breaking concurrent exports.

## Follow-ups

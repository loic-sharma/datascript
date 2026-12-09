# M8-12 — Desktop: `TauriRuntime` over IPC (optional)

**Status:** todo
**Depends on:** M8-02, M8-15, M8-06, M8-07, M8-11, M4-14
**Crates:** `datascript-desktop`, `web/`
**Diagnostic codes:** none

## Goal
D-080's optional second phase: talk to the engine through Tauri IPC instead of the loopback HTTP
server, so the app opens no network port. Do this only if the maintainer decides the port is not
acceptable (security review, corporate endpoint tools, or the storage/capability issues of M8-01).

If taken, split this first into (1) Rust IPC commands and streaming export and (2)
`tauriRuntime.ts` and the switch to bundled assets; it is too large for one session.

## Scope
- **Rust:** Tauri commands that call M8-02's service layer, one per `Runtime` method. Runs use M8-15's run registry and stream
  through Tauri Channels, sending the same `WsServerMessage` JSON and `encode_batch_frame` bytes as
  the WebSocket, so the client decoding is shared. Workspace events through a Channel too.
- **Web:** `web/src/runtime/tauriRuntime.ts` implementing `Runtime` with the same JSON shapes as
  `ServerRuntime`, so `types.ts` and components do not change. Pick the runtime at start-up.
- **Export:** with no HTTP server, M4-14's ticket download and M8-06's `on_download` hook no longer
  apply. `TauriRuntime.exportResult` asks Rust to show the save dialog and stream the result from
  the engine's writers straight to the chosen file, with no bytes passing through the page (D-066).
  Write to a temporary file next to it and rename on success (delete it on error), so a failed
  export never leaves a file that looks complete (WEB_UI.md §6).
  Chart downloads keep using `runtime.host.saveChartFile`.
- The page is loaded from bundled assets, so the `remote.urls` capability and the in-process
  server go away in desktop builds; keep the server for `ds ui`. Revisit M8-03's
  `frontendDist = web/dist-welcome/` split: the desktop app now bundles the full SPA itself, so
  make sure it isn't also embedded through `datascript-server`'s `rust-embed`.
- Sandbox, path checks, versioned saves and cancellation behave exactly as over HTTP; run the
  service-level tests from M8-02 and the M8-11 smoke test against the IPC path.
- Update D-080 (Phase 2 taken) and WEB_UI.md §6.

## Acceptance criteria
- [ ] The desktop app works with no listening socket (checked in the smoke test).
- [ ] Everything in M8-11 passes on the IPC path.

## Follow-ups

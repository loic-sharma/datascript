# M4-21 — Web UI: scaffold, `Runtime` & save queue (M4 v1)

**Status:** todo
**Depends on:** M4-01, M4-20, M2-13
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Create the `web/` project and the plumbing every later UI task builds on: the toolchain, the
`Runtime` interface with its `ServerRuntime` implementation, and the save queue that keeps
auto-save safe ([WEB_UI.md §2](../WEB_UI.md#serialization-grammar--canonical-layout),
[§6](../WEB_UI.md#the-runtime-abstraction-web-wasm-desktop-vs-code), D-063). This task ships no
visual design: the page it serves is a bare placeholder. The design system is M4-22 and the
workspace shell is M4-02. Split out of M4-02.

## Scope
- **Scaffold**:
  - Initialize `web/` with React, TypeScript (strict), Vite, Tailwind CSS (installed and wired
    into the build, no theme yet), CodeMirror 6 as a dependency, Vitest and Playwright.
  - The production build writes to `web/dist/`, which `datascript-server` embeds with
    `rust-embed`. Today git tracks only a placeholder `web/dist/index.html` (from M4-01), and
    Vite empties `outDir` on every build, so the first build would delete it. Decide and document
    in `web/README.md` (and DECISIONS.md) how this works: either build output stays untracked
    (`.gitignore` everything in `web/dist/` except a placeholder kept elsewhere and copied in
    when `dist/` is empty, or a `build.rs` that writes one), or the built UI is committed. Plain
    `cargo build` must keep working without Node installed, and M6-02's release build must embed
    the real UI. Note that `rust-embed` reads files from disk in debug builds but embeds them at
    compile time in release builds, so a release `ds` must be rebuilt after the web build.
  - Vite dev-server proxy to a running `ds ui` (all `/api/*` routes and `WS /api/ws`), so
    frontend work gets hot reload against the real server. Document how to start both.
  - The built page loads with no CSP violations under the server's header (`CONTENT_SECURITY_POLICY`
    in `crates/datascript-server/src/assets.rs`): no inline scripts, no external origins. Fonts,
    icons and everything else must be bundled (`font-src` falls back to `'self'`).
- **`Runtime` & `ServerRuntime`**:
  - Define the TypeScript `Runtime` interface from [WEB_UI.md §6](../WEB_UI.md#the-runtime-abstraction-web-wasm-desktop-vs-code)
    and the request/response types for every route M4-01 and M4-20 expose. Components must never
    call `fetch` or `WebSocket` directly.
  - `Runtime.capabilities` (`workspaceFiles`, `streamingExport`, `exportFormats`, `hostTables`)
    is filled from `GET /api/info`, so `ServerRuntime` is created asynchronously (for example a
    `ServerRuntime.connect()` factory that calls `getInfo` first).
  - Implement in `ServerRuntime`: `getInfo`, `updatePrefs`, `check`, `schemaOf`, `listFiles`,
    `readFile`, `writeFile`, `createFile`. Declare `run`, `complete`, `hover`, `signatureHelp` and
    `exportResult`, but have them throw a clear "not implemented yet" error (M4-09, M4-04 and
    M4-14 implement them).
  - Map HTTP errors to typed errors the UI can switch on: `401` (session lost), `403`, `404`,
    `409` (changed on disk), `428`, and network failure or timeout. Keep the server's `ApiError`
    message for display.
  - Cookie session auth: a page reload keeps the session, and two `ds ui` instances on different
    ports stay signed in independently.
- **Save queue** (one per open file, [WEB_UI.md §2](../WEB_UI.md#serialization-grammar--canonical-layout)):
  - At most one `PUT` per path in flight. Edits made while a `PUT` is in flight merge into a single
    follow-up save, sent with the fresh `version` from the previous response.
  - After a timeout, lost response or error other than `409`, resend **the same cells** with the
    **old** `expectedVersion`, and send newer edits only after that answers. The server's
    idempotent `PUT` makes this safe.
  - A `409` stops the queue for that file and reports "changed on disk", keeping the unsaved edits
    in memory. The queue exposes this state for M4-02's banner; it doesn't draw it.
  - Two ways out of the stopped state, for the banner's buttons (WEB_UI.md §2):
    - **Reload from disk**: drop pending edits, re-read the file with `readFile`, and restart the
      queue from the returned document and `version`.
    - **Overwrite disk**: re-read the file only to get its current `version`, then save the local
      cells with that version and restart the queue.
  - A flush operation (for `Cmd/Ctrl+S` and before closing a file) that resolves once everything
    is saved or a save fails.
  - The queue is plain TypeScript with no React or DOM dependency, so it is fully unit-testable
    with fake timers and a fake `Runtime`.

## Acceptance criteria
- [ ] Vitest unit tests for the save queue:
  - edits made while a slow `PUT` is in flight produce exactly one follow-up `PUT` with the fresh
    `version`, and no `409`;
  - a timed-out `PUT` is resent with the same cells and the old `version`, newer edits are sent
    only after it answers, and no conflict is reported whether or not the original had landed;
  - a `409` stops the queue and keeps unsaved edits;
  - reload-from-disk discards pending edits and resumes from the fresh `version`, and
    overwrite-disk saves the local cells with the fresh `version` and resumes;
  - flush resolves only after the last save answers.
- [ ] Vitest unit tests for `ServerRuntime`'s error mapping (each status above, plus network
      failure) using a mocked `fetch`.
- [ ] Playwright harness that builds `web/`, then builds and starts a real `ds ui` (so the
      embedded UI is the fresh build) on a temp workspace, and signs in. M4-02, M4-22 and later UI tasks reuse it. Smoke tests: the strict CSP header is present
      and the page logs no CSP violations, a page reload keeps the session, and two `ds ui`
      instances open at once both stay signed in.
- [ ] After `npm run build` in `web/`, `git status` shows no deleted or unexpected files, and
      `cargo build --workspace` still passes on a fresh clone without Node installed. The chosen
      `web/dist/` approach is recorded in DECISIONS.md.

## Follow-ups

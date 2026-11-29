# M4-21 — Web UI: scaffold, `Runtime` & save queue (M4 v1)

**Status:** done — Scaffolded `web/` (React, strict TS, Vite 8, Tailwind CSS 4, CodeMirror 6, Vitest, Playwright), added `rust-embed` missing-dist fallback, implemented `Runtime`/`ServerRuntime`/`FileSaveQueue`, Vitest unit tests (33), Playwright E2E harness + smoke tests (3), and CI `web` job.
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
    `rust-embed`. Document the build step in `web/README.md` and make sure `cargo build` still
    works on a fresh clone (an empty or placeholder `web/dist/` must not break it).
  - Vite dev-server proxy to a running `ds ui` (all `/api/*` routes and `WS /api/ws`), so
    frontend work gets hot reload against the real server. Document how to start both.
  - The built page loads with no CSP violations under the server's header (`CONTENT_SECURITY_POLICY`
    in `crates/datascript-server/src/assets.rs`): no inline scripts, no external origins. Fonts,
    icons and everything else must be bundled (`font-src` falls back to `'self'`).
- **`Runtime` & `ServerRuntime`**:
  - Define the TypeScript `Runtime` interface from [WEB_UI.md §6](../WEB_UI.md#the-runtime-abstraction-web-wasm-desktop-vs-code)
    and the request/response types for every route M4-01 and M4-20 expose. Components must never
    call `fetch` or `WebSocket` directly.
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
  - A flush operation (for `Cmd/Ctrl+S` and before closing a file) that resolves once everything
    is saved or a save fails.
  - The queue is plain TypeScript with no React or DOM dependency, so it is fully unit-testable
    with fake timers and a fake `Runtime`.

## Acceptance criteria
- [x] Vitest unit tests for the save queue:
  - edits made while a slow `PUT` is in flight produce exactly one follow-up `PUT` with the fresh
    `version`, and no `409`;
  - a timed-out `PUT` is resent with the same cells and the old `version`, newer edits are sent
    only after it answers, and no conflict is reported whether or not the original had landed;
  - a `409` stops the queue and keeps unsaved edits;
  - flush resolves only after the last save answers.
- [x] Vitest unit tests for `ServerRuntime`'s error mapping (each status above, plus network
      failure) using a mocked `fetch`.
- [x] Playwright harness that builds `web/`, starts a real `ds ui` on a temp workspace, and signs
      in. M4-02, M4-22 and later UI tasks reuse it. Smoke tests: the strict CSP header is present
      and the page logs no CSP violations, a page reload keeps the session, and two `ds ui`
      instances open at once both stay signed in.
- [x] `cargo build --workspace` passes on a fresh clone without running the web build first.

## Follow-ups
- **Note (save queue retry refinement):** Resending the exact failed payload with the old
  `expectedVersion` before newer edits applies when the server outcome is unknown (`timeout`,
  `network`, `server_error` 5xx). On a definite `4xx` rejection other than `409` (such as `400`,
  `401`, `403`, `404`, `413`, `422`, `428`), the server rejected the write before modifying disk,
  so `retryDoc` is cleared and newer edits can safely supersede the rejected payload with the same
  old `expectedVersion` (e.g. undoing an oversized paste after `413`).
- Isolate `ui-prefs.json` in the Playwright harness (e.g. via a config-dir flag or env var on
  `ds ui`) once theme/preferences persistence is tested in E2E (carried over to M4-02).
- Align axum's JSON body limit on `/api/file` and `/api/check` with `MAX_EDITABLE_FILE_BYTES`
  (16 MiB) instead of axum's default 2 MiB limit (tracked in M4-23).
- Ensure release packaging runs `npm run build` in `web/` before `cargo build --release` so
  release binaries embed the built SPA instead of the fallback page (carried over to M6-02).

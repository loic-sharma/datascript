# M4-01 — Local server foundation (`ds ui`): sign-in & check

**Status:** done — Added `datascript-server` (`BoundServer`, port-scoped cookie sign-in, `Origin` middleware, strict CSP, atomic per-root prefs, `POST /api/check`, `GET /api/schema`, embedded placeholder SPA), `StitchedProgram::in_scope_lets` in `datascript-compiler`, and `ds ui [dir]` in `datascript-cli`.
**Depends on:** M4-08, M4-12
**Crates:** `datascript-server`, `datascript-cli`, `datascript-compiler` (in-scope `let` summary helper)
**Diagnostic codes:** none (sandbox errors are M4-12's `DS3007`)

## Goal
`ds ui [dir]` starts an axum server on 127.0.0.1 with a random port, prints the launch URL with a
per-launch token, and opens the browser. Implements cookie sign-in, strict CSP, server-side
preferences, whole-notebook `POST /api/check`, `GET /api/schema`, the D-016 sandbox set to the
root (hardened in M4-12), and embedded SPA serving ([WEB_UI.md §6](../WEB_UI.md#server-auth-csp--api-contract-datascript-server-m4-01-m4-10-m4-14-m4-04--m4-16)).
The workspace files API (`/api/files`, `/api/file`) is M4-20; WebSocket streaming runs and
row-limit capping land in M4-10; export in M4-14; the Vite dev proxy in M4-21 (originally M4-02).

## Scope
- **Crate & command**: add the `datascript-server` crate and `ds ui [dir]` in `datascript-cli`:
  bind axum to `127.0.0.1` on a random port, print the launch URL with its token, and open the
  browser.
- **Cookie sign-in, `Origin` checks & CSP**:
  - `GET /?token=<token>` validates the launch token, mints a separate random session id, sets
    `Set-Cookie: ds_session_<port>=<session id>; HttpOnly; SameSite=Strict; Path=/`, and `302`
    redirects to `/`. The port is in the name because cookies are shared by every server on
    `127.0.0.1` regardless of port, so a fixed name would let a second `ds ui` sign out the first
    ([WEB_UI.md §6](../WEB_UI.md#server-auth-csp--api-contract-datascript-server-m4-01-m4-10-m4-14-m4-04--m4-16)).
  - `GET /` with neither a valid cookie nor a valid token serves a small static page telling the
    user to open the URL `ds ui` printed.
  - Require the session cookie on all API routes, plus `Origin` check on mutating routes (`POST`,
    `PUT`, `PATCH`, `DELETE`). Later tasks (M4-20, M4-10, M4-14, M4-16) reuse this middleware.
  - Serve the SPA HTML with the strict Content-Security-Policy header in
    [WEB_UI.md §6](../WEB_UI.md#server-auth-csp--api-contract-datascript-server-m4-01-m4-10-m4-14-m4-04--m4-16).
- **Embedded SPA & shared session**:
  - Embed built `web/` assets with `rust-embed`, with a placeholder `web/dist/index.html` until
    M4-21 (originally M4-02).
  - One shared `Arc<Session>` serves concurrent requests (D-011), with `ExecContext::sandbox` set
    to the workspace root (D-016, M4-12).
- **Info & preferences** (confined to root per D-016):
  - `GET /api/info` & `PATCH /api/prefs`: persist per-root UI preferences (`row_limit`, theme) in
    the user's OS config dir (`dirs::config_dir()`) so settings survive `ds ui`'s random port.
- **Whole-notebook check & schema**:
  - `POST /api/check`: checks a `.ds` script or whole `.dsnb` notebook in one pass via M4-08's
    `StitchedProgram`, returning diagnostics grouped by `cellIndex` (UTF-16, D-025) and per-cell
    in-scope `let` summaries. The cells (or script text) come in the request body
    (`{ path, cells }`), so this task does not read or parse `.dsnb` files and does not need M4-13.
  - **In-scope `let` summaries need a small compiler helper.** `datascript-compiler` has no API
    for them yet: `ide::document_symbols` lists top-level `let`s with their kind and type or
    column count (from an `Analysis`), and `StitchedProgram::whole_notebook` + `map_cell_span`
    map stitched offsets back to cells, but nothing joins them per cell. Add a pure helper (no
    DataFusion, tokio, or filesystem; still builds for `wasm32-unknown-unknown`) that returns, for
    each cell, the `let`s visible to it (name, scalar or tabular, type or columns when known, and
    the defining `cellIndex`), with unit tests in `datascript-compiler`. M4-17's Scope tab reads it.
  - `GET /api/schema?source=`: inspect the schema of a file or host table via `Session`.

## Acceptance criteria
- [x] API integration tests covering:
  - cookie sign-in (`GET /?token=` → `Set-Cookie` + `302`, cookie value ≠ launch token, subsequent
    `GET`/`POST` with cookie, missing/wrong cookie, the static page on `GET /` without either,
    bad `Origin` on mutating requests, strict CSP header on `/`);
  - **two servers at once** on different ports in one cookie jar: both stay authenticated after
    each one signs in;
  - server-persisted preferences (`PATCH /api/prefs` → `GET /api/info` across server restarts);
  - whole-notebook `POST /api/check` with cross-cell `let`s and UTF-16 mapped spans, including the
    per-cell in-scope `let` summaries.
- [x] Through the API (`POST /api/check` and `GET /api/schema`), `from '/etc/passwd' | take 1` and
      `from '../x.csv'` fail with `DS3007` (the sandbox is wired to the root; M4-12 covers the
      engine cases).

## Carried over
- [x] (from planning, 2026-11-24) If M7-01 is done, `ExecContext::allow_remote` exists: leave it off for `ds ui` unless started with `--allow-remote`, with an API test that a URL source is rejected without it. (If M7-01 lands after this task, M7-01 does it.) — M7-01 is still `todo`; handed off to M7-01's "Carried over" section.

## Follow-ups
- (Owned by M7-01) Wire `ExecContext::allow_remote` (default off) and `ds ui --allow-remote` once M7-01 adds remote sources, with an API test.
- (Owned by M4-20) Flip `ServerCapabilities::workspace_files` to `true` in `crates/datascript-server/src/api.rs` when `/api/files` and `/api/file` land.

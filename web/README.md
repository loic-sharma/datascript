# DataScript Web UI (`web/`)

Shared React + TypeScript + Vite front end for `ds ui` (embedded into `datascript-server` via
`rust-embed`), the future WASM playground (M5), and shared result components for VS Code (M3-06).

See [docs/WEB_UI.md](../docs/WEB_UI.md) and [docs/WEB_UI_WIRE.md](../docs/WEB_UI_WIRE.md) for the
design specification and JSON/WebSocket wire contract.

## Prerequisites

- Node.js 22+ and npm
- Rust toolchain (for running `ds ui` locally and running Playwright E2E tests)

Install dependencies:

```bash
cd web
npm ci
```

Install Playwright's Chromium browser once (for E2E tests; add `firefox` for the cross-browser smoke suite):

```bash
npx playwright install chromium
npx playwright install firefox # optional, for npm run test:e2e:firefox
```

## Production build (embedded in `ds ui`)

```bash
cd web
npm run build
```

This writes the production bundle to `web/dist/` (gitignored). `crates/datascript-server` embeds
`web/dist/` with `rust-embed` (`#[allow_missing = true]`):

- **Fresh clone without running `npm run build`:** `cargo build --workspace` and
  `cargo test --workspace` still succeed; `ds ui` serves a built-in fallback page reminding you to
  build `web/`.
- **Debug builds (`cargo run` / `target/debug/ds`):** `rust-embed` reads `web/dist/` directly from
  disk on every request, so rebuilding `web/` takes effect immediately without recompiling Rust.
- **Release builds (`cargo build --release`):** Always run `npm run build` in `web/` **before**
  `cargo build --release`. Because `rust-embed` uses `#[allow_missing = true]` so fresh clones
  compile without Node, a release build made without `web/dist/` will silently embed the fallback
  page instead of the SPA. `crates/datascript-server/build.rs` watches `web/dist/` in release
  builds so rebuilding `web/` triggers re-embedding.

## Local development with hot reload (`ds ui` + Vite proxy)

Vite proxies all `/api/*` HTTP routes and `WS /api/ws` to a running `ds ui` instance, rewriting the
`Origin` header from Vite's dev origin to `ds ui`'s origin so mutating routes and WebSocket
upgrades pass the server's `Origin` check.

1. Start `ds ui` on a known port (default expected by Vite is `7777`):

   ```bash
   cargo run -p datascript-cli -- ui ./examples --port 7777 --no-open
   ```

2. Open the printed launch URL (`http://127.0.0.1:7777/?token=...`) once in your browser to set the
   `HttpOnly` `ds_session_7777` cookie on `127.0.0.1`. (Cookies on `127.0.0.1` are shared across
   ports per RFC 6265, so Vite on `http://127.0.0.1:5173` automatically sends that cookie on
   proxied `/api/*` requests.)

3. Start the Vite dev server (use `DS_UI_URL` if `ds ui` is on a different port):

   ```bash
   cd web
   npm run dev
   # or: DS_UI_URL=http://127.0.0.1:8888 npm run dev
   ```

4. Open `http://127.0.0.1:5173/` (use `127.0.0.1`, not `localhost`, so the browser sends the
   `127.0.0.1` session cookie).

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Start Vite dev server on `http://127.0.0.1:5173` with `/api` proxy |
| `npm run build` | Build production bundle into `web/dist/` |
| `npm run build:vscode` | Build the shared results webview bundle for `editors/vscode/` |
| `npm run typecheck` | Run strict TypeScript checking across `src/`, `e2e/`, and configs |
| `npm run test:unit` | Run Vitest unit tests (`ServerRuntime`, `FileSaveQueue`, …) |
| `npm run test:e2e` | Build `web/`, start real `ds ui` instances, and run Playwright E2E tests (Chromium) |
| `npm run test:e2e:firefox` | Run the lightweight Firefox cross-browser smoke suite (`smoke`, `results-grid`, `export`) |
| `npm test` | Run `typecheck`, `test:unit`, and `test:e2e` |

Playwright E2E tests use `DS_BIN` if set, otherwise `../target/debug/ds` (building
`datascript-cli` automatically if missing). Set `DS_SKIP_WEB_BUILD=1` to skip rebuilding `web/`
during Playwright `globalSetup`.

## Visual-regression baselines

Canonical Playwright visual baselines (`web/e2e/__snapshots__/**/*-linux.png`) match CI's
`ubuntu-latest` Chromium renderer with tight tolerances (`maxDiffPixelRatio: 0.005`). On macOS and
Windows, `npm run test:e2e` runs every functional, CSP, theme, and accessibility test and skips
Linux-only visual assertions (pass `DS_VISUAL_TESTS=1` to run them locally).

To regenerate the canonical Linux baselines on any branch without local Docker:

```bash
gh workflow run update-web-snapshots.yml --ref <branch>
gh run watch
gh run download <run-id> -n web-snapshots -D web/e2e/__snapshots__
```

Inspect the downloaded PNGs, then commit and push them to your branch.

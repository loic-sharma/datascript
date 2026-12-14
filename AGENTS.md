# AGENTS.md — working agreement

DataScript is a KQL-inspired, pipe-based query language in Rust, running on Apache DataFusion,
targeting the CLI, a local web UI (`web/`), the browser (WASM), and VS Code (`editors/vscode/`).
Read [README.md](README.md) for the vision. This file explains how to work in the repo.

## Before you start a session

1. Read [docs/tasks/README.md](docs/tasks/README.md). Pick a task whose status is `todo` and whose
   dependencies are all `done`, unless the user assigned one.
2. Read the task file and the docs it links. At minimum skim [ARCHITECTURE.md](docs/ARCHITECTURE.md),
   [DIAGNOSTICS.md](docs/DIAGNOSTICS.md), and [TESTING.md](docs/TESTING.md) (plus
   [web/README.md](web/README.md) or [editors/vscode/README.md](editors/vscode/README.md) if working there).
3. Set the task's status to `in-progress` in both the task file and the index table (if you hit a
   blocker, set `blocked` in both and explain why in the task file).
4. Work on a branch named `task/<id>-<slug>`, e.g. `task/M1-02-parser`.

## While working

- **Tests first.** Behaviour is specified with `.dstest` golden files under `tests/cases/`
  (see [TESTING.md](docs/TESTING.md)). Add cases for the happy path *and* errors; error output is
  first-class behaviour.
- **Errors are a top priority.** Never return a bare string error to a user. Produce a `Diagnostic`
  with a code, primary span, plain-word message, and help when a fix is likely
  ([DIAGNOSTICS.md](docs/DIAGNOSTICS.md)).
- **Respect the layering** in [ARCHITECTURE.md](docs/ARCHITECTURE.md): `datascript-diagnostics`,
  `datascript-syntax`, and `datascript-compiler` stay pure (no I/O, async, or DataFusion);
  `datascript-engine` stays backend-agnostic; all four plus `datascript-datafusion`
  (`--no-default-features --features wasm`) must build for `wasm32-unknown-unknown`.
- **Web, server, and desktop guardrails:** any `web/`, `datascript-server`, or M8 change must follow
  the boundary rules in [docs/tasks/README.md](docs/tasks/README.md#web-server-and-desktop-guardrails).
- **The spec is the contract.** If an implementation must differ from [LANGUAGE.md](docs/LANGUAGE.md),
  update the spec in the same change and record the reason in [DECISIONS.md](docs/DECISIONS.md).
- **Diagnostic codes** come only from the block your task file names (D-018). Never pick the
  "next free" code outside it.
- Keep changes scoped to the task. If you find out-of-scope work, add a new task file (next free id
  in the right milestone) and an index row rather than doing it inline.

## Finishing a task

Run the CI checks for every area you touched ([.github/workflows/ci.yml](.github/workflows/ci.yml)):

- **Rust workspace:** `cargo fmt --all --check`,
  `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`
  (and `cargo test -p datascript-datafusion --no-default-features` if touching `datascript-datafusion`).
- **`wasm32-unknown-unknown`:**
  `cargo check --target wasm32-unknown-unknown -p datascript-diagnostics -p datascript-syntax -p datascript-compiler -p datascript-engine`
  and `cargo check -p datascript-datafusion --no-default-features --features wasm --target wasm32-unknown-unknown`
  (on macOS, set `CC_wasm32_unknown_unknown`/`AR_wasm32_unknown_unknown` per `ci.yml`).
- **WASM crates (`datascript-wasm-*`):** run `wasm-pack test --headless --chrome` on
  `crates/datascript-wasm-{compiler,engine}` and check the `wasm-release` size/smoke gates in `ci.yml`.
- **`web/`** ([web/README.md](web/README.md)): rebuild `ds` (`cargo build -p datascript-cli`) if
  Rust changed, then run `npm run typecheck`, `npm run build:vscode`, `npm run test:unit`,
  `npm run test:e2e`, and `DS_SKIP_WEB_BUILD=1 npm run test:e2e:firefox`.
- **`editors/vscode/`** ([editors/vscode/README.md](editors/vscode/README.md)): rebuild `ds` if
  Rust changed, then run `npm run typecheck`, `npm run test:grammar`, `npm run test:unit`,
  `npm run test:e2e`, and `npm run package`.

Then wrap up the task record:

- Every acceptance criterion is met, or the gap is written under "Follow-ups" in the task file.
- **Hand every follow-up to an owner.** A follow-up must never live only in the finished task's
  file: add `- [ ] (from <id>) …` to the owning task's "Carried over" section (above "Follow-ups"),
  or create a new task file with an index row. Purely informational notes need no owner.
- Set status to `done` in both the task file (with a one-line summary of what landed) and the index.

## Common commands

```bash
cargo fmt --all
cargo test --workspace                    # includes .dstest golden tests
DS_BLESS=1 cargo test -p datascript-tests # rewrite expected sections of .dstest files
cargo run -p datascript-cli -- run examples/top_customers.ds
```

## Conventions

- Rust edition 2024 (`rust-version = "1.94"`, stable toolchain). [Cargo.toml](Cargo.toml) enforces
  `unsafe_code = "forbid"` workspace-wide; narrow per-crate overrides exist only for `wasm-bindgen`
  FFI (`datascript-wasm-*`) and isolated Windows FFI helpers (`#[expect(unsafe_code, ...)]` + safety comment).
- Error codes: `DS` + 4 digits, ranges in [DIAGNOSTICS.md](docs/DIAGNOSTICS.md#error-code-ranges).
  Never reuse a retired code.
- Crate names are `datascript-*`. The binary is `ds`.
- Public APIs in core crates get doc comments. Internal code gets comments only where the "why" is
  not obvious.

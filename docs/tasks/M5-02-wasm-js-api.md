# M5-02 — JS/TS API (`@datascript/wasm`)

**Status:** todo
**Depends on:** M5-01, M3-02 (`complete` lives in the compiler), M4-08 (`StitchedProgram`), M4-13 (`.dsnb` parser), M2-13
**Crates:** `datascript-wasm-compiler`, `datascript-wasm-engine` (plus the `@datascript/wasm` TS package)

## Goal
A typed JS API: `init()`, `registerFile(name, bytes | File | URL)`, `check(text)`, `run(text)`
(Arrow IPC + RenderSpec + diagnostics), `complete(text, offset)`. Runs in a Web Worker so the UI
stays responsive. `check` and `complete` use the compiler module and are available as soon as it
loads; the engine module loads lazily on the first `run` or schema lookup. Cancelling a run stops
the worker (a CPU-bound query cannot observe a dropped stream on one thread). Diagnostic positions
are UTF-16 (D-025).

## Scope
The sketch above (and the one in ARCHITECTURE.md § WASM constraints) is the minimum. The API must
also cover what `web/` (M4-21's `Runtime` interface, M5-03) and the parity tests (M5-04) need:
- programs with several statements: `run` yields one result per query, with its statement index,
  and can run one statement by index (D-065). The index form checks the whole program, as
  `Session::run_statement` does, so it is for plain `.ds` scripts only;
- **notebooks** (D-064), all through M4-13's `.dsnb` parser and M4-08's `StitchedProgram`, matching
  `ds ui` exactly ([WEB_UI.md §3](../WEB_UI.md#upstream-let-prepending--ds1085)):
  `parseNotebook(text)` / `serializeNotebook(cells, baseText?)` (the same content-diff
  serializer), `checkNotebook(cells)` (whole-notebook check, diagnostics grouped by `cellIndex`),
  and `runCell(cells, cellIndex, { mode: "cell" | "statement" | "bindings", statementIndex?, now })`
  using M4-08's cell stitching and `DS1085` step exactly as M4-10 does, with `DS0004`
  suppression, so a broken neighbouring statement never blocks a statement run.
  `complete`/`hover`/`signatureHelp` also accept `(cells, cellIndex, offset)` over the same
  stitching;
- the 10,000-row UI display limit decided in D-066 (closed Q-007), and the `truncated` flag;
- `schema(source)`, `hover(text, offset)`, `signatureHelp(text, offset)`, `explain(text)`;
- `registerTable` for host tables, and listing and removing registered files;
- an injected `now` (core crates read no clock, ARCHITECTURE.md) so `now()`/`ago()` work and
  parity tests are stable;
- an `AbortSignal` on `run`;
- **panic recovery (`DS9001`)**: install `set_panic_handler` on both WASM modules inside the Web
  Worker; when a panic traps (`RuntimeError: unreachable`), surface the captured v1 `DS9001` JSON
  diagnostic to the caller and discard/recreate the trapped Wasm instance (re-registering files
  and host tables as needed) so subsequent calls work cleanly.
Write the final API into ARCHITECTURE.md § WASM constraints and [WEB_UI.md §6](../WEB_UI.md#the-runtime-abstraction-web-wasm-desktop-vs-code) (M4-01/M4-10).

## Acceptance criteria
- [ ] Generated `.d.ts` plus hand-written docs. Vitest tests in Node and in a browser.
- [ ] Notebook Vitest tests: `DS1085` (once, for a broken upstream `let`), a statement run succeeding next to a
      broken statement in the same cell, `mode: "bindings"` ignoring a half-typed query, cross-cell `let` completion, and a `.dsnb` round trip
      through `parseNotebook`/`serializeNotebook`, with results identical to M4-08's and M4-13's fixtures.

## Carried over
- [ ] (from planning, 2026-11-24) If M7-01 is done, URL sources are allowed natively (`ExecContext::allow_remote`). In the browser, fetch them with `fetch` (CORS permitting) instead of needing `registerFile`, honour `allow_remote`, and turn fetch failures into M7-01's errors, with a Vitest test. (If M7-01 lands after this task, M7-01 adds this item's work to M5-03 or a new task.)
- [ ] (from planning, 2026-11-24; owner M2-46 since the 2026-12-11 split of M2-25) M2-46 makes the in-memory engine write `output` into the registered-file store. Reporting written files from `run` in the JS API (path, format, rows), so the UI can offer a download, with a Vitest test, is done by whichever of this task and M2-46 lands second. If M2-46 is done, do it here. Otherwise add `- [ ] (from M5-02) Report written files from `run` in the JS API …` to M2-46's "Carried over" (M2-46's scope already names this case); until M2-46, `output` is a check-time error on the in-memory engine.
- [ ] (from M4-08, updated by M4-11) In `runCell`, branch on `stitched.into_run_plan()` (`CellRunPlan::Execute` vs `CellRunPlan::CheckOnly`, D-067, D-076): on `CheckOnly`, run `check` and pass `&analysis` to `map_cell_diagnostics(&analysis)`; on `Execute`, use `Session::start_cell` (or `StitchedProgram::compile_cell`) so unused broken upstream `let`s do not block execution while used ones (including indirect chains and boundary `DS0106`/`DS0153`) emit `DS1085`.

## Follow-ups

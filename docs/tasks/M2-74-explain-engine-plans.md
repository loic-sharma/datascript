# M2-74 — `ds explain --engine`: show DataFusion's plans

**Status:** todo
**Depends on:** M1-09
**Crates:** `datascript-engine`, `datascript-datafusion`, `datascript-cli`
**Diagnostic codes:** none.

## Goal
Let a user (and the agents doing M2-75…M2-78) see what DataFusion does with a query: after the IR
that `ds explain` prints today, `ds explain --engine` prints DataFusion's optimized logical plan and
physical plan of each query. M2-75…M2-78 use it to check plan rewrites, `TopK`, and scans.

This is one of five tasks split from closed PR #115 (an architectural review of the DataFusion
backend), which did all five in one change. That PR's head commit `513fb8c` is the **reference
implementation**: `git fetch origin pull/115/head && git show 513fb8c`. Reuse its code where it is
right, but review it as new code: it was reviewed once, as part of a 1,500-line change.

## Scope
1. `Engine::explain(&self, plan, ctx) -> Result<Option<String>, Diagnostic>` in
   `datascript-engine`, defaulting to `Ok(None)`, with a doc comment.
2. `Session::explain_engine(src, file, ctx) -> Result<String, Vec<Diagnostic>>`: the IR explain,
   then `-- query {i} on {engine} --` and the engine text per query, behind the same panic boundary
   (`catch_panic_async`) as `run`.
3. The DataFusion engine implements it: resolve the scans and lower exactly as `execute` does (one
   shared `prepare` function, so the plan shown is the plan run), then print
   `optimized.display_indent()` and `displayable(physical).indent(true)`.
4. `ds explain --engine` in `datascript-cli` (`ExplainArgs`), with an example line in its help.
5. README's `ds explain` row and ARCHITECTURE.md's engine section mention it.

## Acceptance criteria
- [ ] Plans change between DataFusion versions, so no golden file contains them. Rust tests check
      single facts instead: a CLI test that `ds explain --engine` prints both plans for each query,
      and an integration-test helper (`explain_engine`) that later tasks reuse.
- [ ] A query that fails to resolve or lower gives the same diagnostics as `ds run`.
- [ ] An engine without plans (`Ok(None)`) prints the IR only, with no empty headings.
- [ ] A decision entry (next free `D-` number when this lands) records that engine plans never go
      in golden files.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Follow-ups

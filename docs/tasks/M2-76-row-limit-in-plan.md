# M2-76 — Put the UI row limit into the DataFusion plan

**Status:** todo
**Depends on:** M2-74
**Crates:** `datascript-datafusion`
**Diagnostic codes:** none.

## Goal
With `ExecContext::row_limit` (D-066, the UI's 10,000-row cap) the engine reads the whole result
and `LimitedBatchStream` cuts it, so `sort` sorts all input. End the DataFusion plan in
`LIMIT row_limit + 1` instead: a sort becomes `TopK(fetch=n+1)` and scans stop early, and the
session still sees the extra row that marks the result `truncated`.

Split from closed PR #115; reference implementation in `513fb8c` (`DataFusionEngine::prepare` in
`crates/datascript-datafusion/src/lib.rs`, `LogicalPlanBuilder::limit(0, Some(n.saturating_add(1)))`).

## Decide first (maintainer sign-off, record in a decision entry)
- **Tie order:** rows that tie on the sort key can come out in a different order from `TopK` than
  from a full sort. D-083 does not fix the order of ties; confirm that is acceptable for the UI.
- **Errors past the limit:** a runtime error in a row the plan no longer computes stops being
  reported. A query can "succeed" under the UI that fails in `ds run`. Accept, or keep the full plan.
- **Never around a write:** the limit must not wrap a plan that writes a file (`output`, M2-27), or
  the file loses rows. Add that rule to M2-27's "Carried over".

## Acceptance criteria
- [ ] Integration tests (with M2-74's `explain_engine`): a row limit gives `TopK(fetch=limit+1)`;
      the rows equal `take limit`; `truncated` is set; a limit equal to the row count is not
      truncated; `row_limit = usize::MAX`/`u64::MAX` does not overflow.
- [ ] Multi-query scripts: the limit applies to each result, not the script.
- [ ] Same results as without the limit on every golden case (run the suite with a large limit).
- [ ] Decision entry (next free `D-` number) with the three points above.
- [ ] `cargo fmt --all`, clippy, `cargo test --workspace`, the wasm32 checks pass.

## Follow-ups

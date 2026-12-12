# M2-55 — Charts for `make-series` output

**Status:** blocked: on [Q-011](../DECISIONS.md#q-011--gap-filling-make-series-densify-or-both)
(via M2-04). If Q-011 picks `densify` only, there is no new output shape to draw and this task is
deleted.
**Depends on:** M2-04
**Crates:** `web` (charts), `editors/vscode` (results panel, which reuses the web charts), `datascript-compiler` (only if the `RenderSpec` shape from M2-04 needs a change)
**Diagnostic codes:** none expected. If one turns out to be needed, stop and ask for a block (D-018).

## Goal
Split from [M2-04](M2-04-make-series.md) (2026-12-11). M2-04 makes `make-series … | render
timechart` check and produce a `RenderSpec`. This task draws it: one line per series from the
`dynamic` arrays, in the web UI (M4-03's charts) and the VS Code results panel (M3-06, which reuses
them).

## Acceptance criteria
- [ ] The web charts draw a `make-series` result with one and several series (`by` keys), with
      unit tests in `web/src/components/results/` and a Playwright screenshot test.
- [ ] Missing buckets show as the `default=` value M2-04 filled in, not as gaps.
- [ ] Remove the "cannot draw it yet" note M2-04 adds to LANGUAGE.md §6.2.
- [ ] The VS Code panel draws the same chart (its existing chart tests cover it).
- [ ] The web and VS Code test suites pass.

## Carried over
- [ ] (from M2-13, via M2-04) M4 runs before M2, so `web/` charts (M4-03) know only scalar columns. LANGUAGE.md §6.2 fills chart roles from typed scalar columns; make-series output is a `dynamic` array per series. (M2-04 updates §6.2.) M4-03 is done: teach the web charts (and the VS Code panel, M3-06, which reuses them) to draw it, with a screenshot test.

## Follow-ups

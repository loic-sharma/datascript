# M4-28 — Web UI: data file tabs (temporary, run on open)

**Status:** todo
**Depends on:** M4-09
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Single-clicking a data file (CSV, Parquet, JSON, …) in the File Explorer opens a temporary tab with
one DataScript cell, `from '<rel>'`, that runs straight away so the data shows up. This replaces
double-click-to-insert. Planned from the File Explorer click feedback (2026-11-29).

## Scope
- **Opening**: a single click (or `Enter`/`Space` on the focused row) on a `data` entry opens a new
  tab. It must not change the active notebook or its cells. If a tab for that data file is already
  open, focus it (keeping any query edits) instead of opening a second one.
- **The tab**: one DataScript cell containing `from '<rel>'`, with `<rel>` relative to the
  workspace root (the tab has no file of its own, like an unsaved Scratchpad). No add-cell dividers;
  it stays a one-cell view. D-066's display cap applies as usual.
- **Run on open**: the cell runs automatically once when the tab opens. After that the user edits
  the query (`where`, `sort`, `render`, …) and re-runs it the usual way. This is the one exception
  to WEB_UI.md §3 "Queries never auto-run": update that section and add a D-071 addendum (or a new
  decision if D-071 is taken by then) saying why.
- **Temporary, never saved**: no `.dsnb` is created; closing the tab never prompts. `Cmd/Ctrl+S`
  does nothing but show a short toast saying data views aren't saved. The tab is visibly
  temporary: italic name, a tooltip saying it isn't saved, no save-state dot. It is lost on reload.
- **Read-only data**: nothing in the tab writes to the data file. (A user-typed `output` query is
  covered by M2-27's self-overwrite check.)
- **Remove insert for data files only**: remove double-click insert, `Enter`-to-insert and the
  hover/selected plus (+) icon on data file rows in `FileTreePane.tsx`, and drop
  `onInsertDataFile` if nothing uses it. Attached host tables and every other row keep their
  current plus icon and behavior.
- `.ds`, `.dsnb`, text and Markdown files keep their current click behavior.
- Update WEB_UI.md §4.1 "Data file interactions".

## Acceptance criteria
- [ ] Playwright tests against a real `ds ui`:
  - [ ] Single-clicking a data file opens a new tab and its results render without pressing Run;
        the previously active notebook is unchanged.
  - [ ] Editing the query (adding a `where` or `sort`) and re-running it updates the results.
  - [ ] Closing a data file tab doesn't prompt to save and doesn't create a file.
  - [ ] No plus icon appears when a data file is hovered or selected, and attached tables that
        had one still do.
  - [ ] Clicking a data file that already has an open tab focuses that tab.
  - [ ] `.ds` and `.dsnb` files still open the way they did before.
- [ ] Keyboard: `Enter` on a data row opens its tab.
- [ ] WEB_UI.md §3 and §4.1 and DECISIONS.md are updated.

## Carried over
- [ ] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.

## Follow-ups

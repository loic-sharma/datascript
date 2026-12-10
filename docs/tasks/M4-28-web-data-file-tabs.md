# M4-28 — Web UI: data file tabs (temporary, run on open)

**Status:** done — Temporary data file tabs in the web UI (single-click/Enter/Space/Quick Open opens an italic, unsaved one-cell `from '<rel>'` tab that auto-runs once on open, keeps Source Schema synced, removes data-row `+`/double-click insert while preserving attached tables & Source Schema Insert, shows `Data views aren't saved.` toast on `Cmd/Ctrl+S`, closes/reloads without prompt, updates WEB_UI.md & D-082, with unit & Playwright E2E/visual tests).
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
- **Inspector**: a single click still selects the file (`onSelectSource`), so the right-hand
  inspector keeps showing its Source Schema as it does today.
- **The tab**: one DataScript cell containing `from '<rel>'`, with `<rel>` relative to the
  workspace root (the tab has no file of its own, like an unsaved Scratchpad). No add-cell dividers;
  it stays a one-cell view. D-066's display cap applies as usual.
- **Run on open**: the cell runs automatically once when the tab opens. After that the user edits
  the query (`where`, `sort`, `render`, …) and re-runs it the usual way. Next to the Scratchpad
  **Preview** action, this is the second exception to WEB_UI.md §3 "Queries never auto-run":
  update that section and record why in DECISIONS.md, using the next free decision number when
  this task lands (don't assume M4-25's D-071 exists yet).
- **Temporary, never saved**: no `.dsnb` is created; closing the tab never prompts. `Cmd/Ctrl+S`
  does nothing but show a short toast saying data views aren't saved. The tab is visibly
  temporary: italic name, a tooltip saying it isn't saved, no save-state dot. It is lost on reload.
- **Read-only data**: nothing in the tab writes to the data file. (A user-typed `output` query is
  covered by M2-27's self-overwrite check.)
- **Remove insert for data files only**: remove double-click insert, `Enter`-to-insert and the
  hover/selected plus (+) icon on data file rows in `FileTreePane.tsx`, and drop the
  `onInsertDataFile` prop if nothing uses it (the inspector's Insert action keeps using
  `handleInsertDataFile`). Attached host tables and every other row keep their current plus icon
  and behavior.
- `.ds`, `.dsnb`, text and Markdown files keep their current click behavior.
- Update WEB_UI.md §4.1 "Data file interactions".

## Acceptance criteria
- [x] Playwright tests against a real `ds ui`:
  - [x] Single-clicking a data file opens a new tab and its results render without pressing Run;
        the previously active notebook is unchanged.
  - [x] Editing the query (adding a `where` or `sort`) and re-running it updates the results.
  - [x] Closing a data file tab doesn't prompt to save and doesn't create a file.
  - [x] `Cmd/Ctrl+S` in a data file tab shows the toast and creates no file.
  - [x] The tab name is italic with a "not saved" tooltip and no save-state dot.
  - [x] After a reload, the data file tab is gone and no file was created.
  - [x] No plus icon appears when a data file is hovered or selected, and attached tables that
        had one still do.
  - [x] Clicking a data file that already has an open tab focuses that tab.
  - [x] `.ds` and `.dsnb` files still open the way they did before.
- [x] Keyboard: `Enter` and `Space` on a data row open its tab.
- [x] WEB_UI.md §3 and §4.1 and DECISIONS.md are updated.

## Carried over
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.
- [x] (from M4-04 planning, 2026-11-29) If M4-04 has landed, make sure its Source Schema panel still shows for the data file behind the active data file tab, and that its **Insert `from '<rel>'`** action still works: it becomes the only way to put a data file into a notebook. (If M4-04 lands after this task, M4-04 does it.)
- [x] (from M4-05 planning, 2026-11-29) If M4-05 has landed, Quick Open opens data files as data file tabs, the same way a click in the File Explorer does, with a Playwright test. (If M4-05 lands after this task, M4-05 does it.)
- [x] (from M4-36) N/A — M4-36 is still `todo`, so M4-36 owns wiring data file tabs into its File Explorer `Enter`-moves-focus-into-editor / `Space`-keeps-focus-in-tree behavior (already tracked in M4-36's Carried over section).

## Follow-ups
- Informational: M4-36 owns wiring data file tabs into its File Explorer keyboard focus-on-open path and updating the `?` cheat sheet File Explorer section when M4-36 lands (already tracked in M4-36's Carried over section).
- Informational: Data file tabs use `tab.path = null` with `sourceEntry` carrying the workspace-relative `FileEntry` so check/run/export/IDE resolve paths relative to workspace root while display path, tab deduplication, tab disambiguation, File Explorer active marker, and Quick Open `open` badge use `getTabDisplayPath(tab)`.

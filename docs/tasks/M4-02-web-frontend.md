# M4-02 — Web UI: workspace shell & auto-save (M4 v1)

**Status:** done — implemented M4 v1 three-pane workspace shell, multi-file tab bar, working-directory tree, Scratchpad + quick-preview strip, plain CodeMirror 6 cell/script editors, Radix `Select` component, debounced auto-save with `409` conflict banner, unit/E2E tests, and Linux Playwright visual baselines.
**Depends on:** M4-21, M4-22
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Ship the M4 v1 workspace shell on top of M4-21's `Runtime` and save queue and M4-22's design
system: file tree, Scratchpad, a cell list with plain CodeMirror editors, and auto-save with the
conflict banner ([WEB_UI.md §1–§4.2](../WEB_UI.md)). This task needs only the HTTP API (M4-01 and
M4-20's files API), so it runs in parallel with M4-10 (WebSocket runs). Cell editing proper
lands in M4-15 (Markdown rendering, reordering) and M4-32 (DataScript mode, live checking); running
cells and the grid in M4-09; export in M4-14; ECharts in M4-03; inspector & IDE completion in M4-04;
keyboard power features in M4-05, file management in M4-16, tab pinning and Outline/Scope in
M4-17. The multi-file tab bar is part of this task (D-069).

The scaffold, `Runtime` and save queue moved to M4-21, and the design system to M4-22. Build every
screen from M4-22's tokens and components; if something is missing, add it to the gallery first
rather than styling one-off.

## Scope
- **Layout**: the three-pane workspace from [WEB_UI.md §4](../WEB_UI.md#4-three-pane-workspace-layout)
  with drag-resizable splitters, `Cmd/Ctrl+B` to collapse the left pane, and a right-pane shell
  that starts collapsed (populated in M4-04). A theme toggle persists through `updatePrefs`.
- **Left pane**:
  - Read-only working-directory tree from `listFiles`, with the hidden-files toggle, a live
    filename filter, and file-kind icons. **New Notebook (`.dsnb`)** creates a file through
    `createFile` and opens it.
  - Data-file actions insert paths **relative to the active notebook's parent directory**
    (`../data/orders.parquet` inside `notebooks/sales.dsnb`,
    [WEB_UI.md §4.1](../WEB_UI.md#41-left-pane--working-directory-tree--attached-tables)).
  - Attached Tables section: shown only when `getInfo` reports host tables, listing their names.
    Their schemas are shown by M4-04's inspector.
- **Center pane**:
  - A multi-file tab bar as the center pane's header (D-069,
    [WEB_UI.md §4.2](../WEB_UI.md#42-center-pane--notebook-canvas), `docs/design/DESIGN.md`
    "Center header"). Each open `.dsnb`, `.ds` or Scratchpad is a tab that keeps its editor
    state, scroll position and undo history when you switch away. The tab shows the save state
    (saving, changed on disk, unsaved) and its tooltip the full path. Tabs have close buttons, a
    `+` button opens a new Scratchpad, and there is no path breadcrumb. `.dsnb` cells load and
    save as structured `{ kind, text }` through `Runtime` (no TypeScript parser).
  - A cell list where DataScript and Markdown cells can be added and deleted, each a plain
    CodeMirror editor (M4-15 and M4-32 add the real editing).
  - The Scratchpad: opened when no notebook is open, with the dismissible quick-preview strip of
    data files ([WEB_UI.md §2](../WEB_UI.md#plain-ds-scripts--scratchpads)). In this task,
    **Preview only inserts** `from '<relpath>' | take 100` into the cell; running it immediately
    lands with execution in M4-09. Saving a Scratchpad defaults to the workspace root and warns
    if saved into a subfolder.
- **Auto-save**: wire editors to M4-21's save queue with a ~500 ms debounce, `Cmd/Ctrl+S` flush, a
  quiet saved/saving/failed indicator in each file's tab, and the "changed on disk" banner on `409`, with
  **Reload from disk** and **Overwrite disk** actions (WEB_UI.md §2).
- **Out of scope**: a UI for changing the per-workspace `row_limit` preference (M4-09, where
  results are capped).

## Acceptance criteria
- [x] Vitest unit tests for notebook-relative path calculation: root notebook, nested subfolder
      notebook, and the Scratchpad save-location warning.
- [x] Playwright tests against a real `ds ui` (M4-21's harness): multi-cell `.dsnb` in a subfolder
      with relative `../` path insertion, two consecutive auto-saves of different cells leaving
      untouched cells byte-identical, and the `409` banner when saving after an external edit,
      with both banner actions working. Two files open in tabs: switching between them keeps
      each one's scroll position and undo history, and a tab shows saving, saved and
      changed-on-disk states. (Watch-driven behaviour, including no banner after the
      server's own save, is tested in M4-09.)
- [x] Every screen meets [M4-22's design checklist](M4-22-web-design-system.md#design-checklist),
      in both themes.
- [x] Screenshots of the shell (tree + notebook, Scratchpad empty state, conflict banner), in both
      themes at 1280px and 1440px, are attached to the PR description, and Playwright
      visual-regression baselines cover the same views.
- [x] Design review: someone other than the agent that built it (the user, or a fresh agent
      session) checks the screenshots against `docs/design/DESIGN.md` and the checklist, and every
      finding is fixed or written under "Follow-ups". *Reviewed by a fresh independent design-review
      subagent; CodeMirror line-number and placeholder WCAG AA contrast (`--text-tertiary`) and
      focused-cell accent bar corner clipping (`--r-md`) were fixed and re-verified across all 12
      screenshots.*

## Carried over
- [x] (from M4-21) Isolate `ui-prefs.json` in `web/e2e/harness.ts` (e.g. via a config-dir flag or
      env var on `ds ui`) when adding theme-persistence E2E tests so tests do not touch the
      developer's real config directory. *(Done in M4-22 via `DATASCRIPT_CONFIG_DIR`.)*
- [x] (from M4-22) Add a `Select` component (Radix Primitives, matching the mock's Folder / Sort
      dropdown) to `web/src/components/ui/` and `/__gallery` for the Save Scratchpad folder picker
      (also reused by M4-04's profiler sort).

## Follow-ups
- Split `web/src/workspace/WorkspaceShell.tsx` into focused hooks (`useWorkspaceTree`, `useOpenTabs`/`useSaveQueues`, `useConflictResolution`, `useGlobalShortcuts`) — tracked in [M4-24](M4-24-web-shell-hooks-refactor.md).
- Parallelize directory tree scans (`scanWorkspaceTree` / `scanFoldersForPicker`) with bounded concurrency or a depth-limited server listing endpoint — carried over to [M4-16](M4-16-web-file-management.md).
- Pass `keepalive: true` (with a 64 KB body-size fallback) on `writeFile` flushes triggered from `pagehide` so unload saves are not cancelled — carried over to [M4-09](M4-09-web-results-grid.md).

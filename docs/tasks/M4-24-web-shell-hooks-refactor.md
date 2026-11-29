# M4-24 — Web UI: extract workspace shell state into focused hooks

**Status:** done
**Depends on:** M4-02
**Crates:** `web/`
**Diagnostic codes:** none
**Summary:** Extracted `useWorkspaceTree`, `useSaveQueues`, `useOpenTabs`, `useConflictResolution`, `useGlobalShortcuts`, and `tabHelpers` under `web/src/workspace/`, slimmed `WorkspaceShell.tsx` from ~1,933 to ~411 lines, and added 45 Vitest unit tests covering the extracted hook logic.

## Goal
`web/src/workspace/WorkspaceShell.tsx` grew to ~1,900 lines during M4-02 because it coordinates
directory tree scanning, open tab lifecycle, `FileSaveQueue` wiring, conflict resolution, snippet
insertion, and global shortcuts in a single component. Upcoming tasks (M4-15, M4-32, M4-09, M4-16, M4-05)
will add further state and actions. Split `WorkspaceShell.tsx` into cohesive, unit-testable custom
hooks while keeping existing behaviour and visual baselines unchanged.

## Scope
- Extract dedicated hooks under `web/src/workspace/`:
  - `useWorkspaceTree`: directory listings, bounded background scan, on-demand folder-picker scan,
    hidden-files toggle, expansion state, and loading spinners.
  - `useOpenTabs` / `useSaveQueues`: open tab state, `FileSaveQueue` lifecycle, debounced edits,
    pending-close flush synchronization, `beforeunload`/`pagehide` handling, and Scratchpad
    creation/conversion.
  - `useConflictResolution`: `409` reload/overwrite actions and retry recovery for failed auto-save
    initialization.
  - `useGlobalShortcuts`: platform-aware `Cmd/Ctrl+B`, `Cmd/Ctrl+Shift+B`, and `Cmd/Ctrl+S`
    handling with modal-dialog and connection-state guards.
- Slim `WorkspaceShell.tsx` to layout composition, pane sizing, dialog wiring, and top-level
  connection state.
- Add targeted Vitest tests for extracted hook logic where helpful; keep all existing Vitest and
  Playwright suites passing with zero visual diffs.

## Acceptance criteria
- [x] `WorkspaceShell.tsx` delegates tree scanning, tab/save-queue lifecycle, conflict resolution,
      and global shortcuts to dedicated hooks under `web/src/workspace/`.
- [x] `cd web && npm test` (typecheck, Vitest unit tests, production build, and Playwright E2E
      including visual baselines) passes with no regressions.

## Follow-ups
- Split snippet insertion (`useSnippetInsertion.ts`) and file creation (`useFileCreation.ts`) out of `useOpenTabs.ts` — carried over to [M4-15](M4-15-web-cell-editing.md).
- Add `@testing-library/react` `renderHook` tests covering React wiring inside the workspace hooks — tracked in [M4-30](M4-30-web-hook-integration-tests.md).

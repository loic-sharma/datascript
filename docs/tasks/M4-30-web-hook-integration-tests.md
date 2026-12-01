# M4-30 — Web UI: `renderHook` unit tests for workspace hooks

**Status:** done
**Depends on:** M4-24
**Crates:** `web/`
**Diagnostic codes:** none
**Summary:** Added `@testing-library/react` and 18 per-file `jsdom` `renderHook` tests running under React `<StrictMode>` (`reactStrictMode: true`) covering React ref synchronization, effect registration/cleanup, and cross-hook interactions across `useOpenTabs`, `useSaveQueues`, `useSnippetInsertion`, `useConflictResolution`, `useGlobalShortcuts`, and `useWorkspaceTree`.

## Goal
M4-24 extracted workspace shell state into focused hooks (`useWorkspaceTree`, `useSaveQueues`,
`useOpenTabs`, `useConflictResolution`, `useGlobalShortcuts`) and tested their pure/async helper
functions under Vitest's Node environment. React wiring inside the hooks themselves—ref
synchronization, effect registration/cleanup, and cross-hook interactions—is currently exercised
only by Playwright E2E tests. Add fast hook-level unit tests (`renderHook`) so regressions in React
wiring are caught in milliseconds without spinning up a browser.

## Scope
- Add `@testing-library/react` and a lightweight DOM environment (`jsdom` or `happy-dom`, enabled
  per-file via `// @vitest-environment ...` so existing pure Node tests stay fast) to
  `web/package.json`.
- Add `renderHook` tests covering React-level wiring in `web/src/workspace/`:
  - `useOpenTabs`: synchronous `activeTabIdRef` updates (e.g., `handleOpenFile` followed
    immediately by `handleInsertDataFile` targets the newly opened tab), synchronous
    `pendingDiscardTabRef` updates across `confirmDiscardTab` / `cancelDiscardTab`, and unmount
    save-queue flush/disposal via `useSaveQueues`.
  - `useConflictResolution` paired with `useOpenTabs`: busy state cleared cleanly in `finally`
    even when a tab closes mid-reload, and reloading a tab updates React state and resets its
    `FileSaveQueue`.
  - `useGlobalShortcuts`: capture-phase `window` listener registration/cleanup and live updates
    when `isReady` / `isModalOpen` flip.

## Acceptance criteria
- [x] `cd web && npm run typecheck && npm run test:unit` runs both existing Node unit tests and the
      new `renderHook` tests cleanly (including under React `<StrictMode>`).
- [x] `cd web && npm test` passes with no regressions.

## Follow-ups

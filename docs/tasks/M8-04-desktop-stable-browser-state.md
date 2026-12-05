# M8-04 — Keep UI state across desktop launches

**Status:** todo
**Depends on:** M8-01
**Crates:** `datascript-server`, `web/`, possibly `datascript-desktop`
**Diagnostic codes:** none

## Goal
In the desktop app the page's origin is `http://127.0.0.1:<port>`, and a new port means a new
origin, so anything the UI keeps in browser storage is lost on every launch (D-078). Make sure no
important UI state depends on the origin, so it survives restarts and a later switch to IPC (M8-12).

## Scope
- Inventory every use of `localStorage`, `sessionStorage` and IndexedDB in `web/src`. Today that is
  the theme (`web/src/theme/theme.ts`, `ThemeProvider.tsx`).
- The theme is already a server preference (`WorkspacePrefs.theme`). Make the server pref the
  source of truth; keep `localStorage` only as a first-paint hint to avoid a theme flash.
- Use whatever M8-01 recommended for the port: if a stable port per workspace keeps storage and is
  reliable, adopt it in `datascript-desktop`; otherwise rely on server-side state only.
- Leave a note for M4-07 (local output cache) that its storage must work under the desktop app:
  add a "Carried over" item to M4-07.
- Add the rule ("no important state in origin-keyed storage") to WEB_UI.md §6.

## Acceptance criteria
- [ ] Changing the theme in the desktop app, quitting and relaunching keeps it.
- [ ] `ds ui` behaviour unchanged; web unit and E2E tests pass.

## Follow-ups

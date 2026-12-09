# M8-16 — Desktop: native menus and shortcuts

**Status:** todo
**Depends on:** M8-06, M8-14, M4-05
**Crates:** `datascript-desktop`, `web/`
**Diagnostic codes:** none

## Goal
Give the desktop app a native menu bar wired to the UI's existing commands, with shortcuts that
don't clash with the editor's.

## Scope
- **Menus** (Tauri menu API), mapped to existing UI commands from M4-05's command registry: File
  (New notebook, Open folder…, Open recent, Save, Close window), Edit (standard), View (theme,
  toggle panes), Run (Run cell, Run all, Cancel), Help (docs link, About). Platform conventions for
  the app menu on macOS. Accelerators must not clash with the editor's shortcuts (WEB_UI.md §5).
- "Open recent" lists M8-05's recent workspaces and updates when that list changes.
- "Open folder…" uses M8-06's `runtime.host.openFolder()` path (or the Rust side directly).
- File → Close window and Quit go through M8-14's close handshake, never a direct window destroy
  or process exit.
- **Shortcuts already promised by WEB_UI.md §5:** in the desktop shell `Cmd/Ctrl+W` is **Close
  active tab** and `Cmd/Ctrl+Shift+N` is **New Scratchpad notebook**. Don't use Tauri's predefined
  close-window item, which binds `Cmd/Ctrl+W`; use `Cmd/Ctrl+Shift+W` for Close window.
- Audit every accelerator against WEB_UI.md §5 and record the final table there.

## Acceptance criteria
- [ ] Every menu item triggers its command; manual check on macOS and Windows in the PR.
- [ ] The shortcut table in WEB_UI.md §5 includes the menu accelerators, with no clashes.

## Follow-ups

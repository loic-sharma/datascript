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
  (New notebook, New Scratchpad, Open folder…, Open recent, Save, Close tab, Close window), Edit (standard), View (theme,
  toggle panes), Run (Run cell, Run all, Cancel), Help (docs link, About). Platform conventions for
  the app menu on macOS. Accelerators must not clash with the editor's shortcuts (WEB_UI.md §5).
- "Open recent" lists M8-05's recent workspaces and updates when that list changes.
- "Open folder…" uses M8-06's `runtime.host.openFolder()` path (or the Rust side directly).
- File → Close window and Quit go through M8-14's close handshake, never a direct window destroy
  or process exit. Use a custom Quit item, not Tauri's predefined one (it calls the native
  terminate and can skip the handshake).
- **Shortcuts already promised by WEB_UI.md §5:** in the desktop shell `Cmd/Ctrl+W` is **Close
  active tab** and `Cmd/Ctrl+Shift+N` is **New Scratchpad notebook**. Don't use Tauri's predefined
  close-window item, which binds `Cmd/Ctrl+W`; use `Cmd/Ctrl+Shift+W` for Close window.
- **One path for each command:** a menu accelerator fires before the page's `keydown` handler, so
  menu commands must go through the same checks as `useGlobalShortcuts.ts` (`isReady`, open modal,
  active overlay, IME composition) and must not also run from the keyboard handler (no double
  firing). A menu callback gets no `KeyboardEvent`, so there is no `isComposing`: track
  `compositionstart`/`compositionend` in the page to apply the IME guard. Today that hook binds `Alt+W`/`Alt+N`; when `runtime.host` exists, the cheat sheet
  (`ShortcutsCheatSheetModal.tsx`) and Command Palette show the desktop chords instead.
- **Edit menu on macOS:** without the standard Edit items, `Cmd+C`/`V`/`X`/`A` stop working in
  WKWebView; with Tauri's predefined Undo/Redo, `Cmd+Z`/`Cmd+Shift+Z` may go to the native
  responder chain instead of CodeMirror or the notebook's own undo. Test copy, paste, select all,
  undo and redo inside a CodeMirror cell and at notebook level, and use custom Undo/Redo items that
  dispatch to the page if needed.
- **macOS has one menu bar for the whole app:** disable workspace-only items (Save, Run, View,
  Close tab) when the welcome window or no window is focused.
- Audit every accelerator against WEB_UI.md §5 and record the final table there.

## Acceptance criteria
- [ ] Every menu item triggers its command; manual check on macOS and Windows in the PR.
- [ ] The shortcut table in WEB_UI.md §5 includes the menu accelerators, with no clashes.

## Carried over
- [ ] (from M8-01) Interactive Windows WebView2 check showed `Ctrl+C/V/X/A` and `Ctrl+Y` work, **`Ctrl+Shift+Z` does not redo on Windows** (`@codemirror/commands` `historyKeymap` only binds `Ctrl+Y` on Windows), and **`Ctrl+Z` undoes too aggressively** because `muda 0.22.2`'s Windows `PredefinedMenuItem` edit items re-inject keystrokes via Win32 `SendInput`. On Windows, avoid `PredefinedMenuItem` `SendInput` accelerators for Edit items (dispatch custom Edit menu actions directly to the page or let WebView2 handle the keys directly) and add `{ win: "Ctrl-Shift-z", run: redo, preventDefault: true }` in `CodeMirrorEditor.tsx` so both `Ctrl+Y` and `Ctrl+Shift+Z` work. Still run the interactive CodeMirror clipboard and undo/redo check (`Cmd+C/V/X/A/Z/Shift+Z`) on macOS with the native Edit menu.

## Follow-ups

# M4-05 — Web UI: Command Mode, Command Palette & Quick Open

**Status:** todo
**Depends on:** M4-09, M4-03, M4-04, M4-33, M4-16, M4-17
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Keyboard power features on top of M4 v1: Cell Command Mode, Command Palette, Quick Open, and the
full shortcut set ([WEB_UI.md §5](../WEB_UI.md#5-keyboard-shortcuts--command-mode)). File
management is M4-16; tabs are M4-02 (D-069); tab pinning and Outline/Scope are M4-17.

## Scope
- **`Alt+W`/`Alt+N` chords** (matched on `KeyboardEvent.code`, outside text inputs): `Alt+W`
  closes the active tab (M4-02), `Alt+N` opens a new Scratchpad.
- **Command Palette coverage**: every action is reachable from the palette (WEB_UI §5), including
  M4-16's new folder, rename, and delete, closing a tab (M4-02), and M4-17's pin tab.
- **Cell Command Mode, Command Palette (`Cmd/Ctrl+K` primary) & Quick Open (`Cmd/Ctrl+P`)**: full
  bindings, shortcut cheat sheet (`?`), and subtle keycap hints per
  [WEB_UI.md §5](../WEB_UI.md#5-keyboard-shortcuts--command-mode) (verifying `Cmd/Ctrl+Shift+B`
  preventability in Chrome with toolbar/Command Palette fallback).

## Acceptance criteria
- [ ] Keyboard shortcut unit tests verifying `KeyboardEvent.code` matching, macOS/Win/Linux chords,
      `Alt+W`/`Alt+N` suppression inside text inputs, `AltGraph` ignored on `Ctrl+Alt+Enter`, and
      no CodeMirror editing conflicts.
- [ ] Playwright E2E suite covering Quick Open, Command Palette, and keyboard-only Command Mode editing.

## Carried over
- [ ] (from M4-15) The cell drag handle already reorders with `ArrowUp`/`ArrowDown`, and the overflow menu has Move cell up/down and Convert to …. Keep Command Mode's `Shift+Up`/`Shift+Down` and `Shift+K`/`Shift+J` consistent with these, and route all of them through the same `onMoveCell` / `handleMoveCell` path.
- [ ] (from M4-15) Auto-scroll the notebook canvas during pointer drag-and-drop when the pointer is within ~48px of the scroll container's top or bottom edge (using a `requestAnimationFrame` loop that scrolls `scrollContainerRef` and recomputes the drop slot from the last pointer Y), with a Playwright test dragging cell 1 to the bottom of a notebook taller than the viewport.
- [ ] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.
- [ ] (from M4-26…M4-28 planning, 2026-11-29) For each of M4-26 (text tabs), M4-27 (Markdown tabs) and M4-28 (data file tabs) that has landed, Quick Open opens that kind of file the same way a click in the File Explorer does, focusing an already open tab, with a Playwright test. Grayed-out (`other`) files are listed as not openable or not at all. (Any of those tasks that lands after this one does its own part.)

## Follow-ups

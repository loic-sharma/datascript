# M4-05 — Web UI: Command Mode, Command Palette & Quick Open

**Status:** done — implemented Cell Command Mode (`Esc`/`Enter`, `j`/`k`/`↑`/`↓`, `Shift+↑`/`↓`/`K`/`J`, `a`/`b`, `m`/`y`, `d d`, `z` structural undo, `x`/`c`/`v` cell clipboard, `o` output collapse, `?` cheat sheet), Command Palette (`Cmd/Ctrl+K`, `Cmd/Ctrl+Shift+P` alias, toolbar button) with full workspace/M4-16/M4-02/M4-17 coverage, Quick Open (`Cmd/Ctrl+P`) with fuzzy search, Recent/`open` tags and data-file schema/`Shift+Enter` relative insert, `Alt+W`/`Alt+N` code-matched chords outside text inputs, drag-and-drop canvas auto-scroll, subtle keycap hints, and unit + Playwright E2E/visual suites.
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
- [x] Keyboard shortcut unit tests verifying `KeyboardEvent.code` matching, macOS/Win/Linux chords,
      `Alt+W`/`Alt+N` suppression inside text inputs, `AltGraph` ignored on `Ctrl+Alt+Enter`, and
      no CodeMirror editing conflicts.
- [x] Playwright E2E suite covering Quick Open, Command Palette, and keyboard-only Command Mode editing.

## Carried over
- [x] (from M4-15) The cell drag handle already reorders with `ArrowUp`/`ArrowDown`, and the overflow menu has Move cell up/down and Convert to …. Keep Command Mode's `Shift+Up`/`Shift+Down` and `Shift+K`/`Shift+J` consistent with these, and route all of them through the same `onMoveCell` / `handleMoveCell` path.
- [x] (from M4-15) Auto-scroll the notebook canvas during pointer drag-and-drop when the pointer is within ~48px of the scroll container's top or bottom edge (using a `requestAnimationFrame` loop that scrolls `scrollContainerRef` and recomputes the drop slot from the last pointer Y), with a Playwright test dragging cell 1 to the bottom of a notebook taller than the viewport.
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.
- [x] (from M4-26…M4-28 planning, 2026-11-29) For each of M4-26 (text tabs), M4-27 (Markdown tabs) and M4-28 (data file tabs) that has landed, Quick Open opens that kind of file the same way a click in the File Explorer does, focusing an already open tab, with a Playwright test. Grayed-out (`other`) files are listed as not openable or not at all. (Any of those tasks that lands after this one does its own part.)

## Follow-ups
- (verified) `Cmd/Ctrl+Shift+B` is preventable in Chromium (`shortcuts-command-mode.spec.ts`), and both the toolbar icon and Command Palette (`Show Inspector Sidebar` / `Hide Inspector Sidebar`, searchable via `"toggle"`) provide fallbacks.
- (verified) M4-26, M4-27, and M4-28 have not landed yet; Quick Open currently handles `.dsnb`, `.ds`, data files, and attached host tables while excluding `other` (and currently unopenable `text`/`markdown`) files. Each of those tasks will extend `collectQuickOpenItems` / `QuickOpenModal` when it lands.
- (verified) Canonical Linux Playwright visual baselines (`*-linux.png`) for `shortcuts-command-mode.spec.ts` (12 dark/light 1280px & 1440px screens) and updated `workspace.spec.ts/shell-scratchpad-*-linux.png` were generated via `update-web-snapshots.yml` and committed with PR #86.

# M4-36 — Web UI: keyboard navigation in the File Explorer

**Status:** todo
**Depends on:** M4-16, M4-05
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
When the left sidebar (File Explorer) has focus, the user can do everything with the keyboard:
move between files and folders, expand and collapse folders, open files, and reach the file actions,
without a mouse. Follow the [WAI-ARIA tree view pattern](https://www.w3.org/WAI/ARIA/apg/patterns/treeview/),
with VS Code's Explorer as the model where the pattern leaves a choice. Planned from user feedback
(2026-12-08).

Today every `TreeRow` is its own `Tab` stop (`tabIndex={0}`), and only `Enter`/`Space`,
`ArrowRight`/`ArrowLeft` (expand/collapse a folder) and `F2` work (`FileTreePane.tsx`).
`ArrowUp`/`ArrowDown` do nothing.

## Scope
- **One `Tab` stop (roving `tabindex`)**: the tree is a single `Tab` stop. Exactly one row has
  `tabIndex={0}`: the last focused row, else the active document's row, else the first row. All
  other rows have `tabIndex={-1}`. The hover action buttons inside rows (Insert, Actions `…`) stay
  out of the `Tab` order (`tabIndex={-1}`); the keyboard reaches them through the keys below.
  Tabbing out and back returns to the same row.
- **Moving focus** (moves focus only; it opens nothing and doesn't change the selection):
  - `ArrowDown` / `ArrowUp`: next / previous visible row. No wrap-around at the ends.
  - `Home` / `End`: first / last visible row.
  - `PageDown` / `PageUp`: move by one page of visible rows.
  - **Type-ahead**: typing printable characters moves focus to the next visible row whose name
    starts with the typed text (case-insensitive; keys typed within ~500 ms add to the text;
    repeating one letter cycles through the matches). No modifier keys except `Shift`.
  - The focused row scrolls into view (`block: "nearest"`).
- **Folders**:
  - `ArrowRight` on a collapsed folder expands it. On an expanded folder it moves focus to the
    first child (if the folder is still loading, focus stays put; it doesn't move once loading
    finishes). On a file it does nothing.
  - `ArrowLeft` on an expanded folder collapses it. On a file or collapsed folder it moves focus to
    the parent folder (nothing at the top level).
  - `Enter` / `Space` on a folder toggles it (as today).
  - `*` (optional, from the ARIA pattern) expands every sibling folder at that level.
- **Files** (same result as the mouse, see WEB_UI.md §4.1):
  - `Enter` opens a `.dsnb`/`.ds` file (or focuses its open tab), the same as a click. Focus moves to
    the opened document, as with a click. On a data file, `Enter` inserts it into the active cell
    (the double-click action, as today).
  - `Space` on a data file selects it and shows its Source Schema in the Inspector (the single-click
    action), keeping focus in the tree. On a `.dsnb`/`.ds` file, `Space` opens it like `Enter` but
    keeps focus in the tree.
  - Files M4-26…M4-28 make openable later follow their own click rules; this task makes no
    assumptions about them.
- **File actions** (only where M4-16 allows them, i.e. `.dsnb`/`.ds` files and safe folders):
  - `F2`: rename (as today).
  - `Delete` (and `Cmd+Backspace` on macOS): open the existing delete confirmation dialog. Never
    delete without the dialog.
  - `Shift+F10` and the `ContextMenu` key: open the row's Actions menu with its first item focused.
    `Esc` closes it and returns focus to the row (as today).
  - After a rename, focus goes to the renamed row. After a delete, focus goes to the next row (or
    the previous one if the deleted row was last). After a dialog is cancelled, focus goes back to
    the row it was opened from.
- **Filter box**: `ArrowDown` in the filter box moves focus to the first visible row. `Esc` in the
  filter box clears it (if it has text). While filtering, arrow keys move over the filtered rows;
  folders don't toggle (as today), so `ArrowRight`/`ArrowLeft` only move focus.
- **Attached Tables section**: its rows join the same `ArrowUp`/`ArrowDown`/`Home`/`End` sequence
  after the files, so the keyboard can reach them. `Space` selects a table (Source Schema), `Enter`
  inserts it (matching their mouse actions).
- **Getting to and from the tree**:
  - A new shortcut, **Focus File Explorer**: `Cmd+Shift+E` / `Ctrl+Shift+E` (VS Code's binding),
    matched on `KeyboardEvent.code`. It opens the left sidebar if it is collapsed and focuses the
    tree's current row. Also add it to the Command Palette, which is the fallback where the browser
    reserves the chord. Check `preventDefault` in Chromium, Firefox and Safari and write down where
    it fails.
  - `Esc` on a tree row moves focus back to the active document (the place it was in before, if
    known). With no open document it does nothing.
  - When the left sidebar is collapsed (`Cmd/Ctrl+B`) while the tree has focus, focus moves to the
    active document instead of being lost on `<body>`.
- **Keeping focus stable**: when the tree changes under the focused row (a file watcher update, a
  rescan, a hidden-files toggle, a filter change, a parent folder collapsing), keep focus on the same
  path if it is still visible. Otherwise move it to the nearest visible ancestor, else the nearest
  row by position. Never let focus fall to `<body>`.
- **Accessibility**: keep `role="tree"` / `role="treeitem"` with correct `aria-level`,
  `aria-expanded`, `aria-selected`; add `aria-setsize` / `aria-posinset`. Child rows sit under
  `role="group"`, or a flat list with `aria-level` is documented as the choice. The focus ring stays
  visible (DESIGN.md focus style) and is separate from the selected/active styling.
- Keep the key handling in a small, pure helper (e.g. `web/src/workspace/treeKeyboard.ts` that
  takes the flat visible-row list and the focused path and returns the next focus target or action)
  so it can be unit-tested without the DOM.
- Update WEB_UI.md §4.1 (keyboard behavior) and §5 (add **Focus File Explorer** and a "File
  Explorer" key table next to Cell Command Mode), and the `?` cheat sheet from M4-05.

## Out of scope
- Selecting more than one row (`Shift`/`Cmd`+click, `Shift+Arrow`) and acting on several files at
  once.
- Keyboard cut/copy/paste or move of files (`Cmd+X`/`Cmd+V`) and drag-and-drop of files.
- New file actions. This task only gives the keyboard the actions M4-16 already has.

## Acceptance criteria
- [ ] Unit tests for the key-handling helper: up/down/home/end/page moves, no wrap at the ends,
      `ArrowRight`/`ArrowLeft` on collapsed, expanded, loading and leaf rows, move-to-parent,
      type-ahead (prefix, cycling one letter, timeout reset, no match), filter mode, and the
      Attached Tables section.
- [ ] Component tests (`FileTreePane`): exactly one row has `tabIndex={0}`; it follows focus; it
      survives the focused file being removed by a watcher update (focus goes to a neighbor, not
      `<body>`).
- [ ] Playwright tests against a real `ds ui`, keyboard only:
  - [ ] `Cmd/Ctrl+Shift+E` (or the Command Palette command) focuses the tree, also when the sidebar
        was collapsed.
  - [ ] One `Tab` enters the tree and one `Tab` leaves it.
  - [ ] Moving down into a nested folder with `ArrowDown`/`ArrowRight`, opening a `.dsnb` with
        `Enter`, and focus lands in the notebook.
  - [ ] `ArrowLeft` collapses a folder, then moves to the parent.
  - [ ] Type-ahead jumps to a file by name.
  - [ ] `Space` on a data file shows its Source Schema; `Enter` inserts it into the active cell.
  - [ ] `F2` renames, `Delete` opens the delete dialog and deletes after confirming, and focus
        lands on the expected row both times.
  - [ ] `Shift+F10` opens the Actions menu; `Esc` closes it and focus is back on the row.
  - [ ] `ArrowDown` from the filter box enters the filtered rows.
  - [ ] `Esc` from the tree returns focus to the active document.
- [ ] An axe check of the File Explorer reports no violations.
- [ ] WEB_UI.md §4.1 and §5 and the `?` cheat sheet are updated.

## Notes
- M4-26, M4-27 and M4-28 also edit `FileTreePane.tsx` (the click and key handlers). Run this task
  one at a time with them. Whichever lands second applies the same open rules to the keyboard: the
  keys above should call the same handlers as the mouse, so a new file kind only needs one change.

## Carried over
- [ ] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the focus states in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.

## Follow-ups

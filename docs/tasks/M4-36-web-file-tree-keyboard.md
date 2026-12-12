# M4-36 — Web UI: keyboard navigation in the File Explorer

**Status:** done — full WAI-ARIA File Explorer keyboard navigation (`treeKeyboard.ts`, roving `tabIndex`, `Cmd/Ctrl+Shift+E` & Command Palette, focus-on-open for all M4-26/27/28 tab kinds, post-delete/watcher focus stability, hover-only row tooltips, axe-core clean DOM, unit/component/Playwright/visual tests, and `WEB_UI.md` + `?` cheat sheet updates).
**Depends on:** M4-16, M4-05
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
When the left sidebar (File Explorer) has focus, the user can do everything with the keyboard:
move between files and folders, expand and collapse folders, open files, and reach the file actions,
without a mouse. Follow the [WAI-ARIA tree view pattern](https://www.w3.org/WAI/ARIA/apg/patterns/treeview/),
with VS Code's Explorer as the model where the pattern leaves a choice. Planned from user feedback
(2026-12-08).

What works today (`FileTreePane.tsx`):
- Every `TreeRow` is its own `Tab` stop (`tabIndex={0}`). Once a row has focus, its hover buttons
  (Insert, Actions `…`) become visible through `group-focus-within` and are `Tab` stops too.
- `Enter`/`Space` toggle a folder, open a `.dsnb`/`.ds` file, and insert a data file or attached
  table. `ArrowRight`/`ArrowLeft` expand/collapse a folder. `F2` renames.
- `ArrowUp`/`ArrowDown` do nothing.
- Focus already returns to the right row after a rename or a cancelled dialog
  (`handleDialogCloseAutoFocus` in `WorkspaceShell.tsx`). After a delete it falls to `<body>`.
- The rows are a flat list of `role="treeitem"` with `aria-level` (no `role="group"`). The tree is
  not virtualized.
- `WorkspaceShell` renders `FileTreePane` only while the left sidebar is open, so the pane unmounts on
  `Cmd/Ctrl+B`.
- Opening a file (click or `Enter`) never moves focus: `handleOpenFile` / `fetchIntoTab` in
  `useOpenTabs.ts` activate or load the tab and focus stays on the row.
- There is always an active tab: the workspace starts with a Scratchpad and creates a new one when
  the last tab closes.
- The Insert and Actions buttons are `<button>`s inside the `role="treeitem"` row, and rows that
  have no menu sit in a bare `<div>` wrapper directly inside `role="tree"`.

## Scope
- **One `Tab` stop (roving `tabindex`)**: the tree is a single `Tab` stop. Exactly one row has
  `tabIndex={0}`: the last focused row, else the active document's row, else the first row. All
  other rows have `tabIndex={-1}`. The keyboard reaches the hover buttons' actions through the keys
  below. Keep the last focused row in `WorkspaceShell` (or `useWorkspaceTree`), not in the pane, so
  it survives the pane unmounting. Store it as a namespaced key (`file:<path>` / `table:<name>`, like
  `recentItemKeys` in `WorkspaceShell.tsx`) so a folder and an attached table with the same name
  don't collide.
- **Moving focus** (moves focus only; it opens nothing and doesn't change the selection):
  - `ArrowDown` / `ArrowUp`: next / previous visible row. No wrap-around at the ends.
  - `Home` / `End`: first / last visible row.
  - `PageDown` / `PageUp`: move by the number of rows that fit in the tree's scroll container.
  - **Type-ahead**: typing letters, digits and punctuation (no modifier except `Shift`) moves focus to
    the next visible row whose name starts with the typed text. It ignores case. Keys typed within
    ~500 ms add to the text, and repeating one letter cycles through the matches. It ignores `?`
    (the global cheat sheet takes it first) and keys owned by global shortcuts. `Space` adds to the
    text only while a type-ahead is in progress; otherwise it acts on the row (below).
  - The focused row scrolls into view (`block: "nearest"`).
  - Tooltips: Radix opens the row tooltip immediately on keyboard focus (it ignores
    `delayDuration` for focus), so it would pop up on every arrow press. Don't show row tooltips on
    keyboard focus (or control the open state with your own delay); pick one and note it.
- **Folders**:
  - `ArrowRight` on a collapsed folder expands it. On an expanded folder it moves focus to the
    first child. If the folder is still loading, focus stays where it is and doesn't move when
    loading finishes. On a file it does nothing.
  - `ArrowLeft` on an expanded folder collapses it. On a file or collapsed folder it moves focus to
    the parent folder (nothing at the top level).
  - `Enter` / `Space` on a folder toggles it (as today).
- **Files** (the keys call the same handlers as the mouse, so a new file kind needs one change):
  - **New:** `Enter` on a `.dsnb`/`.ds` file opens it (or focuses its open tab) and moves focus into
    the document. Nothing moves focus on open today, so build a focus-on-open path in
    `useOpenTabs.ts`. It runs right away for an already open tab and after `fetchIntoTab` resolves for
    a new one, and does nothing if the user has moved focus elsewhere in the meantime or the load
    fails. Where focus lands:
    - Notebook: the tab's last focused cell, else the first cell, as a cell frame in Command Mode
      (`focusCellFrame`). An empty notebook focuses its empty canvas.
    - `.ds` script: its editor (`requestEditorFocus`).
    - A tab still loading or showing a load error: the tab's content area, never `<body>`.
  - `Space` on a `.dsnb`/`.ds` file opens it but keeps focus in the tree. A mouse click keeps
    today's behavior (focus stays on the row, like `Space`).
  - `Enter` on a data file inserts it, as today (the double-click action, `handleInsertDataFile` in
    `useSnippetInsertion.ts`). It inserts into the active cell, or appends a DataScript cell
    containing `from '<rel>'` when the notebook or Scratchpad has none, or inserts into the script
    editor in a `.ds` tab. Focus goes to the editor it inserted into.
  - **Behavior change:** `Space` on a data file now selects it and shows its Source Schema in the
    Inspector (the single-click action), keeping focus in the tree. Today it inserts.
- **File actions** (only where M4-16 allows them, i.e. `.dsnb`/`.ds` files and safe folders):
  - `F2`: rename (as today). Keep the existing focus return after a rename or cancel and cover it
    with tests.
  - `Delete` (and `Cmd+Backspace` on macOS): open the existing delete confirmation dialog. Never
    delete without the dialog.
  - **New:** after a delete, focus goes to the next visible row (or the previous one if the deleted
    row was last), not `<body>`. Deleting an expanded folder skips its removed children to the next
    row outside it. Deleting the last remaining row focuses the filter box (or the empty state's
    button).
  - Actions menu: handle `Shift+F10` and the `ContextMenu` key in the row's `onKeyDown` on every
    platform and call `preventDefault()`, which stops the browser's own `contextmenu` event (synthetic
    key presses in Playwright don't reliably fire it). Keep `preventDefault()` in `onContextMenu` so
    the menu opens once either way. When opened from the keyboard, the first menu item gets focus
    (`MenuContent` in `components/ui/Menu.tsx` doesn't forward `onOpenAutoFocus` yet; add it if
    needed). `Esc` closes it and focus returns to the row (as today).
- **Filter box**: `ArrowDown` in the filter box moves focus to the first visible row. `Esc` in the
  filter box clears it (if it has text). While filtering, arrow keys move over the filtered rows and
  folders don't toggle (as today). `ArrowRight` on a folder moves to its first visible child (else
  does nothing) and `ArrowLeft` moves to the visible parent folder (else does nothing). Neither
  changes which folders are expanded.
- **Attached Tables section**: its rows join the same arrow, `Home`/`End`, `PageUp`/`PageDown` and
  type-ahead sequence after the files. `Enter` inserts the table (as today). **Behavior change:**
  `Space` selects it and shows its Source Schema (today it inserts), matching data files.
- **Getting to and from the tree**:
  - A new shortcut, **Focus File Explorer**: `Cmd+Shift+E` / `Ctrl+Shift+E` (VS Code's binding),
    matched with `matchesShortcutLetter(event, "e", "KeyE")` like `Cmd/Ctrl+K` and `Cmd/Ctrl+P`. It
    opens the left sidebar if it is collapsed, waits for the pane to mount (e.g. a pending-focus
    request the pane consumes in an effect), and focuses the current row. With no rows (empty
    workspace, no filter matches, still loading, error) it focuses the filter box, or the empty
    state's button. Add **Focus File Explorer** to the Command Palette too (`workspaceCommands.ts`,
    with `managesFocus: true` so the palette doesn't pull focus back when it closes). Known conflict: in
    Firefox, `Ctrl+Shift+E` opens the developer tools' Network panel. Check whether the page can
    `preventDefault` it in Chromium and Firefox, and note the result in WEB_UI.md §5; the Command
    Palette entry is the fallback.
  - `Esc` on a tree row moves focus back to the active tab (the place it was in before, if known,
    else the same target as `Enter` above). Make sure no other `Esc` handler also runs.
  - When the left sidebar is collapsed (`Cmd/Ctrl+B`) while the tree has focus, focus moves to the
    active document instead of being lost on `<body>`.
- **Keeping focus stable**: when the tree changes under the focused row (a file watcher update, a
  rescan, a hidden-files toggle, a filter change, a parent folder collapsing), keep focus on the same
  path if it is still visible. Otherwise move it to the nearest visible ancestor, else the nearest
  row by position. Never let focus fall to `<body>`.
- **Accessibility**: keep the flat list of `role="treeitem"` rows with `aria-level`, `aria-expanded`
  and `aria-selected`, and add `aria-setsize` / `aria-posinset` (counted among siblings). The axe
  check fails on today's DOM in two ways, so fix both:
  - *Buttons inside rows* (`nested-interactive`; `tabIndex={-1}` alone doesn't fix it): move the
    Insert and Actions buttons out of the `role="treeitem"` element into a non-interactive row
    wrapper (positioned over the row so it looks the same), or hide them from assistive tech
    (`aria-hidden="true"`, `tabIndex={-1}`) since the keyboard uses `Enter` and `Shift+F10`. Either
    way they don't add to the row's accessible name.
  - *Non-row children of `role="tree"`* (`aria-required-children`): move the notices (unavailable
    runtime, filter-truncated) above the tree. Drop the bare `<div>` wrapper around rows with no
    menu (or give it `role="none"`). The "Attached tables" heading sits between the file rows and
    the table rows, so wrap the table rows in `role="group"` with `aria-labelledby` pointing at a
    label, and keep the visible heading out of the tree's children (or split into two trees that
    share one roving focus). Pick one and note it.
  - When workspace files are disabled and only Attached Tables rows exist, the tree is still one
    `Tab` stop.
  - The focus ring stays visible (DESIGN.md focus style) and looks different from the
    selected/active styling.
- Keep the key handling in a small, pure helper (e.g. `web/src/workspace/treeKeyboard.ts` that
  takes the flat visible-row list and the focused path and returns the next focus target or action)
  so it can be unit-tested without the DOM.
- Add `@axe-core/playwright` as a dev dependency of `web/` for the accessibility check (there is no
  axe setup yet).
- Update WEB_UI.md §4.1 (keyboard behavior) and §5 (add **Focus File Explorer** and a "File
  Explorer" key table next to Cell Command Mode), and the `?` cheat sheet from M4-05.

## Out of scope
- Selecting more than one row (`Shift`/`Cmd`+click, `Shift+Arrow`) and acting on several files at
  once.
- Keyboard cut/copy/paste or move of files (`Cmd+X`/`Cmd+V`) and drag-and-drop of files.
- `*` (expand all sibling folders, optional in the ARIA pattern).
- New file actions. This task only gives the keyboard the actions M4-16 already has.

## Acceptance criteria
- [x] Unit tests for the key-handling helper: up/down/home/end/page moves, no wrap at the ends,
      `ArrowRight`/`ArrowLeft` on collapsed, expanded, loading and leaf rows, move-to-parent,
      type-ahead (prefix, cycling one letter, timeout reset, no match, `Space` inside a type-ahead,
      ignored `?`), filter mode, and the Attached Tables section.
- [x] Component tests (`FileTreePane`):
  - [x] Exactly one row has `tabIndex={0}`, it follows focus, and the hover buttons are out of the
        `Tab` order and not inside a `role="treeitem"` (or are `aria-hidden`).
  - [x] `aria-setsize` / `aria-posinset` values are right for nested folders.
  - [x] When a watcher update removes the focused file, focus goes to a neighbor, not `<body>`.
  - [x] Focus stays on the same row after a hidden-files toggle and after a rescan.
- [x] Playwright tests against a real `ds ui`, keyboard only:
  - [x] `Cmd/Ctrl+Shift+E` focuses the tree, also when the sidebar was collapsed. The Command
        Palette's **Focus File Explorer** does the same.
  - [x] One `Tab` enters the tree and one `Tab` leaves it. Tabbing back lands on the same row, also
        after collapsing and reopening the sidebar.
  - [x] `ArrowDown`/`ArrowRight` move into a nested folder, `Enter` opens a `.dsnb` that wasn't
        open, and focus lands on its first cell frame once it loads. `Enter` on an already open
        `.dsnb` and on a `.ds` file moves focus too (cell frame / script editor). `Space` opens a
        file and focus stays on the row. A mouse click opens it and focus stays on the row.
  - [x] Deleting an expanded folder moves focus to the next row outside it.
  - [x] `Home`/`End` and `PageDown`/`PageUp` move to the expected rows.
  - [x] `ArrowLeft` collapses a folder, then moves to the parent.
  - [x] Type-ahead jumps to a file by name.
  - [x] `Space` on a data file shows its Source Schema; `Enter` inserts it into the active cell. *(Superseded by M4-28 carried-over rule below: `Enter` opens the temporary data file tab and focuses its editor; `Space` opens the tab while keeping focus in the tree; covered in `file-tree-keyboard.spec.ts`.)*
  - [x] Attached Tables rows (`ds ui --table`) are reachable with `ArrowDown`; `Space` shows the
        schema, `Enter` inserts.
  - [x] `F2` renames and focus lands on the renamed row. `Delete` opens the delete dialog;
        confirming deletes and focus lands on the next row; cancelling returns focus to the row.
  - [x] `Shift+F10` opens the Actions menu once, with its first item focused; `Esc` closes it and
        focus is back on the row.
  - [x] `ArrowDown` from the filter box enters the filtered rows; `Esc` in the filter box clears it.
  - [x] `Esc` from the tree returns focus to the active document.
  - [x] `Cmd/Ctrl+B` with the tree focused moves focus to the active document.
- [x] An axe check (`@axe-core/playwright`) of the File Explorer, with and without Attached Tables,
      reports no violations.
- [x] WEB_UI.md §4.1 and §5 and the `?` cheat sheet are updated.

## Notes
- M4-26, M4-27 and M4-28 also edit `FileTreePane.tsx`, `WorkspaceShell.tsx` and the open rules. Run
  this task one at a time with them. Each of them carries an item to keep the keyboard rules here in
  step with its new open behavior (M4-28 replaces `Enter`-to-insert on data files with opening a tab).
- Design choices recorded for this implementation:
  - **Row tooltips:** Disabled on keyboard focus (`Tooltip` `openOnFocus={false}` in `TreeRow.tsx`); hover tooltips still appear after the 400 ms provider delay.
  - **Attached Tables ARIA structure:** Rendered as a second `role="tree"` (`aria-labelledby` pointing to the visible "Attached tables" heading outside `role="tree"`), sharing one roving `tabIndex` and keyboard navigation sequence with the Workspace files tree. Status notices sit outside `role="tree"`, and row hover buttons (`…` and `+`) are positioned in `<div role="none">` outside `role="treeitem"` with `tabIndex={-1}` and `aria-hidden="true"`.
  - **`Cmd/Ctrl+Shift+E` browser preventability:** Verified preventable in Chromium via Playwright E2E; in Firefox on Windows/Linux, `Ctrl+Shift+E` is reserved by the browser for the DevTools Network panel. Documented in `docs/WEB_UI.md` §5 with the Command Palette's **Focus File Explorer** (`Cmd/Ctrl+K`) as the fallback.
  - **M4-26 / M4-27 / M4-28 open rules:** All three landed before M4-36, so `Enter` opens plain text (`.txt`), Markdown (`.md`), and temporary data file (`.csv`, etc.) tabs and moves focus into them, while `Space` and mouse click open them while keeping focus in the tree.

## Carried over
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the focus states in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.
- [x] (from M4-26…M4-28 planning, 2026-12-08) For each of M4-26 (text tabs), M4-27 (Markdown tabs) and M4-28 (data file tabs) that has already landed, apply its open rule to the keys here instead of the rules above: `Enter` opens the tab and moves focus into it, `Space` opens it and keeps focus in the tree (for data files this replaces `Enter`-to-insert and `Space`-to-select). Cover each with a Playwright test.

## Follow-ups
None.

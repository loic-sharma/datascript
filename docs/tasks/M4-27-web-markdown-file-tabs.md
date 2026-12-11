# M4-27 — Web UI: Markdown file tabs

**Status:** done — Markdown file tabs in the web UI reusing M4-15's standalone `MarkdownEditable` (rendered by default, pencil/check/`Esc`/`Cmd+Enter` toggle, CodeMirror Markdown highlighting, debounced auto-save, `Cmd/Ctrl+S`, close-flush, 409 conflicts, CRLF preservation, read-only hidden/executable note, ` ```ds ` rendered as plain code block with no Run, Quick Open, Outline headings, un-dimmed `BookOpen` + `MD` tree rows, unprobed `.md` on-demand open, Vitest parity & Playwright E2E/visual tests).
**Depends on:** M4-26, M4-15
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Clicking a `.md` file (M4-25 kind `markdown`) opens it in a tab that looks and behaves like a
notebook Markdown cell: rendered by default, a pencil to edit the source, a check to go back to the
rendered view, and debounced auto-save. Planned from the File Explorer click feedback (2026-11-29).

## Scope
- **Reuse, don't rebuild**: use M4-15's standalone Markdown viewer/editor component (GFM +
  DOMPurify, same image rules, pencil/check edit-view toggle), so the two look and behave the same.
- **View**: the tab shows rendered Markdown by default. The pencil switches to edit mode with the
  raw source in CodeMirror (Markdown highlighting, as in a notebook Markdown cell). The check
  switches back to the rendered view. `Cmd/Ctrl+Enter` and `Esc` render, as in a cell. Notebook-only
  shortcuts (`Shift+Enter` advancing to the next cell, the cell kind switch) don't apply.
- **Saving**: the check only switches the view; it is not a save button. Edits auto-save with the
  debounce through the same save path as M4-26, and closing the tab writes a pending save right
  away. A Markdown file M4-25 marks read-only (hidden path) has no pencil and shows M4-26's
  read-only note.
- **Opening**: single click, `Enter` or `Space` opens the tab (extending M4-26's handlers in
  `FileTreePane.tsx` and `handleOpenFile`); an open tab for the same path is focused instead of
  opening a second one.
- ` ```ds ` fences in a `.md` file render as plain code blocks. They are not cells and never run.
- Update WEB_UI.md §4.2 for Markdown file tabs.

## Acceptance criteria
- [x] Playwright tests against a real `ds ui`:
  - [x] Clicking a `.md` file shows rendered Markdown.
  - [x] Pencil → edit → check returns to the rendered view showing the edits, and the edits are
        saved to disk.
  - [x] In edit mode, `Esc` and `Cmd/Ctrl+Enter` each return to the rendered view.
  - [x] Editing and closing the tab before the debounce fires still saves the edit.
  - [x] A ` ```ds ` fence renders as a code block with no Run control.
  - [x] Clicking a `.md` file that already has an open tab focuses that tab.
- [x] A Vitest or Playwright check that a Markdown file tab and a notebook Markdown cell render the
      same source the same way.
- [x] WEB_UI.md §4.2 is updated.

## Carried over
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.
- [x] (from M4-05 planning, 2026-11-29) If M4-05 has landed, Quick Open opens Markdown files the same way a click in the File Explorer does (focusing an already open tab), with a Playwright test. (If M4-05 lands after this task, M4-05 does it.)
- [x] (from M4-25) Un-dim `"markdown"` rows in `web/src/components/ui/TreeRow.tsx` and update `getFileKindIcon`/`splitFileExtension` in `web/src/components/ui/FileIcon.tsx` for `"markdown"` (M4-25 kept `"markdown"` styled like `"other"` so M4-02's Playwright visual baselines stay green until Markdown tabs are openable).
- [x] (from M4-31) Ensure `.md` files that `GET /api/files` listed as `"other"` without probing (macOS `SF_DATALESS` iCloud placeholders or files past `MAX_TEXT_PROBES_PER_LISTING` = 1,000, handled via M4-26's carried-over unprobed-open flow) open in a Markdown tab when `GET /api/file` returns `kind: "markdown"` (and show the `422` error if binary). Remove the `.md` exclusion in `canOpenFileEntry` (`web/src/workspace/types.ts`) and handle `doc.kind === "markdown"` in `handleOpenFile` and `fetchIntoTab` (`web/src/workspace/useOpenTabs.ts`, replacing M4-26's placeholder Markdown error branches).
- [x] (from M4-36) N/A — M4-36 is still `todo`, so M4-36 owns hooking Markdown tabs into its focus-on-open path (already tracked in M4-36's Carried over section).

## Follow-ups
- Informational: M4-36 owns wiring Markdown tabs into its File Explorer `Enter`-moves-focus-into-tab path when M4-36 lands (already tracked in M4-36's Carried over section).

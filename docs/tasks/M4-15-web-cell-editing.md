# M4-15 — Web UI: Markdown cells, cell reordering & cell-kind switching (M4 v1)

**Status:** done — Standalone Markdown viewer/editor (GFM + DOMPurify blocking remote/relative/SVG images), pointer drag-and-drop cell reordering with lossless saves, cell-kind switching, keyboard-accessible cells/dividers, and `useSnippetInsertion`/`useFileCreation` hook extraction (landed with M4-32 in PR #58).
**Depends on:** M4-02, M4-24
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Turn M4-02's plain cell list into a notebook you can shape: rendered Markdown cells with an
edit/render toggle, drag-and-drop reordering, switching a cell between Markdown and DataScript, and
keyboard-accessible cells and insert dividers
([WEB_UI.md §4.2](../WEB_UI.md#42-center-pane--notebook-canvas), D-064). Split out of M4-02, then
split again (2026-11-29): DataScript highlighting and live checking moved to
[M4-32](M4-32-web-live-checking.md), which builds on this task.

## Scope
- **Markdown viewer/editor component**: a standalone component that does not depend on the notebook
  canvas, so M4-27's `.md` file tabs reuse it unchanged.
  - Renders GFM (headings, tables, task lists, inline code, links, code blocks) sanitized with
    DOMPurify, backed by the SPA's strict CSP (§6).
  - Images: only `data:` and `blob:` URLs load in v1. The sanitizer itself rejects `http(s)://`
    and relative image paths (CSP `img-src 'self'` alone would not block relative URLs), and
    rejects unsafe `data:` types such as `data:image/svg+xml`.
  - Click/double-click or the toolbar's **pencil (Edit)** button edits the raw Markdown in
    CodeMirror with Markdown syntax highlighting. `Cmd/Ctrl+Enter` or the **check (Render)**
    button renders in place; `Shift+Enter` renders and advances to the next cell; `Esc` renders
    (the notebook-specific parts, advancing and Command Mode focus, are passed in by the canvas).
    Command Mode lands in M4-05: until then `Esc` renders and leaves focus on the cell container,
    and `Enter` in Command Mode to start editing is M4-05's job.
    Markdown cells have no Run button; the check takes its place while editing.
- **Vitest DOM environment**: add `jsdom` or `happy-dom` as a per-file Vitest environment
  (`// @vitest-environment …` comment or `environmentMatchGlobs`), so the DOMPurify tests run in a
  DOM while the existing unit tests keep running in Node at the same speed.
- **Reordering**: pointer drag-and-drop on the left gutter drag handle. Saving after a reorder
  keeps every untouched cell byte-identical (M4-13's lossless serializer). Keyboard reordering
  (`Shift+Up`/`Shift+Down`, `Shift+K`/`Shift+J`) stays in M4-05.
- **Cell kind switch**: while a cell is being edited, a quiet kind label in its corner
  (`Markdown` / `DataScript`) switches the cell's kind, keeping its text.
- **Insertion**: the hover `+ DataScript` / `+ Markdown` dividers already exist in
  `web/src/workspace/NotebookCanvas.tsx`; make them, and the cells, reachable and usable from the
  keyboard (focus order, visible focus, `Enter`/`Space` to activate, accessible names).

## Acceptance criteria
- [x] Vitest unit tests (DOM environment) for Markdown sanitization: remote `http(s)://` images and
      relative image paths blocked, `data:image/svg+xml` blocked, `data:image/png` and `blob:`
      allowed, scripts and event handlers stripped.
- [x] The existing Node-environment unit tests still run without a DOM environment.
- [x] Playwright test against a real `ds ui`: drag reorder followed by a save that keeps untouched
      cells byte-identical, Markdown edit/render with `Esc` (plus pencil → check), and switching a
      cell from Markdown to DataScript and back keeping its text.
- [x] Keyboard accessibility of cells and insert dividers, covered by a Playwright test.

## Carried over
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR (update the `shell-workspace-*` and `shell-conflict-*` Linux baselines, which both show the Markdown cell).
- [x] (from M4-27 planning, 2026-11-29) Build the Markdown renderer (GFM + DOMPurify) and the pencil/check edit-view toggle as a component that doesn't depend on the notebook canvas, so M4-27's `.md` file tabs can reuse it unchanged.
- [x] (from M4-24) Split snippet insertion (`insertSnippetIntoActiveEditor`, `handleInsertDataFile`, `handleInsertHostTable`, `handleInsertSelectedSource`, `handlePreviewDataFile`) into `useSnippetInsertion.ts` and notebook creation / Scratchpad saving (`handleCreateNotebook`, `handleSaveScratchpad`) into `useFileCreation.ts` so `useOpenTabs.ts` stays focused as M4-15/M4-32/M4-09/M4-16/M4-05 add tab and cell features.

## Follow-ups
- Handed to [M4-05](M4-05-web-shortcuts-polish.md): keep Command Mode keyboard reordering (`Shift+Up`/`Shift+Down`, `Shift+K`/`Shift+J`) consistent with the drag handle's `ArrowUp`/`ArrowDown` and the overflow menu's Move cell up/down & Convert to … items, routing all through `onMoveCell`/`handleMoveCell`.
- Handed to [M4-05](M4-05-web-shortcuts-polish.md): add edge auto-scrolling (`requestAnimationFrame`) during pointer drag-and-drop in long notebooks.
- Informational: landed together with [M4-32](M4-32-web-live-checking.md) in PR #58; all review findings (SVG `data:` image blocking, StrictMode-safe `MarkdownEditable` auto-focus, `Esc` precedence, and kind-switch round-trip E2E coverage) were resolved inline.

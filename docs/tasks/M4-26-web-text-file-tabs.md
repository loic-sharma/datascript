# M4-26 — Web UI: plain text file tabs

**Status:** done — Plain text file tabs in the web UI (click/keyboard/Quick Open, auto-save, `Cmd/Ctrl+S`, close-flush, 409 conflict resolution, CRLF preservation, read-only hidden/executable note, `422` guard, unprobed `probed: false` on-demand open, unit & Playwright E2E/visual tests).
**Depends on:** M4-25
**Crates:** `web/`, `crates/datascript-server`
**Diagnostic codes:** none

## Goal
Clicking a text file (`.txt`, `.yaml`, any file M4-25 lists as `text`) in the File Explorer opens it
in a tab as a basic text editor with debounced auto-save. Planned from the File Explorer click
feedback (2026-11-29).

## Scope
- **Opening**: a single click (or `Enter`/`Space` on the focused row) on a `text` entry opens a
  tab. If a tab for that path is already open, focus it instead of opening a second one (same rule
  `.ds`/`.dsnb` already follow). This needs changes in two places that only know notebooks,
  scripts and data files today: the click, double-click and key handlers in `FileTreePane.tsx`,
  and `handleOpenFile` in `useOpenTabs.ts`, which returns early for any other kind.
- **Editor**: one CodeMirror editor with the file's content as plain text. No syntax highlighting,
  no DataScript checking, no Run controls.
- **Saving**: edits auto-save with the usual debounce through the existing `FileSaveQueue` /
  `ServerRuntime` save path (extend it for text documents; don't add a second save mechanism).
  There is no manual save step; `Cmd/Ctrl+S` flushes right away, as for `.ds`. `409` shows the
  usual "changed on disk" banner.
- **Line endings**: the editor must not lose CRLF line endings. The server (M4-25) restores the
  file's line ending on save; make sure the client sends text the server can map back.
- **Closing**: closing a tab with a pending debounced save writes it right away (the existing
  close-flush in `useOpenTabs.ts`). No edits may be lost.
- **Read-only hidden files**: a text file M4-25 marks read-only (under a hidden path such as
  `.env`, listed when hidden files are shown) opens read-only, with a quiet note in the tab saying
  why it can't be edited. It never queues saves.
- **Grayed-out files**: `other` entries (binary, non-UTF-8, contain a NUL byte) stay grayed out and
  do nothing on click or `Enter`, as today. If `GET /api/file` answers `422` (a file listed as text
  turned out to be binary), show its message and don't open an editor.
- `.ds`, `.dsnb` and data files keep their current click behavior.
- Update WEB_UI.md §4.1 and §4.2 for text file tabs.

## Acceptance criteria
- [x] Playwright tests against a real `ds ui`:
  - [x] Clicking a `.txt` and a `.yaml` file opens it as plain text with no highlighting.
  - [x] Editing a text file auto-saves to disk after the debounce, with no manual save.
  - [x] `Cmd/Ctrl+S` saves right away, before the debounce.
  - [x] Editing a file and closing its tab before the debounce fires still saves the edit.
  - [x] Changing the file on disk and then editing it in the tab shows the "changed on disk"
        banner.
  - [x] A non-UTF-8 file stays grayed out and does nothing when clicked.
  - [x] A valid UTF-8 file that contains a NUL byte stays grayed out and does nothing when
        clicked.
  - [x] An empty file opens as text.
  - [x] With hidden files shown, `.env` opens read-only with the note, and typing changes nothing
        on disk.
  - [x] Clicking a text file that already has an open tab focuses that tab.
  - [x] `.ds` and `.dsnb` files still open the way they did before.
  - [x] Editing a CRLF file keeps CRLF on disk.
- [x] Keyboard: `Enter` and `Space` on a text row open it.
- [x] WEB_UI.md §4.1 and §4.2 are updated.

## Carried over
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.
- [x] (from M4-05 planning, 2026-11-29) If M4-05 has landed, Quick Open opens text files the same way a click in the File Explorer does (focusing an already open tab), with a Playwright test. (If M4-05 lands after this task, M4-05 does it.)
- [x] (from M4-25) Un-dim `"text"` rows in `web/src/components/ui/TreeRow.tsx` and update `getFileKindIcon`/`splitFileExtension` in `web/src/components/ui/FileIcon.tsx` for `"text"` (M4-25 kept `"text"` styled like `"other"` so M4-02's Playwright visual baselines stay green until text tabs are openable).
- [x] (from M4-31) Handle text files that `GET /api/files` lists as `"other"` without probing (macOS `SF_DATALESS` iCloud placeholders and unclassified files past `MAX_TEXT_PROBES_PER_LISTING` = 1,000) so users can still open them from the explorer: either add a per-entry `probed: false` wire marker (updating `WEB_UI_WIRE.md`, `web/src/runtime/types.ts`, and D-071) and let clicks on unprobed `"other"` entries call `GET /api/file` (which checks the whole file and downloads dataless files on demand, surfacing `422` if binary), or allow clicks on `"other"` entries with text-like names to try `GET /api/file`.
- [x] (from M4-36) N/A — M4-36 is still `todo`, so M4-36 owns hooking text tabs into its focus-on-open path (already tracked in M4-36's Carried over section).

## Follow-ups
- Informational: unprobed `.md` entries (`probed: false`) remain unopenable until M4-27 lands (already tracked in M4-27's Carried over section).
- Informational: M4-36 owns wiring text tabs into its File Explorer `Enter`-moves-focus-into-editor path when M4-36 lands (already tracked in M4-36's Carried over section).
- Informational: if folder rename is ever broadened to allow folders containing text files, renaming a folder to a hidden/clutter name while a text tab inside it already has unsaved edits skips the immediate read-only refresh so pending edits stay untouched, causing the next auto-save to show a `403` "Save failed" banner rather than losing edits silently.

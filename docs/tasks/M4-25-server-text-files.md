# M4-25 — Local server: text file detection, reading and saving

**Status:** done — Added byte-based text/Markdown detection (8 KiB prefix on `GET /api/files`, whole-file UTF-8/no-NUL check with `422` on `GET`/`PUT /api/file`), `Text`/`Markdown` variants in Rust and TypeScript, `DataScriptFileKind`, CRLF/UTF-8 BOM preservation, NUL-body refusal, hidden/clutter-path and Unix executable save refusal with `readOnly: true`, watcher suppression for text/Markdown saves, D-071, and updated `WEB_UI.md`/`WEB_UI_WIRE.md`.
**Depends on:** M4-20
**Crates:** `datascript-server`
**Diagnostic codes:** none

## Goal
Today the File Explorer grays out every file that is not a notebook, a script or a data file, and
`GET`/`PUT /api/file` refuse anything but `.dsnb`/`.ds`. Let the server tell text files from binary
files by their bytes, and read and save existing text files, so the web UI can open them in a plain
text editor (M4-26) or as Markdown (M4-27). Planned from the File Explorer click feedback
(2026-11-29).

## Scope
- **Classification order** (`classify_entry_kind` in `path_guard.rs`):
  1. Folders, `.dsnb`, `.ds` and data files are still decided by extension, as today. Data files
     take precedence over text, so `.csv` and `.json` stay `data` even though they are UTF-8.
  2. Every other regular file is `text` or `markdown` if it passes the text check, and `other`
     (grayed out) if it fails. `markdown` means a `.md` extension (case-insensitive) plus a passing
     text check. A `.md` file that fails the check is `other`.
  - `classify_entry_kind(name, is_dir)` only looks at the name today. It now has to read the file,
    so change its signature to take an already opened file (or a prefix of its bytes), opened
    without following symlinks, as the rest of the listing code does. Update the existing unit test
    that expects `README.md` and `notes.txt` to be `Other`.
- **The text check**: a file is text when its bytes are valid UTF-8 and contain no NUL (`0x00`)
  byte. An empty file is text. Everything else is binary, including UTF-16 files.
- **Where the check runs**:
  - `GET /api/files` checks only the first 8 KiB of each file. A UTF-8 sequence cut off at the
    8 KiB boundary does not count as invalid. Listing must not read whole files.
  - `GET /api/file` checks the whole file. A file that is not valid UTF-8 already gets `422` with a
    plain `ApiError` (D-068); add the same `422` for a file containing a NUL byte, so a file listed
    as text that turns out to be binary fails with a clear message the UI can show.
- **Open the `/api/file` gate**: `parse_editable_file_path` (via `editable_file_kind`) refuses
  every extension but `.dsnb`/`.ds` today. Replace that extension gate for `GET`/`PUT` with:
  `.dsnb` → notebook, `.ds` → script, data files → refused as now, anything else → `text` or
  `markdown` decided by the text check on the file's bytes.
- **Document types**: add `Text` and `Markdown` to `WorkspaceFileKind` (so to `FileDocument.kind`)
  and to the write content and its validation (`WriteContent`, `validate_write_content`), and the
  matching `"text"`/`"markdown"` variants to `FileDocument` in `web/src/runtime/types.ts`. Add
  `text` and `markdown` to `FileEntryKind` in Rust and TypeScript (types only; the UI is
  M4-26/M4-27).
- **Reading**: `GET /api/file` returns text and Markdown files as text plus `version`, like `.ds`
  files. Files above `MAX_EDITABLE_FILE_BYTES` keep the existing `413`. Size warnings in the UI are
  M4-29.
- **Saving** (`PUT /api/file`) for existing text and Markdown files, with the same per-path lock,
  required `expectedVersion`, `409`, idempotent retry, temp file + `sync_all` + rename and symlink
  refusal as `.ds` files:
  - **Preserve bytes the user didn't change.** Do what `.ds` saves already do (compare
    LF-normalized text, then keep the file's main line ending), and also keep a UTF-8 BOM if the
    file had one.
  - Refuse a body that contains a NUL byte, so a save can never turn a text file into one the
    explorer grays out.
  - **Refuse saves to text and Markdown files under a hidden path** (any segment starting with
    `.`, e.g. `.git/hooks/pre-commit`, `.env`, `.vscode/settings.json`), even when hidden files are
    listed. Being able to edit `.git/hooks` would let anything that compromises the page run code at
    the next commit. `.ds`/`.dsnb` files in hidden folders keep saving as they do today. `GET`
    still reads hidden text files, so M4-26 can show them read-only.
  - Add a field to the `GET /api/file` response (e.g. `readOnly: true`) for files this rule makes
    unsavable, so the UI doesn't have to repeat the rule.
- **No new ways to create, rename or delete.** `POST /api/file`, M4-16's `PATCH`/`DELETE` and
  folder delete keep allowing only `.dsnb`/`.ds`. This task only edits existing files.
- **Docs**: update WEB_UI.md §4.1 (visual distinction, "Safe file CRUD", the endpoint table) and
  WEB_UI_WIRE.md. Record a decision in DECISIONS.md (D-071 if still free when this lands; M4-28
  also records one, so take the next free number): writable text files, the hidden-path refusal,
  checking a prefix when listing and the whole file when opening, and why data files take
  precedence.

## Acceptance criteria
- [x] Unit tests for the text check: ASCII, multi-byte UTF-8, a multi-byte character cut off at
      the 8 KiB boundary (still text), invalid UTF-8, a valid UTF-8 file containing a NUL byte,
      an empty file, UTF-16 with a BOM (binary), and a UTF-8 BOM (text).
- [x] Integration tests in `crates/datascript-server/tests/files.rs`:
  - [x] `GET /api/files` classifies `.txt`, `.yaml`, `.md`, empty files, binary files and `.csv`
        / `.json` (still `data`).
  - [x] A `.txt` and a `.md` round-trip through `GET` and `PUT`.
  - [x] A CRLF file and a file with a BOM keep their line endings and BOM after an edit.
  - [x] A file with valid UTF-8 for its first 8 KiB and a NUL byte later is listed as text, and
        `GET` answers `422`.
  - [x] `PUT` to `.git/config`, `.env` and `.hidden/notes.txt` is refused with `403`; `GET` of
        `.env` returns its text marked read-only; a `.ds` under `.hidden/` still saves.
  - [x] `GET`/`PUT` on a data file are still refused.
  - [x] A `PUT` body with a NUL byte is refused.
  - [x] `POST /api/file` still refuses `.txt` and `.md`.
- [x] The decision, WEB_UI.md and WEB_UI_WIRE.md are updated.

## Carried over
- [x] (from M4-23 planning, 2026-11-29) If M4-23 has landed, check that its raised body limit also covers `PUT /api/file` for text and Markdown files, with a >2 MiB `.txt` round-trip test. (If M4-23 lands after this task, M4-23 does it.) *(M4-23 has not landed yet; M4-23 retains its matching carried-over item.)*

## Follow-ups
- Kept `"text"` and `"markdown"` visually dimmed like `"other"` in `TreeRow.tsx` and `FileIcon.tsx` so M4-02's Playwright visual baselines stay intact until text/Markdown tabs are openable; handed off to M4-26 and M4-27 ("Carried over").
- Watcher hashing bursts on text files (e.g. `.venv/` / `pip install`) and listing `SF_DATALESS` iCloud / large-directory probe overhead; handed off to [M4-31](M4-31-server-text-file-followups.md).

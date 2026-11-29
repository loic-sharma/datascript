# M4-25 — Local server: text file detection, reading and saving

**Status:** todo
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
- **The text check**: a file is text when its bytes are valid UTF-8 and contain no NUL (`0x00`)
  byte. An empty file is text. Everything else is binary, including UTF-16 files.
- **Where the check runs**:
  - `GET /api/files` checks only the first 8 KiB of each file. A UTF-8 sequence cut off at the
    8 KiB boundary does not count as invalid. Listing must not read whole files.
  - `GET /api/file` checks the whole file. If a file listed as text turns out to be binary, answer
    with a plain `ApiError` (D-068) saying the file is not UTF-8 text, and the UI shows it.
- **Reading**: `GET /api/file` returns text and Markdown files as text plus `version`, like `.ds`
  files. Files above `MAX_EDITABLE_FILE_BYTES` keep the existing `413`. Size warnings in the UI are
  M4-29.
- **Saving** (`PUT /api/file`) for existing text and Markdown files, with the same per-path lock,
  required `expectedVersion`, `409`, idempotent retry, temp file + `sync_all` + rename and symlink
  refusal as `.ds` files:
  - **Preserve bytes the user didn't change.** Keep the file's main line ending (CRLF or LF) and
    its UTF-8 BOM if it had one. Don't normalize a CRLF file to LF on save. The idempotent "already
    equal" check compares in the same way.
  - Refuse a body that contains a NUL byte, so a save can never turn a text file into one the
    explorer grays out.
  - **Refuse writes to any path with a hidden component** (a segment starting with `.`, e.g.
    `.git/hooks/pre-commit`, `.env`, `.vscode/settings.json`), even when hidden files are listed.
    Being able to edit `.git/hooks` would let anything that compromises the page run code at the
    next commit.
- **No new ways to create, rename or delete.** `POST /api/file`, M4-16's `PATCH`/`DELETE` and
  folder delete keep allowing only `.dsnb`/`.ds`. This task only edits existing files.
- **Wire types**: add `text` and `markdown` to `FileEntryKind` and to the TypeScript types in
  `web/src/runtime/types.ts` (types only; the UI is M4-26/M4-27).
- **Docs**: update WEB_UI.md §4.1 (visual distinction, "Safe file CRUD", the endpoint table) and
  WEB_UI_WIRE.md. Record **D-071** in DECISIONS.md: writable text files, the hidden-path refusal,
  checking a prefix when listing and the whole file when opening, and why data files take
  precedence.

## Acceptance criteria
- [ ] Unit tests for the text check: ASCII, multi-byte UTF-8, a multi-byte character cut off at
      the 8 KiB boundary (still text), invalid UTF-8, a valid UTF-8 file containing a NUL byte,
      an empty file, UTF-16 with a BOM (binary), and a UTF-8 BOM (text).
- [ ] Integration tests in `crates/datascript-server/tests/files.rs`:
  - [ ] `GET /api/files` classifies `.txt`, `.yaml`, `.md`, empty files, binary files and `.csv`
        / `.json` (still `data`).
  - [ ] A `.txt` round-trips through `GET` and `PUT`.
  - [ ] A CRLF file and a file with a BOM keep their line endings and BOM after an edit.
  - [ ] A file with valid UTF-8 for its first 8 KiB and binary bytes later is listed as text, and
        `GET` refuses it with a clear error.
  - [ ] `PUT` to `.git/config`, `.env` and `.hidden/notes.txt` is refused with `403`.
  - [ ] A `PUT` body with a NUL byte is refused.
  - [ ] `POST /api/file` still refuses `.txt` and `.md`.
- [ ] D-071, WEB_UI.md and WEB_UI_WIRE.md are updated.

## Follow-ups

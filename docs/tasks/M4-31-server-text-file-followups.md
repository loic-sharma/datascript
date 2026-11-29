# M4-31 — Local server: text file watcher & listing performance follow-ups

**Status:** done — Added unconditional `.venv` and `pyvenv.cfg`-seeded `venv` watcher filtering (surviving `rm -rf` bursts), skipped full-file hashing for read-only hidden/clutter, Unix executable, oversized, and macOS `SF_DATALESS` files, bounded concurrent watcher batch evaluation (`4`, capping worst-case read buffers at 64 MiB), added macOS `SF_DATALESS` detection and visible-first deterministic per-listing probe cap (`1,000`, `8`-way concurrent fan-out above `32`) in `GET /api/files`, unit/integration tests, and updated D-071/`WEB_UI_WIRE.md`.
**Depends on:** M4-25
**Crates:** `datascript-server`
**Diagnostic codes:** none

## Goal
Tighten the server performance characteristics introduced by M4-25's byte-based text file support
so large directories, iCloud-evicted folders on macOS, and bulk package installs (such as
`pip install` into `.venv/`) stay fast and avoid unnecessary disk I/O or cloud downloads.

## Scope
- **Reduce watcher hashing work on text-file bursts** (`crates/datascript-server/src/watcher.rs`):
  - Today `flush_batch` evaluates every non-data path sequentially and hashes up to
    `MAX_EDITABLE_FILE_BYTES` (16 MiB) for every changed text file; folders like `.venv/` are not
    filtered by `normalize_watched_path`, so a `pip install` can hash thousands of `.py` files.
  - Skip full-file version hashing for paths that cannot be saved by `PUT /api/file` (hidden or
    clutter segments per `is_hidden_or_clutter_path`, or Unix executable files) when
    `last_written` has no entry for them, filter common Python virtualenv clutter (`.venv`/
    `venv` adjacent to `pyvenv.cfg`) in `normalize_watched_path`, and/or bound concurrent hashing
    in `flush_batch` so a burst of text changes cannot stall the watcher loop.
- **Avoid triggering cloud downloads and slow listings for unclassified files**
  (`crates/datascript-server/src/files.rs`, `path_guard.rs`):
  - Today `GET /api/files` opens every unclassified file to read up to 8 KiB. On macOS iCloud
    "Optimize Storage" folders, opening a dataless placeholder file forces macOS to download it.
  - On macOS, inspect `MetadataExt::st_flags()` for `SF_DATALESS` before opening an unclassified
    file and classify dataless files as `FileEntryKind::Other` without opening them.
  - Evaluate whether large directories with thousands of unclassified files need bounded
    concurrency or a cap on per-listing probes, and document any new rule in D-071.

## Acceptance criteria
- [x] Unit/integration tests in `crates/datascript-server`:
  - [x] Watcher skips hashing read-only hidden/clutter text files (and filters `.venv` with
        `pyvenv.cfg`) while still suppressing server-initiated `PUT /api/file` saves on writable
        text/Markdown files and emitting `version` on external edits to them.
  - [x] On macOS, `SF_DATALESS` detection is unit-tested and skips opening dataless files during
        `GET /api/files` (classifying them as `Other`).
- [x] `docs/DECISIONS.md` (D-071) updated if listing or watcher behavior changes.

## Carried over
- [x] (from M4-25 PR #53 review) Address watcher sequential hashing of changed text files (e.g. `.venv/` / `pip install`).
- [x] (from M4-25 PR #53 review) Address `GET /api/files` opening every unclassified file (macOS iCloud `SF_DATALESS` files and large-directory overhead).

## Follow-ups
- macOS `SF_DATALESS` placeholders and unclassified files beyond `MAX_TEXT_PROBES_PER_LISTING` (1,000) are classified as `other` by `GET /api/files` without a `probed: false` marker, so they cannot be distinguished from binary files in the explorer yet; handed off to [M4-26](M4-26-web-text-file-tabs.md) and [M4-27](M4-27-web-markdown-file-tabs.md) ("Carried over").

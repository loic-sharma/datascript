# M4-29 — Web UI: size cap or warning for large text, Markdown and data files

**Status:** done — added pre-fetch & HTTP `413` (`payload_too_large`) large-file safeguards (16 MiB cap with no editor, 2 MiB text/script/notebook warning, 256 KiB Markdown warning, 50 MiB data-tab auto-run guard, and 1M-cell Result Profiler guard), recorded empirical Chromium measurements in `docs/WEB_UI.md`, and added unit, hook, E2E, and visual baseline tests.
**Depends on:** M4-26, M4-27, M4-28
**Crates:** `web/` (and `datascript-server` only if the data-tab check needs it)
**Diagnostic codes:** none

## Goal
Opening a huge text, Markdown or data file from the File Explorer must not freeze the UI. Split out
of the File Explorer click feedback (2026-11-29), which left very large files out of scope.

## Scope
- The server already refuses to open editable files above `MAX_EDITABLE_FILE_BYTES` (16 MiB) with
  `413`. Show that as a clear message in the tab or a toast, not a generic failure.
- Pick a lower threshold where CodeMirror and the Markdown renderer stay responsive, and above it
  warn before opening (or open read-only). Measure it; don't guess.
- Data file tabs read through the query engine with D-066's row cap, so check whether a very large
  or very wide file still stalls the tab, and cap or warn if it does.
- `GET /api/files` already returns `sizeBytes` for files; use it to warn before fetching.
- Record the thresholds in WEB_UI.md.

## Acceptance criteria
- [x] Playwright tests: a text file above the warning threshold shows the warning; a file above
      `MAX_EDITABLE_FILE_BYTES` shows a clear message and no editor.
- [x] The chosen thresholds and how they were measured are written in the PR and WEB_UI.md.

## Carried over
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.

## Follow-ups

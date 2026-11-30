# M4-23 — Local server: align JSON body limit with `MAX_EDITABLE_FILE_BYTES`

**Status:** done — Raised `DefaultBodyLimit` to `MAX_DOCUMENT_JSON_BODY_BYTES` (33 MiB = `2 * MAX_EDITABLE_FILE_BYTES + 1 MiB`) per-handler on `/api/file` (`POST`/`PUT`) and `/api/check` (`POST`) while keeping a 2 MiB limit on `PATCH /api/prefs`, added `ApiJson`/`DocumentJson` extractors returning limit-specific JSON `ApiError` messages on `413` and other JSON rejections, enforced `MAX_EDITABLE_FILE_BYTES` on `POST`/`PUT /api/file` writes, updated `WEB_UI_WIRE.md`, and added >2 MiB / quote-dense round-trip (`.dsnb`, `.ds`, `.txt`, `.md`) and `413` integration tests.
**Depends on:** M4-20
**Crates:** `datascript-server`
**Diagnostic codes:** none

## Goal
`crates/datascript-server` allows reading editable `.dsnb`/`.ds` files up to
`MAX_EDITABLE_FILE_BYTES` (16 MiB), but axum's `Json` extractor defaults to a 2 MiB
`DefaultBodyLimit`. As a result, a notebook between 2 MiB and 16 MiB can be opened with
`GET /api/file` but fails with `413 Payload Too Large` on `PUT /api/file`, `POST /api/file`, and
`POST /api/check`. Raise the route body limit on editable-document JSON endpoints so any file that
can be opened can also be checked and saved.

## Scope
- Configure `axum::extract::DefaultBodyLimit` on `/api/file` (`POST`/`PUT`) and `/api/check`
  (`POST`) in `crates/datascript-server` to cover `MAX_EDITABLE_FILE_BYTES` plus JSON envelope
  overhead (e.g. 20 MiB), while keeping a smaller limit on small-payload routes such as
  `PATCH /api/prefs`.
- Ensure oversized bodies return a clean JSON `ApiError` (`413 Payload Too Large`) rather than
  axum's default plain-text rejection.
- Add integration tests in `crates/datascript-server/tests/` verifying that a >2 MiB notebook
  round-trips through `GET /api/file`, `POST /api/check`, and `PUT /api/file`, while a payload
  above the configured cap returns `413` with an `ApiError` JSON body.

## Acceptance criteria
- [x] A >2 MiB `.dsnb` file (within `MAX_EDITABLE_FILE_BYTES`) succeeds on `GET /api/file`,
      `POST /api/check`, and `PUT /api/file`.
- [x] A payload exceeding the configured cap returns `413 Payload Too Large` with a JSON `ApiError`.

## Carried over
- [x] (from M4-25 planning, 2026-11-29) If M4-25 has landed, the raised body limit also covers `PUT /api/file` for text and Markdown files, with a >2 MiB `.txt` round-trip test. (If M4-25 lands after this task, M4-25 checks it.)

## Follow-ups

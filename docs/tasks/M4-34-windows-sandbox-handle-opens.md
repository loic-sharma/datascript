# M4-34 — Windows handle-relative sandboxed opens (`SandboxedObjectStore`)

**Status:** done — Replaced Windows `FILE_FLAG_OPEN_REPARSE_POINT` + `same-file` verification in `SandboxedObjectStore` with an open root directory handle (`root_handle`), direct `GetFinalPathNameByHandleW` + `GetFileType` handle verification, and `GetFileInformationByHandleEx(FileAttributeTagInfo)` reparse-tag inspection via a minimal isolated `windows-sys` helper; updated D-016 and added Windows junction, double-swap race, and WOF reparse-point tests.
**Depends on:** M4-19
**Crates:** `datascript-datafusion`
**Diagnostic codes:** none (reuses `DS3007`)

## Goal
Close the residual Windows-only TOCTOU window left by M4-19's safe-Rust implementation in
`SandboxedObjectStore` (where an intermediate directory swapped to a junction and back between
`OpenOptions::open` and post-open re-canonicalization cannot be caught without querying the open
handle's final path or opening relative to a root directory handle), and avoid false `DS3007`
rejections on non-symlink reparse points such as OneDrive Files On-Demand or NTFS deduplicated
files.

## Scope
- On `#[cfg(windows)]` in `crates/datascript-datafusion/src/sandbox_store.rs`, replace the
  `FILE_FLAG_OPEN_REPARSE_POINT` + post-open `canonicalize`/`same_file` sequence with either:
  - handle-relative opens (`NtCreateFile` with `RootDirectory`), or
  - verifying the opened handle's real path directly via `GetFinalPathNameByHandleW` (plus
    reparse-tag inspection if needed so cloud-synced / deduplicated files hydrate normally while
    symlinks and junctions pointing outside the root still fail with `DS3007`).
- Use `windows-sys` (already in `Cargo.lock`) behind a minimal, isolated `unsafe` helper with an
  explicit safety comment explaining why `unsafe` is required (note workspace
  `unsafe_code = "forbid"` will need a targeted crate/module allowance or a vetted safe wrapper
  crate).
- Add Windows-runnable tests (e.g. directory junctions via `junction` / `mklink /J`, which do not
  require admin privileges on Windows) verifying escaping junctions fail with `DS3007` and inside
  files/junctions read cleanly.
- Update the Windows bullet in [DECISIONS.md](../DECISIONS.md) (D-016) once landed.

## Acceptance criteria
- [x] On Windows, `SandboxedObjectStore` verifies the opened file handle's resolved path directly
      (or opens component-wise relative to an open root handle) so an intermediate-directory
      double-swap race cannot escape the sandbox.
- [x] Non-symlink Windows reparse points (such as OneDrive Files On-Demand placeholders) inside the
      sandbox are not falsely rejected as `DS3007`.
- [x] Windows tests cover escaping junctions (`DS3007`) and valid inside reads; `cargo test` passes
      on Linux, macOS, Windows, and `wasm32-unknown-unknown` builds cleanly.

## Follow-ups

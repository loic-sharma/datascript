# M4-05 — Close sandbox escapes and cover the sandbox with tests

**Status:** todo
**Depends on:** M2-29
**Crates:** `datascript-datafusion`
**Diagnostic codes:** none (DS3007 is M4-01's; this task makes the existing `OutsideSandbox` error
fire where it should, D-018).

## Goal
`ds ui` (M4-01) will rely on `ExecContext::sandbox` to keep queries inside the UI root (D-016).
The M2-29 audit found two verified ways out of it, and the sandbox has only one unit test
(`sandbox_rejects_paths_outside_it` in `crates/datascript-datafusion/src/lib.rs`). Fix the
escapes and add an integration suite, so M4-01 can build the server on a sandbox that holds.

Split out of M4-01 so the security fix lands on its own, before the server work. It touches only
`datascript-datafusion`, so it can run in parallel with M4-01 if M4-01 keeps out of
`sources.rs`.

## Scope

### Fixes (`crates/datascript-datafusion/src/sources.rs`)
- [ ] **Symlinked directory, missing file.** `check_sandbox` canonicalizes the path, and falls back
      to lexical `normalize()` when that fails. For a file that does not exist under a symlinked
      directory (`root/link/missing.csv`, where `link` points outside), the fallback keeps `link`
      unresolved, so the path looks inside the root. Instead, canonicalize the deepest existing
      ancestor, then append the remaining components and normalize those.
- [ ] **Glob that escapes but matches nothing.** `glob_files` checks only the files a glob matches,
      so `../*.nope` or `/outside/*.csv` with no matches gives `DS3004` (no matches) instead of
      `DS3007`, which tells the user what exists outside the root. Check the glob's literal prefix
      (the components before the first wildcard), resolved as above, against the sandbox before
      listing.
- [ ] Keep checking each match too: a glob whose prefix is inside the root can still reach a
      symlink that points out.

### Integration suite (`crates/datascript-datafusion/tests/sandbox.rs`)
Build on `tempfile::TempDir` with `Session` + `DataFusionEngine`, as in `tests/integration.rs`.
Symlink cases are `#[cfg(unix)]`. Each case asserts `DS3007` (or success) through `Session::check`
*and* `Session::run`.
- [ ] A file symlink and a directory symlink pointing out of the root, each with an existing and a
      missing target.
- [ ] Escaping globs with zero matches, only matches outside the root, and a mix of inside and
      outside matches (the mix fails: no partial results).
- [ ] A sibling directory whose name starts with the root's (`root2/a.csv` against `root`) is
      outside.
- [ ] Absolute paths inside and outside the root; `..` that leaves and comes back
      (`../root/a.csv`) is inside.
- [ ] Host tables (`DataFusionEngine::register`) whose source is inside vs. outside the root:
      the sandbox applies when the table is read, not only to paths written in the query.
- [ ] No sandbox (`sandbox: None`) still reads all of the above.

### Out of scope
- Promoting `DS3007` from planned to active, its final wording, and setting the sandbox to the UI
  root: M4-01.
- Sandboxing `output` paths: M4-01 or M2-25, whichever lands second.

## Acceptance criteria
- [ ] Both escapes fail with `DS3007`, each with a test that failed before the fix.
- [ ] The suite above passes on Linux and macOS; on Windows the non-symlink cases run.
- [ ] `cargo test -p datascript-datafusion --no-default-features` still passes (M2-30 runs it).

## Follow-ups

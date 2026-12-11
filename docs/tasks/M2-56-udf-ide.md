# M2-56 — IDE support for user-defined functions

**Status:** todo
**Depends on:** M2-05
**Crates:** `datascript-compiler` (`ide/`), `datascript-lsp` (tests), `web` (editor tests, where they already cover completion)
**Diagnostic codes:** none expected. If one turns out to be needed, stop and ask for a block (D-018).

## Goal
Split from [M2-05](M2-05-user-defined-functions.md) (2026-12-11). M3-02 and M3-03 are done, so
user-defined functions need the same editor support as built-in functions and `let`s: completion,
hover and signature help for UDF calls, and go to definition, find references and rename for UDFs
and their parameters.

## Scope
- M2-05 already makes a UDF call resolve to its `let` in `crates/datascript-compiler/src/ide/lets.rs`,
  so rename and references on a UDF name work, and makes `prepare_rename` refuse a UDF parameter
  and an outer `let` that a parameter shadows (a `RenameError` variant). Lift those refusals here
  and remove the variant.
- Parameters are scoped to the function body: rename and references for a parameter stay inside
  it, and a parameter that shadows a column or `let` resolves to the parameter.
- Semantic tokens mark UDF calls as functions (not `DEFAULT_LIBRARY`) and parameters as
  parameters.

## Acceptance criteria
- [ ] Completion offers UDFs in expression contexts (scalar UDFs) and table positions (tabular
      UDFs), with their signatures.
- [ ] Hover and signature help on a UDF call show the definition's parameters and default values.
- [ ] Semantic tokens mark a UDF call as a function and a parameter as a parameter, with tests.
- [ ] Go to definition, find references and rename work for a UDF and for a parameter, each with
      an LSP test.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from planning, 2026-11-22, via M2-05) M3-02 and M3-03 are done: extend the language server to UDFs: completion and signature help for UDF calls, and go to definition, find references and rename for UDF parameters (rename and references for UDF names are M2-05's), each with an LSP test.
- [ ] (from M3-02, via M2-05) Offer user-defined functions in completion (expression contexts in `datascript_compiler::ide::complete`), with hover and signature help from their definitions.

## Follow-ups

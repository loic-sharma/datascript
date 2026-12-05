# M2-45 — IDE support for method calls

**Status:** todo
**Depends on:** M2-44
**Crates:** `datascript-compiler` (binder, `ide/`), `datascript-lsp` (tests), `web` (editor tests),
`editors/vscode` (E2E tests)
**Diagnostic codes:** none expected. If one turns out to be needed, stop and ask for a block (D-018).

## Goal
Part 4 of 4 of [D-077](../DECISIONS.md). Completion after `x.` lists only the methods that take
`x`'s type (and, on a `dynamic` value, its fields when known); hover and signature help show the
receiver apart from the arguments.

## Scope
- **Receiver type.** Today the binder does not bind the base of a broken `x.` and drops a
  non-`dynamic` base when it reports `DS2012`, so the HIR has no receiver type to look up. Keep
  the base's type for the IDE (bind the base even when the member is missing, and record it), or
  type it separately in `ide/`.
- **Completion.** After `x.`, offer the functions with the method flag whose first parameter
  accepts `x`'s type, inserting `name()` with the cursor inside the parentheses. Never offer
  aggregates or other top-level functions there. In function position, offer only functions
  without the flag.
- **Signature help and hover.** Show the receiver separately (`s.substring(start [, len])`, with
  the receiver's type), and number the active parameter without the receiver.
- **Semantic tokens.** `ide/semantic_tokens.rs` marks a name as a function only when its parent
  is the `CALL_EXPR`; in `s.to_lower()` the name sits under the `FIELD_EXPR`, so methods come out
  as variables. Classify the member of a method call as a function (`DEFAULT_LIBRARY` for catalog
  names), with tests.
- **Surfaces.** The LSP, the web UI (M4-33's completion) and the REPL all use `ide/`; add tests in
  each where tests already cover completion.

## Acceptance criteria
- [ ] `name.` with `name: string` completes `to_lower`, `length`, `substring`, … and not `abs`,
      `sum` or `iff`; `ts.` with `ts: datetime` completes `start_of_day`, `bin`, `format_datetime`.
- [ ] Completion after a broken `x.` at the end of a line works.
- [ ] Signature help on `s.substring(|` highlights `start` as the first parameter.
- [ ] Hover on `to_lower` in `s.to_lower()` shows the method form.
- [ ] `to_lower` in `s.to_lower()` is a function token with `DEFAULT_LIBRARY`; `d.to_lower` (a
      field) stays a `Variable` token, not `Function`.
- [ ] `cargo fmt`, `clippy -D warnings`, `cargo test --workspace`, the wasm32 check for the core
      crates, and the web and VS Code test suites pass.

## Carried over

## Follow-ups

/**
 * Case-sensitive reserved words in DataScript (`LANGUAGE.md §1.1`,
 * `crates/datascript-syntax/src/syntax_kind.rs`). Any other keyword is contextual and may be used
 * unquoted as an identifier unless a specific clause grammar forbids it.
 */
export const RESERVED_IDENTIFIERS: ReadonlySet<string> = new Set([
  "let",
  "true",
  "false",
  "null",
  "and",
  "or",
  "not",
]);

const PLAIN_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Escapes and wraps a string as a single-quoted DataScript string literal (`LANGUAGE.md §1`).
 */
export function quoteDataScriptString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\0/g, "\\0");
  return `'${escaped}'`;
}

/**
 * Formats a table or column identifier as a bare name when valid, or bracket-quoted `['...']`
 * when it contains special characters or clashes with a reserved word (`LANGUAGE.md §1.1`).
 *
 * Pass `extraReserved` for clause-specific contextual keywords (e.g. `asc`, `desc`, `nulls`, `by`
 * in `sort by`). Matching is case-sensitive per `LANGUAGE.md §1`.
 */
export function formatDataScriptIdentifier(
  name: string,
  extraReserved?: ReadonlySet<string>,
): string {
  if (
    PLAIN_IDENT_RE.test(name) &&
    !RESERVED_IDENTIFIERS.has(name) &&
    !extraReserved?.has(name)
  ) {
    return name;
  }
  return `[${quoteDataScriptString(name)}]`;
}

# DataScript language (draft specification)

Status: **draft**. This is the contract that parser, binder, and tests are written against.
Change it deliberately, in the same change as the code, and log notable decisions in
[DECISIONS.md](DECISIONS.md).

DataScript is *KQL-like, free to diverge*. It keeps KQL's feel and pipe-based model, while using
snake_case function names (D-077) and departing from KQL where KQL is surprising or where a change
gives clearer errors. Each divergence is marked **≠ KQL**. Where this document and the function
catalog are silent, behaviour follows what an analyst coming from SQL or DuckDB would expect, and
the difference from KQL is marked (D-083, amending D-014).

## 1. Lexical structure

- **Encoding**: UTF-8. Identifiers and keywords are **case-sensitive** (as in KQL).
- **Comments**: `// to end of line`. (≠ KQL: block comments `/* */` are also allowed. They do not
  nest. An unterminated block comment is `DS0006`.)
- **Whitespace** is insignificant except as a separator. Newlines carry no meaning.
- **Identifiers**: `[A-Za-z_][A-Za-z0-9_]*`. Names with other characters, or that clash with a
  reserved word, are quoted: `['order id']` or `["order id"]`.
- **Punctuation and operators**: `|` `;` `,` `(` `)` `[` `]` `{` `}` `.` `..` `=` `==` `!=` `<`
  `<=` `>` `>=` `=~` `!~` `+` `-` `*` `/` `%` `:` `!` `~`. `$left` and `$right` are single tokens
  (used in `join ... on`). `<>`, `&&` and `||` are lexed as tokens only so that the parser can
  suggest `!=`, `and` and `or` (`DS0107`, `DS0111`).
- **Negated and case-insensitive operator forms**: `!` directly followed (no trivia) by one of
  `in`, `between`, `has`, `contains`, `startswith`, `endswith` or their `_cs` variants is the
  negated operator (`!has`, `!in`). `in~` and `!in~` are `in`/`!in` directly followed by `~`. The
  lexer reads the whole identifier after `!` before deciding, so `!has_error` is `!` followed by
  the name `has_error`. A `!` that does not start one of these forms (`!x`, `!has_error`) is `DS0111`
  with a suggestion to use `not(...)`.
- **Unexpected characters** (`#`, `` ` ``, `?`, `\` outside a string, invisible characters such as
  U+200B) are `DS0001`. A word with non-ASCII letters (`naïve`, also when the accent is a
  combining mark after the letter) is one `DS0001` suggesting `['naïve']`; `` `name` `` is one `DS0001` suggesting `['name']`. Unicode white space (no-break
  space, BOM) counts as white space.
- **Literals**

| Kind | Examples | Notes |
|---|---|---|
| long | `42`, `1_000_000` | 64-bit signed. There are no negative literals: `-7` is unary minus applied to `7` (the binder folds it, so `-9223372036854775808` is accepted) |
| real | `3.14`, `1e-3`, `.5` | 64-bit float. A real needs a digit after the point (`1.` is not a real), and a `.` followed by another `.` never belongs to a number: `1..10` is `1` `..` `10` |
| string | `"text"`, `'text'`, `@"C:\raw"` | Escapes in normal strings: `\\` `\"` `\'` `\n` `\r` `\t` `\0` `\u{1F600}`. Any other `\x` is `DS0005`, with help suggesting `@"..."` or `/` when the string looks like a Windows path (it contains `:\`, starts with `\\` and a name, or has several bad escapes). `@` = verbatim (no escapes) |
| bool | `true`, `false` | |
| null | `null` | ≠ KQL: an untyped `null` literal, coerced by context |
| timespan | `1d`, `2h`, `30m`, `10s`, `250ms`, `1.5h`, `timespan(1.02:03:04)` | Units: `d`, `h`, `m` (minutes), `s`, `ms`, `us`/`µs`, `tick` (100 ns, truncated to µs). `µs` may use the micro sign (U+00B5) or the Greek mu (U+03BC) |
| datetime | `datetime(2024-01-31)`, `datetime(2024-01-31T12:00:00Z)` | ISO 8601. No offset means UTC |
| dynamic | `dynamic([1, 2])`, `dynamic({"a": 1})` | M2. JSON-like literals only (see §5.2) |
| typed null | `long(null)`, `string(null)`, `datetime(null)` | Any type name from §5 |

**Literal forms that look like calls.** `datetime(...)`, `timespan(...)`, `dynamic(...)` and the
typed forms `<type>(null)` are literals, not function calls, so their contents are not scalar
expressions (`datetime(2024-01-31)` is not a subtraction). The type names stay unreserved
(§1.1); the rules apply only when the name is directly followed by `(`:

- `datetime(` and `timespan(`: the lexer reads everything up to the next `)` (or the end of the
  line, which is `DS0003`) as **one literal token** and checks it (`DS0003`). A body of `null`
  makes a typed null. White space around the body is allowed.
  - `datetime` bodies: `YYYY-MM-DD`, optionally followed by `T` or a space, `hh:mm`, optional
    `:ss` and a fraction (truncated to µs), and an optional `Z` or `±hh:mm` offset. Month, day,
    hour, minute and second may have one or two digits.
  - `timespan` bodies: `[-][d.]hh:mm[:ss[.fffffff]]` (hours 0–23, minutes and seconds 0–59), or a
    short-form timespan such as `90m`, which may also take a leading `-` (`timespan(-90m)`).
- `<type>(null)` for the other type names (`bool`, `int`, `long`, `real`, `decimal`, `string`,
  `guid`, `dynamic`): the parser recognizes the type name, `(`, `null`, `)` sequence as a typed-null
  literal.
- `dynamic(...)` (M2): the parser reads a JSON-like literal body — arrays, objects with quoted
  string keys, `null`, `true`, `false`, numbers (with optional leading `-`), and DataScript
  strings, with optional trailing commas (**≠ KQL**, D-059) and last-wins duplicate keys; no
  non-literal expressions and no `datetime(...)`/`timespan(...)` literals (**≠ KQL**). See §5.2.

**Lexical details** (D-028, D-034):

- `_` in a number must sit between two digits (`1_000`, not `1_` or `1__0`).
- A timespan is a number directly followed by a unit; the number cannot have an exponent (`1e3s`
  is `DS0003`). An unknown unit (`1x`, `10min`) is `DS0003` listing the valid units. The value
  is computed exactly from every digit, then truncated to whole microseconds: `0.0000001s` is
  zero, and `0.0000000005d` is `43us` (43.2 µs).
- There are no hexadecimal literals: `0x1F` is `DS0003` with help giving the decimal value.
- Strings, including verbatim ones, end at the end of their line. An unterminated string
  (`DS0002`) covers the opening quote to the end of the line, and the next line lexes normally.
- `\u{...}` takes 1 to 6 hex digits naming a Unicode scalar value; anything else is `DS0005`.
- A quoted name `['x']` / `["x"]` is one token only when there is no trivia between the brackets
  and the string. `[ 'x' ]` and `['a', 'b']` are a bracket, strings and a bracket. An empty
  quoted name (`['']` / `[""]`) is `DS0007` in identifier/name positions (not in `d[""]` indexing
  or `dynamic([""])` arrays, D-075).

### 1.1 Keywords

Keywords are **contextual** (D-013). Only these words are reserved and must be quoted to be used as
names: `let`, `true`, `false`, `null`, `and`, `or`, `not`.

Every other keyword (`by`, `on`, `kind`, `with`, `asc`, `desc`, `nulls`, `first`, `last`, `in`,
`between`, `has`, `contains`, `from`, `to`, `step`, and all operator names such as `where`, `count`,
`order`) is an ordinary identifier except where the grammar expects it. So a column named `count`
or `order` can be used directly: `| where order > 3`, `| summarize sum(count) by kind`.

`from` is a keyword at the head of a pipeline when something that can start an expression follows
it, other than `-` and `not`; everywhere else it is a name (D-036). So `| where from > 3` and
`let y = from - 1` use a column or `let` named `from`. `from(` is the keyword followed by a
parenthesized source, never a call. A table named `from` is read with `from ['from']`, or with
`from from` (the second `from` is a name). The match is case-sensitive: `FROM` is not the keyword.

Operator names are recognized only when the previous non-trivia token is `|`. The lexer is
context-free (D-026): `project-away` lexes as `project`, `-`, `away`. Right after `|`, the parser
joins a hyphenated operator name (`project-away`, `project-rename`, `project-reorder`, `mv-expand`,
`make-series`) into one operator when its three tokens are **adjacent, with no trivia between
them**. So `a - b` and `project-away` never conflict, and `| project-away x` works with any
whitespace or comments between `|` and the operator. `| project - away` is not an operator name;
`DS0104` suggests `project-away`.

## 2. Program structure

A program is a sequence of **statements** separated by `;`. A trailing `;` is optional.

```ds
let threshold = 100;                                      // scalar let
let big = from 'orders.csv' | where amount > threshold;   // tabular let
from big | summarize count() by customer_id               // query statement (produces a result)
```

- `let name = <expr>` binds a scalar or tabular expression. Lets are immutable and lexically
  scoped to the rest of the program. Re-binding a name is an error (`DS1003`) (the REPL lets a new input replace a
  saved `let`, D-048) (≠ KQL, which allows
  shadowing). In an expression, a column of the current row wins over a scalar `let` of the same
  name; a `let` value has no row, so it can only use earlier `let`s (D-038). A table cannot be used
  as a value: a tabular `let` in an expression is `DS1006`, a pipeline inside an expression `DS2010`.
- **Scalar or tabular?** The syntax decides (D-036). A `let` whose value *is* a pipeline (it
  starts with `from` or a generator, or is a pipeline in parentheses) is tabular. Everything else,
  including a `let` bound to a string or to a bare name, is scalar: `let alias = orders;` does not
  make `alias` a table even if `orders` is one; write `let alias = from orders;`. "Is", not "starts
  with": `let x = (from t | count) + 1` is a scalar expression, which the binder rejects.
  A **constant string** in a table position (after `from`, right side of `join`/`union`)
  is a file source, whether it is written as a literal or as the name of a scalar `let` bound to
  one (D-020). So one name can serve as a path and as a string:

  ```ds
  let path = 'data/orders.csv';
  from path | take 5;                              // source
  from read_csv(path, delimiter = ';') | count     // reader argument
  ```
- Each **query statement** (a statement that is not a `let`) produces one result. A program may
  contain several. They are shown in order (≠ KQL's multi-result behaviour is engine-specific).
  Each statement runs as its own query. A tabular `let` used by two statements is evaluated in
  each (no materialization).
- A missing `;` between statements is the most common mistake for KQL users. When a pipeline is
  followed by something that can only start a new statement, the parser reports `DS0106`. The
  keyword `from` after a complete expression always starts a new statement, whatever line it is
  on and however it is indented, because `from` as a name cannot follow a complete expression
  (D-037). A `let`, or a `from` first on its line, gets a machine-applicable fix inserting `;`. A
  `from` on the same line (`take 5 from u`) gets a fix that is not certain, and after `project`,
  `extend`, `summarize` or `distinct` it is SQL's `SELECT a FROM t` (`DS0153`). Any other
  expression first on a line also starts a statement (a query that forgot its `from`); when the
  pipeline ends in an operator that takes a list (`project a⏎  b`), a forgotten `,` is as likely,
  so both fixes are offered and neither is machine-applicable.
- A program with no query statement is valid for `ds check`. `ds run` warns that there is nothing
  to run (`DS0004`).
- `now()` has one value for the whole run of a program (D-015).

### 2.1 Notebooks (`.dsnb`)

A DataScript notebook (`.dsnb`, D-064) is a plain-text Markdown file whose fenced `ds` /
`datascript` code blocks form a sequence of DataScript cells (file grammar in
[WEB_UI.md §2](WEB_UI.md#2-notebook-file-format-dsnb)). Semantically, a notebook follows the same
rules as a single `.ds` program split into cells:

- **Top-to-bottom `let` scope**: every DataScript cell sees all scalar and tabular `let`
  declarations from DataScript cells above it in document order. Re-declaring an existing `let`
  name in a lower cell is `DS1003`, matching `.ds` programs (D-007).
- **Interactive single-cell execution**: when running one cell interactively, every upstream
  `let` statement is prepended ahead of the target cell (upstream queries are not). A broken
  upstream `let` blocks the run with `DS1085` only when the target cell actually uses it (directly
  or through a chain of upstream `let`s), or when an upstream cell cannot be split into statements;
  unused broken upstream `let`s, errors in upstream query statements, and warnings do not block.
  The exact rule is defined once in [WEB_UI.md §3](WEB_UI.md#upstream-let-prepending--ds1085).
- **Relative paths**: file paths in any cell resolve against the `.dsnb` file's parent directory
  (or the workspace root for unsaved Scratchpads in `ds ui`).
- **`ds run` vs interactive "Run all"**: `ds run notebook.dsnb` checks the entire notebook as one
  program upfront—any error in any cell refuses to run—and then runs every query statement
  top-to-bottom under one shared `now()` clock (D-015). Interactive "Run all" in `ds ui` runs
  cells sequentially under one shared `now()` clock and stops at the first failing cell so earlier
  cells' outputs stay visible.

## 3. Tabular expressions

```
tabular_expr := 'from' source ( '|' operator )*
              | generator ( '|' operator )*
              | '(' tabular_expr ')' ( '|' operator )*
```

Every pipeline starts with `from` (D-036): a query statement, the value of a tabular `let`, a
pipeline in parentheses and a pipeline passed as a call argument.

```ds
let big = from 'orders.csv' | where amount > 100;
from big | summarize count() by customer_id;
from read_csv('x.txt', delimiter = ';') | take 5;
(from big | take 5) | union (from 'more.csv' | take 5)
```

Three forms start a pipeline without `from`:

- A **row generator** reads nothing, so it starts a query on its own: `range`, `datatable` and
  `print` (M2).
- A **parenthesized pipeline** already starts with `from`: `(from t | where a > 1) | take 5`.
  `from (from t | where a > 1)` is also valid.
- The **right side of `join` and `union`** is already a table position, so it takes a
  table directly: `join customers on id`, `union 'b.csv'`. A pipeline there is parenthesized:
  `join (from 'c.csv' | where active) on id`.

A pipeline without `from` (`orders | take 5`) is `DS0150`, with a fix that inserts `from` (≠ KQL).
`from` with nothing after it is `DS0151`.

### 3.1 Sources

| Source | Example | Notes |
|---|---|---|
| File path | `from 'data/orders.csv'`, or a scalar `let` bound to one | Format from extension (see below) |
| Glob | `from 'logs/2024-*/*.parquet'` | `*`, `?`, `[abc]`, and `**` (any depth). Matches are sorted by path. The format comes from the pattern's extension, so every match shares it; `'logs/*'` is `DS3002` (use `read_csv('logs/*')`, D-058). Schemas are merged by name |
| Reader function | `from read_csv('x.txt', delimiter = ';', header = false)` | Explicit format and options. Also `read_parquet`, `read_json` |
| Name | `from orders` | A tabular `let`, or a table registered by the host (web UI drag-drop, `--table orders=path` on the CLI) |
| Parenthesized pipeline | `from (from orders \| take 5)` | |
| Inline data | `datatable(a: long, b: string) [1, "x", 2, "y"]` | M2. A generator: no `from` |
| Range | `range x from 1 to 10 step 1` | M2. A generator: no `from` |

DuckDB-style path sources are the main way to read files. A constant string after `from` (a
literal, or the name of a scalar `let` bound to one) is always a source, never a scalar (D-020).
A string that is not constant there (`from concat(dir, '/x.csv') | take 1`) is `DS3006`. As
everywhere in a table position, the parser accepts any expression after `from` and the binder
rejects the ones that are not tables (D-029).

**Formats by extension**: `.csv`, `.tsv`, `.parquet`, `.json` (array or NDJSON, detected per file
after skipping any leading UTF-8 BOM), `.ndjson`/`.jsonl`. CSV, TSV and JSON files may also be
compressed, with the compression taken from a second suffix: `.gz`, `.bz2`, `.xz`, `.zst` (e.g.
`'logs/*.csv.gz'`). Anything else is `DS3002`, with help pointing at the reader functions.

**Path resolution** depends on the host:

| Host | Relative paths resolve against |
|---|---|
| `ds run <file>`, `ds check <file>` | the script's directory |
| `ds run -e`, `ds run -` (stdin), REPL | the current working directory |
| LSP / VS Code | the document's directory (untitled documents: the first workspace folder) |
| `ds ui [dir]` | the UI root directory. Paths outside it are rejected (`DS3007`, D-016) |
| WASM | the names files were registered under (`registerFile('logs/a.csv', …)`); globs match those names |

Absolute paths are allowed except where a host forbids them. `~` is not expanded (`DS3001` help
says so). `/` works as a separator on every platform; `\` must be escaped or written in a verbatim
string. URLs are not sources in M1; in WASM, URL contents are fetched by `registerFile`.

**Glob schema merging**: columns are matched by name, using each file's own schema. For CSV and
TSV that means each file's own header row: columns are never matched by position, so files whose
headers list the same columns in a different order read correctly. A column missing from some
files is null there. For CSV, TSV and Parquet, the same column with different types is widened by
the rules in §4.2 (e.g. `long` and `real` → `real`); if no widening exists, `DS3005` names the two
files and the column. For JSON and NDJSON globs, every file's sample is joined into one schema
(D-061), widening incompatible types to `Utf8` with extension type `arrow.json`, so JSON globs
never report `DS3005`. A glob that matches nothing is `DS3004`; one that is not a valid pattern
(an unclosed `[`) is `DS3009`.

Reader options (M1 set, plus `read_json(..., infer_rows)`):

| Function | Options |
|---|---|
| `read_csv` | `delimiter`, `header` (bool), `quote`, `escape`, `null_value`, `schema` (M2), `infer_rows` (default 1000), `compression` |
| `read_parquet` | none in M1 |
| `read_json` | `format = "ndjson" \| "array"`, `infer_rows` (default 1000), `compression` |

A CSV or TSV read with `header = false` names its columns `column_1`, `column_2`, …, in file
order, the same spelling as generated column names (§3.3).

`delimiter`, `quote` and `escape` are one ASCII character; `infer_rows` is at least 1 (in
JSON/NDJSON, up to `infer_rows` records are sampled per file, and keys first seen past `infer_rows`
are dropped silently); `compression` is
`"gzip"`, `"bzip2"`, `"xz"` or `"zstd"`. Empty CSV fields are null; `null_value` names one more
text that reads as null. Reader options must be constant expressions (literals or
scalar `let`s bound to literals), because schemas are fetched before the program can be fully
bound (ARCHITECTURE.md § Source resolution). A non-constant option or path is `DS3006`, an
unknown option `DS3003`, a value of the wrong kind `DS2041`, an option given twice `DS2043`, and
a reader call without exactly one path `DS2042`.

A value in a table position that is not a string (`let n = 5; from n`) is `DS2040`. A name that
is neither a `let` nor a host table is `DS1002`.

### 3.2 Operators

Implemented operators are marked ●, planned M2 operators ○.

| Operator | Syntax | Notes |
|---|---|---|
| ● `where` | `where <predicate>` | Predicate must be bool. `=` in a predicate gives a targeted error suggesting `==`. A predicate that is always true or always false after folding literals is warning `DS2102` (D-051) |
| ● `project` | `project a, b, c = a + b` | Select, rename, and compute. Output in the order written. Unnamed expressions get `column_1`, … (**≠ KQL**, D-072: KQL uses PascalCase here) |
| ● `project-away` | `project-away a, b` | Wildcards `col*` allowed |
| ● `project-rename` | `project-rename new = old` | Keeps column position. Items apply in order; a new name another column has is `DS1005` |
| ● `extend` | `extend c = a * 2` | Adds columns at the end, or replaces a column in place. Unnamed expressions get `column_1`, … (**≠ KQL**, D-072: KQL uses PascalCase here). An item sees the columns made by the items before it (D-040) |
| ● `summarize` | `summarize [name =] agg(...) , ... [by key [, ...]]` | Keys may be expressions: `by bin(ts, 1h)`. Output: keys first, then aggregates. With no aggregates it returns the distinct keys. With neither, `DS2030`. Rejects `dynamic` keys (§5.2) |
| ● `sort` / `order` | `sort by a desc, b asc nulls last` | ≠ KQL: default direction is **asc** (D-005). Omitting the direction is warning `DS2103`, with a fix that inserts `asc`. Rejects `dynamic` keys (§5.2). See §3.4 |
| ● `top` | `top 10 by revenue desc` | Default desc, as in KQL (top-N is about largest). The count is as for `take`. Rejects `dynamic` keys (§5.2) |
| ● `take` / `limit` | `take 100` | No ordering guarantee unless it follows `sort`. The count is a whole number of 0 or more, written as a literal or a scalar `let` bound to one; anything else is `DS2050` (D-049) |
| ● `count` | `count` | One row, one `long` column, `count` (**≠ KQL**, D-072: KQL uses PascalCase here) |
| ● `distinct` | `distinct a, b` or `distinct *` | Column names only (`DS1032`). Rejects `dynamic` columns, including in `distinct *` (§5.2) |
| ● `join` | `join kind = inner (right) on key` or `on $left.a == $right.b` | Kinds: `inner` (default), `leftouter`, `rightouter`, `fullouter`, `leftsemi`, `leftanti`, `rightsemi`, `rightanti`. ≠ KQL: no `innerunique` (`DS0124`), and the default is `inner`. Unknown kinds are `DS0123`. A null key matches nothing, not even another null (SQL equality, §4): inner and semi joins drop rows with a null key, outer joins keep them unmatched, and anti joins keep them. Rejects `dynamic` keys (§5.2). Decision D-004 |
| ● `union` | `union t2, t3` | By column name, columns in order of first appearance. Missing columns become null. Type conflicts widen per §4.2 or give `DS2003` |
| ● `render` | `render timechart [with (title = "...")]` | Must be last (`DS0120`), and only in a query statement (`DS5008`). Passes its input columns through. See §6 |
| ● `getschema` | `getschema` | Returns the table `column_name: string, column_ordinal: long, data_type: string` (**≠ KQL**, D-072: KQL uses PascalCase here). Ordinals start at 0; a column with no DataScript type shows its Arrow type (D-042). Reads metadata only, never data |
| ● `describe` | `describe` | ≠ KQL (D-062). Summarizes every input column in input-column order: `column_name: string, column_type: string` (as `getschema`'s `data_type`), `count: long, null_percentage: real, approx_unique: long, min: string, max: string, avg: real, std: real, q25: string, q50: string, q75: string`. `q25`–`q75` are continuous interpolated quartiles (exact up to 2,048 non-null values, t-digest above); numeric quartiles (including for integer columns) are interpolated reals formatted with `to_string`. Reads every row; use `getschema` for column names and types without reading data. Takes no arguments (`DS0290`). Columns with no DataScript type (`DS2008`) and `dynamic` columns (§5.2) report only `count` and `null_percentage` |
| ○ `mv-expand` | `mv-expand tags` | Needs `dynamic` |
| ○ `parse` | `parse msg with "user=" user " id=" id:long` | |
| ○ `make-series` | `make-series sum(x) on ts step 1h` | Open: gap filling may use `densify` instead (Q-011) |
| ○ `sample` | `sample 100` | |
| ○ `project-reorder` | `project-reorder c, a*` | |
| ○ `print` | `print x = 1, y = now()` | A source producing one row |

A right-hand table in `join`/`union` is a name, a path string, or a parenthesized tabular
expression, written without `from` (D-036): `join 'customers.csv' on customer_id` works, and so
does `join (from 'customers.csv' | where active) on customer_id`.

Every comma-separated operator list (`project`, `extend`, `project-away`, `project-rename`,
`distinct <cols>`, `sort by` / `order by`, `join ... on`, `union`, and both the aggregate list
before `by` and the key list after `by` in `summarize`) accepts an optional trailing `,`
(**≠ KQL**, D-059; KQL rejects trailing commas, so queries using them cannot be pasted verbatim
into Kusto). In `summarize`, a trailing `,` before `by` ends the aggregate list except when
`by = ...` names an output column `by`. Non-list operators (`where`, `top`, `take`, `distinct *`)
do not accept a trailing `,`.

### 3.3 Column naming

- Output column names must be unique.
- `join ... on key` (a bare column name) is an equi-join on a column both sides share, and
  produces **one** `key` column, like SQL `USING` (D-019, ≠ KQL, which keeps both as `key` and
  `key1`). The key keeps the left column's position. For `rightouter` it takes the right side's
  value, and for `fullouter` it is `coalesce(left.key, right.key)`. The key columns must have
  compatible types (widened per §4.2), otherwise `DS2003`.
- `join ... on $left.a == $right.b` (or `$right.b == $left.a`) keeps both `a` and `b`. Any other
  condition is `DS1030`; `$left` and `$right` outside a `join` condition are `DS1031`.
- `join` output is the left columns, then the right columns (minus any `on key` columns). Other
  collisions are renamed `name1`, `name2` (as in KQL), and the binder emits an info diagnostic
  (`DS1007`) that says how to rename them explicitly. Semi and anti joins return one side only.
- Unnamed aggregates: `sum(amount)` → `sum_amount`; an aggregate over anything other than a single
  column → `sum_`; `count()` → `count_`. A second collision appends `1`, `2`, …. An item that is
  not a bare aggregate call (`sum(a) * 2`) gets `column_1`, … (D-040, D-072).
- Unnamed `by` keys: a key that references exactly one column, like `bin(ts, 1h)`, takes that
  column's name (`ts`). Other expressions get `column_1`, ….
- Duplicate explicit names (`name = ...` or a bare column) are `DS1005`. Generated and derived
  names skip every name already taken in the operator, so explicit names keep theirs (D-040).
- **Generated column names are snake_case, always** (**≠ KQL**, D-072; KQL uses PascalCase).
  This covers unnamed expressions (`column_1`, `column_2`, …), the `count` operator (`count`),
  `getschema`, `describe` and unnamed aggregates. The numbered names are spelled like the columns of
  a headerless CSV (§3.1); like any name already taken, those are skipped: `extend column_1 + 1`
  after a three-column headerless CSV gives `column_4`. New operators follow this convention.
- `let` names and column names in examples, docs and suggested fixes are snake_case too. User
  columns are never renamed: `by`-key names and `join` collision names keep following the user's
  names.

### 3.4 Row order

- Only `sort`, `top` and `describe` define row order (`describe` emits one row per input column in
  input-column order). `where`, `project*`, `extend`, `take` and `render` preserve it.
  `summarize`, `distinct`, `join`, `union` and `count` do not.
- `sort` is **not guaranteed stable**: rows with equal keys come out in any order. Add tie-breaking
  keys when order matters (the test fixtures contain ties on purpose).
- Null placement default (as in KQL): `asc` puts nulls first, `desc` puts nulls last. `nulls first`
  / `nulls last` override it.

## 4. Scalar expressions

Precedence, from lowest to highest:

| Level | Operators |
|---|---|
| 1 | `or` |
| 2 | `and` |
| 3 | `not` (prefix, also `not(x)`) |
| 4 | `==` `!=` `<` `<=` `>` `>=` `=~` `!~` `in` `!in` `in~` `!in~` `between` `!between` and string operators |
| 5 | `+` `-` |
| 6 | `*` `/` `%` |
| 7 | unary `-` |
| 8 | call `f(x)`, member `a.b`, index `a[0]`, `a['key']` (M2 for `dynamic`, §5.2) |

Comparison operators do not chain: `a < b < c` is a syntax error (`DS0101`, one per chain)
suggesting `a < b and b < c`.

`not` followed by `(` reads like a call and binds like one (as in KQL): `not(x) == y` is
`(not x) == y`. Without parentheses, `not` is the level-3 prefix: `not x == y` is `not (x == y)`
(D-029). So a bare `not` cannot be the operand of a level 4–7 operator: `1 + not x` and
`a == not b` are errors (`DS0114`, as in Python) suggesting `not(...)` (D-033).

There are no methods: `a.f(x)` is an error (`DS0113`) suggesting `f(a, x)`, or the operator
form `a contains x` for the string operators (D-033). Expressions may nest at most 256 levels deep (`DS0100`); each operator in a chain such as
`a + b + c` or `a.b.c` counts as one level (D-032).

- `x in (1, 2, 3)`: the list is scalar literals or expressions of one type (after widening).
  `in~` compares strings case-insensitively. `in` and `!in` also accept a `dynamic` value against a
  JSON-native scalar list (or a JSON-native scalar against a `dynamic` list; mixed `dynamic` and
  scalar list items are `DS2003`, and SQL three-valued null semantics apply, §5.2). Tabular
  `in (from T | project a)` is M2.
- Function and reader call argument lists and `in (...)` value lists accept an optional trailing `,`
  (**≠ KQL**, D-059). Non-list forms—parenthesized expressions `(a)`, index expressions `a[0]`,
  `between (lo .. hi)`, and typed nulls `<type>(null)`—do not.
- `x between (lo .. hi)`: inclusive on both ends.

String operators (case-insensitive unless the name ends in `_cs`): `contains`, `!contains`, `has`,
`!has`, `startswith`, `endswith`, `matches regex`, and their `_cs` variants. `has` matches whole
terms, where a term is a maximal run of letters and digits: where the searched text starts (ends)
with a letter or digit, the character before (after) the match must not be one, so
`"Error-42 found" has "error"` is true and `"Errors" has "error"` is false. Case-insensitive
operators compare Unicode lowercase forms. `matches regex` is case-sensitive. Regexes use Rust
`regex` syntax (RE2-like: no backreferences or lookaround, D-014); a pattern that does not compile
is `DS4004`, reported by `ds check` when the pattern is a constant and when the query runs when it
is computed (D-049).

- `=` is **never** comparison. Using it where a predicate is expected gives `DS0110` with a
  machine-applicable fix to `==`.
- `and`/`or` are words. `&&`/`||` give `DS0111` with a suggestion. `<>` gives `DS0107` suggesting `!=`.
- Null semantics follow SQL three-valued logic: comparisons with null are null, and `where` keeps
  only `true` rows. Arithmetic with null is null.

### 4.1 Operator typing

`num` is `int`, `long` or `real`. Operands are first widened per §4.2. Integer arithmetic always
produces `long`, even when both operands are `int` (D-021), so `qty * price_cents` on two `int`
columns cannot overflow at 2³¹.

| Expression | Operand types | Result |
|---|---|---|
| `a + b`, `a - b`, `a * b` | `int`/`long`, `int`/`long` | `long` |
| `a + b`, `a - b`, `a * b` | at least one `real` | `real` |
| `a / b` | `int`/`long`, `int`/`long` | `long`, truncating toward zero (D-014) |
| `a / b` | at least one `real` | `real` |
| `a % b` | `int`/`long`, `int`/`long` | `long` |
| `a + b`, `a - b` | `timespan`, `timespan` | `timespan` |
| `a + b`, `b + a` | `datetime`, `timespan` | `datetime` |
| `a - b` | `datetime`, `timespan` | `datetime` |
| `a - b` | `datetime`, `datetime` | `timespan` |
| `a * n`, `n * a`, `a / n` | `timespan`, `num` | `timespan` |
| `a / b` | `timespan`, `timespan` | `real` |
| `-a` | `int` or `long` | `long` |
| `-a` | `real` or `timespan` | same type |
| `==` `!=` | any two types of the same kind (after widening); also `dynamic` with `bool`, `num` or `string` (§5.2) | `bool` |
| `<` `<=` `>` `>=` | `num`, `string` (by Unicode code point), `datetime`, `timespan`, `bool` | `bool` |
| `=~` `!~` | `string`, `string` | `bool` (case-insensitive equality) |
| string operators | `string`, `string` | `bool` |
| `and` `or` `not` | `bool` | `bool` |

Anything else is `DS2003`, naming both types. Integer overflow and integer division or modulo by
zero are runtime errors (`DS4003`, D-014). This is part of the contract: a backend that cannot
match it lists a deviation in its `Capabilities` (ARCHITECTURE.md); the DataFusion engine lists
none. Temporal arithmetic is checked the same way: a `datetime` or `timespan` outside the 64-bit
microsecond range is `DS4003`. A `timespan` scaled by a `real` is rounded to whole microseconds,
and divided by a number (`long` or `real`) it truncates toward zero, so `5us / 2.0` is `2us`; a
`timespan` divided by zero (`0` or `0.0`) is `DS4003`. Whether KQL behaves the same way is not yet
verified (Q-008); if it does not, these rules get a ≠ KQL mark. Real division by
zero follows IEEE 754 (`inf`, `nan`).

### 4.2 Implicit conversions

- Numeric widening only: `int` → `long` → `real`. `decimal` (M2) does not mix with any other
  type in M1, not even `real`: `decimal + real` and `decimal == real` are `DS2003` (D-039). M2-10
  decides its conversions. `dynamic` (M2) does not widen with any scalar type (`union`, `iff`,
  `case`, and `coalesce` require an explicit conversion, §5.2).
- `null` takes the type its context needs (`iff(p, null, 1)` is `long`). Next to a number class
  it is `long`: in `wait * null` it scales the `timespan` by a `long`. Where there is no
  context (`extend x = null`), `DS2009` asks for a typed null: `long(null)`, `string(null)`, ….
- No other implicit conversions. `"1" + 1` is a type error suggesting `to_real()` (`to_long()` for
  `%`, which takes integers) or `to_string()`.

## 5. Types

| DataScript type | Canonical Arrow type | Notes |
|---|---|---|
| `bool` | Boolean | |
| `int` | Int32 | Only from `to_int()` and `int(null)`. Source columns and arithmetic use `long` (D-021) |
| `long` | Int64 | default integer |
| `real` | Float64 | |
| `decimal` | Decimal128(38, 18) | M2 |
| `string` | Utf8 | |
| `datetime` | Timestamp(µs, UTC) | |
| `timespan` | Duration(µs) | |
| `guid` | FixedSizeBinary(16) with extension type `arrow.uuid` | M2 |
| `dynamic` | Utf8 holding JSON, with extension type `arrow.json` (M2, D-074) | Semi-structured JSON value; see §5.2 |

Engines return results using the canonical Arrow types. Where the storage type alone does not say
which DataScript type a column has (`dynamic` and `string` are both Utf8), the result field
carries Arrow's canonical extension type metadata (`ARROW:extension:name`), so every frontend
(table, grid, JSON output, the WASM API) can tell them apart (D-024). A Utf8 column read from a
file without that metadata is a `string`.

### 5.1 Reading Arrow types

Source columns are widened to a DataScript type at the scan (D-012):

| Arrow type in the file | DataScript type | Notes |
|---|---|---|
| Boolean | `bool` | |
| Int8, Int16, Int32, Int64, UInt8, UInt16, UInt32 | `long` | All integers widen to `long` (D-021) |
| UInt64 | `long` | Values above `i64::MAX` are a runtime error (`DS4003`) naming the column |
| Float16, Float32, Float64 | `real` | |
| Decimal32, Decimal64, Decimal128, Decimal256 | `real` in M1, `decimal` from M2 | Values beyond `real` precision are rounded in M1 (D-044) |
| Utf8, LargeUtf8, Utf8View, Dictionary(_, Utf8 \| LargeUtf8 \| Utf8View) | `string` | |
| Timestamp(any unit, any or no timezone) | `datetime` | Converted to UTC. No timezone means UTC. Nanoseconds are truncated to µs |
| Date32, Date64 | `datetime` | Midnight UTC |
| Duration(any unit) | `timespan` | Nanoseconds truncated to µs |
| Null (a column with no values, such as a CSV column that is empty in every row) | `string` (CSV/Parquet); none in M1, `dynamic` from M2 for JSON/NDJSON | Stored as `Utf8` + `arrow.json` for JSON/NDJSON; in a glob it takes the type the other files have (D-044, D-061) |
| FixedSizeBinary(16) with extension type `arrow.uuid` | none in M1; `guid` from M2 (M2-10) | Without the extension type: none |
| Utf8 with extension type `arrow.json` | none in M1; `dynamic` from M2 (M2-03) | Used by the JSON/NDJSON reader for nested objects/arrays, mixed-type columns, out-of-`i64` integers, `f64`-overflowing numbers, and all-`null` columns (D-061) |
| Struct, List, LargeList, Map | none in M1; `dynamic` from M2 (M2-03) | Converted to `arrow.json` at the scan (D-074): nested leaves follow §5.1 (`UInt64` emits exact JSON integer digits without `DS4003`; `Decimal*` widens to `real`; `Timestamp`/`Date`/`Duration` format via `to_string`; non-finite leaf floats `NaN`/`inf`/`-inf` become JSON `null`; nested `arrow.json` embeds as JSON). Primitive `Map` keys (§5.1 non-nested scalar types other than `Null` and `arrow.json`, with non-finite float keys formatted via `to_string` as `"NaN"`/`"inf"`/`"-inf"`) stringify via `to_string`, duplicate keys resolve last-wins, and null keys are skipped. `FixedSizeList`, `ListView`, `LargeListView`, and nested columns containing `Binary`/unmappable Arrow types or non-primitive `Map` keys stay unsupported (`DS2008`) |
| Anything else (Binary, Time32/64, Interval, …) | none | |

Columns with no DataScript type are readable but can only be projected (`project`, `project-away`,
`take`, …). Using one in an expression is `DS2008`, which names the Arrow type (rule 6 in
DIAGNOSTICS.md allows it because it comes from the user's file).

### 5.2 The `dynamic` type

`dynamic` holds semi-structured JSON values (objects, arrays, strings, numbers, booleans, and
nested nulls), stored as Arrow `Utf8` carrying compact JSON text with extension type `arrow.json`
(D-074, D-075).

- **Top-level `null` normalization.** Top-level JSON `null` always normalizes to DataScript/Arrow
  `null` (matching KQL and D-061's top-level JSON decoding): there is no distinct non-null "JSON
  null" at the top level of a `dynamic` value (`is_null(dynamic(null))` and
  `is_null(dynamic({"a": null}).a)` are both `true`). Inside objects and arrays, JSON `null` is
  preserved (`dynamic({"a": null})` is non-null and `!= dynamic({})`, and
  `dynamic([null]) == dynamic([null])` is `true`).
- **Literals (`dynamic(...)`).** The body accepts **literals only** — no columns, `let`s, function
  calls, or binary expressions (unary `-` on numeric literals is allowed). Accepted forms are
  `null` (producing typed `dynamic(null)`), `true`, `false`, DataScript numbers, DataScript
  strings (`"..."`, `'...'`, `@"..."`, `@'...'`), arrays `[...]`, and objects `{...}` with quoted
  string keys (`["a"]` and `[""]`, which lex as quoted identifiers, read as one-element arrays,
  D-028, D-075).
  - Numeric literals inside `dynamic(...)` follow DataScript's lexer and binder bounds (`DS0003`
    for integers outside `i64` or `f64`-overflowing reals; `-9223372036854775808` is folded;
    larger integers and `1e400` arise from JSON sources per D-061). DataScript-only numeric
    spellings (`1_000`, `.5`) normalize to RFC 8259 JSON (`1000`, `0.5`).
  - The 256-level nesting limit (`DS0100`, D-032) applies inside `dynamic(...)`.
  - Optional trailing commas are accepted in arrays and objects (**≠ KQL**, D-059).
  - Duplicate keys in an object literal follow **last wins** with no diagnostic (uniform with
    D-061 and KQL), keeping written key order.
  - Unquoted object keys (`dynamic({a: 1})`) and non-literal elements are syntax errors.
  - `datetime(...)` and `timespan(...)` literals are **not** accepted inside `dynamic(...)`
    (**≠ KQL**); use an ISO 8601 or timespan string literal instead.
- **Member and index access (`d.a`, `d['key']`, `d[i]`).** Always produces `dynamic`.
  - `d.a` and `d[str]` look up an object key (case-sensitive, including empty key `d[""]` /
    `d['']`, D-075); `d[int_or_long]` indexes an array element, with negative indexes counting
    from the end (`-1` is the last element; `-9223372036854775808` is out of range and returns
    `null`, never `DS4003`).
  - A missing key, an out-of-range index, `.a`/`[str]` on a non-object, `[i]` on a non-array, a
    `null` base or index, or an accessed JSON `null` all evaluate to DataScript `null` (no runtime
    error).
  - Index expressions must be integer (`int`/`long`) or `string`; any other index type (including
    `real`, `bool`, or `dynamic`) is a compile-time error (`DS223x`) suggesting `to_long()` or
    `to_string()`. An untyped `d[null]` is `DS2009`. Accessing a non-`dynamic` base is `DS2012`.
- **Canonical equality (`==`, `!=` on two `dynamic` values; ≠ KQL).** KQL rejects `==`/`!=`
  between two `dynamic` values; DataScript compares parsed values rather than raw text (D-061):
  - Strings compare by decoded Unicode scalar values (`"\u00e9" == "é"`).
  - Object key order does not matter (`{"a": 1, "b": 2} == {"b": 2, "a": 1}`), and nested
    duplicate keys resolve **last wins** (`{"a": 1, "a": 2} == {"a": 2}`).
  - Array element order matters; elements compare recursively.
  - Numbers compare by **exact canonical decimal value** (`1 == 1.0 == 1e0`, `100 == 1e2`,
    `-0.0 == 0`) without rounding through `f64`, so 64-bit/big integers and `f64`-overflowing
    numbers preserved by D-061 stay distinct (`9007199254740992 != 9007199254740993`,
    `1e400 != 1e401`).
  - Top-level `null` obeys three-valued logic (`dynamic(null) == dynamic(null)` is `null`).
- **Comparing `dynamic` with scalars.**
  - `==`, `!=`, `in`, and `!in` accept a `dynamic` operand alongside a JSON-native scalar
    (`bool`, `int`, `long`, `real`, `string`), comparing without cross-kind coercion by lifting
    the scalar to its JSON value (`dynamic("/docs") == "/docs"` is `true`, `dynamic("42") == 42`
    is `false`, `dynamic(42) != "42"` is `true`). For `dynamic == real` / `!=`, non-finite reals
    (`NaN`, `inf`, `-inf`) never equal any JSON value (even `1e400`: `==` is `false`, `!=` is
    `true`), `-0.0` equals `0`, and finite reals compare via their shortest decimal form. In
    `in`/`!in`, the RHS list widens to one type via `Type::common` (so `d in ("/a", "/b")`,
    `d in (1, 2)`, `d in (dynamic(1), dynamic("a"))`, and `"a" in (d1, d2)` are valid, while
    mixed `d in (1, dynamic(2))` and `"a" in (d1, "b")` are `DS2003`), and SQL three-valued null
    semantics apply (`dynamic(2) in (1, null)` and `dynamic(2) !in (1, null)` are `null`).
  - `datetime` and `timespan` are not JSON-native: comparing them with `dynamic` is `DS2003`
    suggesting `to_datetime(...)` or `to_timespan(...)`.
  - Ordering (`<`, `<=`, `>`, `>=`, `between`, `!between`) rejects `dynamic` with `DS2003` and
    conversion help (`to_long(...)`, `to_real(...)`, `to_string(...)`).
  - String operators (`=~`, `!~`, `in~`, `!in~`, `contains`, `has`, `startswith`, `endswith`,
    `matches regex`, and their `_cs` and negated `!` forms such as `!has`, `!contains`) also
    reject `dynamic` with `DS2003` suggesting `to_string(...)` (**≠ KQL**, which supports `has` on
    `dynamic`).
- **Where `dynamic` is allowed.**
  - **Rejected** (following KQL, with conversion help): `sort by`, `top`, `summarize by`,
    `distinct` (including `distinct *` when the input has a `dynamic` column), `join on` (all
    `DS223x`), `min`, `max`, `count_distinct` (`DS2006`), and `render` chart axes and `series` (`DS5002`).
  - **No implicit widening:** `dynamic` does not widen with any scalar type (§4.2). `iff`, `case`,
    and `coalesce` (`DS2006`, matching KQL) and `union` (`DS2003`, following DataScript's `union`
    rule §3.2) accept `dynamic` with `dynamic` (and `null`) and reject mixing `dynamic` with a
    scalar, suggesting an explicit conversion.
  - **Allowed:** `project`, `extend`, `project-away`, `project-rename`, `where`, `take`/`limit`,
    `count`, `take_any`, `getschema` (`data_type` is `"dynamic"`), `describe` (`column_type` is
    `"dynamic"`, `count` and `null_percentage` populated, other stats `null`), `render table`, and
    `render card`.
- **Conversions and `is_empty`.** Null input always returns `null`. For non-null `dynamic` values,
  JSON scalars unwrap and follow §7's existing scalar conversion rules:
  - `to_string`: JSON string → unwrapped text without quotes; JSON bool → `"true"`/`"false"`; JSON
    number → string form per §7 (`2.0` → `"2"`, `-0.0` → `"0"`, raw JSON spelling preserved for
    out-of-range JSON numbers such as `18446744073709551615` and `1e400`); JSON array/object →
    stored compact JSON text (`[1,2]`, `{"a":1}`) without re-sorting keys. `concat` formats
    `dynamic` arguments the same way (skipping nulls).
  - `to_long` / `to_int`: truncate exact JSON decimals toward zero (so `9223372036854775807.0` →
    `9223372036854775807`, `9007199254740993.5` → `9007199254740993`), parse integer-syntax JSON
    strings, map JSON bools to `1`/`0`. Out-of-range numbers (`u64` > `i64::MAX`, `1e400`, or
    outside `i32` for `to_int`), arrays, and objects → `null`.
  - `to_real`: JSON numbers that fit in finite `f64` (rounding `u64` > `i64::MAX` to finite `f64`;
    `f64`-overflowing numbers like `1e400` → `null`), JSON strings parsed per §7's `to_real`, JSON
    bools (`1.0`/`0.0`). Arrays and objects → `null`.
  - `to_bool`: JSON bool; JSON number by exact decimal zero vs. non-zero (`0`, `0.0`, `-0.0` →
    `false`; any non-zero JSON number including `1e400`, `1e-400`, and `18446744073709551615` →
    `true`); `"true"`/`"false"` JSON string (case-insensitive). Arrays and objects → `null`.
  - `to_datetime` / `to_timespan`: JSON string parsed with §1 literal syntax; all other kinds →
    `null`.
  - `is_empty` / `is_not_empty`: `true` for `null` and JSON empty string `""`; `false` for `[]` and
    `{}` (matching KQL).
- **Output.** CLI tables print `dynamic` values as their stored compact JSON text; JSON/NDJSON
  outputs emit them directly as raw JSON values (preserving exact numbers such as `1e400` and key
  order) rather than quoted strings.

## 6. Render

```ds
... | render <kind> [with ( <prop> = <value>, ... )]
```

`render` asks the frontend to draw the result as a chart. It does not change the data: its output
columns are its input columns. It must be the last operator of a **query statement**: after
another operator it is `DS0120` (parser), and inside a tabular `let`, a parenthesized pipeline, or
the right side of `join`/`union` it is `DS5008`, because only a query statement's result is shown
(KQL does not say).

Kinds: `table`, `timechart`, `linechart`, `areachart`, `barchart` (horizontal), `columnchart`
(vertical), `piechart`, `scatterchart`, `card` (single record). Kind names are case-sensitive, like
all keywords. An unknown kind is `DS5003` (did-you-mean). The KQL kinds `anomalychart`,
`stackedareachart`, `ladderchart`, `pivotchart`, `timepivot` and `treemap` are not supported yet:
they are `DS5003` too, with a message that says so instead of a did-you-mean.

The compiler resolves every chart **at compile time** into an explicit `RenderSpec` (the columns
it plots, with defaults filled in), so frontends never guess. ≠ KQL, which leaves unspecified
properties to the client ("user agents are free to guess"). Its JSON form is in ARCHITECTURE.md,
"Render layer". Decision D-047.

### 6.1 Properties

| Property | Value | Applies to |
|---|---|---|
| `title` | constant string | all kinds |
| `xcolumn` | one column name | every kind except `table` and `card` |
| `ycolumns` | one or more column names | every kind except `table` and `card` |
| `series` | one or more column names | every kind except `table`, `card` and `piechart` |
| `xtitle`, `ytitle` | constant string | every kind except `table` and `card` |
| `legend` | `visible` (default) or `hidden` | every kind except `table` and `card` |
| `ymin`, `ymax` | constant number | `timechart`, `linechart`, `areachart`, `barchart`, `columnchart`, `scatterchart`; with both, `ymin < ymax` |
| `kind` | `default`, `unstacked` (same as `default`), `stacked` or `stacked100` | `areachart`, `barchart`, `columnchart` |

- A **constant string** or **constant number** is a literal (a number may have a leading `-`) or a
  scalar `let` bound to one, as for paths (D-020).
- A **column name** is a bare name or `['quoted name']` naming an output column of the pipeline
  before `render`. It is not an expression. An unknown column is `DS1001` (did-you-mean over the
  output columns), the same code as anywhere else.
- `legend` and `kind` values are bare words; anything else is `DS5005` (did-you-mean).
- An unknown property, or one given twice, is `DS5004` (did-you-mean). The KQL properties
  `accumulate`, `xaxis`, `yaxis`, `ysplit` and `anomalycolumns` are not supported yet: they are
  `DS5004` with a message that says so. A known property on a kind it does not apply to is
  `DS5006`, which says what the kind accepts; for `kind = map` on a `piechart` or `scatterchart`
  (KQL map charts) it says map charts are not supported yet. A value of the wrong form
  (`title = 1`, `xcolumn = a, b`, two `ycolumns` on a `piechart`, `ymin` not below `ymax`) is
  `DS5005`.
- One column may fill only one role (x, y or series); a column named in two is `DS5007` (KQL
  does not say).
- A trailing `,` before `)` is allowed at the end of a `with (...)` property list, including after a
  multi-value property such as `ycolumns = a, b,` (**≠ KQL**, D-059).
- ≠ KQL: KQL does not say what happens with an unknown property or one that does not apply to
  the kind (clients ignore them). DataScript reports them, so a typo never draws a different chart
  than intended. KQL also lists `series` for `piechart`, which has no meaning there; it is `DS5006`.

### 6.2 Column roles and defaults

Each chart fills up to three **roles**. A role given explicitly is checked against the types below;
a role left out is filled by the default, which never picks a column already used by another role.
Defaults look at columns in output order.

Type classes: **numeric** is `int`, `long`, `real`, `decimal`. `timespan` is not numeric for
charts in M1. Columns with no DataScript type (§5.1) fill no role. `dynamic` columns are accepted
by `table` and `card`, and rejected for chart axes (`xcolumn`, `ycolumns`) and `series` (suggesting
`to_string(...)`, §5.2).

| Kind | x: accepts / default | y: accepts / default | series: default |
|---|---|---|---|
| `table` | none | none | none |
| `timechart` | `datetime` / first `datetime` | numeric / all numeric | all remaining `string` columns |
| `linechart`, `areachart` | `datetime` or numeric / first `datetime`, else first numeric | numeric / all remaining numeric | all remaining `string` columns |
| `barchart`, `columnchart` | any non-dynamic typed column / first `string`, else first non-numeric non-dynamic typed column, else first numeric (only when another numeric column remains for y, or `ycolumns` is explicit) | numeric / all remaining numeric | none |
| `piechart` | any non-dynamic typed column / first `string`, else first non-numeric non-dynamic typed column, else first numeric (only when another numeric column remains for y, or `ycolumns` is explicit) | numeric, exactly one / first remaining numeric | (no series) |
| `scatterchart` | `datetime` or numeric / first numeric | numeric / all remaining numeric | none |
| `card` | none | all typed columns (not settable) | (no series) |

- x is the **category axis** for `barchart` too, although the bars are horizontal (KQL's docs call
  it the y-axis there). The frontend turns the chart; the spec does not.
- `card` shows the first row's values, labelled with their column names.
- An explicit `series` accepts `string`, `bool`, `int` and `long` columns.
- Columns that fill no role are left out of the chart (they stay in the table).
- Queries typically aggregate before `render`. When duplicate `(x, series)` rows remain,
  categorical and stacked charts (`barchart`, `columnchart`, `piechart`, and `stacked`/`stacked100`
  `areachart`) sum duplicate non-null values into one bucket; unstacked `timechart`, `linechart`,
  `areachart`, and `scatterchart` plot each row as its own point.
- When a required role cannot be filled, or an explicit column has the wrong type, the error is
  `DS5002`. It names the role, what the kind needs, and the result's columns with their types:
  "`timechart` needs a `datetime` column for the x-axis, but the result has none".

Differences from KQL's defaults:

- ≠ KQL: defaults are chosen **by type**, not by position. KQL's per-chart docs say x is the first
  column (for `timechart`, "should be a datetime"); its `render` page says the first datetime
  column. `customer_id, month, revenue` draws a timechart over `month` here.
- ≠ KQL: `linechart` and `areachart` accept a `datetime` x; KQL's docs ask for a numeric first
  column.
- ≠ KQL: `timechart`, `linechart` and `areachart` make series from **all** remaining `string`
  columns (frontends combine their values into one series key). KQL groups by one string column
  and ignores the others, which silently drops data.
- ≠ KQL: `timespan` columns are not plotted as numbers (frontends would need a unit).

For the README example, `summarize revenue = sum(amount) by customer_id, month = ...` gives
`customer_id: string, month: datetime, revenue: real`, so `render timechart` resolves to x =
`month`, y = `[revenue]`, series = `[customer_id]`.

### 6.3 Runtimes without charts

A runtime that cannot draw charts (the CLI, the REPL) shows the data as a table and prints the
info diagnostic `DS5001` **once per program run**, pointing at the first `render` whose kind is not
`table`; a note says how many other charts were not drawn when there are several. `render table`
never gives `DS5001`. The CLI prints it on stderr whatever the `--format`.

## 7. Functions (M1 core set)

The authoritative list is the function catalog in `datascript-compiler` (it generates the reference docs).
Where this section is silent, behaviour follows what an analyst coming from SQL or DuckDB would
expect, and differences from KQL are marked ≠ KQL (D-083, amending D-014). Existing entries still
describe KQL's behaviour until the tasks that change them land (D-084…D-092). All datetime
functions work in UTC.

A bad value for an argument the language restricts (a regular expression, a datetime part, a week
start, a format, a percentage) is `DS4004`. When the argument is a constant (a literal, or a scalar
`let` bound to one) `ds check` reports it; a computed one is reported when the query runs (D-049).

Function names are snake_case (**≠ KQL**, D-077); old KQL spellings are `DS1004` errors with a
machine-applicable fix to the DataScript name.

- **Aggregates** (`sum` and `sum_if` of integers return `long`, of reals `real`, of timespans
  `timespan`; `avg` returns `real`, or `timespan` for timespans, truncated to whole µs; `stdev`
  and `variance` return `real`): `count()`, `count_if(p)`, `sum(x)`, `sum_if(x, p)`, `avg(x)`, `min(x)`, `max(x)` (reject `dynamic`, §5.2),
  `count_distinct(x)` (exact in M1, ≠ KQL which estimates; rejects `dynamic`, §5.2), `make_list(x)` (M2), `make_set(x)` (M2),
  `percentile(x, p)` (exact, nearest-rank: the value at rank ⌈p/100 · n⌉ of the sorted values, the
  smallest for `p = 0`; `p` outside 0–100 is `DS4004`; ≠ KQL which estimates), `stdev(x)`,
  `variance(x)` (sample: null for one value), `arg_max(x, *)`/`arg_min(x, *)` (M2), `take_any(x)`.
  Aggregates ignore nulls; `sum` of no non-null values is null, `count()` counts rows. `sum` of
  integers overflows with `DS4003`, like integer arithmetic.
- **Conditional**: `iff(p, a, b)`, `case(p1, v1, p2, v2, ..., else)`, `coalesce(a, b, ...)`,
  `is_null(x)`, `is_not_null(x)`, `is_empty(x)`, `is_not_empty(x)` (on `dynamic`, empty means `null` or
  JSON `""`, §5.2).
- **Conversion**: `to_string`, `to_int`, `to_long`, `to_real`, `to_bool`, `to_datetime`, `to_timespan`.
  A value that does not convert becomes null (as in KQL). `to_long`/`to_int` read strings in integer
  syntax and truncate reals toward zero; `to_int` is null outside 32 bits. Converting a `datetime` or
  `timespan` to a number is null (≠ KQL, which gives 100 ns ticks). `to_datetime` and `to_timespan`
  read the `datetime(...)`/`timespan(...)` literal bodies of §1. `to_string` prints values as result
  tables do, except that reals have no forced `.0` (`to_string(2.0)` is `"2"`); `to_string(null)` is
  null. For `dynamic` values, JSON scalars unwrap and apply these same rules, while `to_string`
  unquotes JSON strings and prints arrays/objects as compact JSON (§5.2).
- **String**: `length` (in Unicode scalar values), `to_lower`, `to_upper`, `trim(s [, regex])`
  (removes leading and trailing whitespace, or matches of `regex` when given; **≠ KQL**, where
  `regex` comes first, D-077; calling `trim` with a constant first argument and non-constant second
  argument warns with `DS2104`),
  `substring(s, start [, len])` (0-based in characters; a negative `start` counts from the end),
  `concat(...)` (a null argument adds nothing; formats `dynamic` via `to_string`, §5.2), `replace_string(s, find, repl)` (an empty `find`
  changes nothing), `split(s, sep)` (M2, returns dynamic), `index_of` (0-based in characters, -1 if
  absent; a `length` below -1 or an `occurrence` below 1 gives null), `extract(regex, group, s)`
  (null when there is no match or no such group).
- **Datetime**: `now()`, `ago(ts)`, `bin(x, size)` (also numbers; rounds toward negative
  infinity, bins datetimes from the Unix epoch; a `size` that is not positive gives null),
  `start_of_day`, `start_of_week(dt [, offset] [, week_start])` (Monday by default, matching ISO
  8601, **≠ KQL** which uses Sunday; optional `"monday"`/`"sunday"` week start, case-insensitive,
  D-084), `start_of_month`, `start_of_year`, `end_of_*` (the last µs of the
  period; `end_of_week` takes the same optional `offset` and `week_start`), `datetime_part(part, dt)`
  (part names are case-insensitive; `week_of_year` is the ISO 8601 week; `"day_of_year"` is the
  documented name, and `"dayofyear"` is also accepted), `day_of_week(dt)` (ISO 8601 `long` from 1
  for Monday to 7 for Sunday, **≠ KQL** which returns a `timespan` since Sunday, D-084),
  `format_datetime(dt, fmt)` (KQL
  format specifiers: `yyyy`, `yy`, `MM`, `M`, `dd`, `d`, `HH`, `H`, `hh`, `h`, `mm`, `m`, `ss`,
  `s`, `f`…`fffffff`, `F`…`FFFFFFF`, `tt`; other non-letters are copied), `datetime_diff` (weeks
  start on Monday, **≠ KQL**, D-084). An unknown part name, week start, or format specifier is `DS4004`.
- **Math**: `abs`, `round(x [, digits])` (half away from zero; negative `digits` round integers to
  tens, hundreds, …), `floor`, `ceiling`, `sqrt`, `pow`, `log` (natural), `log10`, `exp`. `abs`,
  `round`, `floor`, `ceiling` and `bin` of an integer return `long`, like integer arithmetic
  (D-021). The real functions follow IEEE 754 (`sqrt(-1.0)` is `NaN`, `log(0)` is `-inf`).

`now()` is evaluated **once per program run** (D-015), from a clock the host provides (needed for
WASM and for deterministic tests).

## 8. Grammar sketch (EBNF)

```ebnf
program        = { statement ";" } [ statement ] ;
statement      = let_stmt | tabular_expr ;
let_stmt       = "let" ident "=" ( tabular_expr | scalar_expr ) ;   (* tabular iff a tabular_expr, §2 *)
tabular_expr   = ( "from" source | generator | "(" tabular_expr ")" ) { "|" operator } ;
source         = string_lit | ident | reader_call | "(" tabular_expr ")" ;
generator      = range_gen | datatable_gen | print_gen ;                (* M2 *)
right_table    = string_lit | ident | "(" tabular_expr ")" ;
operator       = where_op | project_op | extend_op | summarize_op | sort_op | top_op
               | take_op | count_op | distinct_op | join_op | union_op | render_op
               | "getschema" | "describe" | ... ;
where_op       = "where" scalar_expr ;
project_op     = "project" proj_item { "," proj_item } [ "," ] ;
proj_item      = [ ident "=" ] scalar_expr ;
summarize_op   = "summarize" [ agg_item { "," agg_item } [ "," ] ] [ "by" proj_item { "," proj_item } [ "," ] ] ;
sort_op        = ( "sort" | "order" ) "by" sort_key { "," sort_key } [ "," ] ;
sort_key       = scalar_expr [ "asc" | "desc" ] [ "nulls" ( "first" | "last" ) ] ;
top_op         = "top" scalar_expr "by" sort_key ;
join_op        = "join" [ "kind" "=" ident ] right_table "on" join_cond { "," join_cond } [ "," ] ;
join_cond      = ident | "$left" "." ident "==" "$right" "." ident ;
union_op       = "union" right_table { "," right_table } [ "," ] ;
render_op      = "render" ident [ "with" "(" prop { "," prop } [ "," ] ")" ] ;
prop           = ident "=" scalar_expr { "," scalar_expr } ;  (* the binder checks the value, §6.1 *)
call_args      = "(" [ arg { "," arg } [ "," ] ] ")" ;
in_expr        = scalar_expr ( "in" | "!in" | "in~" | "!in~" ) "(" scalar_expr { "," scalar_expr } [ "," ] ")" ;
between_expr   = scalar_expr ( "between" | "!between" ) "(" scalar_expr ".." scalar_expr ")" ;
typed_null     = type_name "(" "null" ")" ;                         (* §1, not a call *)
dynamic_lit    = "dynamic" "(" dynamic_val ")" ;                    (* M2, §5.2; dynamic(null) overlaps typed_null *)
dynamic_val    = "null" | "true" | "false" | [ "-" ] number_lit | string_lit
               | dynamic_array | dynamic_object ;
dynamic_array  = "[" [ dynamic_val { "," dynamic_val } [ "," ] ] "]" ;
dynamic_object = "{" [ string_lit ":" dynamic_val { "," string_lit ":" dynamic_val } [ "," ] ] "}" ;
hyph_op_name   = ident "-" ident ;            (* adjacent tokens, no trivia; only right after "|" *)
```

Keywords are contextual (§1.1): the parser checks an identifier's text where the grammar expects a
keyword. Optional trailing commas in comma-separated lists (shown as `[ "," ]` above, and also in
`extend`, `project-away`, `project-rename`, and `distinct <cols>`) are **≠ KQL** (D-059): KQL
rejects trailing commas, so queries using them cannot be pasted verbatim into Kusto. Empty-list
commas `(,)`, leading commas `, a`, and consecutive commas `a,, b` remain syntax errors (`DS0101`).

The parser accepts more than this sketch in table positions: a source after `from` and a
`right_table` may be any scalar expression, and the binder rejects the ones that are not tables
(D-029). In the tree, `from source` is always a `PIPELINE` node, even with no operators, with the
`from` token as its first child (D-036). A `join_cond` is parsed as an expression and checked by the binder.

## 9. Not planned (for now)

Database/cluster functions (`cluster()`, `database()`), management commands (`.show`), ingestion,
`materialize()` (may come later as an engine hint), and query parameters (`declare query_parameters`).

KQL features left out because DataScript already has an equivalent (each gets an error that shows
it, so pasted KQL is easy to fix):

- `lookup`: use `join kind = leftouter`, which already keeps one key column (D-019, D-093).
- `as`: use `let` (D-093).
- `count_if`, `sum_if` and the other `_if` aggregates: to be replaced by a filter after any
  aggregate, `count() where amount > 100` (D-088; until M2-06 lands, `count_if` and `sum_if` work as
  §7 describes).
- `serialize` and the row functions `prev`, `next`, `row_cumsum`, `row_rank_dense`,
  `row_rank_min` and `row_window_session`: use window functions, `lag(x) over (by … sort by …)`
  (D-090, M2-58).
- The `has_prefix`, `has_suffix` and `has_all` string operators and the `_cs` forms: string
  operators will respect case, `~` will ignore it, and `matches regex` covers word prefixes
  (D-085; until M2-49 lands, the operators work as §4 describes).

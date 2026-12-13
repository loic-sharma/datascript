# Decisions

A lightweight decision log. Add an entry when you make a choice someone might later question.
Status is one of: **accepted**, **proposed** (open for the maintainer to confirm), or **superseded by D-xxx**.

## Accepted

### D-001 — Hand-written recursive-descent parser over a lossless rowan CST
Error messages and recovery are the top priority, and the LSP and formatter need a lossless tree.
Parser generators (lalrpop, pest) make targeted messages and recovery hard. Prior art: rust-analyzer, Biome.

### D-002 — Engine-neutral logical plan IR in the compiler
The compiler lowers to its own small relational IR instead of building DataFusion plans or SQL
directly. This keeps DataFusion out of the core crates (WASM, pluggable backends), lets the
compiler check engine capabilities before running, and gives `ds explain` something stable to print.

### D-003 — Arrow is the result interchange format
Every engine returns Arrow RecordBatches, and every frontend consumes Arrow (Arrow IPC across the
WASM boundary). Most candidate engines already speak Arrow.

### D-004 — `join` defaults to `kind = inner`; no `innerunique`
KQL's default `innerunique` deduplicates the left side silently, which surprises users and would
need a dedicated diagnostic to explain. DataScript uses SQL-like `inner`. Using `innerunique` gives
an error (`DS0124`) that explains the divergence and how to get the same effect (`distinct` on the
left first).

### D-006 — DuckDB-style file sources
A string literal at the head of a pipe is a file path or glob (`'data/*.parquet' | ...`), with
`read_csv`/`read_parquet`/`read_json` for explicit options. Relative paths resolve against the
script's directory. Chosen by the maintainer. *(D-036: the path now follows `from`:
`from 'data/*.parquet' | ...`.)*

### D-007 — `=` is never comparison; `let` cannot shadow
Both choices exist to make errors clearer: `=` in a predicate is always a mistake we can fix
automatically, and shadowing a `let` is a common source of confusion in long scripts.

### D-008 — Binary name `ds`, crates `datascript-*`
Short to type. If `ds` turns out to clash with common tools, packaging can also install `datascript`.

### D-009 — Dual MIT / Apache-2.0 license
Rust ecosystem convention, compatible with DataFusion (Apache-2.0).

### D-010 — A `let` bound to a bare string is tabular if it is used as a table *(superseded by D-020)*
`let orders = 'data/*.parquet';` and `let name = "Alice";` have the same syntax. The parser
produces one `LetStmt` node and the binder decides: the `let` is **tabular** (a source) if any use
of the name is in a table position (pipe head, right side of `join`/`union`); otherwise it is a
**scalar** string. A name used both ways gets `DS2007`, with labels on both uses. This keeps the
README style working without a separate keyword. Alternatives rejected: a path-shaped heuristic
(extension or glob characters) is fragile; requiring `read_parquet(...)` for every tabular let
is noisy. *(Design review, 2026-11-20.)*

### D-011 — `Engine` futures are `Send` on native targets, `?Send` on wasm32
`axum` handlers and the multi-threaded tokio runtime used by the LSP require `Send` futures, while
DataFusion on wasm32 is single-threaded and its futures are not `Send`. The trait is declared once
and the bound is chosen per target (`trait-variant` or
`#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]` / `#[cfg_attr(not(...), async_trait)]`).
Frontends on native may assume `Send + Sync` engines. *(Design review, 2026-11-20.)*

### D-012 — Source columns are widened to DataScript types on read
Real files rarely match the canonical Arrow types: pandas writes `Timestamp(ns)`, recent DataFusion
reads Parquet strings as `Utf8View`, CSV inference yields `Timestamp(s|ms|ns)` and `Date32`, and
Parquet commonly has `Int16`, `UInt32`, `Float32` and decimals. The table in
[LANGUAGE.md §5.1](LANGUAGE.md#51-reading-arrow-types) maps every common Arrow type to a DataScript
type; the backend casts at the scan. Lossy cases (`UInt64` above `i64::MAX`, nanosecond precision)
are documented there. Only types with no mapping (structs, lists, maps before M2) stay
projection-only. *(Design review, 2026-11-20.)*

### D-013 — Keywords are contextual
Words like `by`, `on`, `kind`, `with`, `asc`, `desc`, `count`, `order` and every operator name are
ordinary identifiers except where the grammar expects them, because columns named `order`, `kind`,
`count` and `type` are common. Only `let`, `true`, `false`, `null`, `and`, `or`, `not` are reserved.
See [LANGUAGE.md §1.1](LANGUAGE.md#11-keywords). *(Design review, 2026-11-20.)*

### D-014 — Scalar semantics follow KQL unless marked ≠ KQL
Where LANGUAGE.md and the function catalog are silent, a function or operator behaves as in KQL.
Explicit choices: regular expressions use the Rust `regex` syntax (RE2-like: no backreferences or
lookaround); `long / long` is integer division truncating toward zero; integer division or modulo by
zero is a runtime error (`DS4003`); integer overflow is a runtime error; `startofweek` starts on
Sunday (as in KQL). Backends that cannot match a rule emulate it or list it in
`Capabilities::deviations`, and golden cases record the difference in an `---- expected[<engine>]`
section. Checked overflow and division by zero are a deliberate cost: DataFusion wraps by default,
so M1-09 needs checked arithmetic, and SQL engines differ (M6-03). Whether KQL itself errors here
is open (Q-008). *(Design review, 2026-11-20; amended in design review 2.)*
*(Amended by D-083: where the spec is silent, behaviour follows what SQL and DuckDB users
expect, not KQL; the explicit choices above stand, except that weeks start on Monday, D-084.)*

### D-015 — `now()` is evaluated once per program run
All statements in one `ds run` (or one REPL submission, or one web UI Run) see the same `now()`,
so `let cutoff = ago(1d)` means the same instant in every statement. *(Design review, 2026-11-20.)*

### D-016 — `ds ui` confines file sources to its root directory
`GET /api/files` blocking path traversal is pointless if `/api/run` can read `'/etc/passwd'`. In
`ds ui`, every path a query resolves (literal, glob, reader call, host table) must canonicalize to a
location under the root; anything else is `DS3007`. `--allow-outside-root` lifts this for users who
want it. The CLI and REPL are not sandboxed (the user runs them on their own files).
*(Design review, 2026-11-20.)*

*Enforcement notes (M4-12, M4-19, M4-34):*
- **Fail-closed glob walks:** When a sandboxed glob encounters a directory symlink (or Windows
  directory junction) pointing outside the root during a `**` or intermediate wildcard walk, the
  glob fails closed with `DS3007` rather than listing or skipping the outside directory, even if no
  files inside it would have matched.
- **Handle-based `ObjectStore` (M4-19, M4-34):** When `ExecContext::sandbox` is set on native
  targets, `DataFusionEngine` replaces DataFusion's default `LocalFileSystem` with a read-only
  `SandboxedObjectStore` registered on `file://`, and sandboxed file pre-checks and `DS3001`
  nearby-file listings open through the same verifier:
  - *Unix:* holds an open directory fd to the canonical sandbox root and traverses every component
    with `openat(..., O_NOFOLLOW | O_CLOEXEC)` and `readlinkat`, resolving symlinks strictly beneath
    the root fd and opening leaf files with `O_NONBLOCK` + regular-file `fstat` verification.
    Escapes fail at open time with `DS3007`.
  - *Windows (M4-34):* holds an open directory handle (`root_handle`) to the sandbox root, opens
    targets with `FILE_FLAG_BACKUP_SEMANTICS` and *without* `FILE_FLAG_OPEN_REPARSE_POINT` (so
    non-symlink storage reparse points such as OneDrive Files On-Demand placeholders, NTFS
    deduplication, and WOF compression hydrate and read normally), and verifies the opened kernel
    handle directly via `GetFileType` (`FILE_TYPE_DISK`) and `GetFinalPathNameByHandleW` against
    `root_handle`'s live final path before inspecting metadata or reading bytes. Directory
    listings and `DS3001` nearby-file checks enumerate directly from verified directory handles
    via `GetFileInformationByHandleEx` (`FileFullDirectoryInfo`) and verify child entries with
    metadata-only (`FILE_READ_ATTRIBUTES`) opens. Pre-open path resolution and glob walks inspect
    reparse tags via `GetFileInformationByHandleEx` (`FileAttributeTagInfo`) so symlinks and
    directory junctions (`IO_REPARSE_TAG_SYMLINK`, `IO_REPARSE_TAG_MOUNT_POINT`) are followed and
    checked while non-link reparse points are not falsely rejected. The Win32 FFI calls live in a
    minimal isolated `unsafe` helper in `sandbox_store.rs` (`datascript-datafusion` keeps
    `forbid(unsafe_code)` on non-Windows targets and `deny(unsafe_code)` on Windows). Because
    verification queries the already-opened handle directly rather than re-resolving a path
    string, intermediate-directory junction double-swap races cannot escape the sandbox.
  - *Glob discovery:* `SandboxedGlob` validates each directory and entry against the canonical root
    before descending; every subsequent schema read and query execution read of matched files goes
    through `SandboxedObjectStore`, so a directory swap during glob discovery still cannot read
    outside file contents.
  - *Hard links (all platforms):* hard links to files outside the root cannot be detected by path
    or open handle alone, because a hard link shares the same inode with no back-reference to a
    single originating directory.

### D-017 — Golden tests run single-partition and order-insensitive by default
DataFusion returns rows in no fixed order without a `sort`, and parallel float aggregation can
change the last digits. The test driver runs with `target_partitions = 1`, and `order` defaults to
`any` unless every query's output order is defined (its last `sort` or `top` is followed only by
order-preserving operators, LANGUAGE.md §3.4). See
[TESTING.md](TESTING.md#header-keys). *(Design review, 2026-11-20.)*

### D-018 — Diagnostic codes are reserved per task before use
Parallel tasks used to pick the "next free" code and collide. Each task file lists the code block it
owns (e.g. `DS0120–DS0139` for M1-03); the registry in DIAGNOSTICS.md records the reservation, and
`codes.rs` is the source of truth once it exists. *(Design review, 2026-11-20.)*

### D-005 — `sort by` defaults to ascending, and omitting the direction warns
KQL defaults `sort` to descending, which surprises nearly everyone, so DataScript sorts ascending
by default. `top` stays descending by default, because top-N is about the largest values. The cost
is that a ported KQL query silently reverses, and that `sort by x | take 10` is not
`top 10 by x`. To make that visible, a `sort` key without `asc` or `desc` is warning `DS2103`
(M1-14), with a machine-applicable fix inserting `asc`; the LSP offers it as a quick fix. This
closes Q-001. *(Design review 2, 2026-11-20.)*

### D-019 — `join ... on key` produces one key column
With KQL's rule, `orders | join topCustomers on customerId` (the README example) outputs both
`customerId` and `customerId1`, identical for an inner join, plus a `DS1007` info. DataScript
follows SQL `USING` instead: `on key` yields one `key` column in the left column's position
(`rightouter` takes the right value, `fullouter` coalesces). `on $left.a == $right.b` keeps both
columns. Other name collisions still get KQL's `name1` renaming and `DS1007`. ≠ KQL. See
[LANGUAGE.md §3.3](LANGUAGE.md#33-column-naming). *(Design review 2, 2026-11-20.)*

### D-020 — String `let`s are scalars; a constant string in table position is a path
Supersedes D-010. Under D-010 the meaning of `let p = 'x.csv'` depended on later uses, and a
natural script (`read_csv(p, delimiter = ';')` plus `p | take 5`) was an error (`DS2007`). Now the
binder decides a `let`'s kind from its right side alone; a string `let` is a scalar. Wherever a
table is expected, a constant string (literal or a scalar `let` bound to one) is read as a file
source. The README style keeps working, hover can show a `let`'s type before any use, and there
is no inference to replicate. `DS2007` is retired before it was ever implemented. *(Design review 2, 2026-11-20.)*
*(D-036 changes how a `let`'s kind is decided: by the syntax, not the binder. A `let` is tabular
when its value is a `PIPELINE`; "a tabular name on the right side makes the `let` tabular" no
longer holds, so `let alias = orders;` is a scalar `let`. The rule for constant strings in table
positions stands, with "pipe head" now meaning the operand of `from`.)*

### D-021 — All integers are read as `long`, and integer arithmetic yields `long`
With `Int8`–`Int32` columns read as `int` and `int * int` staying `int`, everyday Parquet data
(`qty * price_cents`) would overflow at 2³¹ and raise `DS4003`. Now every integer source column
widens to `long` at the scan, integer arithmetic always returns `long`, and `sum` of integers is
`long`. `int` remains as a type for `toint()` and `int(null)` (KQL compatibility). *(Design review 2, 2026-11-20.)*
*(Under review in Q-012: whether integer and float columns keep their width as read.)*

### D-022 — Sources are resolved by re-binding, not by a pre-pass
The first design walked the tree in a separate `collect_sources` pass before binding. That pass
had to repeat name resolution, `let` handling and constant folding, and would drift from the
binder (more so with UDFs, M2-05). Now the binder asks a synchronous, caching `SchemaProvider`,
which answers `Pending` on a miss; the binder records `pending_sources`, and the session fetches
them and binds again. Because sources depend only on constants, two passes suffice. See
[ARCHITECTURE.md § Source resolution](ARCHITECTURE.md#semantics-datascript-compiler). *(Design review 2, 2026-11-20.)*

### D-023 — Engines report source problems as structured `SourceError`s
`Engine::schema_of` used to return a `Diagnostic`, but the engine cannot know the span, and one
source can appear in several places. It now returns a structured `SourceError` (`NotFound { nearby }`,
`Conflict { files, column, types }`, …). The compiler builds the DS3xxx diagnostic, with the span,
help and wording rules from DIAGNOSTICS.md, in one place for all backends. *(Design review 2, 2026-11-20.)*

### D-024 — Ambiguous Arrow types carry canonical extension types
`dynamic` and `string` are both stored as Utf8, and `guid` is a plain `FixedSizeBinary(16)`, so
frontends could not tell them apart. Result fields use Arrow's canonical extension types
(`arrow.json`, `arrow.uuid`) in field metadata. If Q-003 picks the Arrow Variant type, its
canonical extension type replaces `arrow.json`. *(Design review 2, 2026-11-20; Q-003 closed by
D-074, keeping `arrow.json`.)*

### D-025 — JSON diagnostics count positions in UTF-16 code units
Every consumer of the JSON form is JavaScript (CodeMirror, the WASM API, VS Code webviews), and
JavaScript strings index in UTF-16. Byte offsets would force every consumer to re-encode the
source. The JSON form carries UTF-16 offsets and 1-based line/column only; the LSP conversion
already needs the same mapping. *(Design review 2, 2026-11-20.)*

### D-026 — The lexer is context-free; the parser joins hyphenated operator names
The first design lexed `project-away` as one token by tracking the previous non-trivia token.
Now the lexer always emits `project` `-` `away`, and the parser joins them right after `|` when
they are adjacent with no trivia. Incremental relexing then never depends on earlier tokens, and
the TextMate grammar (M3-04) can follow the same rule. `| project - away` is `DS0104` with a
suggestion. *(Design review 2, 2026-11-20.)* *(D-077 planned to supersede this by spelling
operators with underscores; D-079 restores it: pipe operators keep their hyphens, and the joining
rule stays the grammar's rule.)*

### D-027 — Diagnostic renderers are hand-written
The terminal and plain formats in DIAGNOSTICS.md and TESTING.md are a contract: every golden test
compares plain output byte for byte. `annotate-snippets` and `ariadne` each have their own layout
(ariadne draws labels differently; neither emits the exact `┌─`/`-->` header, gutter and `= help:`
lines shown in the docs) and a dependency bump could re-render every `.dstest` file. The renderer
in `datascript-diagnostics` is under 600 lines including tests, has no dependencies, builds for wasm32, and tests
check its output against the examples in DIAGNOSTICS.md and TESTING.md verbatim. Two details
follow from it: text renderers print only the help *message* (a `Suggestion`'s edits are for the
JSON form and the LSP, so the help text spells out the rewrite, as in the DS0110 example), and a
location-less diagnostic carries an optional `file` so renderers can name the file (style rule 11).
*(M0-02, 2026-11-20.)*

### D-028 — Lexical details settled by the lexer
M1-01 had to pin down cases LANGUAGE.md §1 left open. Strings (normal and verbatim) end at the end
of their line, so an unterminated string spoils one line, not the rest of the file. A malformed
literal keeps its literal kind (`1x` is a `TIMESPAN` token with DS0003); only text that starts no
token becomes `ERROR`, so the parser sees an expression where the user meant one and does not
cascade. `literal::*` re-reads values for later stages, which treat an `Err` as already reported.
`['x']` is one token only with no trivia inside the brackets, so `['a', 'b']` stays a list (M2
`dynamic` literals must read a lone `["a"]` inside `dynamic(...)` as a one-element array).
Non-ASCII letters in an unquoted name and SQL-style `` `name` `` are DS0001 with a quoting fix
rather than a run of errors. Unicode white space (no-break space, BOM) is white space, but
zero-width characters are DS0001, since they are invisible and almost always pasted by accident.
*(M1-01, 2026-11-20.)*

### D-029 — Parser shape: permissive table positions, `not(` binds like a call
M1-02 settled what LANGUAGE.md §8 leaves to the parser. **Table positions are any expression.** A
source, the right side of `join`/`union`, and a `let` value parse as a scalar expression; a
following `|` wraps it in a `PIPELINE` node. The binder, which knows names and types, rejects an
expression that is not a table (D-020 already makes it decide what a `let` is), so the parser does
not need a second, narrower grammar, and the binder's errors can say *why* (`x + 1` is a `long`,
not a table). A query statement is always a `PIPELINE` node, even with no operators. `join ... on`
conditions are expressions too (`$left.a == $right.b` is a `BIN_EXPR` of `FIELD_EXPR`s), so M1-03
can point at `=` in them. **`not` followed by `(` reads as a call**, as in KQL: `not(x) == y` is
`(not x) == y`, while `not x == y` is `not (x == y)` (§4 level 3). **Contextual keywords stay
`IDENT` tokens** in the tree; nodes say what they are. **Trivia** belongs to the innermost node
open before the next significant token, so every node starts and ends at a significant token.
**Recovery** resynchronizes at `|`, `;`, `let`, `)` inside brackets, an operator name at the
start of a line (a forgotten `|`), and an expression at the start of a line outside brackets (a
forgotten `;`). One token gets at most one error, and the parser never reports at a token the
lexer already rejected. **Nesting** is limited to 256 levels of expressions (`DS0100`), so the
recursive parser cannot overflow the stack on hostile input. *(M1-02, 2026-11-20.)*
*(D-036 changes the shape: `from source` is always a `PIPELINE` node, with or without a `|`, and a
`let`'s kind is read from that node rather than decided by the binder. The operand of `from` and
the right side of `join`/`union` are still any expression.)*

### D-030 — Syntax habits parse as what the user meant
M1-03 settled how targeted syntax diagnostics (DS0102–DS0124) shape the tree. **Habit tokens
parse as the operator meant and are reported once**: `&&`, `||`, `<>` and `=` (where a predicate
is expected) are binary operators with the precedence of `and`, `or`, `!=` and `==`, and `!x` is a
prefix `not`; the typed AST reads them as those operators, so later stages see a usable tree and
add no second error. `=` counts as a comparison only in a `where` predicate, a `join ... on`
condition, and the arguments of `iff`, `iif`, `case`, `countif` and `sumif` (which take no named
arguments); inside any other call `name = value` stays a named argument. **`||` directly before an
operator name is two pipes** (DS0103), not `or`. **A certain fix means a certain parse**: when an
unknown operator name has a machine-applicable replacement (`filter` → `where`, `ORDER BY` →
`sort by`, `Take` → `take`, one close did-you-mean match), the rest parses as that operator, so
errors inside it appear in the same pass. `project - away` is reported (DS0104) and parses as
`project-away`; `sort x`/`top 3 x` report DS0121 and parse the keys. **Brackets**: DS0112 is
given only when no matching bracket follows before the end of the statement, and points at the
opening one; brackets left open at the same place share one error with a label each. A
`SELECT ... FROM` statement is one DS0105 and is skipped to the next `;`. **Fixes are tested**:
`mode: syntax` output shows the query with every machine-applicable fix applied and whether it
parses (TESTING.md). *(M1-03, 2026-11-20.)*

### D-031 — Function catalog details settled by M1-04
LANGUAGE.md §7 lists names, not signatures; where it is silent the catalog follows KQL (D-014).
`trim` takes `(regex, source)` as in KQL, not a single string *(superseded by D-077:
`trim(source [, regex])`, lands with M2-42)*. `now`, `startof*`/`endof*` and
`indexof` take KQL's optional trailing arguments. Arrow `Decimal32` and `Decimal64` (newer than
the table was written against) read as `real` like the other decimals. A `T` parameter widens
all its arguments to one type, so `iff(p, 1, 2.5)` is `real`; an untyped `null` operand takes the
type of the first operator row the other operand fits (`dt - null` is `datetime`). *(M1-04,
2026-11-20.)*

### D-032 — The nesting limit counts operator chains
D-029's limit of 256 levels counted only recursion, but left-associative chains (`a + b + …`) and
postfix chains (`a.b.c`, `a[0][1]`) are built by a loop that wraps the tree once per operator.
A 200,000-term chain parsed into a tree deep enough to overflow recursive walkers and rowan's own
drop, and rowan's node interning rehashed deep nodes with a recursive hash, which made unspaced
chains quadratic. **Each folded operator now costs one level of the same budget**, so the
limit bounds the depth of the tree, not of the parser's stack. A chain of more than about 256
operators is DS0100 ("expression is too long"); split it with `let`. Parsing stays linear on any
input. *(M1-18, 2026-11-21.)*

### D-033 — Bare `not` stays at level 3; method calls and recovery
Settled by M1-19, extending D-029. **A bare `not` is not an operand of a tighter operator.**
`1 + not x == y` used to parse as `1 + (not (x == y))`, and `a == not b == c` hid a chained
comparison. Rather than write that permissive rule into §4, the parser reports `DS0114` (as
Python does) and suggests `not(...)`, whose meaning is plain; the tree keeps the old shape so
nothing else cascades. After `and`/`or` and at the start of an expression a bare `not` is fine.
**Method-style calls** `a.f(x)` get `DS0113`; the node is a `CALL_EXPR` with no name, whose first
child is the member access, so the arguments are still parsed and walked. **A comparison chain is
one error** with help that splits every link. **`where a, b`** is `DS0115` with an `and` fix
(machine-applicable unless an `or` would regroup); inside a call's arguments the comma still
starts the next argument. **`distinct *, a`** is `DS0116`. **Recovery from an unclosed bracket
stops at a line that clearly starts a new statement**: unindented, able to start an expression,
and after a complete expression, so `f(a⏎U | take 1` keeps the second query while `f(a,⏎b)` and
`(a⏎- b)` stay continuations. The missing `;` there is not reported separately. *(M1-19,
2026-11-21.)* *(D-037 adds a second stop: the keyword `from` after a complete expression, at any
indentation.)*
*(The method-call part is superseded by D-077: `a.f(x)` is sugar for `f(a, x)` and `DS0113` is
retired; lands with M2-44.)*

### D-034 — Lexical gaps closed by M1-20
`5μs` with the Greek mu (U+03BC) is accepted like the micro sign (U+00B5): the two look the same,
and rejecting one of them would be an error the user cannot see. `timespan(...)` takes a leading
`-` before a short-form body (`timespan(-90m)`), not only before the clock form, since `-90m` reads
naturally and the clock form already allows it. An empty quoted name `['']` is rejected by the
lexer (new code DS0007) rather than the binder: the lexer is context-free (D-026) and `['']` is a
name wherever it appears, and no column, table or `let` can usefully be called that. `0x1F` stays
an error (no hexadecimal literals) but now says so, with the decimal value. Combining marks after
the first character continue a word, so a decomposed `naïve` is one DS0001 like the composed one.
Suggestions that quote a name (backticks) escape `\` and the chosen quote, so the fix lexes back to
the same name. *(M1-20, 2026-11-21; amended by D-075: `DS0007` on `['']`/`[""]` moves from the
lexer to identifier/name positions so `d[""]`, `d['']`, and `dynamic([""])` stay valid.)*

### D-035 — When a syntax fix is certain (M1-21)
A fix is `MachineApplicable` only if applying it, together with every other such fix, parses and
keeps the meaning. **`===` and `= =`** are one DS0110 on both tokens with one fix to `==`. **Word
fixes pad against tokens other fixes turn into words** (`&&`, `||`, `!`), so `a!=1&&!b` becomes
`a!=1 and not(b)`. **`SELECT` → `project`** is certain only when the rest of the operator is a plain
column list; `SELECT *`, `SELECT DISTINCT a` and `SELECT a AS b` get a `MaybeIncorrect` fix. A whole
**`SELECT … FROM` after a pipe** gets the same DS0105 as at the start of a query; its rewrite
replaces the whole pipeline, and is offered only when no operator comes before the `SELECT`, since
it would drop them. **DS0106 after an operator that takes a list** (`project`, `extend`,
`summarize`, `sort`, `top`, `distinct`, `join`, `project-away`, `project-rename`) offers `,` first
and `;` second, neither certain: `;` would turn a forgotten comma into a second query. The golden
harness applies all certain fixes in one pass, a replacement before an insertion at the same
offset. *(M1-21, 2026-11-21.)* *(D-037: before a `from` first on its line, `;` alone is offered
and is certain, even after an operator that takes a list.)*

### D-036 — Every pipeline starts with `from`
Decided by the maintainer as Q-009, landed by M1-24. A query statement, the value of a tabular
`let`, a pipeline in parentheses and a pipeline passed as a call argument start with `from`:
`from 'orders.csv' | take 5` (≠ KQL). The parser then knows where a table starts, a `let`'s kind
is syntactic, completion after `from` can offer only tables and paths, and the SQL habit `from` is
right. The cost is a habit KQL users must change, softened by a machine-applicable fix.
- **No bare-source fallback.** `orders | take 5` is `DS0150`, an error, not a warning; keeping both
  forms would keep the ambiguity. The fix inserting `from` is `MachineApplicable` when the head is
  clearly a table (a string, name or call followed by `|`; a string or reader call alone); a bare
  name alone gets a `MaybeIncorrect` fix, since it may be a scalar typed by mistake; a `let` bound
  to a bare string or name is a scalar and gets no error. `from` with nothing after it is `DS0151`.
  The parser tells a reader call from other calls with `datascript_syntax::READERS`, which a test
  in `datascript-compiler` checks.
- **Where `from` is not written.** The right side of `join`, `union` and `lookup` is already a
  table position (`join customers on id`); a pipeline there is parenthesized and starts with
  `from`. Row generators (`range`, `datatable`, `print`, M2-52) start a query on their own; until
  M2-52 they are `DS0104` "not available yet" at a pipeline head.
  A parenthesized pipeline starts a query without another `from` (`(from t | where a) | take 5`).
- **`from` stays contextual** (D-013) and an `IDENT` token (D-029). It is the keyword at a pipeline
  head when an expression start follows it, other than `-` and `not`, so `let y = from - 1` is a
  scalar and `| where from > 3` a column. `from(` is the keyword and a parenthesized source. A table
  named `from` is `from ['from']` or `from from`. The match is case-sensitive. At the head of a
  query statement, `from` followed by `|`, `;`, `let` or the end is `DS0151`; in a `let` value, in
  parentheses and in call arguments only `from |` is, because `let y = from;` and `f(from)` read
  a name.
- **Tree shape.** `from x` is always a `PIPELINE` node, with zero operators if none follow, in every
  position. The `from` token is a **direct child** of the `PIPELINE`, before the source expression
  (no separate `FROM_CLAUSE` node), so `Pipeline::source()` still finds the source as the first
  expression child; `Pipeline::from_token()` returns the token.
- **A `let`'s kind is syntactic.** A `let` whose value *is* a `PIPELINE`, or a `PIPELINE` in
  parentheses, is tabular (`LetStmt::is_tabular`); anything else is scalar. `let alias = orders;`
  is a scalar `let` even if `orders` is a table; the binder reports it with a hint to write
  `let alias = from orders;` (M1-05). A reader call alone as a `let` value
  (`let r = read_csv('x');`) is a `PIPELINE` with `DS0150`, so it stays a table after the fix.

Supersedes the parts of D-006, D-020 and D-029 noted there. *(M1-24, 2026-11-21.)*

### D-037 — Statements start at `from` by grammar position (M1-25)
**Rule.** After a complete expression, where only `|`, `;`, `)` or the end could come next, the
keyword `from` (D-036: `from` followed by an expression start other than `-` and `not`) starts a
new statement, whatever line it is on and however it is indented: `from` as a name cannot follow a
complete expression. The parser checks this in `pipeline_tail`, in the statement loop, and when
recovering (`Parser::query_start_at`). The layout rule (an expression start first on its line,
outside brackets) stays as a fallback for a query that forgot its `from`. `range x from 1 to 10`
needs no special case: after `range x` the generator is not complete.
- **DS0106.** A `from` first on its line gets one `MachineApplicable` `;` fix, even after an
  operator that takes a list (overrides D-035 there). On the same line it is `MaybeIncorrect`, and
  after `project`, `extend`, `summarize` or `distinct` it is SQL's `SELECT a FROM t`: DS0153, with
  help but no fix, since which table was meant is unclear.
- **Unclosed brackets.** Recovery from a bracket that is never closed stops at such a `from`, so
  the next query is kept without D-033's "unindented" condition. `closing_ahead` still uses only
  the unindented rule, so a bracket closed later is not cut short: the `from` inside it is a
  plain DS0101.
- **`from` in the wrong place is DS0152.** On the right of `join` and `union` the fix removes it
  and is certain. After `|` the fix depends on what follows: before an operator name
  (`| from where x`) it removes `from` and is certain; otherwise (`t | from x`) a new query most
  likely starts there, so the fix turns the `|` into `;`, `MaybeIncorrect`, with `union`/`join`
  mentioned as the alternative. (The task asked for removal in every case, but `t | x` does not
  parse.) The `from x` after it is then parsed as the next statement.
- **SQL order is DS0153.** A SQL keyword after the table without `|` (`from t select a`,
  `from t GROUP BY a`, `from t WHERE x`) gets the fix DS0104/DS0105 would give after a `|`, with
  the `|` inserted, and the same certainty. Operator names of the language (`order`, `where`)
  stay DS0102.
- **`FROM` in capitals at a pipeline head** is DS0105 with a certain fix to `from`, and parses as
  the keyword. *(M1-25, 2026-11-21.)*

### D-038 — Binder scopes, recovery and untyped results (M1-05)
**Columns win over scalar `let`s.** In an expression a name is first a column of the current row,
then a scalar `let`. `let`s cannot shadow each other (DS1003), but a column can appear later from a
file the program does not control, so making that an error would break scripts when a file gains a
column. A `let` value has no row, so a name there must be a `let` (DS1002, with a note that a `let`
cannot use columns). **A table is not a value**: a tabular `let` used in an expression, or
`let alias = orders;`, is DS1006 (the name is the problem, with a fix inserting `from`); a pipeline
inside an expression (`(from t | count) + 1`, `x in (from t | ...)`) is DS2010. **Syntax errors
silence the node they are in**: for each syntax or lexical error the binder finds the innermost
expression, operator or `let` around it and gives it the error type without binding it, so a
syntax error adds no semantic errors while the rest of the statement, and other statements, are
still checked. Errors directly in a pipeline (a missing `|`) and insertion points mark nothing.
**Untyped results**: a function whose result would have the internal `Null` type (`abs(null)`,
`iff(p, null, null)`) is DS2009 at the `null` argument, like `null + null` where a value needs a
type. **Aggregate context** is one parameter of expression binding (`Agg`): rows (DS2004 names the
place: `where`, `by`, a `let`), `summarize`'s aggregate list (a column outside an aggregate, or an
item with no aggregate, is DS2005), or inside an aggregate (no nesting). *(M1-05, 2026-11-21.)*

### D-039 — M2 types stay out of M1; integer math is `long` (M1-23)
**`decimal` mixes with nothing in M1.** The lattice said `decimal` meets `real` at `real`, but the
operator table's `num` excludes `decimal`, so only `decimal == real` worked. A `decimal` value can
only come from `decimal(null)` in M1 (files read decimals as `real`), so the lattice was narrowed
rather than the table widened: `decimal + real`, `decimal < real` and `avg(decimal)` are errors
with help suggesting `toreal`, and M2-10 decides the conversions. **`dynamic` and `guid` columns
are unsupported (`DS2008`) until M2**: nested Arrow types, Utf8 with `arrow.json` and
FixedSizeBinary(16) with `arrow.uuid` read as no type, so they can be projected but not used in
expressions, instead of producing values no operator or function accepts. **`abs`, `round`,
`floor`, `ceiling` and `bin` of an integer return `long`**, as `-x` and `sum` do (D-021), so
`abs(toint(-2147483648))` cannot overflow; the catalog's `IntegerAsLong` return rule covers them
and `sum`/`sumif`. **An untyped `null` next to a number class is `long`**: `null * 1d` scales by a
`long` rather than multiplying two timespans. **Overload errors** blame the argument where the
form that matched most arguments exactly (no `null`, error or widening) failed, the first form on
ties, rather than the furthest argument any form reached. **Untyped results are not defaulted in
the catalog**: `Resolved::return_type` may be `Null`, which the binder reports as `DS2009`
(D-038). *(M1-23, 2026-11-21.)*

### D-040 — Operator schemas and column naming details (M1-16)
LANGUAGE.md §3.3 left some cases open; the binder settles them as follows. **`extend` items see
the items before them** (`extend total = amount * qty, big = total > 100`), as in KQL; an item
that replaces a column replaces it for the later items too. `project` items see only the input
(a renamed column cannot be read again in the same `project`). **Unnamed computed columns** in
`project` get `Column1`, … as in `extend`; a bare column keeps its name. Generated names skip any
name already taken: the input columns (for `extend`) and every name written in the same operator.
**Unnamed `summarize` items**: an aggregate call over exactly one column is `f_col`, any other
aggregate call `f_` (`countif(qty > 1)` → `countif_`, `percentile(x, 50)` → `percentile_`), and
an expression that is not a bare aggregate call (`sum(a) * 2`) gets `Column1`, …. Derived names
that collide get the first free `1`, `2`, … suffix, so explicit names always keep theirs *(D-077
renames the functions, so `countif_` becomes `count_if_`)*.
**Duplicate names** (`DS1005`) keep the first column, so later operators still see one column of
that name and report nothing more. **`project-rename`** applies its items in order, and a new name
another column has is `DS1005` (swapping two names needs `project-away` or `project`).
**`distinct`** takes column names only (`DS1032`, with help to `extend` first). **`summarize`**
with neither an aggregate nor a key is `DS2030`. **`join`**: renamed right columns take the first
`name1`, `name2`, … that neither side uses, and one `DS1007` lists every rename of a join; it is
not reported when a condition has an error, since the rename may only be a symptom. A condition
that is not a column name or `$left.a == $right.b` (either order) is `DS1030`, and `$left`/`$right`
anywhere else are `DS1031`. Key columns widen per §4.2; types that do not are `DS2003`, like a
`union` column conflict. *(M1-16, 2026-11-21.)*

*Superseded in part by D-072:* generated names are `column_1`, `column_2`, … (snake_case).

### D-041 — Where the compiler checks sources and capabilities (M1-17)
**Formats are decided by the compiler.** The binder finds a path's format from its extension and
reports `DS3002` itself, and checks a reader's option names and values from its own catalog
(`source::READERS`, `DS3003`, `DS2041`–`DS2043`), before the provider is asked; the engine never
sees a path it could only guess at. A format the engine cannot read is `DS4001` at the same point,
so the provider is never asked for it either. **The capability checks are not a separate pass.**
Functions and `join` kinds are checked where the binder binds them, which has the callee and the
kind token at hand for the span; an unsupported function keeps its type, so nothing cascades.
**Host tables.** A name in a table position that is not a `let` is `SourceRef::Table` and is
looked up like a file; `NotFound` for it is `DS1002` "unknown table" (did-you-mean over the host's
names and the tabular `let`s). `let alias = orders;` looks `orders` up the same way so it can
report `DS1006`. **Projection-only columns** (no DataScript type) keep their Arrow type in
`hir::Column::arrow_only`; a bare name in `project` passes them through, `project-away` and
`project-rename` keep them, and any other use is `DS2008`. *(M1-17, 2026-11-21.)*

### D-042 — How the planner desugars into the IR (M1-06)
The IR keeps column names unique in every node's output and refers to columns by name, so the
planner adds projections rather than giving the IR qualified names. **`summarize`**: each
`Aggregate` item is one aggregate call over row expressions. An item that computes over
aggregates (`sum(a) / count()`) has each call computed as a hidden column (`<item>_1`, `_2`, …,
skipping taken names) and a `Project` after the `Aggregate` finishes it; `count` is an `Aggregate`
with no keys. **`join`**: each condition holds one expression per side, cast to the key's common
type. For inner and outer joins a `Project` on the right gives right columns their output names
(the `DS1007` renames) and each `on key` right column a hidden name, then a `Project` after the
join merges the pair (D-019). Semi and anti joins need neither. **`union`** projects every input to
the output columns, with typed nulls for a missing column and casts for widened ones; an input that
already matches is kept. **`distinct a, b`** is `Distinct` over `Project`. **`getschema`** is a
`Values` node computed at compile time: ordinals start at 0, as in KQL, and a column with no
DataScript type shows its Arrow type. **Sort keys always carry an explicit null placement**,
because engine defaults differ. **`extend`** stays one `Project` per item. A reference to a
projection-only column has `Type::Error` in the IR; its Arrow type is in the node schemas. The
compiler has one `JoinKind` (`capabilities::JoinKind`, re-exported by `hir` and `ir`). The IR
derives serde `Serialize` and `Deserialize`. *(M1-06, 2026-11-21.)*

### D-043 — Session caching, row limits and the panic boundary (M1-07)
**Failed schema lookups are cached like successful ones**, until `Session::invalidate_schemas` or
`invalidate_source` is called; a source is fetched at most once per call even if a concurrent
invalidation lands between passes. A one-shot CLI run never needs invalidation; the REPL, the LSP
and `ds ui` invalidate when files may have changed (M1-12, M3-01, M4-10). The cache key is the
base directory, the sandbox and the `SourceRef`, because the sandbox can refuse a path that is
fine without it. **The row limit is enforced by the session**, not the backend: `ResultStream::
collect` stops after `row_limit` rows, drops the stream (cancelling the query) once one more row
arrives, and sets `QueryResult::truncated`. How frontends word that is D-066's (M4-10).
**`QueryResult`** is `{ schema, batches, render, diagnostics, truncated }`: `render` is copied from
the plan; `diagnostics` holds per-query warnings (none yet), while errors stop the run and go to
`RunOutput::diagnostics` together with every non-error diagnostic from checking. **Panics**: every
`Session` method runs under `catch_unwind` (`catch_panic` / `catch_panic_async`, also public for
frontends that call the compiler directly) and a panic becomes `DS9001` "internal error:
DataScript crashed while …" with the panic's first line as a note. On wasm32 panics abort, so M5-01
adds a panic hook. **Writers**: CSV and JSON print values exactly as the table does (one
`value_text` function); JSON uses native booleans and numbers where JSON has them and strings
otherwise (`NaN`, `inf`, datetimes, timespans). *(M1-07, 2026-11-21.)*

### D-044 — How the DataFusion engine reads sources (M1-08)
**Globs are read file by file** *(amended by D-061: for CSV, TSV and Parquet; JSON globs infer one
joined schema and are read by one `ListingTable`; amended by D-094: Parquet globs are one
`ListingTable` too, except for `UInt64` and nested columns)*. The engine infers each file's schema on its own
and merges them by name. When every file has the same schema, one `ListingTable` reads them all;
otherwise each file is its own table, projected to the merged columns (typed nulls where a file
lacks one) and combined with `UNION ALL` in path order, because DataFusion applies a table schema
to CSV files by position. **The engine remembers what `schema_of` found** (files and per-file
schemas, keyed like the session cache: base directory, sandbox, `SourceRef`), and the scan uses it
instead of inferring again; every `schema_of` call reads afresh and replaces the entry, so a
session that invalidates also refreshes the engine. **Columns with only nulls** (an all-empty CSV
column, Arrow `Null`) read as `string` *(for JSON/NDJSON sources, D-061 makes all-null columns
`Utf8` + `arrow.json` instead)*, and in a glob take the other files' type; LANGUAGE.md §5.1 has
the row.
**Host tables** are registered on the engine (`DataFusionEngine::with_table(name, SourceRef)`), not
in `ExecContext`, so the session cache key does not change; their relative paths resolve against
the run's base directory, so hosts pass absolute paths for `--table` (M1-11). A host table whose
file is missing is `DS3008`, since `NotFound` for a table means "no such table" (`DS1002`).
**Workarounds for DataFusion 55**: it applies `null_regex` when inferring a CSV schema but not
when reading rows, so with `null_value` the scan reads text and applies `nullif` before the cast;
Parquet is read without view types so columns keep the file's types (`Binary`, not `BinaryView`,
in `DS2008`). `UInt64` columns go through a checked UDF, so a value above `i64::MAX` is `DS4003`
naming the column. **`DS3009`** (invalid glob pattern) was added in M1-08's block. **Decimal
precision**: LANGUAGE.md §5.1 no longer says `getschema` shows the loss; `getschema` shows the
DataScript type (`real`), and keeping the file's type in the HIR is not worth it before M2 makes
decimals exact. **wasm**: the crate's `wasm` feature is empty and `compression` (default) is
native-only; `.cargo/config.toml` sets the getrandom backend for wasm32. *(M1-08, 2026-11-21.)*

### D-045 — How the DataFusion engine lowers and runs plans (M1-09)
*(Amended by D-094: functions that cannot fail and whose results match lower to DataFusion
built-ins, and DataFusion's function sets were always compiled in.)*
**Scalar functions are our own UDFs.** The engine builds DataFusion without its string, math,
regex and datetime function sets, and every catalog function is a kernel in
`datascript-datafusion` (`udf.rs`), so semantics follow LANGUAGE.md and not a DataFusion builtin
(`log` is natural, `substring` is 0-based, `startofweek` is Sunday, `round` halves away from zero).
DataFusion's own operators are used only where they match exactly: comparisons, `and`/`or`/`not`,
`in`, `between`, real arithmetic, `CASE`, `coalesce` and widening casts. **Integer and temporal
arithmetic is checked** (D-014): `+ - * / %` and unary `-` on `long`, `datetime` and `timespan`,
`abs`, `bin`, `round` and `sum` over integers and timespans are UDFs/UDAFs that fail with `DS4003`,
so the engine lists no deviations. **Every UDF carries its expression's span**, so a runtime
error points at the expression that failed, whether DataFusion hits it while folding constants
or while running; errors with no span (a malformed row) go to the scan when the query reads one
source. **Invalid argument values** found at run time (a regex that does not compile, an unknown
datetime part or format specifier, a percentile outside 0–100) are the new code `DS4004`, from
M1-09's block; checking constant arguments at compile time is left to M1-13. **Aggregates**:
`count`, `min`, `max`, `avg`, `stdev`, `variance` and `dcount` (`count(distinct)`, exact) are
DataFusion's; `sum` of integers and timespans and `percentile` (nearest-rank: the value at rank
⌈p/100·n⌉, the first percentage seen per group) are UDAFs; `take_any` is `min`, so it is
deterministic. `stdev`/`variance` of one value are null (sample statistics). `sum`, `sumif` and
`avg` also take a `timespan`, as in KQL (`avg` truncates to whole µs). **Conversions** return null
when a value does not convert; `tolong`/`toint`/`toreal` of a `datetime` or `timespan` are null
(≠ KQL, which gives ticks), strings must be in integer syntax for `tolong`, and `tostring(null)` is
null while `strcat` skips nulls. **Joins** alias each side (`join<n>_left`/`_right`) and project
the qualifiers away afterwards, so semi and anti joins whose sides share names work. **Results**
are rebuilt with the plan's output schema, which carries extension-type metadata (D-024) and
catches a lowering that returns the wrong type (`DS9001`). `Capabilities::functions` is the
engine's mapping table (`lower::SUPPORTED`); a test checks it is the whole catalog and that every
signature lowers. *(M1-09, 2026-11-21.)*

### D-046 — How `ds` reports, prints and stops (M1-11)
**Exit codes** are 0, 1 (the program has errors, or warnings with `--deny-warnings`) and 2 (usage
error, unreadable script, unwritable output, internal error), plus **130 for Ctrl-C** (128 +
SIGINT, what shells report). The program runs on a tokio worker thread so the main thread notices
Ctrl-C even while a query computes; the CLI then exits, which drops and cancels the query.
**Diagnostics** use the terminal renderer (Unicode, colored unless `NO_COLOR` is set and not
empty) when stderr is a terminal, and the plain ASCII renderer otherwise, so logs stay readable;
`--color always` forces the colored terminal renderer, `--color never` drops color. **A missing or
unreadable script** is `DS3001` / `DS3008` with no span (did-you-mean over the script's directory),
and `--table` with an unknown extension is `DS3002`: the existing codes for the same problems, not
new ones. **Command-line misuse** (`--format csv` with several queries, `--statement` out of range,
Arrow to a terminal, a bad `--table` value) is a clap usage error with a tip, not a `Diagnostic`:
there is no program location and no code block for the CLI, and clap's format matches its other
usage errors. **Several queries**: `--format table` prints `== query <n> (line <l>) ==` before each
table (only when there is more than one), `json` prints `[{statement, columns: [{name, type}],
rows}]` with the type as the table names it, and `csv`, `ndjson` and `arrow` need one result
(`--statement <n>`). `--statement` checks the whole program, so an error in another statement
still stops the run, and runs only the chosen query (`Session::run_statement`); the line comes
from the new `QueryPlan::span` / `QueryResult::statement`. **`--format arrow`** writes the Arrow
IPC *file* format (what `.arrow` and Feather v2 readers open). **`--max-rows`** (default 100, 0 =
all) cuts only tables, after the whole result is collected, so the footer can say how many rows
were left out; `csv`, `json`, `ndjson` and `arrow` always hold every row. Nothing is written (and
no `--output` file created) when there are no results. A closed pipe (`ds run … | head`) exits 0.

### D-047 — `render` semantics and RenderSpec (M1-10)
The design review of M1-10 found LANGUAGE.md §6 too thin to implement without inventing rules, so
they are settled up front. **Resolved at compile time**: the compiler fills every default and puts
an explicit spec on the plan, so the CLI, web UI, VS Code and WASM never disagree on what a chart
plots. **Roles and types** (§6.2): every kind gets defaults (the old text covered four of nine);
defaults never reuse a column; `timespan` is not numeric for charts in M1 because frontends would
need a unit, and can be added later without breaking specs. *(Amended by D-073: `barchart`,
`columnchart` and `piechart` fall back to any remaining typed column: first `string`, else first
non-numeric typed column, else first numeric when another numeric column remains for y or
`ycolumns` is explicit.)* **KQL alignment** (checked against
Microsoft's render docs, 2026-11-21): y defaults to all numeric columns for bar, column and scatter
charts; `card` shows the first row and takes only `title`; `kind = unstacked` is `default`;
`piechart` takes `xtitle`, `ytitle` and `legend`. KQL kinds and properties DataScript lacks
(`anomalychart`, `ysplit`, `xaxis`, …) get a "not supported yet" message, not a did-you-mean.
**Deliberate ≠ KQL**, marked in §6: defaults by type rather than position (KQL's own pages
disagree on this), a `datetime` x for line and area charts, series from all string columns rather
than one (KQL silently drops the others), `series` not on `piechart`. **Properties are strict**: a property
that does not apply to the kind is an error (`DS5006`), not silently ignored as in KQL, so a typo'd
intent never draws a different chart than the user expects; values are bare column names, not
expressions. **Unknown columns reuse `DS1001`**, as D-046 reuses codes for the same problem.
**`render` only in query statements** (`DS5008`): elsewhere its chart could never be shown.
**`DS5001` once per program run**, not per query, so a script with five charts prints one line;
`render table` is drawn by every runtime and never gives it. **Golden and `explain` output** share
one summary line so plan and run cases agree. **JSON**: camelCase, absent rather than `null`,
additive only (ARCHITECTURE.md, "Render layer").

### D-048 — How the REPL keeps lets, submits input and reports errors (M1-12)
Settled before implementation so the task stays inside `datascript-cli`. **Lets are kept as
text**: each submission is checked and run as one program, the saved let statements followed by
the new input, and every diagnostic span is mapped back to the input it came from. Each input is its
own snippet (`<repl:N>`, lines from 1), so an error renders against what the user just typed, and
an error in a saved let (its file was deleted) against that let's own snippet. The alternative, a
compiler API taking earlier inputs as a prelude, is cleaner but changes `datascript-compiler` for
one frontend; the LSP and web UI work on whole documents and don't need it. *(Partly superseded by
D-064: the web UI, CLI, and LSP now share `StitchedProgram` in `datascript-compiler` for `.dsnb`
notebooks.)* **Saving**: an input's
lets are saved once it checks without errors, before its queries run; a check error saves nothing,
a runtime error or Ctrl-C undoes nothing. **Redefinition is allowed in the REPL** (≠ `DS1003` in
programs, LANGUAGE.md §2): a new `let x` removes the old one and every saved let that uses it,
transitively, with an info line naming them. Keeping the users and re-binding them to the new `x`
would need the new definition placed before them, where it may use names that don't exist yet;
silently keeping a stale value would be worse. Two `let x` in one input are still `DS1003`. Saved
scalar lets are evaluated per submission, so `ago(1d)` follows the clock (D-015 holds within one
submission). **Submit rule**: Enter submits complete input (judged with the lexer) that ends with
`;`, or any input on a blank line; meta commands submit on Enter. The old "continue while the line
ends with `|`" rule is dropped, because the usual style puts `|` at the start of the next line.
**Schemas are invalidated before every submission and `.schema`** (D-043), so no `.reload`.
**Meta command mistakes** are plain messages with a tip, like CLI misuse in D-046: there is no
program location, and the task owns no code block. **Piped stdin** runs the same loop without the
editor and exits 1 if any input failed, which gives end-to-end tests a way in. *(Design review of
M1-12, 2026-11-21.)*

*Implementation notes (M1-12, 2026-11-22).* **Dependencies**: `reedline` is pinned to 0.49,
the last release that builds on the workspace MSRV (1.94; 0.50 and later need 1.95), and
`nu-ansi-term` 0.50 is a third new dependency, because reedline 0.49 does not re-export the
`Style` type its highlighter API takes. **Ctrl-C**: checking and running are spawned on a worker
thread (`ReplSession::prepare` / `check_task` / `commit`, then `run_task` / `finish_run`), as in
`ds run`: polled inline on the main thread, a busy DataFusion query never let the `ctrl_c` race
fire. Aborting the task drops the query. **Warnings and infos about a saved let are not repeated**
on later submissions (they were shown when it was entered); errors in saved lets still are. The
**redefinition info line** only appears when users were removed; replacing a let nobody uses is
silent. **`.schema` diagnostics** render against an unnumbered `<repl>` snippet holding the meta
command, since meta commands don't count as inputs. **`.schema` and `.tables` print plain aligned
tables** without the type row of a result: they show text, not data. **`--table` and
`--max-rows` before a command** (`ds --table t=x.csv run …`) are a usage error with a tip; clap's
`args_conflicts_with_subcommands` would also reject the global `--color` there. In piped mode,
`.quit` stops reading and keeps the exit status so far.

### D-049 — M1 close-out: constant counts, check-time argument values, unicode widths (M1-13)
**Accepted.** Choices made while closing M1 against the ROADMAP:

- **`take`/`limit`/`top` counts** are a constant whole number of 0 or more: a literal or a scalar
  `let` bound to one, like render titles and paths (D-020). Anything else is `DS2050` (block
  DS2050–DS2059, reserved for M1-13), which says whether the count is a column, computed,
  negative or not a whole number. Before, every non-literal count was `DS9001` "not implemented
  yet", an internal-error code for what is a user mistake.
- **Constant arguments the language restricts are checked by the binder**: a regular expression
  (`matches regex`, `trim`, `extract`), a `datetime_part`/`datetime_diff` part, a
  `format_datetime` format and a `percentile` percentage. A bad constant is `DS4004` from `ds
  check`, pointing at the argument; a computed one is still `DS4004` when the query runs. The code
  stays `DS4004` so the error is the same whenever it is found. The rules live in
  `datascript_compiler::arg_values`, which the DataFusion engine also calls, so the two cannot
  disagree. The binder parses regexes with `regex-syntax` (the parser half of `regex`, which
  builds for wasm32); an engine may still reject a pattern that parses but is too large.
- **`DS2006` help** suggests a conversion only when it gives a value: never `toreal(timestamp)`
  (null, §7), never `todatetime(qty)`. A number where a `bool` is needed gets `x != 0`, as in
  `DS2001`; a number where a `timespan` is needed gets "write a timespan with its unit". When
  swapping two arguments makes the call type-check, the help says the arguments may be in the
  wrong order and offers the swap (`datetime_part(ts, 'year')`).
- **Signature notes** keep `where T is …` outside the code span, since it may name types in
  backticks: `` `min(x: T) -> T`, where T is a number, `string`, … ``.
- **Terminal widths** come from `unicode-width`: carets and table cells count CJK and most emoji
  as two columns and combining marks as none. Summing per-string widths also gets emoji ZWJ
  sequences right in the prefix before a caret; only the window cut from a very long line counts
  per character. No grapheme segmentation was needed. `datascript_diagnostics::text_width` is the
  one function both the renderer and the table formatter use.
- **SQL habits**: `LEFT JOIN t`, `FULL OUTER JOIN t`, `LEFT ANTI JOIN t`, … in operator position
  are `DS0105` with a fix to `join kind = …`; `CROSS JOIN` says there is none. `NULLS FIRST` in
  capitals is `DS0105` with a fix to lowercase, and the key still parses.
- **REPL** gets `.max-rows [n]`, and a cut table's footer names it instead of the startup flag.
*(M1-13, 2026-11-22.)*

### D-050 — No lint for `take` before `sort`; DS2101 retired
**Accepted.** M1-14 planned warning `DS2101` for `take`/`limit` followed later by `sort`. It is
dropped before it shipped:

- The pipe already says what happens: `take 10 | sort by x` reads as "take 10 rows, then sort
  them". The SQL habit (`ORDER BY … LIMIT`) leads people to `sort | take`, which is correct.
- The pattern is often intended: taking a few arbitrary rows and sorting them to look at them is
  normal exploration, and KQL does not warn on it. LANGUAGE.md already says `take` keeps no
  order unless it follows `sort`.
- As written it would also flag deterministic queries (`sort by a | take 10 | sort by b`), and
  fixing that still leaves false positives that make `--deny-warnings` a nuisance.

`DS2103` stays: `sort` defaulting to ascending is a silent difference from KQL (D-005), which
the pipe does not show. `DS2101` is retired, never to be reused. If users turn out to make this
mistake, a new opt-in lint gets a new code. *(2026-11-22.)*

### D-051 — What the M1-14 lints flag
**Accepted.** Lints run on the bound program, after the binder, from one table
(`datascript_compiler::lints::LINTS`) holding each code and default severity.

- **`DS2102`** checks only `where`, and folds only what is certain to be the same for every row:
  literals, casts, `not`, unary `-`, comparisons, `+ - *`, and `and`/`or` with LANGUAGE.md §4's
  null rules (`x > 0 or true` is true whatever `x` is). Columns never fold, so `x != x` and
  `x == x` do not warn (nulls). Function calls do not fold (`now()`, `rand()`). A scalar `let`
  does not fold either: `let includeAll = true; … | where includeAll or …` is a switch the user
  flips on purpose, and warning on it would make `--deny-warnings` a nuisance. A condition that
  folds to `null` (no rows) does not warn, because only a literal `null` reaches it and that
  already reads as "nothing".
- **`DS2103`** is reported once per `sort`, at its first key without a direction, with the other
  such keys as secondary labels; the one fix adds `asc` to all of them. `top` keys never warn.
*(M1-14, 2026-11-22.)*

### D-052 — How the language server checks documents (M3-01)
**Accepted.** `datascript-lsp` uses `tower-lsp-server` (and the `ls-types` it re-exports) with
incremental sync. It does not pick an engine; `ds lsp` passes a `Session` over DataFusion.

- **When it checks**: an opened document at once, a changed one after a 150 ms debounce. Each
  scheduled check gets a generation number; a check whose document changed meanwhile publishes
  nothing, and publishing holds the documents lock, so a stale result can never overwrite a newer
  one. A check is not cancelled when superseded: its schema reads still warm the cache.
- **Syntax first, without flicker**: the full check (`Session::check`) races a 50 ms grace. With
  warm schemas it wins and the editor sees one update. When schemas must still be read, the
  lexical and syntax diagnostics are published on their own, then the full set. Publishing syntax
  errors on every keystroke would make semantic errors blink out while typing.
- **Schema cache**: the server asks the client to watch `**/*` (dynamic registration of
  `workspace/didChangeWatchedFiles`), because any file can be a source (`read_csv('data.txt')`,
  globs, a file that does not exist yet). A change to anything but a `.ds` script clears the whole
  cache (`invalidate_schemas`) and re-checks open documents. Mapping one changed file to the
  `SourceRef`s it affects would need glob matching against every base directory, for little gain:
  the next check reads only what open documents use. Clients that cannot register watchers get no
  invalidation until the server restarts.
- **Conversion**: positions are UTF-16 (D-025). The message carries the help and note lines as the
  terminal prints them (`help: …`), since editors show only the message. The primary label (when
  it says something) and secondary labels become related information. The code description links
  to `codes::docs_url`, the DIAGNOSTICS.md code registry until M2-08's pages exist.
- **Line breaks**: `SourceFile` now ends a line at `\n`, `\r\n` or a lone `\r`, as the LSP and
  the parser do, so positions agree everywhere (until now a lone `\r` was not a line break).
- **Base directory**: a `file:` document's directory; for other documents (`untitled:`), the first
  workspace folder, else the server's working directory.
*(M3-01, 2026-11-22.)*

### D-053 — The VS Code extension: trust, grammar and tests (M3-04)
**Accepted.**

- **Syntax-only mode**: the client sends `initializationOptions: { "syntaxOnly": true }` when
  the workspace is not trusted. The server then publishes only `parse` diagnostics, never calls
  `Session::check`, registers no file watcher and ignores watched-file changes, so it reads no
  file. A flag at startup, rather than a setting the client can flip, keeps the server simple: the
  client restarts the server when trust is granted. Unknown options and options of the wrong type
  are ignored, so an older client and a newer server still work together.
- **Restricted settings**: `datascript.server.path` and `datascript.server.extraArgs` are
  `restrictedConfigurations`, so VS Code ignores their workspace values in an untrusted folder.
  Otherwise opening a folder could run any program it names.
- **The grammar follows the lexer, and a test checks it**: the Rust test
  `datascript-syntax/tests/textmate_tokens.rs` writes the lexer's tokens for the fixture files
  `editors/vscode/test/grammar/*.ds` to `tokens.json` (UTF-16 columns, split per line) and
  fails if the fixtures miss a token kind. The extension's grammar test runs VS Code's tokenizer
  (`vscode-textmate` with `vscode-oniguruma`) over the same files and checks that every character
  of every token carries the scope its kind maps to. A hand-written scope assertion per fixture
  line (`vscode-tmgrammar-test`) would cover only what someone thought to assert, and would not
  catch the grammar drifting when the lexer changes.
- **Operator names**: right after `|` and any trivia, also across lines, the first identifier is
  the operator name. Like the parser, the grammar joins only the known hyphenated names, and only
  when the three tokens are adjacent (D-026). Other contextual keywords (`by`, `asc`, `has`, …)
  are scoped wherever they appear. Semantic tokens (M3-03) can correct the rare column called `by`.
- **Extension tests** run VS Code twice: with `--disable-workspace-trust`, and with trust enabled
  and the folder untrusted (Restricted Mode, no startup prompt). `@vscode/test-electron`'s
  `runTests` always disables trust, so the runner uses its download and starts VS Code itself.
  VS Code has no API to grant trust, so the restart on trust is not tested end to end.
- **Packaging**: esbuild bundles the client into `dist/extension.js`, so the `.vsix` ships no
  `node_modules`. The server is not bundled yet: `datascript.server.path` (default `ds` on
  `PATH`) names it. Bundling platform binaries is M6-02's.
*(M3-04, 2026-11-22.)*

### D-054 — VS Code Run prints CLI output first; the results panel comes later
**Accepted.**

- **First, text in a terminal**: M3-05 shows a Run result the way `ds run --format table`
  prints it, in a terminal, instead of waiting for the `web/` grid (M4-02) and charts (M4-03).
  The results panel moves to M3-06. Charts are not drawn until then; the output says so, as the
  CLI does.
- **Through the language server, not by starting `ds run`**: Run must use unsaved edits. The
  server already holds each open document's current text and a warm schema cache, publishes
  diagnostics and supports request cancellation. `ds run -` could read the text from stdin, but
  its errors would name `<stdin>`, relative paths would resolve against the working directory, and
  `ds run` has no machine-readable diagnostics, so it would need two new flags and a process per
  run. The custom `datascript/run` request returns the text the CLI would print, made by the same
  code; M3-06 adds a data format to the same request.
*(Planning, 2026-11-22.)*

### D-055 — How `ds run` and the REPL stream results (M2-11)
**Accepted.**

- **One streaming API for every frontend.** `Session::start(src, file, ctx)` checks and plans
  once and returns a `RunStream`: the diagnostics `run` would give before running (warnings,
  `DS0004`, or the errors that stop it), the selected `QueryPlan`s (`select(index)` replaces
  `run_statement`), and `next_query()`, which starts one query and hands back a `QueryStream`
  (schema, `render` spec, spans and a `BatchStream`). It owns its engine handle and context, so
  it is `Send` on native targets and can move into a spawned task (the REPL, and M4-10's
  WebSocket). `Session::run` is now `start` plus `QueryStream::collect`, so golden tests are
  unchanged. **Panic boundary**: checking and `Engine::execute` run under `catch_panic_async`,
  and each batch stream is wrapped so a panic while producing a batch becomes a `DS9001` item
  that ends the stream.
- **Tables buffer up to `--max-rows` rows**, print them at once, then count what is left only
  while it is cheap: at most 10,000 more rows are read (not kept). If the result ends within that
  budget, the footer is unchanged: `… 48 more rows (show them with --max-rows 50)`. Otherwise
  reading stops, which cancels the query, and the footer says
  `… at least 16381 more rows (show them all with --max-rows 0)` (`.max-rows 0` in the REPL).
  The count is a lower bound because rows arrive in whole batches. Counting without a budget
  would keep memory flat but run the whole query; dropping the count entirely would change every
  existing footer.
- **CSV, NDJSON, Arrow and JSON are written batch by batch**, byte for byte as before (checked
  against the M1 binary over every fixture). JSON writes each result's
  `{"statement", "columns"` head with `serde_json` and then the rows, so the bytes match the
  collected document.
- **A runtime error no longer hides earlier output.** Results already written stay written; the
  error is reported after them and the exit code is 1. A query that fails on its first batch
  writes nothing for itself, and `--output` is not created until the first result has something
  to write, so a run that fails before any output still creates no file. A cut table stops
  reading, so an error past its last counted row is never seen: the program is only run as far
  as needed to show what was asked.
- **`DS5001` is given before anything runs**, from the plans' `render` specs, so it comes out
  ahead of the tables in `ds run` (in the REPL, after them, with the other run diagnostics). It is
  given even when a later runtime error stops the program.
- **Ctrl-C** is unchanged: the program runs on a worker task, exiting (or aborting the REPL's
  task) drops the `RunStream`, which cancels the query, and `ds run` exits 130.
*(M2-11, 2026-11-22.)*

### D-056 — How VS Code Run works (M3-05)
**Accepted.**

- **One printer.** The code that prints a run's results (`stream_results`, the table footer,
  `DS5001`) moved from the CLI to `datascript_engine::printer`, so `ds run`, the REPL and
  `datascript/run` print through the same function. `datascript/run` returns
  `{ output, failed }`: the check's diagnostics, the tables and the runtime error, rendered with
  the renderer `ds run` uses on a terminal (`Renderer::terminal(color)`), in the order `ds run`
  writes them to standard error and standard output. `failed` is what makes `ds run` exit 1. The
  table footer says `--max-rows`, as `ds run`'s does; the editor's setting
  `datascript.run.maxRows` maps to it. A parity test runs both through the `ds` binary
  (`crates/datascript-cli/tests/lsp_run.rs`), since the LSP crate cannot run the CLI.
- **Names.** Diagnostics name the document by its path relative to the workspace folder, as
  `ds run` run from that folder does; a file outside it by its full path; an untitled document by
  its URI.
- **The query runs on its own task.** tower-lsp-server reads, dispatches and answers messages on
  one task, and polls request futures there. A query that computes for a long stretch between
  yields (DataFusion yields every 128 batches) would hold up every message, `$/cancelRequest`
  included: cancelling over stdio did nothing until the query ended. The handler spawns the run
  and aborts the task when it is dropped, so a cancelled query is dropped at its next yield and
  the reply is immediate.
- **Runtime errors** are published after the check's diagnostics for the text that ran, and
  cleared on the next edit (the check after it publishes without them). A run of a text that was
  edited meanwhile publishes nothing.
- **CodeLens**: "▶ Run" over each query statement and "▶ Run file" next to the first one when
  there are several. A lens's range is its whole statement, so the client finds the statement at
  the cursor from the lenses. A syntax-only server returns no lenses and refuses
  `datascript/run` (`RequestFailed`, -32803); the client also hides lenses and refuses to run
  while the workspace is untrusted.
- **No folder open**: an untitled document resolves relative paths against the workspace folder,
  or else the server's working directory. The VS Code client starts the server in the first
  workspace folder, or else in the home directory, so with no folder `from 'data.csv'` reads
  `~/data.csv`. Refusing to run would also have been possible, but a scratch query over an
  absolute path is a reasonable thing to do with no folder open.
- **Cancellation** in VS Code: Ctrl+C in the "DataScript" terminal, closing it, or running the
  same document again cancels the request.
*(M3-05, 2026-11-22.)*

### D-057 — Completion, hover and signature help (M3-02)
**Accepted.**

- **Where**: `datascript_compiler::ide`, so every frontend gives the same answers. Signatures:
  `complete` / `hover` / `signature_help(src: &SourceFile, analysis: &Analysis, offset: usize)`.
  ARCHITECTURE.md sketched `complete(&Analysis, offset)`, but an `Analysis` holds no text or tree,
  and keeping the tree in it would make every `check` result carry it for the few callers that
  want it. Parsing again is cheap; the caller must pass the text it checked.
- **Context from the token before the word.** In incomplete code the word being typed often
  lands in an `ERROR` node, while the tokens before it parsed normally, so the context (after
  `|`, after `from`, inside `with (`, a reader's options, after a complete expression…) is read
  from the previous token and its ancestors. Columns are the output of the stage before the
  cursor's operator, found in `Analysis::stage_schemas` by span.
- **Items are not filtered** by what is typed; editors filter and rank fuzzily. The order is:
  columns (in table order), properties, values, tables, scalar `let`s, functions, operators,
  keywords.
- **Files**: the compiler reads no files, so it returns `Completions::files` (the directory typed
  so far, and whether the cursor is inside quotes) and the frontend lists that directory: data
  files with a known format, and folders. Outside a string the names are inserted quoted.
- **The LSP checks afresh for each request** (`Session::check`, warm schemas make it ~1 ms), since
  completion usually comes right after an edit, before the debounced check. A syntax-only server
  checks with `NoSchemas` and lists no files: keywords, operators, functions and `let` names, no
  columns (D-053). Every call into the compiler is behind `catch_panic`; a crash is logged to the
  client and the request answers nothing.
- **Not offered yet**: host tables (no input for them; M4-04), columns made by earlier `extend`
  items and `$left.`/`$right.` (M3-03).
*(M3-02, 2026-11-22.)*

### D-058 — Spec/code mismatches from the docs review (M2-14)
**Accepted.**

- **A glob's format comes from the pattern's extension.** LANGUAGE.md said all matches must
  share a format, as if the matches decided it. The compiler reads no files (ARCHITECTURE.md), and
  it needs the format before asking the provider (to report `DS4001` for a format the engine
  cannot read), so it cannot look at the matches. `'logs/*'` stays `DS3002`, now labelled "the
  pattern has no known extension", and its help already offers `read_csv('logs/*')`. A pattern
  with an extension (`'logs/*.csv'`) only matches files of that format, so the old rule holds.
- **CSV `delimiter`, `quote` and `escape` are one ASCII character.** The engine splits on single
  bytes, so a non-ASCII character such as `§` read with half a UTF-8 sequence. The binder now
  rejects it with the existing `DS2041` "must be a single character", labelled with why.
- **`timespan / real` truncates toward zero**, as the spec said and like `timespan / long`; it used
  to round (`5us / 2.0` was `3us`, now `2us`). `timespan * real` still rounds. A timespan divided by
  zero, `0` or `0.0`, is `DS4003` "timespan division by zero" (it used to be an overflow for `0.0`
  and suggested converting to `real` for `0`, which a timespan cannot do).
- **Short-form timespan fractions use every digit**, then truncate to µs. The lexer kept nine
  fraction digits whatever the unit, so `0.0000000005d` (43.2 µs) read as zero.
- **Arrow `Null` columns are `string`** in `from_arrow_source` too, as §5.1 says; the DataFusion
  glob merge still checks for `Null` first so it takes the other files' type (D-044).
- **Doc-only fixes:** a constant `matches regex` pattern is reported by `ds check` (D-049), and the
  `"1" + 1` help suggests `toreal()` (`tolong()` for `%`), since a string column may hold `"1.5"`.
*(M2-14, 2026-11-22.)*

### D-059 — Optional trailing commas in lists (M2-19)
**Accepted.** Every comma-separated list in DataScript accepts an optional trailing `,` (**≠ KQL**;
KQL rejects trailing commas, so queries that use them cannot be pasted verbatim into Kusto).

- **Rationale.** During interactive exploration, users routinely comment out the last line or
  reorder items in multi-line `project`, `extend`, `summarize`, `case(...)`, and
  `render ... with (...)` clauses. Accepting optional trailing commas removes edit friction and
  keeps diffs single-line.
- **List positions covered.**
  - Delimited `(...)` lists: function and reader call arguments, `in (...)` value lists, and
    `render ... with (...)` property lists (including after a multi-value property such as
    `ycolumns = a, b,`).
  - Operator lists terminated by `|`, `;`, `)`, or EOF: `project`, `extend`, `project-away`,
    `project-rename`, `distinct <cols>`, `sort by` / `order by`, `join ... on`, and `union`.
  - `summarize` lists: both the aggregate list before `by` and the grouping key list after `by`.
    A comma before `by = expr` is not trailing, preserving a column named `by` (matching
    `Parser::at_by`).
  - Whitespace and comments after a trailing comma are ignored automatically because the parser
    operates on significant tokens.
- **Statement-boundary recovery.** A trailing `,` before `let` (when not `let =`, which remains
  `DS0126`) or a line-initial statement-starting `from` at depth 0 (D-037) ends the list so
  `from 'a.csv' | project a,\nfrom 'b.csv'` and `from 'a.csv' | project a,\nlet x = 1` recover
  cleanly as `DS0106` (missing `;`) while keeping `a,\nb`, `a,\nfrom | ...`, `a,\nfrom - 1`, and
  `f(a,\nfrom 'b.csv')` as list continuations.
- **Non-lists and malformed commas stay errors.** Empty-list commas (`(,)`), leading commas
  (`, a`), consecutive commas (`a,, b`, `a,,`), and non-list constructs (`where a, b` `DS0115`,
  `where a,` `DS0101`, `top 5 by amount desc,` `DS0101`, `take 5,` `DS0101`, `between (1 .. 10,)`
  `DS0101`, `(a,)` `DS0101`, `a[0,]` `DS0101`, `distinct *,` `DS0116`, and `long(null,)` `DS0101`)
  remain syntax errors. `at_typed_null` matches `type(null,)` directly so `long(null,)` reports
  `DS0101` instead of falling through to a call and reporting `DS1004` ("unknown function `long`").
- **`DS0127` retired.** `DS0127` (trailing comma at the end of a list) is retired (`CodeStatus::Retired`,
  no constant, `severity: None`), never to be reused.
*(M2-19, 2026-11-22.)*

### D-060 — Quick fixes, `let` navigation, document symbols and semantic tokens (M3-03)
**Accepted.**

- **Shared in `datascript_compiler::ide` with `Option<&Analysis>`.** `goto_definition`,
  `references`, `prepare_rename`, `rename`, `document_symbols` and `semantic_tokens` live in the
  compiler so the LSP, `ds ui` and WASM give the same answers. Each takes `Option<&Analysis>`:
  with `None` (syntax-only mode, D-053) document symbols, semantic tokens and no-column `let`
  positions (`let` RHS, `from`, `join` right, `union`, `take`, `top` count, scalar `render`
  properties) work from the syntax tree alone and read no files. In row-expression positions where
  columns win over scalar `let`s (D-038), a name resolves to a `let` only when the operator's input
  columns are known and do not contain it: when schemas are unavailable (syntax-only mode, or a
  missing/unreadable source), those ambiguous sites are excluded from `goto_definition`,
  `references` and `semantic_tokens` (`readonly`) so real columns are never mistaken for `let`s,
  and `prepare_rename` / `rename` refuse rather than risk rewriting column references.
- **Quick-fix code actions.** `textDocument/codeAction` checks the document's diagnostics whose
  primary span overlaps the requested range (only lexical and syntax diagnostics in syntax-only
  mode). `MachineApplicable` suggestions become preferred quick fixes (`isPreferred: true`);
  `MaybeIncorrect` suggestions become non-preferred quick fixes (`isPreferred: false`), so the
  user can still pick ambiguous rewrites such as `DS0106`'s `,` vs `;` or `DS3002`'s
  `read_csv(...)` manually without auto-fix applying them. `HasPlaceholders` is skipped.
- **`let` rename validation, quoting and LSP request errors.** Renaming a `let` to a name with
  spaces or a reserved word quotes it with `['...']` (`display_name`); an already-quoted `['...']`
  name is accepted too. Empty names, control characters/line breaks, collisions with another `let`
  in the same document (`DS1003`), collisions with an in-scope column at any row-expression
  reference (including columns made by earlier `extend` items, D-038/D-040), and ambiguous
  unknown-schema row-expression sites are rejected with `InvalidParams`. Duplicate `let`
  definitions are never merged into the first binding's references. LSP request-level refusals
  (`prepareRename`/`rename` `ResponseError`s) carry plain one-line messages in DataScript's house
  style rather than full `Diagnostic` structs, because JSON-RPC errors have no diagnostic span or
  label structure.
- **Document symbols.** Top-level `let` statements (`VARIABLE` for scalar, `STRUCT` for tabular,
  matching completion) and query statements (`OBJECT`, named `query 1`, `query 2`, … with a
  single-line source preview in `detail`).
- **Semantic tokens and TextMate alignment.** The legend uses standard LSP token types (`comment`,
  `keyword`, `operator`, `enumMember`, `function`, `type`, `variable`, `property`, `number`,
  `string`) and modifiers (`declaration`, `readonly`, `defaultLibrary`). `editors/vscode/package.json`
  maps them via `semanticTokenScopes` onto the TextMate scopes in `datascript.tmLanguage.json`
  (`keyword.defaultLibrary` → `keyword.control.operator.datascript`, `keyword.declaration` →
  `storage.type.let.datascript`, `variable` → `variable.other.datascript`,
  `variable.defaultLibrary` → `variable.language.datascript`, `function` →
  `entity.name.function.datascript`, …) so themes color both identically, while contextual keywords
  (`by`, `on`, `has`, `in`, `kind`, `from`, …) used as column or `let` names get `variable`.
  Multi-line tokens (such as block comments) are split per line when delta-encoding for the LSP.
- **`extend` prior items and broken subqueries.** `bind_extend` records the cumulative schema
  after each bound `extend` item in `Analysis::stage_schemas` so `Doc::columns_at` resolves prior
  items without walking the HIR. When a trailing syntax error marks an `extend` or parenthesized
  subquery broken, the binder still binds complete items / the inner pipeline under a
  diagnostic-suppressing guard to populate `stage_schemas`, then returns `Op::Error` /
  `Source::Error` so lints never fire inside syntactically broken nodes.
*(M3-03, 2026-11-27.)*

### D-061 — Custom JSON/NDJSON reader with `arrow.json` columns (M2-33)
**Accepted.** DataFusion's built-in `JsonFormat` delegates to `arrow-json`'s strict recursive
schema inference and `ReaderBuilder`, which fails on heterogeneous nested fields and creates a
static Arrow `Struct` child for every key in map-like objects. `datascript-datafusion` replaces it
with its own streaming JSON/NDJSON `FileFormat` and `FileSource` (`json.rs`):

- **Top-level inference lattice.** Up to `infer_rows` records (default 1,000, configurable via
  `read_json(..., infer_rows = n)`) are sampled from **each file**. Each column's type is the
  lattice join of its sampled values: `Null` is bottom; `Int64` + `Float64` → `Float64`;
  consistent scalars infer `Boolean`, `Int64`, `Float64`, or `Utf8`; objects, arrays, and any
  other mix (including mixed scalars such as `Int64` + `Utf8` or `Boolean` + `Utf8`) infer
  `Utf8` with canonical extension type `arrow.json` (preserving JSON types losslessly for M2
  `dynamic`). Keys first seen past `infer_rows` are dropped silently.
- **Number edge cases.** A JSON number infers `Int64` only if it is an integer in `i64::MIN..=i64::MAX`
  with no fraction or exponent; `1.0` and `1e3` infer `Float64`. Unlike `arrow-json`, integers
  outside `i64` (such as `u64` IDs) and numbers whose magnitude overflows `f64` (such as `1e400`)
  infer `Utf8` + `arrow.json`, keeping their exact digits instead of rounding or storing infinity.
  **Accepted rounding:** in-range `i64` integers beyond ±2^53 lose precision when placed in a
  `Float64` column (`Int64` + `Float64` in a sample or an in-range integer past `infer_rows` in a
  `Float64` column); integer-only columns stay `Int64` and exact.
- **All-null columns.** `Null` is bottom during the join so another file's type wins. A column
  that is all `null` in every file's sample becomes `Utf8` + `arrow.json` (not `string` as for
  CSV, amending D-044), so objects or scalars past `infer_rows` are stored losslessly.
- **One schema per JSON source (never `DS3005`).** A JSON glob's schema is the same lattice join
  taken over every file's sample (columns in order of first appearance, files in path order).
  JSON sources skip `sources.rs::merge` entirely, never report `DS3005`, and read the whole glob
  through one `ListingTable` without post-read casts (amending D-044). Every file is decoded
  directly into the joined target schema by key name.
- **Layout detection and UTF-8 BOM.** A leading UTF-8 BOM (`EF BB BF`) is skipped before layout
  detection and decoding. Auto-detected `.json` sources (and `*.json` globs) detect JSON array vs.
  NDJSON **per file** through `ObjectStore` (no `std::fs` call in layout detection), so a `*.json`
  glob mixing NDJSON and array files reads each file in its own layout. Explicit `format = "ndjson"`
  / `"array"` and `.ndjson`/`.jsonl` apply to every file.
- **Duplicate keys and `arrow.json` encoding.** Duplicate keys within one top-level object follow
  **last wins** (matching `serde_json` and `JSON.parse`). Inside `arrow.json` columns, every
  non-null value is stored as raw JSON text: strings with quotes, numbers/booleans as written, and
  objects/arrays with insignificant JSON whitespace removed outside string literals. Escapes,
  number spelling, key order, and nested duplicate keys are kept as written; M2-03 `dynamic`
  equality, grouping, and duplicate-key resolution must therefore operate on parsed or
  canonicalized values rather than raw text (since `"\u00e9"` and `"é"` are stored differently).
  *(D-075 rejects `dynamic` in `summarize by`, `distinct`, `join on`, and `dcount`, so
  canonicalization applies to `==`/`!=`/`in`, duplicate-key resolution, and M2-35's `make_set`.)*
- **Strict type-check table, independent of projection.** The decoder never coerces silently:
  `Boolean` accepts only `true`/`false`; `Int64` only in-range integers without fraction/exponent;
  `Float64` only in-range integers and finite floats (rejecting out-of-`i64` integers and
  `f64`-overflowing numbers to stay consistent with inference); plain `Utf8` only strings;
  `Utf8` + `arrow.json` anything; `null` is accepted everywhere. `FileSource::try_pushdown_projection`
  skips building Arrow arrays and stripping whitespace for unprojected columns, but every column
  in the target schema is still type-checked on every record (including for `count`). Unlike DuckDB,
  whether a file reads never depends on which columns the query projects; `read_json(...,
  infer_rows = n)` is the escape hatch.
- **Files read whole.** `DataScriptJsonSource::supports_repartitioning` returns `false` so
  DataFusion never splits large uncompressed files into byte ranges: JSON arrays cannot start
  mid-file, and NDJSON needs 1-based line numbers from byte 0 for structured `JsonReadError`
  diagnostics (M2-34, M2-12). Parallelism across the files of a glob is unaffected.
*(M2-33, 2026-11-28.)*

### D-062 — `describe` operator and snake_case summary columns (M2-23)
**Accepted.** DataScript adds a `describe` operator (**≠ KQL**) that summarizes every input column
with statistics, following pandas/Polars `describe()` and DuckDB's `SUMMARIZE` rather than SQL
`DESCRIBE` (metadata only, which DataScript calls `getschema`). Because SQL users may expect
`describe` to be metadata-only, LANGUAGE.md, completion, hover, and REPL `.help` explicitly state
that `describe` reads every row and point to `getschema` for metadata without reading data.

- **Output schema and snake_case naming exception.** Every other generated column name in
  DataScript is PascalCase following KQL (`Count`, `ColumnName`, `ColumnOrdinal`, `DataType`,
  `Column1`). DataScript-only summary operators inspired by DuckDB and pandas (`describe`, and
  later `output` in M2-25) deliberately use `snake_case`: `column_name: string`,
  `column_type: string`, `count: long`, `null_percentage: real`, `approx_unique: long`,
  `min: string`, `max: string`, `avg: real`, `std: real`, `q25: string`, `q50: string`,
  `q75: string`. LANGUAGE.md §3.3 records this convention so later operators follow the family
  they belong to.
- **Per-type statistics and formatting.** `min`, `max`, `q25`, `q50` and `q75` hold values of
  different types across rows, so they are `string` columns formatted the way `tostring` formats
  them (not `dynamic`, keeping `describe` independent of M2-03). Numeric quartiles (`q25`, `q50`,
  `q75`), including for `int` and `long` columns, are continuous interpolated `real` values
  formatted with `tostring` (so whole-number quartiles print without `.0` and fractional quartiles
  print with decimals, matching pandas `describe()`). `avg` and `std` have type `real`
  and apply to numbers only (`int`, `long`, `real`); `datetime`, `timespan`, `string` and `bool`
  report `null` for `avg` and `std`. `std` is the sample standard deviation (matching `stdev`),
  returning `null` for fewer than 2 non-null values. On an empty input (0 rows), `null_percentage`
  is `null` (never `NaN`), and `count` and `approx_unique` are `0`. Columns with no DataScript type
  (`DS2008`, such as `Binary` or M1 `arrow.json`) appear with `column_type` matching `getschema`'s
  `DataType` and only `count` and `null_percentage` populated.
- **Approximate distinct and hybrid quantiles.** `approx_unique` uses DataFusion's HyperLogLog
  (`approx_distinct`, 16,384 registers, fixed seed 0, commutative/associative register max).
  Because DataFusion 55's `approx_distinct` does not implement `Float64`, `real` columns are mapped
  through a canonical 64-bit integer key (`-0.0` → `+0.0`, canonical `NaN`). `approx_unique` is
  deterministic across runs and `target_partitions` settings; on small fixtures (`orders.csv`,
  `all_types.parquet`) it is exact, though golden cases should rely on determinism rather than
  exactness at arbitrary cardinalities (standard error ~0.81%). For `q25`–`q75`, DataFusion 55's
  `TDigest::estimate_quantile` overshoots and clamps on small uneven sets where each value is its
  own weight-1 centroid (for example, `[-5s, 0, 90m, 1d]` produced `q50 = 0` instead of `45m`).
  `describe` therefore uses a hybrid UDAF (`DescribeQuantile`): it buffers up to 2,048 non-null
  `f64` values (16 KiB per accumulator, matching one HLL sketch) and computes exact continuous
  linear-interpolated quantiles (SQL `PERCENTILE_CONT`), spilling seamlessly into DataFusion's
  bounded-memory t-digest (`ApproxPercentileAccumulator`) once a column exceeds 2,048 non-null
  values (during either `update_batch` or `merge_batch`). `datetime` and `timespan` quartiles go
  through microsecond `i64` → `f64` → rounded `i64` formatted as `tostring`. Golden tests run
  single-partition (D-017), so outputs are deterministic both below and above the threshold.
- **IR, capabilities, row order and lowering.** `describe` has its own IR node
  (`PlanNode::Describe`) and `Capabilities::describe` (`DS4001`), so `explain` shows it as one
  step and future SQL backends (M6-03) can lower it to DuckDB's `SUMMARIZE`. Rows come out in
  input-column order, so `describe` defines row order (LANGUAGE.md §3.4 and the golden driver's
  `output_order_defined`). The DataFusion backend lowers it as a single global aggregate pass
  followed by an unpivot (`Values` × `CrossJoin` + `CASE` + `Sort` by column index), never one
  scan per column.
- **Arguments and REPL.** `describe` takes no arguments (`DS0290`, from M2-23's DS0290–DS0294
  block); a column-subset form (`describe a, b`) is left as a follow-up if wanted. When the argument looks like a table source (a string literal or reader call), `DS0290` help
  suggests `from <arg> | describe` (and `.describe <arg>` in the REPL). In the REPL,
  `.describe <source>` prepares `from <source> | describe` via `MetaAction::Run` (separate from
  `MetaOutcome` so `Printer::meta` cannot receive it) and executes it on the normal worker-thread
  query path so Ctrl-C cancels it like any query, while `.schema` stays the cheap metadata-only
  command.
*(M2-23, 2026-11-28.)*

*Superseded in part by D-072:* every generated column name is now snake_case, so the PascalCase
names above and the per-family exception no longer apply.

### D-063 — Web front-end stack: React, Vite, Tailwind CSS, CodeMirror 6, Apache ECharts
**Accepted.** Closes Q-002. The shared `web/` SPA (used by `ds ui`, the M5 WASM playground,
M3-06's VS Code results panel via component reuse, and a potential future Tauri desktop shell)
standardizes on:
- **React + TypeScript + Vite + Tailwind CSS**: the React runtime (~45 KB gzipped) is negligible
  next to CodeMirror, ECharts, and the WASM engine (size not yet measured; M5-01), and provides the strongest ecosystem for
  virtualized grids (`@tanstack/react-virtual`), drag-and-drop cell reordering, and accessible UI
  primitives.
- **CodeMirror 6**: lightweight, multi-instance friendly for notebooks, and small enough for WASM.
- **Apache ECharts** (tree-shaken modules; Canvas renderer on screen, `SVGRenderer` off-screen for
  SVG download): covers all 9 `RenderSpec` kinds (with a custom
  KPI card component for `card`), handles large point counts and interactive zoom, exports
  PNG/SVG, and supports matching dark/light themes.
- **Desktop readiness**: all UI state talks through a typed `Runtime` interface (`ServerRuntime`,
  `WasmRuntime`, and later `TauriRuntime` wrapping Rust's `Session` natively with no Electron
  overhead; D-080 refines the desktop plan: Phase 1 reuses `ServerRuntime`). See
  [WEB_UI.md §6](WEB_UI.md#6-architecture-stack--multi-target-reuse).
*(Web UI design session, 2026-11-27.)*

### D-064 — Notebook-first local web UI with `.dsnb` source-only Markdown format
**Accepted.** `ds ui` is a notebook-first local data workbench rather than a single scratch query
box (full specification in [WEB_UI.md](WEB_UI.md); language rules in
[LANGUAGE.md §2.1](LANGUAGE.md#21-notebooks-dsnb)). Key choices:
- **Single canonical `.dsnb` format & parser**: strictly source-only plain-text Markdown (no
  persisted cell metadata in v1, no cached outputs on disk; optional local caching under the user's
  OS cache dir / WASM `IndexedDB` is deferred to M4-07). A small, dependency-free CommonMark
  top-level fence scanner/serializer (M4-13) and `StitchedProgram` (M4-08) live in `datascript-compiler` (
  `wasm32`-compatible), reused across `datascript-server`, `ds run`/`ds check`/`ds lsp` (M4-06),
  `datascript-cli` (`ReplProgram`), and `datascript-wasm` (M5) — `web/` consumes structured cells
  via `Runtime` and never duplicates the parser; saves are lossless through a server-side content
  diff against the on-disk file (unchanged cells keep their bytes; no cell IDs on the wire).
  Supersedes D-048's note that the web UI does not need a shared stitcher.
- **Cross-cell `let` scope & `DS1085`**: top-to-bottom lexical order keeping `DS1003` no-shadowing
  (D-007) so `.dsnb` notebooks stay 1:1 with `.ds` scripts. Live `POST /api/check` checks the whole
  notebook in one pass; single-cell runs, exports and IDE requests prepend **every** upstream `let`
  (the same `let`s live check binds), and `StitchedProgram` emits one `DS1085` when an upstream
  `let` has an error, instead of repeating upstream errors. Warnings and upstream queries do not
  block. M4 v1 was deliberately coarse (blocking on any broken upstream `let`); **amended by
  D-076 (M4-11)** to block only on upstream `let`s the target cell actually uses (directly or
  through a chain) plus unsplit upstream cells. The rule and the diagnostic's shape are defined
  once in [WEB_UI.md §3](WEB_UI.md#upstream-let-prepending--ds1085). Lazy
  `let` re-scans are surfaced via distinct `SourceRef` counts (`PlanNode::Scan`) per result;
  `let`-only validation suppresses `DS0004`.
- **Auth, persistence, CSP & workspace safety**: `ds ui` exchanges the launch `?token=` for an
  `HttpOnly; SameSite=Strict` cookie holding a separate random session id, named per port
  (`ds_session_<port>`) because cookies are shared across ports on `127.0.0.1` (so reloads stay
  signed in and two `ds ui` instances don't sign each other out), sends a strict CSP header, stores
  per-root preferences in the user's OS config dir (`dirs::config_dir()`) so `ds ui`'s random port
  never resets settings, saves files atomically (per-path lock + temp file + `sync_all` + rename),
  and inserts paths relative to the active notebook's parent directory. The workspace file API
  never writes or deletes data files and rejects in-root symlink components
  ([WEB_UI.md §4.1](WEB_UI.md#41-left-pane--working-directory-tree--attached-tables),
  [§6](WEB_UI.md#server-auth-csp--api-contract-datascript-server-m4-01-m4-10-m4-14-m4-04--m4-16)).
- **Staged delivery & shortcuts**: M4 v1 (`M4-08`, `M4-13`, `M4-12`, `M4-01`, `M4-10`, `M4-02`,
  `M4-15`, `M4-32`, `M4-09`, `M4-03`, `M4-04`, `M4-33`, `M4-14`) ships a single-notebook view, read-only tree + atomic `.dsnb` creation, Scratchpad quick
  previews, grid + ECharts (plain table queries stay in Table view by default with a **Visualize**
  helper appending `| render ...`), auto-save with `409` conflicts, and a right-hand inspector
  starting collapsed by default. Cell Command Mode, Command Palette (`Cmd/Ctrl+K` primary), and
  Quick Open follow in `M4-05` ([WEB_UI.md §5](WEB_UI.md#5-keyboard-shortcuts--command-mode));
  atomic no-clobber rename (`rustix` / `MoveFileExW`) & verify-then-delete folder removal in
  `M4-16`; multi-file tabs & pinning and Outline/Scope tabs in `M4-17`.
*(Web UI design session, 2026-11-27.)*

### D-065 — Multi-statement cells use compact result sub-tabs
**Accepted.** Closes Q-004. Running a DataScript cell (or `.ds` script / VS Code M3-06 run) executes
all query statements in that cell and displays compact result sub-tabs (`Result 1`, `Result 2`, …,
using each query's `render` title when present) whenever a run produces more than one output. A
secondary shortcut (`Cmd/Ctrl+Alt+Enter`, plus cell gutter action) runs only the statement at the
cursor. `let`-only cells validate bindings (suppressing `DS0004`) and display a compact confirmation
line rather than an empty grid.
*(Web UI design session, 2026-11-27.)*

### D-066 — UI result display cap of 10,000 rows with full streaming export
**Accepted.** Closes Q-007. Interactive UI runtimes (`ds ui`, VS Code M3-06 results panel, and WASM
M5) cap streamed results at `10_000` rows by default (configurable per workspace root in the user's
OS config dir for `ds ui` or `localStorage` for WASM, plus per-run override), enforced on streaming
runs via a row-limiting helper in `datascript-engine` that slices the final batch and drops the
stream to cancel execution. The helper is extracted from `ResultStream::collect`, which then calls
it, so there is one truncation implementation (D-043). When truncated, the runtime emits `DS4060`, client-side grid
sorting and Result Profiler stats label `"of first {N} rows"` using the run's actual `rowLimit`,
column headers offer **Sort in query** (`| sort by <col> desc/asc`, inserted before any trailing
`| render ...` or updating an existing `sort` in place), and the footer offers one-click **Export
full result**. Exports send the immutable run-time cell snapshot (re-executing the cell-relative
`statementIndex` with the original `now_micros` clock per D-015 and upstream `let` context against
current disk files) over a two-step cookie+ticket download (`POST /api/export` → one-shot
`GET /api/export/<ticket>`, [WEB_UI.md §6](WEB_UI.md#server-auth-csp--api-contract-datascript-server-m4-01-m4-10-m4-14-m4-04--m4-16))
so `datascript_engine::writers` streams straight to disk without buffering in browser memory.
v1 export formats are CSV and NDJSON (the existing streaming writers, so M4-14 adds none); JSON,
Parquet and `.xlsx` appear once M2-47, M2-27 and M2-28 add or stream those writers for the `output`
operator, and the menu lists only what the server can write.
*(Web UI design session, 2026-11-27.)*

### D-067 — Notebook cell stitching: preceding `let`s in statement mode, verbatim gaps, and `CellRunPlan` (M4-08)
**Accepted.** Refines [WEB_UI.md §3](WEB_UI.md#upstream-let-prepending--ds1085) for `StitchedProgram::for_cell`:
- **Statement mode stops at the target query.** Because `let` scoping is strictly top-to-bottom
  ([LANGUAGE.md §2](LANGUAGE.md#2-program-structure)), a `let` written *after* query
  `statementIndex` in the same cell can never be in scope for that query. `CellMode::Statement`
  therefore includes only the target cell's `let` statements that *precede* the selected query, so
  a half-typed or broken trailing `let` below a working query never blocks running or exporting it
  (and never steals `DS1085`'s primary span).
- **Verbatim gaps between adjacent included statements.** In `CellMode::Statement` and
  `CellMode::Bindings`, consecutive included statements with no skipped statement between them
  copy the original gap text verbatim instead of inserting synthetic `\n;\n` glue, so syntax errors
  between them (a missing `;` `DS0106`, or stray tokens such as `)` `DS0112`) are not silently
  masked. Synthetic `\n;\n` glue is inserted only where one or more statements were omitted in
  between.
- **`CellRunPlan` separates execution from IDE recovery.** When an upstream cell cannot be split
  into statements (`)))`, unclosed `/*` `DS0006`) or has a boundary error after an upstream `let`
  (`DS0106`, `DS0153`), `for_cell` omits the broken text so IDE requests (`complete`, `hover`,
  `signature_help`) still see every valid upstream `let`. Calling `Session::start` directly on such
  a program would execute the target cell before `map_cell_diagnostics` turns it into `DS1085`.
  `StitchedProgram::into_run_plan` returns `CellRunPlan::Execute(program)` or
  `CellRunPlan::CheckOnly(program)`, making run and export callers branch at compile time so
  `CheckOnly` runs `Session::check` (never `Session::start`) and still reports the earliest broken
  upstream statement in document order. *(Amended by D-076 (M4-11): per-`let` boundary errors
  `DS0106`/`DS0153` are tracked per upstream `let` and enforced by `StitchedProgram::compile_cell`
  / `Session::start_cell` so unused broken `let`s do not block, while unsplit upstream cells —
  top-level `ERROR` nodes and `DS0006` — remain on `CellRunPlan::CheckOnly`.)*
*(M4-08, 2026-11-28.)*

### D-068 — Plain error envelopes for `datascript-server` HTTP/WS request errors (M4-01, M4-20, M4-10)
**Accepted.** Consistent with D-046 (CLI usage errors), D-048 (REPL meta-command mistakes), and
D-060 (LSP `ResponseError` refusals), `datascript-server` draws a sharp line between **program
diagnostics** and **transport/API request errors**:
- Anything arising from DataScript source text or query sources (syntax, binding, types, `DS1085`,
  `DS4060`, runtime failures, and query-level sandbox escapes such as `from '../outside.csv'` →
  `DS3007`) is returned as a structured `Diagnostic` / `CellDiagnostic` / `JsonReport`.
- HTTP and WebSocket request-envelope failures that have no DataScript program span (auth/origin
  refusals, malformed JSON, out-of-bounds `targetCellIndex`/`statementIndex`, `rowLimit: 0`,
  duplicate `runId`, concurrency cap, and invalid workspace/notebook `path` arguments supplied by
  the frontend client in `POST /api/check`, `/api/file`, or `WS /api/ws`) return a plain one-line
  error envelope (`ApiError { error }` over HTTP, `WsServerMessage::Error { runId?, error }` over
  WS) rather than inventing a spanless `Diagnostic`.
*(M4-10, 2026-11-28.)*

### D-069 — Multi-file tabs replace the breadcrumb, in M4 v1 (M4-22, M4-02, M4-17)
**Accepted.** The center pane's header is a multi-file tab bar from M4 v1 instead of a path
breadcrumb, and the tab bar moves from M4-17 into M4-02. Each open notebook, script or Scratchpad
is a tab that keeps its editor state, scroll position and undo history (and its outputs once
M4-09 runs cells). Save state (saving, changed on disk, unsaved) is shown in the tab, and the full
path in the tab's tooltip. M4-17 keeps tab pinning and the Outline and Scope inspector tabs.

Why: the design review (docs/design/DESIGN.md §8) compared three options: breadcrumb in v1 with
tabs later, tabs in v1, and breadcrumb plus tabs as two rows. Tabs in v1 show every open file and
its save state at a glance, avoid redesigning the header after v1, and cost no extra row. The cost
is scope: M4-02 must keep several files' state alive instead of one.
*(M4-22 design review, 2026-11-28.)*

### D-070 — Web UI design system: fonts, icons, component library and visual direction (M4-22)
**Accepted.** The user approved the design spec [docs/design/DESIGN.md](design/DESIGN.md) and the
static mock `docs/design/mock/index.html` (M4-22 steps 1–2). Later UI tasks build from them.
- **Fonts:** Inter (sans: UI and prose) and JetBrains Mono (mono: code, grids, types, timings),
  both SIL OFL 1.1. They are self-hosted from `@fontsource-variable/inter` and
  `@fontsource-variable/jetbrains-mono`, one variable `woff2` per script subset (Latin, Latin Ext,
  Cyrillic, Greek, Vietnamese; Greek Ext for Inter), each behind `unicode-range`. A Latin-only
  page loads 88 KB; all subsets add about 305 KB to the binary. CJK falls back to the system font.
  Mono ligatures are off.
- **Icons:** Lucide (ISC), 16px at 1.5 stroke (12px at 1.75 inside 24px controls), monochrome
  `currentColor` only. File types are told apart by shape and a dim extension label, never color.
- **Headless components:** Radix Primitives (MIT) for dialogs, menus, popovers and tooltips,
  styled with Tailwind on the semantic tokens.
- **Visual direction:** dark-first warm charcoal with a warm light theme, an indigo accent
  (`#7d7cf0` dark, `#4f4cc9` light) used only for focus, selection, execution state and the
  dialog primary button, and colors only from semantic tokens (`--surface-*`, `--border-*`,
  `--text-*`, `--accent-*`, status, syntax, data viz). Every text pair meets WCAG AA. The other
  choices made in review (filled cells, grey banners with a severity edge, shortcuts in
  tooltips, end-truncated names, open-file tabs per D-069, and more) are listed with their
  alternatives in DESIGN.md §8.

Why: these were compared side by side during the review. The comparisons are kept in
`docs/design/mock/screenshots/decide/`.
*(M4-22 design review, 2026-11-28.)*

### D-071 — Writable workspace text & Markdown files: byte-based detection, BOM/EOL preservation, and read-only safety guards (M4-25, M4-31)
**Accepted.** `datascript-server` classifies non-DataScript, non-data workspace files as `text` or
`markdown` by inspecting their bytes and allows reading and saving existing text and Markdown files
through `/api/file` so the web UI can edit them in tabs (M4-26, M4-27):
- **Classification order and data-file precedence.** Directories, `.dsnb`, `.ds`, and supported
  data files (`.csv`, `.tsv`, `.parquet`, `.json`, `.jsonl`, `.ndjson`, `.xlsx`, including
  compressed variants) are still decided by extension first. Data files take precedence over text so
  UTF-8 `.csv` and `.json` files stay `data` and can never be opened or overwritten through
  `/api/file`. Every other regular file is classified by its bytes: `markdown` when it has a `.md`
  extension (case-insensitive) and passes the text check, `text` when it has any other name and
  passes the text check, and `other` (grayed out) otherwise (including a `.md` file that fails the
  text check).
- **Text check: 8 KiB prefix on listing, whole file on open/save.** A byte sequence is text iff it
  is valid UTF-8 and contains no NUL (`0x00`) byte; empty files are text and UTF-16 files (with or
  without BOM) are binary. `GET /api/files` opens candidate files without following symlinks and
  inspects only the first 8 KiB so directory listing never reads whole files; a valid multi-byte
  UTF-8 character cut off at the 8 KiB boundary still counts as text. To avoid cloud downloads and
  keep huge directories responsive (M4-31):
  - On macOS, `GET /api/files` inspects `MetadataExt::st_flags()` for `SF_DATALESS` (`0x4000_0000`)
    before opening an unclassified file and classifies evicted cloud placeholders (such as iCloud
    "Optimize Storage" files) as `other` with `probed: false` without opening them (and without
    counting them against the per-listing probe cap).
  - Entries are sorted deterministically before probing, and at most `1,000` unclassified regular
    files are probed per listing (`MAX_TEXT_PROBES_PER_LISTING`); directories, `.dsnb`/`.ds`, and
    data files do not consume this budget. Visible unclassified files are probed before hidden
    files so toggling `includeHidden=true` can never change the classification of a visible file
    (even though dotfiles sort first). Any unclassified files past the cap (or that hit a probe I/O
    error) are classified as `other` with `probed: false` (probed entries omit `probed`). When a user
    clicks an unprobed `other` entry (`probed: false`) in the File Explorer, the UI calls
    `GET /api/file` on demand (materializing dataless files and opening valid UTF-8 text files, or
    surfacing `422` without opening an editor if binary; M4-26, extended to Markdown by M4-27),
    while probed binary `other` entries stay non-clickable. When a directory has more than `32`
    unclassified candidates to probe, probes fan out across at most `8` concurrent blocking tasks.
  `GET /api/file` and `PUT /api/file` read and check the entire file (up to
  `MAX_EDITABLE_FILE_BYTES`, keeping `413` above it) and reject invalid UTF-8 or NUL bytes with
  `422` (`ApiError`, D-068), so a file listed as text that has binary bytes past 8 KiB fails
  cleanly on open. `PUT /api/file` refuses request bodies containing a NUL byte (`400`) so a save
  can never turn a text file into one the explorer grays out.
- **Byte preservation on round-trip and bounded watcher hashing.** `GET /api/file` computes
  `version` over the raw on-disk bytes and strips any leading UTF-8 BOM (`EF BB BF`) from
  `text`/`markdown` responses (matching `.dsnb` cell normalization so editors and Markdown
  renderers never see a stray U+FEFF character). `PUT /api/file` compares LF-normalized text
  (ignoring a single leading BOM when disk has one) so unchanged saves are true no-ops, and when
  saving changes preserves both the file's dominant line ending and any leading UTF-8 BOM. The
  workspace file watcher suppresses server-initiated text and Markdown saves through the same
  per-path lock and `last_written` version check as `.dsnb`/`.ds`. To avoid stalls during bulk
  writes or removals such as `pip install` / `rm -rf .venv` (M4-31), the watcher unconditionally
  filters hidden `.venv` directories (at any depth, covering creation before `pyvenv.cfg` exists
  and removal after it is unlinked), remembers plain `venv` directories confirmed by `pyvenv.cfg`
  across removal bursts (seeded at startup for top-level `venv/`, retained for a 2 s removal grace
  period), evaluates each coalesced batch with bounded concurrency (`4` concurrent path checks,
  preserving sorted event order and capping worst-case transient full-file read buffers at
  `4 × MAX_EDITABLE_FILE_BYTES` = 64 MiB), and skips opening/hashing files that cannot be saved by
  `PUT /api/file` (hidden/clutter or Unix-executable non-DataScript files when `last_written` has
  no entry), oversized files (`> MAX_EDITABLE_FILE_BYTES`), and macOS `SF_DATALESS` files,
  emitting `version: None` for them while still broadcasting their change and invalidating cached
  schemas.
- **Read-only write refusal (`readOnly`) vs. workspace-wide read boundary.** `PUT /api/file`
  refuses saves (`403`) to text and Markdown files when any path segment is hidden or workspace
  clutter (`is_hidden_or_clutter`: dotfiles such as `.git/hooks/pre-commit`, `.git/config`, `.env`,
  `.hidden/notes.txt`, plus `node_modules`, `target`, and OS clutter) or, on Unix, when any
  executable bit is set (`mode & 0o111 != 0`, e.g. `scripts/deploy.sh`). `GET /api/file` still
  reads these files and returns `readOnly: true` with `readOnlyReason: "hiddenPath" | "executable"`
  (both omitted when writable) so the UI shows them read-only with the right explanation without
  duplicating the rule. `.ds` and `.dsnb` files remain writable in those folders
  (and when executable) as before.
  - **Why reads are wider than writes:** the read boundary of `ds ui` is the D-016 workspace root
    — the query engine already reads any file under `root` (including hidden files via
    `read_csv(...)` over `WS /api/ws`), and users explicitly want read-only inspection of files
    such as `.env` in M4-26. Refusing writes enforces a different boundary: preventing a
    browser-side bug from escalating into native OS code execution when the user later runs
    `git commit`, `npm run`, `cargo`, or an executable script.
- **Create, rename, and delete stay `.dsnb`/`.ds` only.** `POST /api/file` (and M4-16's `PATCH`,
  `DELETE`, and folder delete) continue allowing only `.dsnb` and `.ds` files; M4-25 edits existing
  text and Markdown files only.
*(M4-25, M4-31, 2026-11-29.)*

### D-072 — Generated column names are snake_case (M2-37)
**Accepted.** Every column name the compiler makes up is snake_case (**≠ KQL**, which uses
PascalCase). This supersedes the PascalCase half of D-062 and the `Column1` naming in D-040:

| KQL | DataScript | Made by |
|---|---|---|
| `Column1`, `Column2`, … | `column_1`, `column_2`, … | unnamed `project`/`extend` expressions, unnamed `summarize` items that are not a bare aggregate call, unnamed `by` keys that read zero or several columns |
| `Count` | `count` | the `count` operator |
| `ColumnName`, `ColumnOrdinal`, `DataType` | `column_name`, `column_ordinal`, `data_type` | `getschema` |

- **Why.** One convention everywhere. `describe`'s columns and unnamed aggregates (`sum_amount`,
  `count_`) were already snake_case, and `output`'s summary columns (M2-25) are planned that way,
  while `count`, `getschema` and unnamed expressions used PascalCase, so a user had to remember
  which operator family a column came from. Now they do not, and `getschema`'s `column_name`
  matches `describe`'s. New operators follow the convention; there is no per-family exception.
- **`column_1`, with an underscore.** `read_csv(..., header = false)` already names its columns
  `column_1`, `column_2`, … (DataFusion's default), so every column without a name is spelled the
  same way, whoever named it. Generated names keep skipping names already taken, so
  `extend column_1 + 1` after a headerless three-column CSV gives `column_4`. Derived names keep their collision suffix
  *without* an underscore (`sum_amount1`, D-040): there the number is a suffix on a name the user
  can recognise, while in `column_1` it is the column's position among unnamed columns.
- **Unchanged.** Names that follow the user's columns: an unnamed `by` key that reads one column
  (`bin(ts, 1h)` → `ts`) and `join` collision renames (`name1`, `name2`, `DS1007`). User columns
  are never renamed.
- **A column named `count` stays usable.** `count` is a contextual keyword (D-013): an operator
  only after `|`, an aggregate only when called. `| count | where count > 5`, `project count`,
  `sort by count`, `summarize sum(count) by count` and `| count | count` work with no parser
  change. Because `summarize count` most likely forgets the parentheses, its `DS2005` (after
  `| count`) and `DS1001` (with no `count` column) add help with a fix to `count()`.
- **Pasting KQL.** Queries that read `Count`, `Column1` or `ColumnName` need renaming when pasted
  from Kusto. *(M2-37, 2026-11-30.)*

### D-073 — Categorical charts fall back to any typed column for the x-axis (M2-40)
**Accepted.** For `barchart`, `columnchart` and `piechart`, the default x-axis is the first unused
`string` column, else the first unused non-numeric typed column (`datetime`, `bool`, `timespan`,
`guid`, `dynamic`), else the first unused numeric column (`int`, `long`, `real`, `decimal`) when
another numeric column remains for y or `ycolumns` is explicit, with y defaulting to all remaining
numeric columns (or the first remaining numeric column for `piechart`) (amending D-047 and
LANGUAGE.md §6.2). *(Amended by D-075: `dynamic` is rejected for chart axes and `series`, so
categorical x-axis fallback covers `datetime`, `bool`, `timespan` and `guid`, not `dynamic`.)*

- **Why.** Grouping by non-string keys and charting bars (`summarize revenue = sum(amount) by month
  = startofmonth(timestamp)`, `by is_vip`, `by year = datetime_part('year', timestamp)`,
  `by bin(amount, 100)`, `by elapsed`, `by tenant_id`) is idiomatic KQL. Previously DataScript only
  looked for a `string` column by default and rejected all of these with `DS5002`, forcing an
  explicit `with (xcolumn = ...)`.
- **Why type-first over positional (`≠ KQL`).** Keeps categorical charts consistent with the rest
  of §6.2 (`timechart`, `linechart`, `areachart`), where defaults are chosen by type rather than
  column order (D-047). A query with a numeric column before a label column (`project revenue,
  customer_id | render columnchart` or `project revenue, is_vip | render columnchart`) still picks
  the label column for x and leaves the numeric column for y instead of failing with `DS5002`.
- **Single-numeric results.** When a result has only one free numeric column and no other free
  typed column (and `ycolumns` was not set explicitly), default x leaves that numeric column for y
  and reports `DS5002` on the missing x-axis ("the only numeric column is needed for the y-axis",
  or "every one already fills another role" when another column fills `series`) so the error blames
  the missing category column rather than y. *(M2-40, 2026-11-30.)*

### D-074 — `dynamic` representation: `Utf8` + `arrow.json` behind an isolated module (M2-03)
**Accepted.** Closes Q-003. `dynamic` values are stored as Arrow `Utf8` holding compact JSON text,
carrying Arrow's canonical extension type `arrow.json` in field metadata (D-024).

- **Why `Utf8` + `arrow.json` over Arrow Variant.** The workspace uses `arrow 59` / `parquet 59` /
  `datafusion 55.3`, where DataFusion does not yet have first-class Variant execution support and
  no Variant crates are in `Cargo.lock`. Meanwhile, `Utf8` + `arrow.json` is already wired through
  M2-33's JSON/NDJSON reader (`json.rs`, D-061), `datascript-compiler/src/arrow.rs`,
  `datascript-engine` (`table.rs`, `writers.rs`), and the web UI grid (`arrowFormat.ts`). Keeping
  `arrow.json` adds zero new dependencies, keeps `wasm32` builds lean, and works directly across
  Arrow IPC and JavaScript consumers.
- **Isolation boundary.** All storage-level `dynamic` operations in `datascript-datafusion`
  (parsing, path access, canonicalization and comparison, conversions to/from Arrow and scalars,
  compact JSON formatting) live behind one internal module. Functions, operators (M2-35, M2-36),
  and source conversions go through that module and never inspect the underlying representation
  directly, so a future move to Arrow Variant changes only that module, the readers, and result
  consumers that read the canonical Arrow wire format (`datascript-engine` table/JSON/NDJSON
  writers and `web/` `arrowFormat.ts`).
- **Top-level `null` normalization.** Top-level JSON `null` always normalizes to Arrow/DataScript
  `null` (matching KQL and D-061's top-level JSON decoding), so there is no distinct non-null
  "JSON null" at the top level of a `dynamic` column (`isnull(dynamic({"a": null}).a)` is `true`).
  Nested `null` values inside arrays and objects are preserved (`{"a": null} != {}`,
  `[null] == [null]` is `true`).
- **Stored JSON and output formatting.** `arrow.json` holds compact JSON text (whitespace stripped
  outside strings). `dynamic({...})` literals resolve duplicate keys (last-wins) and normalize
  DataScript-only number spellings (`1_000` → `1000`, `.5` → `0.5`) at compile time while keeping
  written key order. JSON files keep raw compact JSON per D-061. CLI tables and `tostring` on
  arrays/objects emit the stored compact JSON without re-sorting keys, and JSON/NDJSON writers
  emit raw JSON values directly (preserving exact numbers such as `1e400` and key order rather than
  quoting them as strings).
- **Parquet nested columns (`Struct`, `List`, `LargeList`, `Map`).** Converted to `arrow.json` at
  the scan:
  - Nested leaf children follow top-level §5.1 mapping: `Boolean`, integers (`UInt64` emits exact
    JSON integer digits without `DS4003`, matching D-061), floats (non-finite `NaN`, `inf`, `-inf`
    map to JSON `null`), `Decimal32`/`64`/`128`/`256` (widened to `real` as in M1/M2-03, non-finite
    → JSON `null`), `Utf8`/`LargeUtf8`/`Utf8View`/`Dictionary(_, Utf8|LargeUtf8|Utf8View)`,
    `Timestamp`/`Date`/`Duration` formatted via `tostring`, `Null` (JSON `null`), and nested
    `arrow.json` (embedded as its JSON value).
  - `FixedSizeList`, `ListView`, and `LargeListView` stay `DS2008` unsupported (top-level and
    nested).
  - `Map` keys must be primitive (§5.1 non-nested scalar types other than `Null` and `arrow.json`,
    including `Decimal*` via `real` and non-finite floats formatted as `"NaN"`/`"inf"`/`"-inf"` via
    `tostring`), stringified via `tostring`. Duplicate `Map` keys resolve **last wins**; null
    `Map` keys (if a file marks the key field nullable) are skipped.
  - Nested columns containing `Binary`/unmappable Arrow types or non-primitive `Map` keys stay
    `DS2008` unsupported (consistent with top-level §5.1 rules).
*(M2-03 design review, 2026-11-30.)*
*(Amended by D-091: Parquet `Struct`, `List`, `LargeList` and `Map` columns read as native
`struct`, `list` and `map` types instead of `arrow.json`. The rest of this entry stands.)*

### D-075 — `dynamic` semantics: access, comparisons, equality, operators, conversions and literals (M2-03)
**Accepted.** Settles the six open `dynamic` semantics questions in
[LANGUAGE.md §5.2](LANGUAGE.md#52-the-dynamic-type), following KQL except where marked **≠ KQL**:

- **Member and index access (`d.a`, `d['key']`, `d[i]`).** Always returns `dynamic`. `d.a` and
  `d[str]` look up an object key (case-sensitive); `d[int_or_long]` indexes an array with negative
  indexes counting from the end (`-1` is the last element; `i64::MIN` is out of range and returns
  `null`, never `DS4003`). Missing keys, out-of-range indexes, `.a`/`[str]` on a non-object, `[i]`
  on a non-array, null base/index, and accessed JSON `null`s all evaluate to DataScript `null` (no
  runtime error). Only integer (`int`/`long`) and `string` index expressions are accepted; any
  other index type (including `real`, `bool`, `dynamic`) is a compile-time error (`DS223x`)
  suggesting `tolong()` or `tostring()`, and an untyped `d[null]` is `DS2009`. Amends D-034:
  `DS0007` on `['']`/`[""]` moves from the lexer to identifier/name positions so empty-key lookup
  (`d[""]`, `d['']`) and `dynamic([""])` remain valid.
- **Comparing `dynamic` with scalars.** `==`, `!=`, `in`, and `!in` accept a `dynamic` operand
  alongside a JSON-native scalar (`bool`, `int`/`long`, `real`, `string`), comparing without
  cross-kind coercion by lifting the scalar to its JSON value (`dynamic("42") == 42` is `false`,
  `dynamic(42) != "42"` is `true`, nulls obey SQL three-valued logic). For `in`/`!in`, the RHS
  list still widens to one type via `Type::common`, so mixed `dynamic` + scalar lists
  (`d in (1, dynamic(2))`, `"a" in (d1, "b")`) are `DS2003`, while `scalar in (d1, d2)` works for
  JSON-native scalars; three-valued null logic applies (`dynamic(2) in (1, null)` and
  `dynamic(2) !in (1, null)` are `null`). `datetime` and `timespan` are not JSON-native (`DS2003`
  suggesting `todatetime`/`totimespan`). Ordering (`<`, `<=`, `>`, `>=`, `between`, `!between`)
  stays `DS2003` with conversion help (matching KQL). String operators (`=~`, `!~`, `in~`, `!in~`,
  `contains`, `has`, `startswith`, `endswith`, `matches regex`, their `_cs` and negated `!` forms)
  also reject `dynamic` with `DS2003` and `tostring(...)` help (**≠ KQL**, which supports `has`
  on `dynamic`).
- **Canonical `dynamic` equality (`==`, `!=` on two `dynamic` values; ≠ KQL).** KQL rejects
  `==`/`!=` between two `dynamic` values; DataScript supports them on parsed values (as required
  by D-061): decoded Unicode scalar values for strings (`"\u00e9" == "é"`), unordered object keys
  (`{"a":1,"b":2} == {"b":2,"a":1}`), **last wins** for nested duplicate keys
  (`{"a":1,"a":2} == {"a":2}`), ordered arrays compared recursively, and **exact canonical decimal
  equality** for numbers (`1 == 1.0 == 1e0`, `100 == 1e2`, `-0.0 == 0`) without rounding through
  `f64`, keeping D-061's 64-bit/big integers and `f64`-overflowing numbers distinct
  (`9007199254740992 != 9007199254740993`, `1e400 != 1e401`). For `dynamic == real` / `!=`,
  non-finite reals (`NaN`, `inf`, `-inf`) never equal any JSON value (even `1e400`: `==` is
  `false`, `!=` is `true`), `-0.0` equals `0`, and finite reals compare via their shortest decimal
  form.
- **Where `dynamic` is allowed.** Follows KQL by rejecting `dynamic` in `sort by`, `top`,
  `summarize by`, `distinct` (including `distinct *` when a `dynamic` column is present),
  `join on` (all `DS223x`), `min`, `max`, `dcount` (`DS2006`), and `render` chart axes/series
  (`DS5002`), each with conversion help. `Type::common(dynamic, scalar)` stays `None`: `iff`,
  `case`, and `coalesce` reject mixing `dynamic` with a scalar (`DS2006`, matching KQL and §4.2),
  and `union` does too (`DS2003`, matching DataScript's `union` rule §3.2 rather than KQL's column
  splitting). `dynamic` is allowed in `project`, `extend`, `project-away`, `project-rename`,
  `where`, `take`/`limit`, `count`, `take_any`, `getschema` (`"dynamic"`), `describe` (`count`
  and `null_percentage` populated; all other stats `null`), `render table`, and `render card`.
- **Conversions and `isempty`.** Null input always returns `null`. For non-null `dynamic` values,
  unwrap JSON scalars and apply §7's existing scalar conversion rules (matching KQL):
  - `tostring`: unquotes JSON strings; formats JSON bools as `"true"`/`"false"`; formats JSON
    numbers per §7 (`2.0` → `"2"`, `-0.0` → `"0"`, raw JSON spelling preserved for out-of-range
    JSON numbers like `18446744073709551615` and `1e400`); formats arrays/objects as stored compact
    JSON (`strcat` matches, skipping nulls).
  - `tolong` / `toint`: truncate exact JSON decimals toward zero (so `9223372036854775807.0` →
    `9223372036854775807`, `9007199254740993.5` → `9007199254740993`), parse integer-syntax JSON
    strings, map JSON bools to `1`/`0`, and return `null` on out-of-range numbers, arrays, and
    objects.
  - `toreal`: converts JSON numbers that fit in finite `f64` (rounding `u64 > i64::MAX` to finite
    `f64`, returning `null` on `f64`-overflowing `1e400`), parses JSON strings per §7's `toreal`,
    maps JSON bools to `1.0`/`0.0`, and returns `null` on arrays/objects.
  - `tobool`: JSON bool as-is; JSON number by exact decimal zero vs. non-zero (`0`, `0.0`, `-0.0`
    → `false`; any non-zero JSON number including `1e400`, `1e-400`, and `18446744073709551615` →
    `true`); `"true"`/`"false"` JSON strings (case-insensitive); arrays/objects → `null`.
  - `todatetime` / `totimespan`: JSON string parsed with §1 syntax; all other kinds → `null`.
  - `isempty` / `isnotempty`: follow KQL (`true` for `null` and JSON empty string `""`; `false`
    for `[]` and `{}`).
  *(Amended by D-089: a non-null value that does not convert, including an array or object, is a
  runtime error instead of `null`; the `try_` versions keep these `null` results. M2-57.)*
- **`dynamic(...)` literals.** Strictly literals only (no columns, `let`s, calls, or binary
  expressions; unary `-` on numeric literals is allowed). Accepts JSON-native scalars only
  (`null`, `true`, `false`, DataScript numbers and strings `"..."`/`'...'`/`@"..."`/`@'...'`),
  arrays, and objects with quoted string keys (`["a"]` read as a one-element array, D-028; `[""]`
  likewise). Numeric literals inside `dynamic(...)` follow DataScript's lexer/binder range limits
  (`DS0003` outside `i64` / finite `f64`, `-9223372036854775808` folded; out-of-range numbers such
  as `18446744073709551615` and `1e400` enter via JSON sources per D-061), and DataScript-only
  spellings (`1_000`, `.5`) normalize to RFC 8259 JSON (`1000`, `0.5`). The 256-level nesting limit
  (`DS0100`, D-032) applies inside `dynamic(...)`. **≠ KQL:** `datetime(...)` and `timespan(...)`
  literals inside `dynamic(...)` are rejected (with help suggesting an ISO/timespan string), and
  optional trailing commas are accepted in arrays and objects (D-059). Duplicate keys in
  `dynamic({...})` are allowed with **last wins** and no diagnostic, uniform with D-061 and KQL.
*(M2-03 design review, 2026-11-30.)*

### D-076 — Precise upstream `let` blocking in notebooks via binder-recorded `LetRef`s (M4-11)
**Accepted.** Amends D-064 and D-067 ([WEB_UI.md §3](WEB_UI.md#upstream-let-prepending--ds1085),
[LANGUAGE.md §2.1](LANGUAGE.md#21-notebooks-dsnb)) so running one notebook cell blocks on a broken
upstream `let` only when the target cell actually uses it, directly or through a chain of upstream
`let`s, while keeping live whole-notebook checking unchanged.

- **Keep every upstream `let` in the stitched program.** `StitchedProgram::for_cell` still prepends
  every upstream `let` in document order, so scoping, `DS1003` duplicate handling, and span mapping
  remain identical to live check (no spans are ever lost for excluded declarations). Because
  `plan::plan_query` plans only `analysis.hir.queries()` — and `for_cell` omits upstream queries —
  unused broken upstream `let`s never enter any query plan, so `StitchedProgram::compile_cell`
  (wrapped by `Session::start_cell`) plans and runs the target cell directly when no used upstream
  `let` is broken.
- **Exact lookup order comes from the binder (`Analysis::let_refs`).** Rather than guessing from
  syntax, the binder records a `LetRef { span, name, def_span }` at every site where it actually
  resolves an identifier to `self.lets`: `Binder::name_ref` (only reached after `Cols::Known`
  column lookup, so a column named like a broken `let` never blocks, while under `Cols::Unknown`
  the `let` wins), `Binder::bind_source` (table positions: `from`, `join`, `union`, parenthesized
  sources), and `Binder::const_value_of` (constant positions: `take n`, `top n`, scalar `render`
  properties). Speculative broken-node stage-schema guards (D-060) truncate `let_refs` alongside
  `diagnostics`. `LetEntry::Table` in a scalar position is not recorded because it already emits
  `DS1006` directly in the current statement.
- **Direct errors, indirect chains, and `DS1085` wording.** Any error-severity diagnostic inside an
  upstream `let`'s stitched span (including typed-but-failing `let`s such as `DS4004`, `DS4001`, or
  a broken tabular `let` with known columns) or a per-`let` boundary error (`DS0106`, `DS0153`)
  marks that `let`'s name as directly broken at its earliest failing upstream statement. Active
  (first-defined) upstream `let` dependencies form a DAG from `Analysis::let_refs`, and BFS from
  each target-cell reference into upstream `let`s finds all reachable broken root causes and their
  shortest chains. When multiple blocks exist, one `DS1085` is emitted for the earliest root cause
  in document order, breaking ties by shortest chain (direct beats indirect) then earliest reference
  in the target cell. Indirect uses append `(used via \`c\` -> \`b\`)` to the message and label the
  primary span ``depends on broken `a` `` while keeping the single secondary jump label on the root
  cause.
- **Duplicates (`DS1003`).** With `let a` declared twice upstream, live check keeps the first
  binding and reports `DS1003` on the second. Using `a` (directly or through a chain) blocks with
  `DS1085` pointing at the duplicate declaration so a cell cannot silently run against the earlier
  value while the user expects the second; cells that do not use `a` (or where a column shadows `a`)
  run normally. Only the active (first) binding's RHS contributes outgoing dependency edges, so an
  unrelated broken `let` referenced inside a duplicate's RHS is never blamed.
- **Unsplit upstream cells and unnamed `let`s still block unconditionally.** Top-level `ERROR`
  nodes (`)))`) and unclosed block comments (`DS0006`) stay routed through
  `CellRunPlan::CheckOnly` (D-067) so `Session::start` / `Session::start_cell` never executes behind
  an unparseable upstream cell that might hide a `let`; unnamed broken upstream `let`s (`let = 1;`)
  likewise block unconditionally because their intended binding name is unknown. Per-`let` boundary
  errors (`DS0106`, `DS0153`) move from `CheckOnly` to per-`let` tracking enforced by
  `compile_cell` / `Session::start_cell`, so an unused `let` with a missing semicolon no longer
  blocks unrelated cells.
- **Shared implementation for parity.** All dependency resolution, `DS1085` construction, and
  query planning live in `datascript-compiler` (`StitchedProgram::map_cell_diagnostics` and
  `StitchedProgram::compile_cell`), exposed to runtimes through `datascript_engine::Session::start_cell`,
  so `datascript-server` (WS runs and M4-14 exports) and `datascript-wasm` (M5-02) share one
  `wasm32`-compatible implementation.
- **Per-statement parser recovery reset (`too_deep` / `last_unclosed`).** Previously
  `grammar::program` never cleared `Parser::too_deep` or `last_unclosed` after a statement hit
  `DS0100` (>256 nesting levels), which caused later statements in the same program (or a target
  cell behind an unused upstream `DS0100` `let`) to skip `DS0112` unclosed-bracket diagnostics and
  truncate `dynamic(...)` lists (`grammar::dynamic_list` checks `p.too_deep`). Resetting both flags
  at each statement boundary fixes the cross-cell leak and also improves single-file `.ds` and
  live-check recovery after `DS0100` (`tests/cases/errors/syntax/ds0100_next_statement_recovery.dstest`).
*(M4-11, 2026-12-02.)*

### D-077 — snake_case function and operator names, and method calls `a.f(x)` (M2-42…M2-45, M2-54)
**Accepted.** Closes Q-010. Two deliberate breaks from KQL, landed as one plan in five tasks (four
until M2-44 was split, see the amendment under "Tasks"): every
function and operator gets a snake_case name, and `a.f(x)` becomes sugar for `f(a, x)`. KQL's old
spellings stay known, so `tolower(s)` is an error whose fix ends at `s.to_lower()`. DataScript has
no release yet (M6), so nobody outside the repo sees the break. This supersedes the promise in
LANGUAGE.md's introduction to keep KQL's operator and function names, the method-call part of
D-033 (and LANGUAGE.md §4's "There are no methods"), D-026's joining rule (kept only for the
old-name error), D-031's `trim(regex, source)` order, and D-040's `countif_` example.
*(Proposed as Q-010, agreed in principle by the maintainer 2026-12-01; open points decided
2026-12-04.)* *(Amended by D-079: multi-word pipe operators are spelled with hyphens, not
underscores, so `project-away`, `project-rename`, `project-reorder`, `make-series` and `mv-expand`
keep their names, `getschema` becomes `get-schema`, and D-026's joining rule is not superseded.
String operators such as `starts_with` keep D-077's underscores.)* *(Amended by D-088: `count_if` and
`sum_if` retire in favour of aggregate filters, `count() where p`.)*

**Why.** Snake_case gives one naming convention across functions, operators and generated
columns (extending D-072), and the rename must land before M2-06, M2-10 and M2-35 add many more
functions under the old style. Method calls give left-to-right chaining, which suits a pipe
language (`s.to_lower().replace_string(' ', '_').substring(0, 10)` instead of three nested calls),
and let completion after `x.` list only the functions that take `x`'s type.

**Part 1: names.**
- **The rule.** Underscores between whole English words (`to_lower`, `start_of_week`,
  `is_not_null`, `count_if`, `index_of`); a type name counts as one word (`to_datetime`,
  `to_timespan`). Real names replace abbreviated words (`strlen` → `length`, `strcat` → `concat`,
  `dcount` → `count_distinct`). Standard math and statistics abbreviations stay (`abs`, `sqrt`,
  `log`, `log10`, `exp`, `pow`, `avg`, `stdev`). The `_cs` suffix on string operators stays: it is
  a short convention, not an abbreviated word. New functions and operators follow the rule.
  *(Amended by D-079: the rule covers functions, string operators and generated columns; pipe
  operators join words with hyphens.)*
- **Functions renamed** (M2-42):

  | KQL | DataScript |
  |---|---|
  | `countif`, `sumif`, `dcount` | `count_if`, `sum_if`, `count_distinct` |
  | `isnull`, `isnotnull`, `isempty`, `isnotempty` | `is_null`, `is_not_null`, `is_empty`, `is_not_empty` |
  | `strlen`, `strcat`, `tolower`, `toupper`, `indexof` | `length`, `concat`, `to_lower`, `to_upper`, `index_of` |
  | `tostring`, `toint`, `tolong`, `toreal`, `tobool`, `todatetime`, `totimespan` | `to_string`, `to_int`, `to_long`, `to_real`, `to_bool`, `to_datetime`, `to_timespan` |
  | `startofday`, `startofweek`, `startofmonth`, `startofyear` | `start_of_day`, `start_of_week`, `start_of_month`, `start_of_year` |
  | `endofday`, `endofweek`, `endofmonth`, `endofyear` | `end_of_day`, `end_of_week`, `end_of_month`, `end_of_year` |
  | `dayofweek` | `day_of_week` |

  Planned functions take their new names when they are added: `todynamic` → `to_dynamic` (M2-35),
  `todecimal` → `to_decimal` and `toguid` → `to_guid` (M2-10). Unchanged: `count`, `sum`, `avg`,
  `min`, `max`, `stdev`, `variance`, `percentile`, `take_any`, `arg_max`, `arg_min`, `make_list`,
  `make_set`, `iff`, `case`, `coalesce`, `trim`, `substring`, `replace_string`, `extract`, `split`,
  `now`, `ago`, `bin`, `datetime_part`, `format_datetime`, `datetime_diff`, `abs`, `round`, `floor`,
  `ceiling`, `sqrt`, `pow`, `log`, `log10`, `exp`, `parse_json`, `bag_keys`, `array_length`,
  `new_guid`.
- **Choices.** `avg` stays (as standard as `stdev`; SQL users type it). `iff` stays: it is the one
  name every KQL user knows, `if` and `iif` already point to it, and renaming it buys nothing.
  `ago` and `bin` stay: both are short real words. `mv-expand` becomes `mv_expand`, not `expand`:
  `expand` is two edits from `extend`, both would be common, and `mv_` keeps KQL's family prefix.
  *(Amended by D-079: it stays `mv-expand`.)*
- **Operators renamed** (M2-43): `startswith` → `starts_with`, `endswith` → `ends_with`, with their
  `!` and `_cs` forms; `getschema` → `get_schema`; `project-away`, `project-rename`,
  `project-reorder`, `make-series`, `mv-expand` → `project_away`, `project_rename`,
  `project_reorder`, `make_series`, `mv_expand`; and the planned string operators `hasprefix` and
  `hassuffix` become `has_prefix` and `has_suffix` (M2-49). `has`, `contains`, `matches regex`,
  `has_any` and `has_all` are already words. *(Amended by D-079: pipe operators keep hyphens and
  `getschema` becomes `get-schema`; the rest of this bullet about hyphenated names no longer
  applies. The string-operator renames stand.)* *(Amended by D-085: `has_prefix` and `has_suffix`
  are not added, and the `_cs` forms retire: string operators respect case, and `~` ignores it.)* With no hyphenated names left, D-026's joining rule
  leaves the grammar, LANGUAGE.md and the editor grammars. The parser still recognizes the adjacent
  `project` `-` `away` after `|` (with no spaces; `| project - away` is `project` followed by the
  expression `-away`), and the lexer still knows `!startswith`, but only to give the
  old-name error (otherwise `| project-away a` would parse as `project -away`, and `!startswith`
  would fall into `DS0111`). An operator that is still planned (`make-series`, `mv-expand`,
  `project-reorder`) gets the error and names the new spelling, but no fix until the operator
  exists, since the fix would only lead to "not available yet" (`DS0104`). `DS0104` stays as the
  general unknown-operator error and loses its
  `project - away` case.
- **Not renamed.** Join kinds (`leftouter`, `leftanti`, …), render kinds and properties
  (`timechart`, `xcolumn`, `ycolumns`) are values of a parameter, not function or operator names,
  and stay as KQL spells them. Among `datetime_part`'s part names, `day_of_year` becomes the
  documented spelling, matching `week_of_year`; `dayofyear` is still accepted, as part names are
  already case-insensitive strings.
- **Old KQL names stay known.** They join `FOREIGN_NAMES` in `catalog.rs`, and the entries that
  point the other way today (`concat`, `count_distinct`, `length`) become catalog names. Using an
  old name is `DS1004` with a machine-applicable fix to the new name, so pasted KQL and LLM output
  are fixed in one pass. Once method calls land, every `DS1004` fix (old KQL names, the other
  `FOREIGN_NAMES` such as `lower` and `len`, and a single similar name such as `to_lowr`) writes the
  target's form directly (`tolower(s)` → `s.to_lower()`, `x.sm()` → `sum(x)`), so one fix leaves
  no second error. The parser's
  `PREDICATE_FUNCTIONS` keeps the old spellings (`countif`)
  next to the new ones, so `countif(x = 1)` still gets `DS0110`. Old operator names get their own
  error with a fix (M2-43's block).
- **Generated column names follow** (D-040, D-072): `dcount(x)` → `dcount_x` becomes
  `count_distinct(x)` → `count_distinct_x`, and `countif(qty > 1)` → `countif_` becomes
  `count_if_`. Queries that read the old generated names need renaming when pasted from Kusto.
- **`trim` takes the source first.** `trim(source [, regex])`, with the regex defaulting to
  whitespace, and the same for `trim_start`/`trim_end` when M2-50 adds them. D-031 kept KQL's
  `(regex, source)` order to match KQL; once the names break with KQL that reason is gone, and the
  method form needs the source first (`s.trim()`, `s.trim(@"[-_]+")`). Both arguments are strings,
  so the old order cannot be detected by type: when the first argument is a constant and the
  second is not, `trim` gives a warning with a fix that swaps them. The fix is `MaybeIncorrect`,
  not machine-applicable, because `trim("  x  ", chars)` is valid code that fits the same shape.

**Part 2: method calls** (M2-44; the one-form rule and its migration are M2-54's, see the
amendment under "Tasks").
- **Sugar only.** The binder rewrites `a.f(x)` to `f(a, x)` and takes the existing call path: one
  lookup, the same overloads and type checks. No method-only functions, no overloads that depend
  on the receiver.
- **One rule, one flag.** A function is a method when its first parameter is the value being
  transformed. A boolean in the catalog marks it, and completion, hover, docs and the binder read
  it. Methods: `to_lower`, `to_upper`, `length`, `trim`, `substring`, `replace_string`, `index_of`,
  the `to_*` conversions, `is_null`, `is_not_null`, `is_empty`, `is_not_empty`, `abs`, `round`,
  `floor`, `ceiling`, `sqrt`, `pow`, `log`, `log10`, `exp`, `bin`, `start_of_*`, `end_of_*`,
  `day_of_week`, `format_datetime`, and later `split`, `array_length`, `bag_keys`, `parse_json`,
  `to_dynamic`, `trim_start` and `trim_end`. Top-level: aggregates; `iff`, `case`, `coalesce`,
  `concat` and other functions over several equal arguments; `now` and `ago`; readers and writers;
  and functions that take a regex or part name first (`extract`, `datetime_part`,
  `datetime_diff`). `ago` follows the rule on paper but `1h.ago()` reads backwards, so it is not a
  method. A new function sets the flag by the same rule.
- **One form per function.** The other form is an error with a machine-applicable fix:
  `to_lower(s)` → `s.to_lower()`, and `x.sum()` → `sum(x)` with "`sum` is an aggregate, not a
  method". The fix parenthesizes a receiver that binds more loosely than a call
  (`(a + b).to_lower()`, `(-1).to_string()`), as D-035 requires; so does every other fix that
  moves an expression into receiver position (the argument swap, the `trim` warning). A fix is
  only offered when it works (DIAGNOSTICS.md): `to_lower()` has no receiver to move and
  `x.count()` cannot become `count(x)`, so those get the error without a fix. Nested calls give
  overlapping fixes, applied innermost-first. Allowing both forms later (warning instead of error
  for the function form of a method) breaks no program, so starting strict keeps that option open.
- **Not catalog calls.** `not(x)` (D-029), the literal forms `datetime(...)`, `timespan(...)` and
  `dynamic(...)`, and typed nulls (`long(null)`) never get the wrong-form fix; `x.not()` is an
  error with a fix to `not(x)`, which the parser gives (`not` is reserved, so it would otherwise
  be `DS0126`); with arguments (`x.not(1)`) it gets no fix.
- **String operators called as methods** (`s.contains('x')`, `s.starts_with('x')`, the `_cs`
  forms and the old names; the `!` forms are single tokens and cannot follow `.`) get a targeted
  error with a fix to `s starts_with 'x'` when there is exactly one argument, parenthesized
  inside another comparison (`(s starts_with 'x') == false`). This replaces
  `DS0113`, which is retired. Rust writes `s.starts_with("x")`, so users will type it often.
- **Errors count arguments without the receiver.** `s.to_lower(1)` "takes no arguments, found 1",
  and `s.substring("a")` names the first argument. A type error on the receiver points at the
  receiver and calls it the value. Signature help and hover show the receiver apart from the
  arguments.
- **Named arguments.** Scalar functions take none (`DS2011`); method form changes nothing.
- **`$left` and `$right`.** `$left.a.to_lower()` keeps the existing join errors (`DS1030`,
  `DS1031`).
- **`dynamic` access.** `.name(` is always a call and `.name` is always a field, so a JSON key can
  never shadow a function. A forgotten `()` on a `dynamic` receiver silently reads a field
  (`d.to_string`), so a lint warns when the field name is a method name containing an underscore
  (`to_string`, `start_of_day`) and suggests `d.to_string()` or `d['to_string']`, which never
  warns. One-word method names (`length`, `log`, `exp`, `round`, `trim`, `split`, …) are common
  JSON keys (`exp` is a JWT claim), so the lint skips them rather than warn on correct code. On a
  non-`dynamic` value the existing `DS2012` error suggests the `()`. Like every warning, this lint
  (`DS2105`) and the `trim` warning (`DS2104`) are rows of `lints::LINTS`, take their codes from
  the lint range DS2100–DS2149, and check scalar `let` values too.
- **Only a plain name makes a method call.** `s.['to_lower']()` is an error, as `['to_lower'](s)`
  is not a call: a quoted name always names a field or column, never a function.
- **Precedence** is as in JS and Python: `-x.abs()` is `-(x.abs())`. `1.` is not a real (§1), so
  `2.abs()` lexes as `2` `.` `abs`.
- **User-defined functions (M2-05) are not methods** for now; a receiver syntax can come later.
  Old KQL names are not catalog names, so a UDF may take one (`strlen`), and calls then reach the
  UDF instead of the old-name error.

**Migration.** Roughly 450 calls of renamed functions in about 120 files under `tests/cases/`,
`examples/` and `docs/`, about 100 more in Rust tests and 10 in `web/`, about 465 operator uses
(about 115 after D-079),
and every call that moves to method form. Each task rewrites them with its own fixes, driven by a
throwaway script that applies every machine-applicable fix and repeats until nothing changes; the
script is not shipped. Expected sections are re-blessed and the diff is reviewed by hand. Prose
that quotes KQL names on purpose (DECISIONS.md, ≠ KQL notes) is left alone.

**Tasks**, one after another because each rewrites the same golden files: M2-42 function names,
method flags and `trim`; M2-43 operator names; M2-44 method calls in the language and binder,
with the migration to method form; M2-45 IDE support (completion after `x.`, hover and signature
help with a receiver). Every task that adds or changes functions or operators (M2-01, M2-04,
M2-05, M2-06, M2-10, M2-20, M2-35, M2-36) waits for M2-44, so none runs alongside a rewrite and
each writes new code in its final form.
*(Amended 2026-12-11, when M2-44 was split so each part fits one session: M2-44 adds method calls
and accepts both forms for a method; M2-54 then makes each function have one form, writes every
fix in the target's form and does the migration. The tasks above wait for M2-54. Accepting both
forms is a temporary state between two tasks, not a release: the language still starts strict, as
this decision says.)*

### D-078 — VS Code results panel, Arrow `datascript/run` format, and keeping CLI wording in terminal mode (M3-06)
**Accepted.**

- **`datascript/run` adds `format: "arrow"` alongside `format: "text"` (default).** Asking for
  `format: "arrow"` streams each query directly through `LimitedQueryStream::collect_arrow_ipc`
  in `datascript-engine` (without buffering all `RecordBatch`es in memory) up to `maxRows`
  (default `10_000` per D-066; `maxRows` outside `1..=1_000_000` is refused with `RequestFailed`,
  matching D-056).
  Each result carries its 0-based `statementIndex`, `sourceCount`, output `columns`, base64-encoded
  Arrow IPC Stream bytes, row count, `truncated` flag, `durationMs`, resolved `RenderSpec`, and
  per-result UTF-16 `JsonDiagnostic`s (`DS4060` when truncated, or a mid-stream runtime error).
  `DS5001` ("charts are not drawn on the command line") is omitted because the panel draws charts.
  Runtime errors are still published as LSP diagnostics on the document until the next edit, and
  `$/cancelRequest` aborts the spawned query task identically to M3-05.
- **Terminal mode keeps `Frontend::Run` / exact `ds run` parity.** Resolves the M3-05 carry-over
  question: `datascript/run` with `format: "text"` keeps `Frontend::Run` (footer naming
  `--max-rows` and `DS5001` naming "the command line") rather than adding a VS Code-specific
  `Frontend` variant to `datascript_engine::printer`. `datascript-engine` and `datascript-lsp` are
  editor-agnostic (used by Neovim, Helix, Emacs, and others, not only VS Code), so baking VS Code
  setting names (`datascript.run.maxRows`) or "the results panel" into the core engine/LSP would
  mislead other LSP clients and break the `ds run` parity contract (`lsp_run.rs`, D-056). In VS
  Code, the results panel is now the default (`datascript.run.output: "panel"`, with
  `datascript.run.panelMaxRows` defaulting to `10_000`), and `"terminal"` remains available for
  users who want CLI-style `ds run` output.
- **Component reuse without duplicating web dependencies.** The VS Code webview bundle
  (`editors/vscode/dist/webview/{results.js,results.css}`) is built from `web/src/vscode/` via a
  dedicated Vite IIFE config (`web/vite.vscode.config.ts`) invoked by `editors/vscode/scripts/build.mjs`,
  reusing `CellResultsView`, `ArrowResultsGrid`, `ChartResultsView`, `KpiCardView`, and
  `DiagnosticCard` directly from `web/src/components/`. `CellResultsView` gains opt-in
  `showSingleResultStatus` (closing M4-09's carry-over without changing the web UI cell-header
  layout), `fillHeight` (expanding grid/chart height to fill the panel), `focusFailingSubTab`
  (auto-focusing the first failing sub-tab once a multi-statement run finishes with an error), and
  `onExportChartFile` (routing PNG/SVG export through VS Code's native save dialog), plus a subtle
  error icon (`data-has-error`) on failing sub-tabs in multi-statement runs. The webview syncs
  dark/light theme from VS Code's `<body>` theme classes, inherits VS Code's UI and editor fonts
  without shipping web font files, and runs under a strict nonce-based CSP (`default-src 'none'`).
*(M3-06, 2026-12-04.)*

### D-079 — Pipe operators keep hyphens; amends D-077 (M2-43)
**Accepted.** D-077 applies to functions, string operators and generated columns, but not to the
names of pipe operators (the name right after `|`). A pipe operator made of several words joins
them with hyphens, as KQL does. *(Maintainer, 2026-12-05, before M2-43 started.)*

- **Names.** `project-away`, `project-rename`, `project-reorder`, `make-series` and `mv-expand`
  keep their KQL spelling. `getschema` becomes `get-schema` under the same rule. One-word
  operators (`where`, `extend`, `summarize`, `distinct`, …) are unchanged. New multi-word pipe
  operators use hyphens too.
- **String operators keep underscores.** `starts_with`, `ends_with`, `has_prefix`, `has_suffix`
  and their `!` and `_cs` forms stay as D-077 renamed them. *(Amended by D-085: `has_prefix`,
  `has_suffix` and the `_cs` forms are dropped; `starts_with~` and the other `~` forms ignore case.)* They sit inside expressions, where `-`
  is minus, so they cannot be hyphenated.
- **The rule a user learns.** After `|`, words are joined with hyphens; everywhere else, with
  underscores.
- **Why.** An operator name is syntax, not an identifier you can refer to. A hyphen sets it apart
  from the function calls and column names around it (`| extend b = to_lower(a)` then
  `| project-away a`), and it reads as one word, while an underscore on the baseline makes
  `project_away` look like two words. Since a hyphen is only possible right after `|`, it also tells
  the reader what kind of name this is. The KQL spelling of the most common multi-word operators
  stays familiar. D-026's joining already exists in the parser, the TextMate and web grammars,
  semantic tokens and completion, so this costs less than the rename would have.
- **Cost, accepted.** Two conventions instead of one, and the trivia-sensitive joining stays in
  the grammar and the editors (D-026, D-053).
- **D-026 stands.** The parser joins adjacent `ident` `-` `ident` after `|`, and
  `| project - away` keeps its `DS0104` suggestion.
- **Underscore spellings get a fix.** Functions use underscores, so users will write
  `| project_away`, `| get_schema` or `| mv_expand`. Each gets an error from M2-43's block with a
  machine-applicable fix to the hyphenated name, except while that operator is still planned
  (`make-series`, `mv-expand`, `project-reorder`), where the error names the right spelling with
  no fix, since the fix would only lead to "not available yet" (`DS0104`). Whether there is a fix
  follows the list of planned operators, so it appears on its own when an operator lands.
  `| getschema` gets the same error with a fix to `get-schema`. A planned operator could instead
  give `DS0104` with a spelling note, which saves the user a round trip; that was rejected as
  more code for a small, temporary gain.
- **Unchanged from D-077.** The `startswith`/`endswith` old-name errors, function renames, method
  calls, and every name that is not a pipe operator.

### D-080 — Desktop app: Tauri 2 over the in-process server first, as a workspace member (M8)
**Accepted** (maintainer, 2026-12-05; confirmed live on macOS WKWebView and Windows WebView2 by
the M8-01 spike on 2026-12-09 — Linux built and passed server probes in CI, interactive WebKitGTK
checks pending in M8-09; see [docs/spikes/tauri-desktop.md](spikes/tauri-desktop.md)). Refines D-063's
"`TauriRuntime` via Tauri IPC" plan.
- **Phase 1:** the desktop app (`datascript-desktop`) runs `datascript_server::BoundServer` on
  Tauri's tokio runtime (`tauri::async_runtime`, so there is one thread pool), bound to
  `127.0.0.1`, and opens a Tauri 2 window at `launch_url()`. The UI uses `ServerRuntime`
  unchanged, so sign-in, CSP, origin checks, the D-016 sandbox, streaming runs and the file
  watcher are reused as they are. Native features (folder picker, menus, save dialog,
  reveal in file manager, opening files from the OS) go through an optional `runtime.host` bridge.
  There is still no Node or Electron.
- **Phase 2 (optional, M8-12):** a `TauriRuntime` over Tauri IPC, backed by a server service layer
  free of HTTP (M8-02, M8-15), taken only if the loopback port is judged unacceptable.
- **Workspace member:** the crate lives in `crates/` with the rest of the workspace (one
  `Cargo.lock`; workspace commands build it). Linux builds therefore need WebKitGTK development
  packages, installed in CI and listed in AGENTS.md.
- **Platforms:** macOS and Windows first; Linux (AppImage, `.deb`) lower priority; code signing,
  notarization and auto-update last.
- **No command-line tool:** the desktop app does not install `ds`. People who want the CLI install
  it separately (M6-02).

**Why.** IPC first would mean rebuilding file operations, sandbox checks, watcher events and Arrow
streaming as Tauri commands before the app could show anything; the server already does all of
that and is a library. **Costs accepted:** a token-protected loopback port; Tauri treats the
`http://127.0.0.1` page as remote, so native calls need a `remote.urls` capability; a random port
changes the page's origin on every launch, so no important state may live in browser storage
(the theme already comes from server prefs, and M4-07 plans to cache in the OS cache dir); one
server per workspace window. **Keeping the switch cheap:** the guardrails in
[tasks/README.md § M8](tasks/README.md#m8--desktop-app). One `Cargo.lock` was preferred over a
separate `desktop/` workspace, which would let DataFusion/Arrow versions drift, hide breaking
`datascript-server` changes from workspace commands, and build DataFusion twice.

*Spike confirmation (M8-01, 2026-12-09):* Phase 1 confirmed on macOS (WKWebView) with Tauri 2.13.0,
`BoundServer` on `tauri::async_runtime`, and the existing `web/` SPA unchanged (macOS `.dmg`
28.64 MiB, Windows NSIS 18.29 MB, Linux `.deb` 33.86 MB; macOS cold start 317–370 ms to
`DOMContentLoaded` and 322–375 ms to `#root` mounted across 3 runs on one machine, including the
first IPC CSP retry; 120k-row streaming grid scrolls at ~60 FPS and ECharts `barchart`/`timechart`
render in 54–65 ms with zero SPA CSP violations, matching Chrome via `ds ui`). Windows (WebView2)
and Linux (WebKitGTK) built and passed server-level probes in CI; interactive webview checks are
handed to M8-03 (Windows) and M8-09 (Linux). Refinements carried into M8-03…M8-14: (1) `ServerConfig` needs a typed runtime option
(default off so `ds ui` stays `connect-src 'self'`) to allow Tauri's custom-protocol IPC origin
(`ipc://localhost` / `http://ipc.localhost`) without a CSP violation on first IPC call; (2)
workspace windows use `.incognito(true)` to isolate `ds_session_<port>` cookies and enforce the
storage rule; (3) `AppManifest::new().commands(...)` generates unprefixed `allow-<cmd>` permissions
(not `app:allow-*`); (4) `ws.rs` (`handle_socket`) and `export.rs` need a shutdown signal because
axum 0.8 detaches upgraded WebSockets from `serve_with_shutdown`; (5) `blocking_save_file` inside
`on_download` deadlocks the main thread on all three OSes, confirming M8-06's pre-choose-destination
reservation flow; (6) WKWebView does not fire `beforeunload` or `pagehide` on native window close,
confirming M8-14's `CloseRequested` handshake; (7) DNS rebinding without token/cookie returns `401`
on every route, so no `Host` header check is required.

### D-081 — Per-client watcher suppression for multi-window Web UI sync (M4-35)
**Accepted.** Committed server-side file and folder mutations (`PUT`/`POST`/`PATCH`/`DELETE` on
`/api/file` and `/api/dir`) are broadcast over `/api/ws` as `workspaceChanged` events to every
connected client *except* the originating client, rather than being dropped globally.

- **Why.** Previously, the server recorded its own writes in the OS watcher suppression table and
  dropped the resulting watch events for *all* clients (`WEB_UI.md §2`). With two browser windows
  open on the same `ds ui` workspace, a rename, delete, or save in window A left window B with a
  stale file tree and caused `404`/`409` surprises on its next edit.
- **How.** Each web UI runtime instance generates a `clientId` per window (regenerated on each page
  load), passes it as `?clientId=<id>` on `WS /api/ws`, and sends it as `X-DataScript-Client-Id` on
  mutating HTTP requests. The OS watcher continues suppressing the server's own filesystem events
  (preventing duplicate echoes), while each mutating handler broadcasts a `ServerMutation` event
  while its workspace/per-path lock is still held; each WebSocket connection skips events only when
  both `origin_client_id` and its own `clientId` are present and equal. Requests without
  `X-DataScript-Client-Id` (e.g. external `curl`/script callers) broadcast to every connected
  WebSocket client, whether or not the socket supplied `?clientId=`.
*(M4-35, 2026-12-08.)*

### D-082 — Temporary data file tabs that auto-run once on open (M4-28)
**Accepted.** Single-clicking a supported data file (CSV, Parquet, JSON, NDJSON, …) in the File
Explorer (or pressing `Enter`/`Space` on it, or selecting it with `Enter` in Quick Open) opens a
temporary, unsaved one-cell DataScript tab (`from '<rel>'`, with `<rel>` relative to the workspace
root) and runs that query once automatically on open.

- **Second exception to "Queries never auto-run" (WEB_UI.md §3).** Alongside the Scratchpad and
  Inspector **Preview**/**Describe** actions, opening a data file tab executes its initial
  `from '<rel>'` query automatically once under D-066's streaming display cap (default 10,000 rows).
  The user explicitly clicked a data file expecting to see its rows immediately; subsequent edits
  to the query (`where`, `sort`, `render`, …) never auto-run and execute only on explicit Run.
- **Temporary, never saved.** The tab has no backing file on disk (`path: null`), creates no `.dsnb`
  file, never writes to the data file, has no add-cell dividers (it stays a one-cell view), closes
  immediately without prompting (even after edits), and is lost on reload without triggering
  `beforeunload`. It is visibly temporary: italic tab name, a `"Temporary (not saved)"` tooltip, no
  save-state dot, and no `Save…` header button. Pressing `Cmd/Ctrl+S` shows a short toast
  (`"Data views aren't saved."`) and creates no file. Clicking or Quick-Opening a data file that
  already has an open tab focuses that tab and preserves its query edits without re-running.
- **Replaces double-click-to-insert in the File Explorer.** Double-clicking a data file previously
  mutated the active notebook unexpectedly. Double-click insert, `Enter`-to-insert, and the inline
  hover `+` button are removed from data file rows in `FileTreePane.tsx` (attached host tables keep
  their `+` button and double-click/`Enter` insert behavior). Single-clicking a data file still
  selects it in the right-hand inspector (`onSelectSource`), keeping its **Source Schema** visible
  across the initial auto-run (and synced when switching between open data file tabs), so the
  inspector's **Insert `from '<rel>'`** action (and Quick Open `Shift+Enter`) remain the clean way
  to insert notebook-relative paths into a notebook or script.
- **Large files.** Reading goes through the query engine with D-066's row cap; size warnings or
  caps for very large/wide data files are tracked in M4-29.
*(M4-28, 2026-12-09.)*

### D-083 — Unspecified behaviour follows SQL and DuckDB users' expectations; amends D-014
**Accepted.** DataScript competes with DuckDB for analysts working on local files, not with Kusto.
D-014's rule ("where the spec and the function catalog are silent, follow KQL") kept pulling the
backlog towards KQL's catalog, including features that only make sense in a hosted log store with
a term index, on .NET. *(Maintainer, 2026-12-12, from a review of DataScript against DuckDB.)*

- **The rule.** Where LANGUAGE.md and the function catalog are silent, choose what an analyst
  coming from SQL or DuckDB would expect. KQL supplies the pipe style and, where they fit, names.
  When the two differ, mark the choice ≠ KQL in LANGUAGE.md and give the KQL spelling an old-name
  error with a fix (`FOREIGN_NAMES`, D-077) or an entry in M2-06's table of unsupported functions.
- **What stays from D-014.** Its explicit choices (Rust `regex` syntax, truncating integer
  division, overflow and division by zero as `DS4003`, `Capabilities::deviations`) stand. Its
  "`startofweek` starts on Sunday" is replaced by D-084.
- **Candidate lists.** Task files that say "confirm each against KQL's documentation" (M2-50,
  M2-51) now pick each function's name and behaviour by this rule: KQL's name where it reads well
  and matches D-077, the SQL or DuckDB name where KQL's is a .NET or Kusto artifact
  (`strcat_delim` → `concat_ws`, `strrep` → `repeat`), and the other name in `FOREIGN_NAMES`.
- **Applied so far.** D-084 to D-093, decided together on 2026-12-12.

### D-084 — `day_of_week` returns 1 (Monday) to 7 (Sunday); weeks start on Monday (M2-42)
**Accepted.** Two ≠ KQL changes, landed with M2-42's rename so the golden files are re-blessed
once. *(Maintainer, 2026-12-12.)*

- **`day_of_week` returns a `long`**, ISO 8601 numbering: 1 is Monday, 7 is Sunday. KQL returns
  the `timespan` since the previous Sunday, so grouping by weekday gave keys such as
  `1.00:00:00`, and every other tool (DuckDB's `isodow`, Python, Excel) returns a number. An old
  `dayofweek(ts) == 1d` gets D-077's fix to `ts.day_of_week() == 1d`, which is then a `DS2003`
  type error rather than a wrong answer. The `DS1004` help for `dayofweek` says that the result
  is a number from 1 (Monday) to 7 (Sunday).
- **Weeks start on Monday** in every week function: `start_of_week`, `end_of_week`,
  `datetime_diff("week", …)` and `datetime_part("week_of_year", …)` (already ISO). Before this,
  the first three used Sunday and the last used ISO weeks, so a Sunday order fell into different
  weeks depending on the function. `start_of_week` and `end_of_week` already take KQL's optional
  integer offset in weeks as their second argument (`start_of_week(ts, -1)`); the week start is
  an optional string after it, `"monday"` (the default) or `"sunday"`, and may also be the second
  argument when there is no offset (`ts.start_of_week("sunday")`,
  `ts.start_of_week(-1, "sunday")`). Case does not matter (`"Sunday"` works), as for
  `datetime_part`'s units. Any other string is `DS4004`.
- **Silent part.** The week-start change gives no error for old code, so LANGUAGE.md §7 marks it
  ≠ KQL.

### D-085 — String operators: case-sensitive by default, `~` ignores case (M2-49)
**Accepted.** Amends D-077's list of string operators (`has_prefix`, `has_suffix` and the `_cs`
forms). *(Maintainer, 2026-12-12.)*

- **One rule for case.** Every string operator respects case, like `==`, SQL's `LIKE`, DuckDB and
  Python. A trailing `~` ignores case, as it already does in `=~` and `in~`: `contains~`,
  `!contains~`, `starts_with~`, `ends_with~` (and their `!` forms), `has~`, `has_any~`.
  `matches regex` uses `(?i)` in the pattern.
- **`_cs` forms retire.** `contains_cs`, `has_cs`, `starts_with_cs` and the rest mean what the plain
  operator now means, so each is an error with a machine-applicable fix to the plain form.
- **Not added.** `has_prefix` and `has_suffix` (easy to confuse with `starts_with`/`ends_with`):
  an error whose fix, when the operand is a string literal, is `matches regex` with the escaped
  text, keeping KQL's case-insensitivity with `(?i)` (`has_prefix "curl"` →
  `matches regex @"(?i)\bcurl"`). `\b` differs from KQL's terms on `_` and before punctuation,
  so that form is only a suggestion; M2-49 decides whether an exact pattern is worth a
  machine-applicable fix. `has_all`: an error whose fix, for a literal list, is one
  `has~` per item (KQL's `has_all` ignores case) joined with `and`, in parentheses where the
  surrounding expression binds tighter (`not s has_all ("a", "b")` →
  `not (s has~ "a" and s has~ "b")`).
- **Kept.** `contains`, `starts_with`, `ends_with`, `in`, `==`, `!=`, `=~`, `in~`,
  `matches regex`, and `has` and `has_any` for searching logs by word. Kusto's `has` is fast
  because of its term index; DataFusion has none, so `has` stays for its meaning, not its speed.
- **Cost, accepted.** A KQL `contains` pasted in becomes case-sensitive with no error, warning or
  fallback. LANGUAGE.md §4 marks the default ≠ KQL.

### D-086 — Time: drop .NET leftovers, use strftime formats, add epoch units (M2-51, M2-61)
**Accepted.** Kusto runs on .NET, and several time features copy .NET's `DateTime` and `TimeSpan`.
Each is ≠ KQL. *(Maintainer, 2026-12-12.)*

- **No `tick` unit.** A tick is 100 ns, and DataScript time has microsecond precision, so `25tick`
  silently became `2us`. `25tick` is `DS0003` ("DataScript time has microsecond precision"), with
  help suggesting the nearest whole microseconds.
- **No clock-style `timespan(…)` literal.** Every `timespan([-][d.]hh:mm[:ss[.fffffff]])` form,
  such as `timespan(1.02:03:04)`, `timespan(00:30:00)` or `timespan(-01:00)`, is `DS0003` with a
  machine-applicable fix to a sum of units in parentheses, `(1d + 2h + 3m + 4s)`, which the
  compiler folds to a constant. The parentheses keep the meaning in any context
  (`ts - timespan(1.02:03:04)`, `timespan(1.02:03:04) * 2`); a single unit needs none
  (`timespan(00:30:00)` → `30m`, `timespan(00:00:00)` → `0s`). A negative one is always
  wrapped, `timespan(-01:00)` → `(-1h)`, since unary `-` binds more loosely than a method call
  (`-1h.to_string()` would negate the string). Digits below a microsecond get help, not a fix,
  as `tick` does. The
  short forms (`timespan(90m)`) stay. `to_timespan()` keeps reading the .NET format, for data
  exported by .NET systems, and also reads ISO 8601 durations (`"PT1H30M"`).
- **strftime formats.** `format_datetime` and `format_timespan` take strftime codes (`%Y-%m-%d`),
  the convention of DuckDB, Python, Polars, C and Rust's `chrono` (which DataFusion's `to_char`
  uses). .NET codes are easy to get wrong (`MM` is the month, `mm` the minute). A format with no
  `%` that contains `yyyy`, `MM`, `dd` or `HH` is `DS4004` naming the strftime equivalent.
- **`s.parse_datetime(format)`**, DuckDB's `strptime`, for dates such as `11/12/2026`.
- **Epoch numbers take a unit.** `n.to_datetime(1ms)` reads milliseconds since 1970-01-01, and
  `ts.to_long(1ms)` is the inverse; any positive `timespan` constant is a unit, as in `bin(1h)`.
  This replaces KQL's four `unixtime_*_todatetime` functions, which become errors with a fix
  (`unixtime_milliseconds_todatetime(n)` → `n.to_datetime(1ms)`). `FOREIGN_NAMES` only renames,
  so the fix, which adds a unit argument, is a custom one. Without a unit,
  `n.to_datetime()` stays M2-20's error, whose help suggests the unit form.

### D-087 — Time zones through `chrono-tz` (M2-62)
**Accepted.** Answers the open point in M2-51. *(Maintainer, 2026-12-12.)*

- Values stay UTC. `ts.utc_to_local("America/New_York")` and `ts.local_to_utc(zone)` convert
  between UTC and wall-clock time in an IANA zone, so an analyst can group by local days. KQL's
  `datetime_utc_to_local` and `datetime_local_to_utc` go into `FOREIGN_NAMES` with a fix.
- The zone database comes from the `chrono-tz` crate, which embeds it and builds for `wasm32`,
  so the browser runtime gets the same answers as the CLI.
- An unknown zone name is `DS4004` with a did-you-mean, at check time when the name is a constant
  (D-049).
- A `datetime` type that carries a zone (DuckDB's `TIMESTAMPTZ`) is not part of this decision.

### D-088 — Aggregate filters `agg(...) where pred` replace the `_if` aggregates (M2-06)
**Accepted.** ≠ KQL. Any aggregate call may be followed by `where <predicate>`, and only the rows
where the predicate is true reach that aggregate. This is DuckDB's and PostgreSQL's
`FILTER (WHERE …)` in pipe-style wording. *(Maintainer, 2026-12-12; first decided as "keep the
`_if` family", changed the same day before any of it was built.)*

```ds
from orders
| summarize
    revenue    = sum(amount),
    east_avg   = avg(amount) where region == "east",
    big_orders = count() where amount > 100,
    p90_west   = percentile(amount, 90) where region == "west"
  by month = timestamp.start_of_month()
```

- **Why.** One rule works for every aggregate, including `percentile`, `stdev`, `make_list` and
  user-defined aggregates (M2-05), where the `_if` family would need a new function each time
  (`avg_if`, `min_if`, `max_if`, `count_distinct_if`, `take_any_if`, `percentile_if`, …) and
  adds names without adding power.
- **Scope of the predicate.** The predicate runs to the end of the enclosing expression: it
  stops at the first `,`, `)`, `by`, `|` or `;` that is not nested inside it, so
  `coalesce(sum(amount) where region == "east", 0)` and `summarize count() where ok by region`
  work, and
  `count() where a > 1 and b < 2` filters on both conditions, and a filtered aggregate inside a
  larger expression is written in parentheses. Rates, the main use, read naturally:
  `error_rate = (count() where status >= 500) * 1.0 / count()`. Without parentheses,
  `count() where ok / count()` reads `ok / count()` as the predicate (a type error, since an
  aggregate inside the predicate is an error). The predicate sees the input row's columns, like
  the aggregate's argument; it must be `bool`. `=` in the predicate gets `DS0110`'s fix to `==`.
- **Parsing.** `where` after an aggregate call inside `summarize` (and later in a window call,
  M2-58) is a contextual keyword; after a call nothing else can start with `where` on the same
  line. A `where` that starts a line is ambiguous with a forgotten `|` (`DS0102`):
  `summarize total = sum(amount)⏎where total > 100` must not quietly filter the aggregate. M2-06
  sets the line rule (for example, a line-start `where` is a filter only when indented deeper
  than the item's first line) and tests both readings. A filter on a call that is not an
  aggregate, or outside `summarize`, is an error.
- **`_if` functions retire.** `count_if(p)` and `sum_if(x, p)` (and KQL's `countif`, `sumif`,
  `avgif`, `minif`, `maxif`, `dcountif`, `take_anyif`) are errors with a machine-applicable fix to
  the filter form: `count_if(p)` → `count() where p`, `sum_if(x, p)` → `sum(x) where p`. When the
  call is not the whole item, the fix wraps it in parentheses
  (`count_if(ok) / count()` → `(count() where ok) / count()`). The fix keeps the item's name,
  adding the generated one if the item had none, so the output column does not change.
- **Generated names.** An unnamed filtered aggregate would otherwise collide with the same
  aggregate unfiltered (`avg(amount)` and `avg(amount) where …` are both `avg_amount`). M2-06
  decides between D-040's collision numbering and requiring a name (an error with a fix that
  inserts one); requiring a name is the recommendation.

### D-089 — A conversion that fails on a value is a runtime error; `try_` versions return null (M2-57)
**Accepted.** ≠ KQL. *(Maintainer, 2026-12-12.)*

- **The rule.** `to_long`, `to_int`, `to_real`, `to_bool`, `to_datetime`, `to_timespan` (and later
  `to_decimal`, `to_guid`) raise a runtime error when a value does not convert (`"abc"`, `"12,5"`
  as a real, `"2026-13-01"`, a `long` outside `int`'s 32 bits), as DuckDB's `CAST` does. Before,
  the value became null: one bad row in a CSV quietly dropped out of a `sum` while still counting
  in `count()`.
- **`try_` versions.** `try_to_long`, `try_to_real` and the rest return null instead, like DuckDB's
  `TRY_CAST`. With method calls (D-077), typing `price.` lists both.
- **The error** names the value and, where the engine knows them, the column and the file, with
  help pointing at the `try_` version. It takes a code from M2-57's block.
- **Unchanged.** Null in, null out. `to_string` cannot fail. M2-20's check-time error for pairs of
  types that can never convert stays; this covers values that fail at run time.
- **Reader schema overrides** (M2-09, `schema = (price: real)`) follow the same rule, with a reader
  option to turn values that do not convert into null.
- **Cost, accepted.** KQL code that relied on nulls stops with an error, which says what to write.

### D-090 — Window functions with `over (…)`; no KQL row functions (M2-58)
**Accepted.** ≠ KQL. *(Maintainer, 2026-12-12.)*

- **Why.** KQL's row functions (`prev`, `next`, `row_number`, `row_cumsum`, `row_rank_dense`,
  `row_rank_min`, `row_window_session`) read the row above, on input that `sort` or `serialize`
  made "serialized". Group boundaries leak silently (`amount - prev(amount)` compares a customer's
  first order with the previous customer's last), the meaning depends on every operator before
  the call, ties in `sort` (not stable, LANGUAGE.md §3.4) change results between runs, there are
  no frames, and one global order runs on one core.
- **Window calls.** Any aggregate, and the window functions `row_number`, `rank`, `dense_rank`,
  `ntile`, `percent_rank`, `lag`, `lead`, `first_value` and `last_value`, take
  `over ([by keys] [sort by keys] [frame])`, reusing `summarize`'s `by` and `sort`'s `sort by`:
  `sum(amount) over (by customer_id sort by ts asc)`,
  `avg(x) over (sort by day asc rows 6 preceding)`, `sum(x) over (sort by ts asc range 7d preceding)`.
- **Frames.** `rows N preceding`, `rows between N preceding and M following`, and time ranges.
  Without a frame, the SQL default: with a `sort by`, the start of the group to the current row
  and every row tied with it on the sort keys (`range between unbounded preceding and current
  row`), so tied rows get the same running total; the whole group otherwise.
- **Where.** In `extend` and `project`. A window result is filtered with an ordinary `where` after
  the `extend`, so no `QUALIFY` clause is needed.
- **Checks.** Unknown columns in `by`/`sort by` get did-you-mean; an order-dependent function
  (`lag`, `rank`, …) without `sort by` is an error; a `dynamic` sort key is rejected as in `sort`;
  a frame on a function that ignores frames is a warning; a missing direction is `DS2103`.
- **Lowering** to DataFusion's window operator, which runs groups in parallel.
- **KQL's row functions and `serialize`** are not implemented. M2-06's unsupported table lists the
  functions; M2-58 gives each, and `| serialize`, help that shows the window form
  (`prev(amount)` → `lag(amount) over (sort by …)`). `prev(x)` may come back later as shorthand
  for `lag(x)`, still requiring an `over` with a `sort by`.
- **Q-011.** Window functions are one of the triggers for revisiting gap filling.

### D-091 — Native `list`, `struct` and `map` types beside `dynamic`; amends D-074 (M2-59, M2-63, M2-64)
**Accepted.** *(Maintainer, 2026-12-12, before M2-35 and M2-36 start.)*

- **Types.** `list<T>`, `struct{name: T, …}` and `map<K, V>` keep Arrow's `List`/`LargeList`,
  `Struct` and `Map` as they are. `dynamic` stays for JSON whose shape really varies (NDJSON logs,
  mixed-type columns).
- **Amends D-074.** Parquet nested columns are no longer converted to `arrow.json` at the scan;
  they read as native types. D-074's representation of `dynamic` itself is unchanged.
- **Why.** Writing every nested value out as JSON and parsing it again costs time; the checker
  cannot see field names, so `item.qtty` gives a column of nulls instead of an error; every field
  of a `dynamic` value needs a conversion (`item.qty.to_long()`); and once `output` lands, a file
  read and written back would change its schema.
- **Access.** `item.qty` is a typed field access (an unknown field is an error with did-you-mean
  and the list of fields); `items[0]`, `attributes["color"]` index lists and maps.
  `mv-expand` over a `list` lowers to DataFusion's `unnest`.
- **Open points.** How the types are spelled in `getschema` and in schema overrides (M2-09)
  (M2-59, M2-63); equality, ordering and grouping on nested types (DuckDB allows all three), and
  whether D-061's JSON inference produces a `struct` when every sampled record agrees (M2-64).

### D-092 — A `date` type (M2-60)
**Accepted.** DataScript reads other people's files and, once `output` lands (M2-25), writes them
back, so reading should not change a column's type. *(Maintainer, 2026-12-12. This first also
kept integer widths as read; that part moved to Q-012 the same day, so it can be decided with
its edge cases before anyone builds it.)*

- **`date`**, stored as Arrow `Date32`. Parquet `Date32`/`Date64` columns read as `date`, not as
  `datetime` at midnight UTC, and CSV columns that hold only `yyyy-mm-dd` read as `date`.
  Literal `date(2026-12-11)`; `ts.to_date()` drops the time; `date - date` is a `timespan`;
  `start_of_month` and the other `start_of_*`/`end_of_*` functions accept dates. Comparing a
  `date` with a `datetime` widens the date to midnight UTC. Open for M2-60: the type of
  `date + timespan` (DuckDB: `date + integer` is a date, `date + interval` a timestamp).
- **Not part of this decision.** Integer and float widths (Q-012, M2-65). Nanosecond timestamps
  stay truncated to microseconds (LANGUAGE.md §5.1). `decimal` is M2-10's.

### D-093 — No `lookup` or `as` operators (M2-01)
**Accepted.** Each duplicates something DataScript already has. *(Maintainer, 2026-12-12.)*

- **`lookup`** is a left outer join that does not repeat the key column, and D-019 already gives
  `join … on key` one key column. `| lookup customers on customer_id` is an error with a
  machine-applicable fix to `| join kind = leftouter customers on customer_id`. KQL's hint that
  the right side is small is not needed: DataFusion picks a broadcast join from table sizes.
- **`as`** names a sub-result for later use, which `let` already does with a clearer start.
  `| as big_orders` is an error whose help shows the `let` form.
- **Kept** although redundant: `rightouter`, `rightsemi` and `rightanti` (already implemented),
  `order` and `limit` (completion and docs offer only `sort` and `take`), and `union withsource`
  (M2-53).

### D-094 — Follow DataFusion where it already does what we need; amends D-044, D-045 (M2-70)
**Accepted.** From an architectural review of the DataFusion backend: D-083 moved DataScript's
semantics towards SQL, which is mostly what DataFusion already does, and the backend still
reimplemented several things DataFusion provides. *(Maintainer, 2026-12-13.)*

- **Built-in functions where they cannot fail and match.** A catalog function lowers to a
  DataFusion built-in when the built-in cannot fail, neither on a value nor while DataFusion
  plans it, and its results are exactly LANGUAGE.md's, also after DataFusion's plan rewrites
  (`simplify`, `preimage`, its ordering rules). Everything else stays a span-carrying UDF
  (D-045), so its runtime error points at the expression: checked integer and temporal
  arithmetic, conversions, regexes, and functions whose arguments are only checked when
  constant. Built-ins now: `tolower`, `toupper`, `strlen` (`character_length`, cast to `long`),
  `floor` (its comparisons become range tests on the argument, which keep IEEE results),
  `ceiling`, `exp`, the string operators `contains` and `endswith` (`_cs` and `!` forms; the
  case-insensitive ones compare `lower()`ed operands, as the kernels did) and the lowercasing in
  `=~`, `!~`, `in~`, `!in~`. **Not** built-ins, because DataFusion differs: `sqrt` (fails on a
  negative number; we give `NaN`), `pow` (fails on `0 ^ negative`; we give `inf`), `log` and
  `log10` (the ordering rules of `ln`/`log10` fail while planning a filter over input sorted by
  them, "Input range of LN contains out-of-domain values"), `startswith` (against a literal it
  becomes `LIKE`, whose pattern DataFusion compiles to a regex that can fail), `replace_string` (an empty lookup), `round` (half away from zero; checked on integers),
  `strcat` (our value formatting), the datetime functions (Sunday weeks until D-084 lands, and
  `date_trunc` fails outside chrono's range), and `has`, `substring`, `indexof`, `trim`,
  `extract`, `matches regex`.
- **The record is the code.** `lower.rs::BUILTINS` lists the built-in functions; a test checks
  that each lowers without our UDFs and every other scalar function with one, so the list cannot
  drift. Golden cases in `tests/cases/functions/builtins/` pin edge cases (Unicode case mapping,
  Greek final sigma, `ß`, dotted `İ`, combining marks, emoji, empty and null strings, `NaN`,
  `±inf`, `-0.0`) on values DataFusion cannot fold at plan time, and property tests
  (`builtin_props.rs`) compare each built-in with the Rust standard library behaviour the
  kernels had, bit for bit for reals, against columns and against literals.
  `plan_rewrites.dstest` pins the plan-time cases: the `log` and `startswith` failures above and
  `floor`'s range tests. A DataFusion upgrade that changes one fails there.
  Functions added later (M2-50, M2-51, M2-62) follow the same rule and add their cases.
- **Corrects D-045.** D-045 said the crate builds DataFusion without its string, math, regex and
  datetime function sets. It never did: `datafusion` depends on `datafusion-functions` with its
  default features, so every set was compiled in and registered. Naming `string_expressions`,
  `unicode_expressions` and `math_expressions` in `Cargo.toml` cost 0.3 KB of wasm.
- **Row limits are in the plan.** With `ExecContext::row_limit`, the DataFusion plan ends in
  `LIMIT row_limit + 1`, so a sort keeps only the top rows (TopK) and scans stop early; the
  session's `LimitedBatchStream` still cuts the result and sees the extra row that marks it
  `truncated` (D-066). Before, the UI's 10,000-row cap sorted the whole input. Two effects
  callers can see: rows that tie on the sort key may come out in a different order than a full
  sort gives (D-083 never fixed the order of ties), and a runtime error in a row past the limit
  no longer stops the query when the plan never computes that row. The limit must never wrap a
  plan that writes a file (M2-27).
- **Parquet globs with different schemas are one table** *(amends D-044)*. The scan reads them
  with one `ListingTable` over the merged, widened schema, and DataFusion maps each file's
  columns by name, fills missing ones with nulls and casts the rest. Per-file tables combined
  with `UNION ALL` remain for CSV whose headers differ (DataFusion applies a table schema to CSV
  by position, confirmed in DataFusion 55's `CsvSource`) and for Parquet files with `UInt64`
  columns (the check names the column, `DS4003`) or nested columns (converted to `dynamic` until
  M2-63). Per-file schema inference, still needed for `DS3005`, now reads 16 files at a time in
  path order.
- **One long-lived DataFusion session per engine.** `DataFusionEngine` builds its
  `SessionContext` once, with its session state, function registry and memory pool. Its Parquet
  footer (metadata) cache is emptied at the start of each call: it checks an entry only against
  the file's size and modification time, which a quick rewrite can keep, and a fresh session per
  call never kept it longer either. DataFusion's list-files cache is off: it never expires, and DataFusion falls back to a listing
  when a file it was given is gone, so it could show a deleted file. The engine lists files
  itself. A sandboxed run (D-016) gets a session derived from it with its own object-store
  registry holding that run's `SandboxedObjectStore`, sharing the memory pool, disk manager and
  cache manager; concurrent runs with different sandboxes never see each other's store.
- **`ds explain --engine`** prints, after the IR, DataFusion's optimized logical and physical
  plans of each query (`Engine::explain`, `Session::explain_engine`). They change between
  DataFusion versions, so golden files never contain them; Rust tests check single facts
  (`TopK(fetch=…)`, one scan).
- **Not done: a `TableProvider` per source.** Wrapping a resolved source in a `TableProvider`
  would move the per-file union into physical-plan code without removing any; the logical union
  already lets the optimizer push filters and projections into each file's scan. Revisit if
  M2-12 (per-file error attribution) needs it.
- **Nested types use DataFusion's functions** (handed to M2-59, M2-63, M2-35, M2-36). Field access,
  list indexing, map lookup, `unnest` and the array functions come from DataFusion's
  `nested_expressions` set instead of new kernels. That set is not compiled in today; enabling it
  adds 1.06 MB raw and 0.21 MB gzipped to the wasm engine (6.23 → 6.44 MB gzipped against a 10 MB
  budget, measured on `wasm-release` before `wasm-opt`), so the first task that lowers to it
  enables it.
- **Parquet output uses DataFusion's writer** (handed to M2-27, M2-26). `output` to `.parquet`
  runs through DataFusion's Parquet sink (`DataFrame::write_parquet` / `ParquetSink`), whose
  `TableParquetOptions` already cover M2-26's `compression`, `compression_level` and
  `row_group_size`, instead of a new writer in `datascript_engine::writers`. CSV and JSON output
  stay on DataScript's writers, which `ds run --format csv|json` must match byte for byte.

## Proposed (open questions)

### Q-005 — Quoted identifiers vs path strings
`['order id']` (KQL bracket syntax) is a column name, while `'orders.csv'` after `from` is a
path (`from 'orders.csv'`, D-036). This is unambiguous to the parser, but check with users that it is not confusing.

*Deferred (M1-13, 2026-11-22):* nothing to decide without users. M1 keeps both forms; the
`DS1001` help already says "a column name is written without string quotes" when a string is
used where a column is expected. Revisit with the first user feedback, carried over to M6-01.

### Q-006 — Hive-style partitioned directories
DuckDB users expect `'data/year=*/month=*/*.parquet'` to expose `year` and `month` as columns.
DataFusion's `ListingTable` supports this. Decide whether it is automatic, opt-in
(`read_parquet(..., hive = true)`), or later. Not needed for M1.

### Q-008 — Does KQL error on integer overflow and integer division by zero?
D-014 says these are runtime errors and calls that "following KQL". Check real KQL behaviour in
M1-09. If KQL wraps or returns null, either keep the rule and mark it ≠ KQL in LANGUAGE.md §4.1,
or follow KQL. Either way, record the answer here.

*M1-09 (2026-11-21):* Microsoft's KQL documentation does not say; the numerical operators page
covers truncating integer division and null propagation only, and no Kusto cluster was available
to try it. DataScript keeps the rule (errors, `DS4003`), which the DataFusion engine now
implements without deviations. Still open: whoever can run KQL should check `print
9223372036854775807 + 1` and `print 1 / 0`, then either mark the rule ≠ KQL in LANGUAGE.md §4.1 or
close this question.

*Deferred (M1-13, 2026-11-22):* still no Kusto cluster, and the documentation still says nothing
about scalar integer overflow or division by zero (only `series_divide` documents IEEE behaviour
for its element-wise division). The rule stays, LANGUAGE.md §4.1 keeps its "not yet verified"
note, and the check is carried over to M6-01, whose reference docs carry the ≠ KQL marks.

### Q-011 — Gap filling: `make-series`, `densify`, or both?
`summarize … by bin(ts, 1d)` returns only the buckets that have rows, so charts draw lines across
missing days and averages per bucket come out too high. Two ways to fill the gaps:

- **`make-series`** (KQL, M2-04 and M2-55): one row per series, with `dynamic` arrays of bucket
  values. It fills gaps and feeds KQL's `series_*` functions, but its output is not an ordinary
  table (filtering a bucket needs `mv-expand` first), it depends on `dynamic` arrays (D-074), and
  `RenderSpec`, the web charts and the VS Code panel each need a special case to draw it.
- **`densify`** (≠ KQL): `densify day [from lo to hi] step 1d [by keys]` adds the missing rows,
  with nulls in the other columns, and an optional `fill revenue = 0` replaces them. The output is
  an ordinary table, so every operator and chart works unchanged, and it lowers to a generated
  range, a cross join with the distinct keys and a left join.

*Deferred (maintainer, 2026-12-12):* `densify` looks promising but the choice is not settled.
Deferring `densify` alone would leave M2-04 to build `make-series` by default, which is the option
that is hard to reverse, so both wait. M2-04 and M2-55 are `blocked` on this question, and M2's
exit no longer requires `make-series` (ROADMAP.md). Until then `make-series` keeps its "not
available yet" error from the planned-operator list. Revisit when one of these gives evidence:
- `range` (M2-52) lands: gap filling by hand (`range` the buckets, then `join kind = leftouter`
  the aggregates) shows how much a dedicated operator would save.
- Window functions are planned or land: moving averages and comparisons with earlier buckets then
  need no arrays, which removes half of `make-series`'s purpose. *(Planned on 2026-12-12: D-090,
  M2-58. Revisit when M2-58 lands.)*
- A user asks for `series_*` analysis (anomaly detection, curve fitting): the case for arrays.

### Q-012 — Keep integer and float widths as read?
Today every integer column widens to `long` at the scan and every float column to `real` (D-021,
LANGUAGE.md §5.1). Keeping the file's widths instead means a file read and written back (once
`output` lands) keeps its schema, `uint64` values above `i64::MAX` no longer fail at the scan
(`DS4003`), and narrow columns use less memory. It was first part of D-092 and was split out on
2026-12-12 so that the names and edge cases are decided before any code is written. Arithmetic
would still return `long` or `real`, so D-021's guarantee against overflow at 2³¹ holds either way.

**First: whether to do it at all.** Closing this as won't-do is a real option: keep D-021's
widening permanently, drop M2-65, and handle the two concrete problems separately. `uint64` values
above `i64::MAX` could read as `decimal` once M2-10 lands (or stay a runtime error naming the
column), and `output` could take a schema (as readers do, M2-09) so a writer can restore a
narrower type. This costs no new types and no typing rules, but a file read and written back
without a schema still changes its integer widths.

**Type names**, if widths are kept.

| | Names | Cost |
|---|---|---|
| **A. Keep `int` and `long`** | `long` (Int64) and `int` (Int32) stay; the others are `int8`, `int16`, `uint8`, `uint16`, `uint32`, `uint64` (and `float32`, if floats follow) | Two naming styles, but narrow types show only in `getschema`, `describe` and pass-through columns, because arithmetic returns `long`. No churn in the spec, golden files or typed nulls (`long(null)`). DuckDB mixes styles too (`BIGINT`, alias `INT8`). |
| **B. Width names everywhere** | `int8` … `int64`, `uint8` … `uint64`, `float32`, `float64`; `int`, `long` and `real` accepted as aliases | One consistent scheme, but every result now shown as `long` or `real` changes name: the whole spec, most golden files, typed nulls and error messages. |

Leaning (2026-12-12): A, because `long` is the type users see almost all the time.

**Edge cases**, each with the leaning from the review:
- **`int64` with `uint64`** in arithmetic and comparisons. DuckDB widens to `int128`; Arrow has no
  128-bit integer. Leaning: an error suggesting `to_real()`, or `to_decimal()` once M2-10 lands.
- **`uint64` against an integer literal** (`id > 5`): allowed when the literal fits the column's
  type; otherwise an error.
- **`min`, `max`, `take_any`, `arg_max`**: keep the input's width (they cannot overflow). `sum`
  stays `long` (D-021). `avg` stays `real`.
- **`float32`**: follows the same rule (kept as read, `real` in arithmetic); otherwise a round trip
  still changes the schema.
- **Conversions and typed nulls** for the new names (`x.to_int16()`, `uint64(null)`?), and what
  schema overrides (M2-09) accept.
- **Engines.** DataFusion's own coercion of mixed widths differs from these rules in places; the
  binder inserts the casts so the result does not depend on the engine.

Until this is decided, D-021's widening stays, and M2-65 is `blocked` on this question.

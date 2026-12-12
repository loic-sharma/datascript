# M2-07 — Formatter (`ds fmt`): engine, pipeline layout, spacing, comments, LSP

**Status:** todo
**Depends on:** M1-13
**Crates:** `datascript-syntax`, `datascript-cli`, `datascript-lsp`

## Goal
An opinionated, whitespace-only formatter over the CST: keep short single-line queries on one line
when they fit comfortably, preserve already-split pipelines and expand longer ones to one operator
per line with leading `|`, normalize spacing with 2-space indentation, and preserve all tokens and
comments verbatim.

Split 2026-12-11: this task builds the formatter, the pipeline-level layout (at every nesting
depth), spacing, comments and blank lines, `ds fmt`, and LSP formatting. Width-driven wrapping
**inside** a stage (operator lists, `summarize`, function calls, `case(...)`, `top N by`,
`render ... with (...)`, boolean and binary chains, single-item hugging, magic trailing commas) is
[M2-48](M2-48-formatter-wrapping.md)'s; until it lands, line breaks the user wrote inside a stage
are kept (see "Inside a stage, until M2-48" below).

## Acceptance criteria
- [ ] `ds fmt [--check] <files>`.
- [ ] Idempotent and comment-preserving over the whole golden corpus (an automated test).
- [ ] Refuses to format files with syntax errors, saying why.
- [ ] A test that formatting never changes a non-trivia token (compare the token streams before
      and after over the golden corpus).
- [ ] Every example below is a formatter golden case.
- [ ] `textDocument/formatting` in the language server, with an LSP test (see "Carried over").

## Carried over
- [ ] (from planning, 2026-11-22) If M3-03 is done, add `textDocument/formatting` to the language server (M3-03 left it for after this task), with an LSP test.
- [ ] (from M1-24) When a pipeline is multi-line, `from <source>` stays on the first line, with operators on the following lines: `from orders⏎| where …`, never `from⏎orders`.
- [ ] (from M2-19) Never add or remove a trailing `,` in comma-separated lists (preserve an existing trailing `,` verbatim, since D-059 makes trailing commas optional and the formatter is whitespace-only). (The magic-trailing-comma layout is M2-48's.)
- [ ] (from planning, 2026-11-24) If M2-23 (`describe`), M2-25 (`output`), M2-26 (writer calls such as `write_csv('x.csv', delimiter = ';')`) or M2-47 (`force_quote = (a, b)`) is done, format them, with formatter golden cases. (Whichever lands after this task formats its own syntax.)
- [ ] (from D-077, amended by D-079) After M2-43, string operators are snake_case (`starts_with`)
      and `getschema` is `get-schema`; pipe operators keep hyphens, so keep the rule for
      hyphenated names, add `get-schema` to it, and use the new string-operator names in the
      spacing rules. (How a long method chain wraps is M2-48's.)
- [ ] (from the DuckDB review, D-085…D-092) If they have landed, format the new syntax with golden
      cases: the `~` string operators and `has_any` (M2-49), aggregate filters
      `agg(...) where pred` (M2-06), window calls `f(...) over (...)` (M2-58) and `date(...)`
      literals (M2-60). Whichever lands after this task formats its own syntax (each says so).

## Formatting rules

- **Whitespace-only contract:**
  - The formatter **only** edits whitespace trivia between tokens — it never adds, removes, or
    rewrites non-trivia tokens.
  - Semicolons (including any trailing `;` at EOF), optional trailing commas in lists (D-059 —
    never added or removed), string quote styles (`'...'` vs `"..."`),
    verbatim strings (`@"..."`, `@'...'`), escape sequences, number spellings (`1_000_000`, `.5`,
    `1e-3`), single-token literal text (including interior spaces inside `datetime( 2024-01-31 )`
    or `timespan( 1d )`), quoted identifiers (`['order id']`, `["it's"]`), and operator aliases
    (`sort` vs `order`, `take` vs `limit`, explicit `kind = inner`) are all preserved verbatim.
  - DataScript strings are single-line (`DS0002` on unescaped newlines). Multiline `/* ... */`
    block comments preserve their interior lines verbatim (only leading whitespace before the
    opening `/*` is adjusted to match surrounding indentation).
- **Line width, indentation & line endings:**
  - 100-column soft target; **2 spaces** per indentation level (spaces, never tabs); LF (`\n`) line
    endings; no trailing spaces; a single trailing newline at EOF (whitespace-only files format to
    empty).
  - All `+N` indents below are relative to the enclosing stage's `|` column (or the enclosing
    statement's start column). Because multi-line tabular `let` stages sit at column 0, wrapped
    constructs inside them use the exact same indentation as top-level queries.
- **Pipelines & leading `|`:**
  - **Single-line when written on one line and it fits:** If a pipeline (a query statement or a
    tabular `let`) has no newline between its stages in the input, fits within 100 columns
    (including any `;` on that line), has no internal comments, and has no multi-line stages or
    sub-expressions (such as a wrapped subquery, or a stage the user wrote across several lines;
    once M2-48 lands, also a list with a trailing `,`, or a wrapped `case(...)`, `read_csv(...)` or
    `render ... with (...)`), keep it on one line:
    `from 'orders.csv' | where amount > 10 | take 5`.
  - **Already-split pipelines stay split:** If the input already has a newline before any `|` stage
    of a pipeline, keep the pipeline multi-line (one `| <operator>` per line), even if it would
    fit within 100 columns.
  - **`from <source>` stays on line 1 (M1-24):** Never break between `from` and `<source>`.
    `from\n  orders\n  | count` pulls `orders` onto line 1 while keeping `| count` on line 2
    (because the input already had a newline before `|`). If `<source>` is a long reader call
    (`read_csv(...)`), `from read_csv(` starts line 1 (its arguments wrap inside `(...)` once
    M2-48 lands).
  - **Multi-line layout:** Put each `| <operator>` on its own line with a leading `| ` (one space
    after `|`), at **column 0** for both top-level queries and tabular `let`s (`let name = from
    <source>` on line 1, `| <operator>` at column 0 — never indented).
  - **Parenthesized pipelines:** Inside `join`, `union`, `from (...)`, or a statement starting with
    `(from ... | ...)`, keep the parenthesized pipeline inline if it had no newline between its
    stages, its enclosing line fits within 100 columns, and it has no internal comments or
    multi-line sub-expressions. Otherwise break after `(` and before `)` and format the inner
    pipeline multi-line (`from` and each `|` stage indented +2 spaces relative to the enclosing
    line).
  - Hyphenated operator names (`project-away`, `project-rename`) have no spaces around `-`.
- **Spacing:**
  - Single space around `|` on single-line pipelines, around binary operators (`+`, `-`, `*`, `/`,
    `%`, `==`, `!=`, `<`, `<=`, `>`, `>=`, `=~`, `!~`, `and`, `or`, `in`, `!in`, `in~`, `!in~`,
    `between`, `!between`, `has`, `!has`, `contains`, `startswith`, `endswith`, `_cs` variants (`~` forms after M2-49),
    `matches regex`), around `..` in `between (lo .. hi)`, and around `=` everywhere (`let`, column
    aliases, `project-rename`, `join kind = ...`, named function arguments, `render ... with (...)`
    properties).
  - No space after unary `-` (`-x`, `-(a + b)`). Keep a space between binary `-` and unary `-`
    (`a - -b`).
  - Prefix `not`: single space before a non-parenthesized operand (`not active`, `not a == b`); no
    space before `(` in the call-like form (`not(active)`), which binds like a call (D-029).
  - No space before `,` or `;`; single space after `,` on single-line lists. On wrapped lists, a
    trailing `,` stays attached to the last item's line (with no space before `,`, and immediately
    before any trailing `;` on an operator list, e.g. `customer_id,;`).
  - No space inside `(...)` (except inside single-token literals like `datetime( 2024-01-31 )`,
    where verbatim token text wins), between a function name and `(`, around `.` in member access
    (`$left.a`, `record.field`), or before `[` in indexing (`items[0]`).
  - **Bracket indexing vs quoted identifiers:** Non-string index expressions have no spaces inside
    `[...]` (`items[0]`, `items[i + 1]`). When `[` is followed by a string literal (`INDEX_EXPR`),
    normalize to a single space inside `[` and `]` (`payload[ 'key' ]`, `payload[ "key" ]`) —
    **never** remove the space between `[` and a quote, which would re-lex as a `QUOTED_IDENT`
    token (`['key']`, `LANGUAGE.md` §1 / D-034).
  - Single space before `(` in `in (...)` / `!in (...)` / `in~ (...)` / `!in~ (...)` and
    `between (...)` / `!between (...)`.
- **Inside a stage, until M2-48:** M2-07 never adds or removes a line break inside a stage (or
  inside the `from <source>` head), except around a parenthesized pipeline, which follows the
  pipeline rules above. A stage written on one line stays on one line, even past 100 columns. A
  stage the user wrote across several lines keeps those line breaks, and each continuation line
  keeps its indentation relative to the stage's `|` (tabs become 2 spaces, trailing spaces go).
  Spacing between tokens on each line is normalized as below. M2-48 replaces this with the
  wrapping rules; its examples show the target layout.
- **Semicolons & blank lines:**
  - Semicolons are preserved verbatim (never added or removed). A statement following `;` starts on
    a new line.
  - **Never insert a blank line after `;` automatically:** consecutive statements with no blank line
    between them in the input stay on consecutive lines; an intentional single blank line between
    statements is preserved.
  - **Collapse 2+ consecutive blank lines to 1** anywhere in the file.
  - Remove stray blank lines without comments inside a pipeline; preserve at most one blank line
    before a standalone comment introducing a new section of a pipeline.
- **Comments:**
  - Preserve every `//` line comment and `/* ... */` block comment in place relative to its
    surrounding tokens.
  - A **trailing end-of-line comment** after a statement's last token (`from orders | count // note`,
    `let cutoff = ago(30d); // rolling window`) stays on that line separated by a single space and
    does **not** force a single-line statement to become multi-line.
  - Any comment *inside* a pipeline (between stages or on an intermediate stage) forces the pipeline
    to format multi-line; comments inside a list, `case(...)`, `summarize`, or `with (...)` stay
    attached to their item or branch (M2-48 makes them force the enclosing construct to wrap).
  - Standalone comments before a pipeline stage stay directly above the following `| <operator>` at
    the same indentation level.
  - Inline `/* ... */` comments mid-expression stay in place separated by a single space from
    adjacent tokens (`where a /* note */ > 1`) without forcing a line break *within that
    expression* unless the comment is multi-line. They are still internal comments, so a pipeline
    containing one formats multi-line (one `| <operator>` per line); only a trailing end-of-line
    comment leaves a single-line statement on one line.
- **Syntax errors:** If the lexer or parser produces any **error-severity** diagnostic, refuse to
  format, report the diagnostics, and leave the file untouched. Non-error diagnostics (such as
  warning `DS0004` on a `let`-only script) do not block formatting.

## Examples (before and after)

### 1. Short single-line queries, already-split pipelines, and long pipelines

A short query written on one line (≤ 100 columns) stays on one line with normalized spacing:

Before:
```ds
from   'orders.csv'|where   amount>10  |  take   5
```

After:
```ds
from 'orders.csv' | where amount > 10 | take 5
```

A short query that is **already split across lines** stays split — while `from <source>` is pulled
onto line 1 (M1-24):

Before:
```ds
from
    orders
  |  where   amount > 10
  |  count
```

After:
```ds
from orders
| where amount > 10
| count
```

A single-line pipeline exceeding 100 columns expands to one operator per line with leading `|`,
keeping `from <source>` on line 1:

Before:
```ds
from   orders | where   amount>100   and  status=='paid'|project order_id ,customer_id,amount,timestamp|sort by timestamp desc|take   10
```

After:
```ds
from orders
| where amount > 100 and status == 'paid'
| project order_id, customer_id, amount, timestamp
| sort by timestamp desc
| take 10
```

### 2. File sources, globs, and reader function calls

Short single-line file queries stay on one line; longer glob pipelines expand. Consecutive
statements with no blank line between them stay consecutive (no blank line added after `;`):

Before:
```ds
from   'orders.csv'|where amount>0|count;
from 'events/*.ndjson' | where level == "error" and service == "checkout" | project timestamp, message, trace_id | take 20
```

After:
```ds
from 'orders.csv' | where amount > 0 | count;
from 'events/*.ndjson'
| where level == "error" and service == "checkout"
| project timestamp, message, trace_id
| take 20
```

Reader calls get the same spacing as other calls; intentional blank lines are preserved while
consecutive statements stay adjacent. (A reader call too long for its line wraps inside `(...)`
once M2-48 lands; see its examples.)

Before:
```ds
from read_csv('orders.csv',delimiter=';',header=true)|take 5;
from   read_parquet( 'a.parquet' )  |  getschema;

from 'orders.csv' | count
```

After:
```ds
from read_csv('orders.csv', delimiter = ';', header = true) | take 5;
from read_parquet('a.parquet') | getschema;

from 'orders.csv' | count
```

### 3. Scalar and tabular `let` bindings

Short single-line tabular `let`s stay on one line; multi-line tabular `let`s put every `|` stage at
**column 0** (aligned with `let`, not indented):

Before:
```ds
let  min_amount=100;
let   cutoff = ago(30d) ;
let recent=from 'orders.parquet'|where timestamp>=cutoff;

let top_customers=from recent|where amount>min_amount|summarize revenue=sum(amount) by customer_id|top 10 by revenue desc;

from recent|join kind=inner top_customers on customer_id|summarize monthly_revenue=sum(amount) by customer_id, month=startofmonth(timestamp)
```

After:
```ds
let min_amount = 100;
let cutoff = ago(30d);
let recent = from 'orders.parquet' | where timestamp >= cutoff;

let top_customers = from recent
| where amount > min_amount
| summarize revenue = sum(amount) by customer_id
| top 10 by revenue desc;

from recent
| join kind = inner top_customers on customer_id
| summarize monthly_revenue = sum(amount) by customer_id, month = startofmonth(timestamp)
```

### 4. Multiple queries in a script

Statements after `;` start on the next line without inserting a blank line. Because the formatter
only edits whitespace, a trailing `;` is preserved verbatim if present (and never added if absent):

Before:
```ds
from 'orders.csv' | summarize total = sum(amount) by region; from 'orders.csv' | where status == "refunded" and amount > 50 | project order_id, customer_id, amount | sort by amount desc;
```

After:
```ds
from 'orders.csv' | summarize total = sum(amount) by region;
from 'orders.csv'
| where status == "refunded" and amount > 50
| project order_id, customer_id, amount
| sort by amount desc;
```

A `let`-only script (warning `DS0004` does not block formatting; missing trailing `;` is kept as
written, and intentional blank lines are preserved):

Before:
```ds
let tax_rate=0.08;
let recent = from 'orders.csv' | where timestamp >= ago(7d);

let high_value = from recent | where amount * (1.0 + tax_rate) > 500 | project order_id, customer_id, amount
```

After:
```ds
let tax_rate = 0.08;
let recent = from 'orders.csv' | where timestamp >= ago(7d);

let high_value = from recent
| where amount * (1.0 + tax_rate) > 500
| project order_id, customer_id, amount
```

### 5. Expression spacing, tricky operators and bracket indexing

Unary vs binary minus, `not` vs `not(...)`, string operators, `in` / `between`, nested calls,
member access, numeric indexing (`items[0]`), and string-literal indexing (`payload[ 'key' ]`,
keeping spaces inside `[ ... ]` so it cannot fuse into quoted identifier `['key']`). Each stage
fits on its line, so nothing wraps (long chains are M2-48's, example §2 there):

Before:
```ds
from events
| where not   archived and not ( status== "deleted" ) and delta == - 1
| where diff == a--b and total == -(x+y) and msg contains 'timeout' and log has 'error'
| where tag =~ 'prod' and env !~ 'dev' and uri matches   regex '^/api/v[0-9]+'
| where code in(200,201,204) and region !in~ ( 'test' , 'staging' )
| where latency between(10ms..500ms) and score !between ( -10 .. 10 )
| extend label = strcat( toupper( meta.env ) , ':' , items[ 0 ] , ':' , payload[  'key'  ] )
```

After:
```ds
from events
| where not archived and not(status == "deleted") and delta == -1
| where diff == a - -b and total == -(x + y) and msg contains 'timeout' and log has 'error'
| where tag =~ 'prod' and env !~ 'dev' and uri matches regex '^/api/v[0-9]+'
| where code in (200, 201, 204) and region !in~ ('test', 'staging')
| where latency between (10ms .. 500ms) and score !between (-10 .. 10)
| extend label = strcat(toupper(meta.env), ':', items[0], ':', payload[ 'key' ])
```

A stage the user already split keeps its line breaks and relative indentation (until M2-48):

Before:
```ds
from orders
| where amount>0
    and   status=="paid"
| take 5
```

After:
```ds
from orders
| where amount > 0
    and status == "paid"
| take 5
```

### 6. `join` with parenthesized subqueries

Short single-line `join` with an inline subquery stays on one line; a longer `join` breaks its
parenthesized subquery at +2 indent, keeping `) on ...` on one line (wrapping a long `on` list is
M2-48's):

Before:
```ds
from orders | join (from customers | where active) on customer_id;

from orders | join kind=leftouter (from customers | where active | project id, name, region) on $left.customer_id==$right.id, $left.region==$right.region
```

After:
```ds
from orders | join (from customers | where active) on customer_id;

from orders
| join kind = leftouter (
  from customers
  | where active
  | project id, name, region
) on $left.customer_id == $right.id, $left.region == $right.region
```

### 7. `union` and parenthesized head pipelines

Short inline table `union` stays on one line:

Before:
```ds
from 'orders_2023.parquet'|union  'orders_2024.parquet' , 'orders_2025.parquet'
```

After:
```ds
from 'orders_2023.parquet' | union 'orders_2024.parquet', 'orders_2025.parquet'
```

A long `union` with a single parenthesized pipeline breaks it inside `| union (`, as `join` does
(a list of several `union` targets wraps one per line once M2-48 lands). Parenthesized pipelines
at the head of a query follow the same outermost-first rule (short stays inline; when the outer
query wraps, each parenthesized pipeline stays inline if its own line fits, or wraps inside
`(...)` if its line still exceeds 100 columns):

Before:
```ds
(from 'a.csv' | take 5) | union (from 'b.csv' | take 5);

(from 'orders_2024.parquet' | where status == "paid" | top 10 by amount desc) | union (from 'orders_2025.parquet' | where status == "paid" | top 10 by amount desc);

(from 'orders_2024.parquet' | where status == "paid" and amount > 100 | project order_id, customer_id, amount) | union (from 'orders_2025.parquet' | where status == "paid" and amount > 100 | project order_id, customer_id, amount)
```

After:
```ds
(from 'a.csv' | take 5) | union (from 'b.csv' | take 5);

(from 'orders_2024.parquet' | where status == "paid" | top 10 by amount desc)
| union (from 'orders_2025.parquet' | where status == "paid" | top 10 by amount desc);

(
  from 'orders_2024.parquet'
  | where status == "paid" and amount > 100
  | project order_id, customer_id, amount
)
| union (
  from 'orders_2025.parquet'
  | where status == "paid" and amount > 100
  | project order_id, customer_id, amount
)
```

### 8. `render` operator

Short `render` queries stay on one line; once a query exceeds 100 columns it breaks per operator,
while a short `render ... with (...)` stage stays on its line (wrapping a long property list is
M2-48's):

Before:
```ds
from orders | summarize revenue = sum(amount) by region | render   barchart;
from orders | summarize revenue = sum(amount) by region | render barchart with(title="Revenue by Region")
```

After:
```ds
from orders | summarize revenue = sum(amount) by region | render barchart;
from orders
| summarize revenue = sum(amount) by region
| render barchart with (title = "Revenue by Region")
```

### 9. Literals, quoted identifiers & block comments preserved verbatim

Quote styles (`'...'`, `"..."`), verbatim strings (`@"..."`, `@'...'`), escape sequences, number
spellings, single-token `datetime(...)` / `timespan(...)` text (including any interior spaces such
as `datetime( 2024-01-31 )` and `timespan( 1d )`), quoted identifiers (`['...']`, `["..."]`), and
multiline `/* ... */` block comment interiors are kept verbatim. (The long `where` stays on one
line until M2-48 wraps it; M2-48's example §11 has the wrapped layout.) By contrast,
`long( null )` is four separate tokens (`long`, `(`, `null`, `)`) and normalizes to `long(null)`. (DataScript strings are
always single-line; an unescaped newline inside a string is `DS0002`.)

Before:
```ds
/*  Quarterly report
      keeps exact
    internal indentation  */
let win_path = @"C:\data\orders.csv";
let raw_tag = @'a\b\c';

from   'orders.csv'
| where ['order id'] != "" and amount > 1_000_000 and rate >= .5 and eps == 1e-3
| where timestamp >= datetime( 2024-01-31 ) and wait < timespan( 1d ) and jitter <= 5µs and window == timespan(1.02:03:04) and offset == timespan(-90m)
| extend note = "line1\nline2", ["it's"] = long( null ), ['let'] = string(null)
| project ['order id'], ["it's"], ['let'], note
```

After:
```ds
/*  Quarterly report
      keeps exact
    internal indentation  */
let win_path = @"C:\data\orders.csv";
let raw_tag = @'a\b\c';

from 'orders.csv'
| where ['order id'] != "" and amount > 1_000_000 and rate >= .5 and eps == 1e-3
| where timestamp >= datetime( 2024-01-31 ) and wait < timespan( 1d ) and jitter <= 5µs and window == timespan(1.02:03:04) and offset == timespan(-90m)
| extend note = "line1\nline2", ["it's"] = long(null), ['let'] = string(null)
| project ['order id'], ["it's"], ['let'], note
```

### 10. Comments & blank lines

#### File-leading comments and section comments

A section comment above a short single-line query does not force that query onto multiple lines,
and blank lines are preserved only where present:

Before:
```ds
// Monthly revenue report
// Owner: analytics team

// Shared inputs
let orders='orders.parquet';
let   cutoff = ago(90d);

// Main query
from orders | where timestamp >= cutoff | summarize revenue = sum(amount) by region
```

After:
```ds
// Monthly revenue report
// Owner: analytics team

// Shared inputs
let orders = 'orders.parquet';
let cutoff = ago(90d);

// Main query
from orders | where timestamp >= cutoff | summarize revenue = sum(amount) by region
```

#### Comments between pipeline stages

Comments inside a pipeline always keep it multi-line and attach above the following `| operator`.
An intentional blank line before a section comment inside a pipeline is preserved:

Before:
```ds
from orders
  // Exclude cancelled and test orders
| where status != "cancelled" and not is_test

// Aggregate by month
| summarize revenue = sum(amount) by month = startofmonth(timestamp)
// Most recent first
| sort by month desc
```

After:
```ds
from orders
// Exclude cancelled and test orders
| where status != "cancelled" and not is_test

// Aggregate by month
| summarize revenue = sum(amount) by month = startofmonth(timestamp)
// Most recent first
| sort by month desc
```

#### Trailing end-of-line comments

A trailing end-of-line comment after a statement's last token does **not** force a single-line
statement onto multiple lines; trailing comments on intermediate pipeline stages keep the pipeline
multi-line:

Before:
```ds
let cutoff=ago(30d);    // rolling window
from 'orders.csv'|count;   // quick sanity check

from 'orders.csv'   // raw export
| where amount > 0     // drop refunds
| summarize revenue = sum(amount) by customer_id   // per customer
| top 10 by revenue desc // leaderboard
```

After:
```ds
let cutoff = ago(30d); // rolling window
from 'orders.csv' | count; // quick sanity check

from 'orders.csv' // raw export
| where amount > 0 // drop refunds
| summarize revenue = sum(amount) by customer_id // per customer
| top 10 by revenue desc // leaderboard
```

#### Inline block comments and comments inside multi-line constructs

Inline `/* ... */` comments stay in place with a single space on each side without breaking the
expression they sit in, though as internal comments they keep the pipeline multi-line. Any comment
inside a list, subquery, `summarize`, or `case(...)` stays attached to its item. A `//` comment
ends its line, so the construct is already multi-line; M2-07 keeps the user's line breaks and
relative indentation there, and M2-48 later computes the layout (with `summarize` using +4/+2/+4
indentation), which for this input is the same:

Before:
```ds
from orders
| where amount /* exclude zero */ > 0
| project
  order_id, // primary key
  // Net amount after discount
  net = amount - discount
| join kind=leftouter (
  // Only active accounts
  from customers
  | where active
) on customer_id
| extend tier = case(
  // Enterprise threshold
  net >= 1000, "enterprise",
  "standard" // fallback
)
| summarize
    // Total revenue
    revenue = sum(net)
  by
    tier // grouping key
```

After:
```ds
from orders
| where amount /* exclude zero */ > 0
| project
  order_id, // primary key
  // Net amount after discount
  net = amount - discount
| join kind = leftouter (
  // Only active accounts
  from customers
  | where active
) on customer_id
| extend tier = case(
  // Enterprise threshold
  net >= 1000, "enterprise",
  "standard" // fallback
)
| summarize
    // Total revenue
    revenue = sum(net)
  by
    tier // grouping key
```

An inline block comment in a pipeline written on one line still expands the pipeline, because it is
an internal comment rather than a trailing end-of-line comment; the comment's own expression is not
broken:

Before:
```ds
from orders | where amount /* exclude zero */ > 0 | take 5
```

After:
```ds
from orders
| where amount /* exclude zero */ > 0
| take 5
```

#### Collapsing excessive blank lines vs removing stray blank lines

2+ consecutive blank lines collapse to 1; stray blank lines without comments inside a pipeline are
removed, while intentional single blank lines between statements are preserved:

Before:
```ds
let min_amount = 100;


let max_amount = 5000;



from 'orders.parquet'

| where amount > min_amount and amount < max_amount


| project order_id, customer_id, amount, timestamp

| take 10
```

After:
```ds
let min_amount = 100;

let max_amount = 5000;

from 'orders.parquet'
| where amount > min_amount and amount < max_amount
| project order_id, customer_id, amount, timestamp
| take 10
```

### 11. Edge cases & non-changes

#### Already-formatted query (idempotency)

Formatting an already-formatted script produces byte-for-byte identical output:

Before (and After — unchanged):
```ds
// Top customers over time
let orders = 'orders.parquet';
let recent = from orders | where timestamp >= ago(90d);

let top_customers = from recent
| where status == "paid"
| summarize revenue = sum(amount) by customer_id
| top 10 by revenue desc;

from recent
| join kind = inner top_customers on customer_id
| summarize revenue = sum(amount) by customer_id, month = startofmonth(timestamp)
| render timechart with (title = "Top Customers")
```

#### Syntax error — formatter refuses to modify invalid input

Input with error-severity syntax diagnostics (here: `=` instead of `==` (`DS0110`) and a trailing
comma on a non-list operator (`DS0101`); trailing commas are only valid in comma-separated lists
per D-059):

```ds
from 'orders.csv' | where amount = 100 | take 5,
```

`ds fmt` reports the diagnostics, exits non-zero, and leaves the file untouched. Running
`ds fmt --check` on the same file also reports the syntax diagnostics rather than a formatting diff.

## Follow-ups

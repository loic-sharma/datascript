# M2-48 — Formatter: width-driven wrapping inside a stage

**Status:** todo
**Depends on:** M2-07 (and M2-44 for the method-chain rule: the formatter works on the syntax
tree alone, which already holds method calls, but the rule is easier to choose once they bind)
**Crates:** `datascript-syntax`, `datascript-cli` (tests)
**Diagnostic codes:** none.

## Goal
Split from [M2-07](M2-07-formatter.md) (2026-12-11). M2-07 lays out pipelines (one `| <operator>`
per line, at every nesting depth) and normalizes spacing, but keeps the line breaks a user wrote
inside a stage and never adds new ones there. This task adds the wrapping rules for everything
inside a stage: operator lists, `summarize`, `top N by`, function calls (including reader and
writer calls), `in (...)`, `case(...)`, `render ... with (...)`, `join ... on` lists, `union`
target lists, boolean and binary chains, parenthesized sub-expressions, single-item hugging, and
magic trailing commas. Non-pipeline constructs reflow: user line breaks inside a stage no longer
survive unless a comment, a trailing `,` or the width needs them.

All M2-07 rules still hold (whitespace-only contract, 100-column soft target, 2-space indent,
spacing, comments). Replace M2-07's "Inside a stage, until M2-48" rule with the rules below, and
re-bless the M2-07 examples that change (M2-07's §5 split-stage example and §9's long `where`).

## Acceptance criteria
- [ ] Every example below is a formatter golden case, and M2-07's idempotency, token-preservation
      and corpus tests still pass.
- [ ] The rule for long method chains (`s.to_lower().replace_string(...).substring(...)`, M2-44) is
      written below, with a golden case.
- [ ] `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, and the wasm32 check for the core crates pass.

## Carried over
- [ ] (from M2-19, via M2-07) Treat a trailing `,` as a magic trailing comma that formats its list
      multi-line (never collapsing it onto one line) and keeps the `,` attached to the last item's
      line before `)`, `;`, `by`, or the next `|`. Never add or remove the `,` itself.
- [ ] (from D-077, via M2-07) After M2-44, decide how a long method chain
      (`s.to_lower().replace_string(...).substring(...)`) wraps, and record it in this task's
      rules.

## Formatting rules

M2-07 already breaks a lone parenthesized pipeline inside `| join (` or `| union (`; the hugging
rule below generalizes that to other single items.

- **Wrapping order, lists & clauses (magic trailing commas):**
  - **Wrapping order & reflow:** Wrap the **outermost** wrappable construct first (e.g. pipeline
    stages before operator lists, operator lists before call arguments), then re-measure each inner
    construct at its new indentation and wrap it only if it still exceeds 100 columns (or contains
    comments, a trailing `,`, or multi-line children). Unlike pipelines (which preserve user-split
    `|` lines), non-pipeline constructs — operator lists, `summarize`, `case(...)`, function calls,
    `render ... with (...)`, and binary/boolean expressions — **reflow back to one line** when they
    fit within 100 columns and contain no comments, **no trailing comma**, and no multi-line
    children.
  - **Trailing commas (magic trailing comma, D-059):** DataScript accepts an optional trailing `,`
    in every comma-separated list (D-059). Because the formatter is whitespace-only, it **never**
    adds or removes a trailing `,`. Instead, an existing trailing `,` acts as a **magic trailing
    comma**: any list ending with a trailing `,` (delimited `(...)` lists, operator lists,
    `summarize` aggregate or `by` lists, and `render ... with (...)` property lists) **always
    formats multi-line** and never reflows back onto one line, even when it fits within 100
    columns. The trailing `,` stays attached to the last item's line before `)`, `;`, `by`, or the
    next `|`. Lists without a trailing `,` never have one added and reflow when short.
  - **Single-item hugging:** When a list-taking operator (`project`, `extend`, `union`, etc.) has
    **exactly one item**, **no trailing comma on the operator list itself**, and its trailing
    construct wraps (e.g. `| extend tier = case(`, `| union (`), that single item stays on the
    operator line rather than breaking onto a new line. If the inner construct has a trailing `,`
    (e.g. `| extend size = case(a, b, c,)`), the single item still hugs `| extend` while the inner
    construct wraps with `,` attached to its last item before `)`. If the outer operator list itself
    has a trailing `,` (e.g. `| extend tier = case(...),`), the magic trailing comma breaks the
    outer operator list so the item indents at +2 with the trailing `,` attached to its end.
  - **List-taking operators** (`project`, `extend`, `project-away`, `project-rename`, `distinct`,
    `sort by`, `union`, `join ... on`): stay on one line when the full line fits within 100 columns
    and contains no comments, no trailing `,`, and no multi-line children; otherwise break after the
    operator keyword (`| project`, `| sort by`, `| union`, `) on`, etc.) with one item per line
    indented +2 spaces. For `join` with a parenthesized right-hand subquery, break the subquery
    `(...)` **before** wrapping the `on` condition list due to width; wrap `on` if `) on ...` still
    exceeds 100 columns, contains comments, or has a trailing `,`.
  - **`summarize`:** Stays on one line if it fits and has no comments or trailing `,` in either
    list; when wrapped:
    - Aggregates go **one per line** at **+4 spaces** (+2 under `summarize`), whether or not a `by`
      clause is present. A wrapped aggregate list never reflows back onto one line, even if all
      aggregates would fit at +4 (same as list-taking operators, which wrap one item per line).
    - When both aggregates and `by` are present, `by` aligns under `summarize` at **+2 spaces**, and
      `by` keys stay on the `  by ...` line if it fits within 100 columns (with no comments, no
      trailing `,`, and no multi-line expressions), or wrap one key per line at **+4 spaces** (+2
      under `by`) otherwise. (Per D-059, `by = expr` is a named aggregate rather than a `by`
      clause, so `summarize sum(amount), by = count()` has no trailing comma and stays
      single-line when it fits.)
    - A `by`-only `summarize` (`| summarize by ...`) exceeding 100 columns, containing comments, or
      ending with a trailing `,` breaks after `by` with one key per line at **+2 spaces** (matching
      `| sort by`).
  - **`top N by`:** Stays on one line if it fits; if the sort key exceeds 100 columns, break after
    `by` and indent the sort key +2 spaces (wrapping inside the key expression if it still exceeds
    100 columns).
  - **`render <kind> with (...)`:** Stays on one line if it fits and has no comments or trailing
    `,`; when wrapped, each property sits on its own line at +2 indent with `)` aligned with `|`.
    Multi-value properties such as `ycolumns = a, b` stay on the property's line unless they exceed
    100 columns (preserving any trailing `,` at the end of the last property, e.g.
    `ycolumns = revenue, margin,`).
  - **Function calls & `in (...)`:** Wrap after `(` with one item per line at +2 indent and `)` at
    the outer indent when they exceed 100 columns, have a trailing `,`, or contain
    comments/multi-line arguments.
  - **`case(...)`:** Stays on one line if it has at most 2 condition/value pairs, contains no
    comments, has no trailing `,`, and fits within 100 columns; otherwise wraps after `(` with each
    `condition, value,` pair on its own line at +2 indent and the final `else` value on its own line
    (keeping any trailing `,` attached to that `else` line before `)`).
  - **Boolean & binary chains (`and` / `or`, arithmetic, comparisons) and parenthesized
    sub-expressions:** In `where` and other expressions (`extend`, `project`, `case`, `iff`,
    `countif`, `sumif`, etc.), when a chain exceeds 100 columns, break at the **lowest-precedence**
    operator first with leading operators: wrap before `or` at +2 indent, keeping each `and` group
    together unless that `and` group itself still exceeds 100 columns — in which case **every**
    wrapped `and` group inside that broken `or` chain (including the **first** `or` branch) wraps
    before `and` at +2 under `or` (+4 from `|`), so `and` never lands in the same column as `or`.
    Pure `and` or pure `or` chains wrap before each operator at +2 indent. Non-boolean binary chains
    (`+`, `-`, `*`, `/`, `%`, etc.) follow the same lowest-precedence-first, leading-operator rule.
    When a parenthesized sub-expression (such as `a and (b or c or ...) and d`) exceeds 100 columns
    or contains comments, break after `(` and before `)` with its body indented +2 and `)` aligned
    with the enclosing indent.

## Examples (before and after)

Examples use the function and operator names from before D-077 (M2-42, M2-43, M2-54); use the
names current when this task runs.

### 1. Reader calls

Reader calls (short single-line queries stay on one line; long options wrap inside `read_csv(...)`;
intentional blank lines are preserved while consecutive statements stay adjacent):

Before:
```ds
from read_csv('orders.csv',delimiter=';',header=true)|take 5;
from   read_parquet( 'a.parquet' )  |  getschema;

from read_csv('data/2024/quarterly_orders.tsv', delimiter='\t', header=true, null_value='NULL', infer_rows=5000, compression='gzip') | where amount > 0
```

After:
```ds
from read_csv('orders.csv', delimiter = ';', header = true) | take 5;
from read_parquet('a.parquet') | getschema;

from read_csv(
  'data/2024/quarterly_orders.tsv',
  delimiter = '\t',
  header = true,
  null_value = 'NULL',
  infer_rows = 5000,
  compression = 'gzip'
)
| where amount > 0
```

### 2. Expression spacing, tricky operators, bracket indexing & mixed `and`/`or`

Unary vs binary minus, `not` vs `not(...)`, string operators, `in` / `between`, nested calls,
member access, numeric indexing (`items[0]`), and string-literal indexing (`payload[ 'key' ]`,
keeping spaces inside `[ ... ]` so it cannot fuse into quoted identifier `['key']`):

Before:
```ds
from events
| where not   archived and not ( status== "deleted" ) and delta == - 1 and diff == a--b and total == -(x+y)
| where msg contains 'timeout' and path !startswith_cs '/health' and log has 'error' and tag =~ 'prod' and env !~ 'dev' and uri matches   regex '^/api/v[0-9]+'
| where code in(200,201,204) and region !in~ ( 'test' , 'staging' ) and latency between(10ms..500ms) and score !between ( -10 .. 10 )
| extend label = strcat( toupper( meta.env ) , ':' , items[ 0 ] , ':' , payload[  'key'  ] )
```

After:
```ds
from events
| where not archived
  and not(status == "deleted")
  and delta == -1
  and diff == a - -b
  and total == -(x + y)
| where msg contains 'timeout'
  and path !startswith_cs '/health'
  and log has 'error'
  and tag =~ 'prod'
  and env !~ 'dev'
  and uri matches regex '^/api/v[0-9]+'
| where code in (200, 201, 204)
  and region !in~ ('test', 'staging')
  and latency between (10ms .. 500ms)
  and score !between (-10 .. 10)
| extend label = strcat(toupper(meta.env), ':', items[0], ':', payload[ 'key' ])
```

Mixed `and`/`or` chains wrap at the lowest-precedence operator (`or`) first; an `and` group only
wraps (at +2 under `or`, i.e. +4 from `|`) if that branch itself exceeds 100 columns — including
when it is the **first** `or` branch, so `and` never shares a column with `or`:

Before:
```ds
from orders
| where status == "paid" and amount >= 500 or status == "pending" and amount >= 1000 and customer_tier == "enterprise" and timestamp >= ago(7d) or is_priority_account and region == "US"
```

After:
```ds
from orders
| where status == "paid" and amount >= 500
  or status == "pending"
    and amount >= 1000
    and customer_tier == "enterprise"
    and timestamp >= ago(7d)
  or is_priority_account and region == "US"
```

When the first `or` branch wraps, its `and` continuations still sit at +4 while `or` sits at +2.
When a parenthesized sub-expression exceeds 100 columns, it breaks after `(` and before `)` with
its body indented +2:

Before:
```ds
from orders
| where status == "pending" and amount >= 1000 and customer_tier == "enterprise" and timestamp >= ago(7d) or is_priority_account and region == "US";

from orders
| where not archived and (status == "paid" or status == "invoiced" or status == "settled" or customer_tier == "enterprise") and region == "US"
```

After:
```ds
from orders
| where status == "pending"
    and amount >= 1000
    and customer_tier == "enterprise"
    and timestamp >= ago(7d)
  or is_priority_account and region == "US";

from orders
| where not archived
  and (
    status == "paid"
    or status == "invoiced"
    or status == "settled"
    or customer_tier == "enterprise"
  )
  and region == "US"
```

### 3. Long `project`, `extend`, `project-rename`, `project-away`, and `distinct` lists

In a multi-line pipeline, short lists and `distinct *` stay on their operator's line, and short
already-wrapped lists or expressions without comments reflow back onto one line (while the
already-split pipeline itself stays multi-line):

Before:
```ds
from orders | project order_id , customer_id , amount | extend net=amount-discount | project-rename id=order_id | project-away tmp* , debug_flag | distinct *;

from orders
| where
  amount > 100
  and status == "paid"
| project
  order_id,
  customer_id,
  amount
```

After:
```ds
from orders
| project order_id, customer_id, amount
| extend net = amount - discount
| project-rename id = order_id
| project-away tmp*, debug_flag
| distinct *;

from orders
| where amount > 100 and status == "paid"
| project order_id, customer_id, amount
```

Lists exceeding 100 columns wrap with one item per line and 2-space indent (never adding a trailing
comma if the input did not have one):

Before:
```ds
from orders
| extend gross_amount = unit_price * qty, discount_amount = round(unit_price * qty * discount_rate, 2), net_amount = unit_price * qty * (1.0 - discount_rate)
| project order_id, customer_id, order_month = startofmonth(timestamp), gross_amount, discount_amount, net_amount
| project-rename invoice_order_id = order_id, account_customer_id = customer_id, billing_month = order_month, net_total = net_amount
| project-away internal_*, debug_*, raw_payload, temp_notes, migration_flag, audit_trace_id, legacy_code
| distinct invoice_order_id, account_customer_id, billing_month, net_total, shipping_region, sales_channel, payment_method
```

After:
```ds
from orders
| extend
  gross_amount = unit_price * qty,
  discount_amount = round(unit_price * qty * discount_rate, 2),
  net_amount = unit_price * qty * (1.0 - discount_rate)
| project
  order_id,
  customer_id,
  order_month = startofmonth(timestamp),
  gross_amount,
  discount_amount,
  net_amount
| project-rename
  invoice_order_id = order_id,
  account_customer_id = customer_id,
  billing_month = order_month,
  net_total = net_amount
| project-away
  internal_*,
  debug_*,
  raw_payload,
  temp_notes,
  migration_flag,
  audit_trace_id,
  legacy_code
| distinct
  invoice_order_id,
  account_customer_id,
  billing_month,
  net_total,
  shipping_region,
  sales_channel,
  payment_method
```

### 4. `summarize` with aggregates and `by` keys

Short single-line queries (aggregates + `by`, aggregates only, and `by` only) stay on one line,
with no blank line inserted between consecutive statements:

Before:
```ds
from orders | summarize orders=count(),revenue=sum(amount) by customer_id;
from orders | summarize total_orders=count(), total_revenue=sum(amount);
from orders | summarize   by   customer_id , region
```

After:
```ds
from orders | summarize orders = count(), revenue = sum(amount) by customer_id;
from orders | summarize total_orders = count(), total_revenue = sum(amount);
from orders | summarize by customer_id, region
```

Long `summarize` indents aggregates at **+4** (+2 under `summarize`), aligns `by` under `summarize`
at **+2**, and indents wrapped `by` keys at **+4** (+2 under `by`) when `  by ...` exceeds 100
columns (keeping short `by` keys on the `  by ...` line):

Before:
```ds
from orders
| summarize order_count = count(), paid_count = countif(status == "paid"), total_revenue = sum(amount), avg_order = avg(amount), p95_order = percentile(amount, 95) by region, country, customer_segment, sales_channel, payment_method, fulfillment_center, day = bin(timestamp, 1d);

from orders
| summarize order_count = count(), total_revenue = sum(amount), avg_order = avg(amount), max_order = max(amount) by region, bin(timestamp, 1d)
```

After:
```ds
from orders
| summarize
    order_count = count(),
    paid_count = countif(status == "paid"),
    total_revenue = sum(amount),
    avg_order = avg(amount),
    p95_order = percentile(amount, 95)
  by
    region,
    country,
    customer_segment,
    sales_channel,
    payment_method,
    fulfillment_center,
    day = bin(timestamp, 1d);

from orders
| summarize
    order_count = count(),
    total_revenue = sum(amount),
    avg_order = avg(amount),
    max_order = max(amount)
  by region, bin(timestamp, 1d)
```

Aggregates-only `summarize` still indents aggregates at **+4** (+2 under `summarize`), while
`by`-only `summarize` breaks after `by` at **+2** (matching `sort by`):

Before:
```ds
from orders
| summarize order_count = count(), paid_count = countif(status == "paid"), total_revenue = sum(amount), avg_order = avg(amount);

from orders
| summarize by region, country, customer_segment, sales_channel, payment_method, fulfillment_center, day = bin(timestamp, 1d)
```

After:
```ds
from orders
| summarize
    order_count = count(),
    paid_count = countif(status == "paid"),
    total_revenue = sum(amount),
    avg_order = avg(amount);

from orders
| summarize by
  region,
  country,
  customer_segment,
  sales_channel,
  payment_method,
  fulfillment_center,
  day = bin(timestamp, 1d)
```

### 5. `sort by` / `order by`, `top N by`, and `take` / `limit`

Short single-line queries stay on one line; `order by` and `limit` are preserved verbatim:

Before:
```ds
from orders | sort  by  region  asc , amount  desc  nulls  last | limit   25;
from orders | order by timestamp desc nulls first | top  10  by  amount  desc  nulls  last
```

After:
```ds
from orders | sort by region asc, amount desc nulls last | limit 25;
from orders | order by timestamp desc nulls first | top 10 by amount desc nulls last
```

Long `sort by` lists and long `top N by` keys break after `by` at +2 indent:

Before:
```ds
from orders
| sort by region asc nulls last, customer_segment asc, order_month desc, total_revenue desc nulls last, customer_id asc;

from orders
| top 10 by coalesce(discounted_amount, gross_amount) + shipping_cost + handling_fee - credit desc nulls last
```

After:
```ds
from orders
| sort by
  region asc nulls last,
  customer_segment asc,
  order_month desc,
  total_revenue desc nulls last,
  customer_id asc;

from orders
| top 10 by
  coalesce(discounted_amount, gross_amount) + shipping_cost + handling_fee - credit desc nulls last
```

### 6. `case(...)` expressions

Short inline `case(...)` (≤ 2 branches, query fits within 100 columns):

Before:
```ds
from orders | extend size=case( amount>=500 , "large" , "small" )
```

After:
```ds
from orders | extend size = case(amount >= 500, "large", "small")
```

Multi-branch `case(...)` (3+ branches or > 100 columns) wraps one `condition, value` pair per line
at +2 indent, followed by the final `else` value. Because `extend` has only one item, `tier = case(`
hugs the `| extend` line (single-item hugging rule):

Before:
```ds
from orders
| extend tier = case(amount >= 10000, "enterprise", amount >= 1000, "mid-market", amount >= 100, "standard", "starter")
```

After:
```ds
from orders
| extend tier = case(
  amount >= 10000, "enterprise",
  amount >= 1000, "mid-market",
  amount >= 100, "standard",
  "starter"
)
```

When a multi-line `case(...)` appears alongside other items in `extend` or `project`, the enclosing
operator wraps first (outermost first) at +2 indent and the `case` branches indent to +4:

Before:
```ds
from orders
| extend net_amount = amount - discount, tier = case(amount >= 10000, "enterprise", amount >= 1000, "mid-market", amount >= 100, "standard", "starter")
```

After:
```ds
from orders
| extend
  net_amount = amount - discount,
  tier = case(
    amount >= 10000, "enterprise",
    amount >= 1000, "mid-market",
    amount >= 100, "standard",
    "starter"
  )
```

### 7. Long `join ... on` lists

When the `on` clause exceeds 100 columns, its conditions wrap at +2 indent:

Before:
```ds
from orders
| join kind = leftouter (from customers | where active | project customer_id, region, effective_date, tier) on $left.customer_id == $right.customer_id, $left.region == $right.region, $left.order_date == $right.effective_date
```

After:
```ds
from orders
| join kind = leftouter (
  from customers
  | where active
  | project customer_id, region, effective_date, tier
) on
  $left.customer_id == $right.customer_id,
  $left.region == $right.region,
  $left.order_date == $right.effective_date
```

### 8. Several `union` targets

(The first statement, a lone parenthesized pipeline, is already M2-07's behaviour; it is kept here
because both statements share one Before/After pair. The second statement is this task's.)

When a `union` stage exceeds 100 columns, a single parenthesized pipeline hugs `| union (`
(single-item hugging) and multiple targets wrap one per line at +2 indent. Each wrapped target is
then re-measured at its new indentation, so a parenthesized pipeline that fits there stays inline:

Before:
```ds
from 'orders_2024.parquet' | where amount > 0 | union (from 'orders_2025.parquet' | where amount > 0 and status == "paid" | project-away legacy_notes);

from 'orders_2023.parquet' | where amount > 0 | union 'orders_2024.parquet', (from 'orders_2025.parquet' | where amount > 0 and status == "paid" | project-away notes)
```

After:
```ds
from 'orders_2024.parquet'
| where amount > 0
| union (
  from 'orders_2025.parquet'
  | where amount > 0 and status == "paid"
  | project-away legacy_notes
);

from 'orders_2023.parquet'
| where amount > 0
| union
  'orders_2024.parquet',
  (from 'orders_2025.parquet' | where amount > 0 and status == "paid" | project-away notes)
```

### 9. Long `render ... with (...)`

Long `render ... with (...)` wraps one property per line at +2 indent, keeping multi-column values
together on their property line:

Before:
```ds
from orders
| summarize revenue = sum(amount), margin = sum(profit) by region, month = startofmonth(ts)
| render linechart with (title="Monthly Revenue and Margin", xcolumn=month, ycolumns=revenue,margin, series=region, xtitle="Month", ytitle="USD", ymin=0, legend=visible)
```

After:
```ds
from orders
| summarize revenue = sum(amount), margin = sum(profit) by region, month = startofmonth(ts)
| render linechart with (
  title = "Monthly Revenue and Margin",
  xcolumn = month,
  ycolumns = revenue, margin,
  series = region,
  xtitle = "Month",
  ytitle = "USD",
  ymin = 0,
  legend = visible
)
```

### 10. Trailing commas (magic trailing comma)

#### Delimited lists and operator lists with trailing commas

Any comma-separated list ending with a trailing `,` (D-059) is preserved verbatim and formats
multi-line rather than reflowing onto one line, even when short (and expands its enclosing pipeline
to multi-line). Lists without a trailing `,` still reflow back to one line when short:

Before:
```ds
from read_csv('orders.csv', delimiter = ';',) | where code in (200, 201,) | project order_id , customer_id , | take 5;

from orders
| extend
  net = amount - discount,
  tax = amount * 0.08
| project
  order_id,
  customer_id,;
```

After:
```ds
from read_csv(
  'orders.csv',
  delimiter = ';',
)
| where code in (
  200,
  201,
)
| project
  order_id,
  customer_id,
| take 5;

from orders
| extend net = amount - discount, tax = amount * 0.08
| project
  order_id,
  customer_id,;
```

#### `summarize` with trailing commas (and a column named `by`)

A trailing `,` on aggregates wraps aggregates at +4 while keeping short `by` keys on `  by ...`; a
trailing `,` on `by` keys wraps the keys at +4 (+2 for `by`-only `summarize`). Remember that
`by = expr` names an aggregate column rather than starting a `by` clause (D-059), so
`summarize sum(amount), by = count()` has no trailing comma and stays single-line when it fits:

Before:
```ds
from orders | summarize revenue = sum(amount), by region;
from orders | summarize revenue = sum(amount) by region, country,;
from orders | summarize by customer_id, region,;
from orders | summarize sum(amount), by = count()
```

After:
```ds
from orders
| summarize
    revenue = sum(amount),
  by region;
from orders
| summarize
    revenue = sum(amount)
  by
    region,
    country,;
from orders
| summarize by
  customer_id,
  region,;
from orders | summarize sum(amount), by = count()
```

#### Single-item hugging, `case(...)`, `join ... on`, and `render ... with (...)`

When a single-item operator has no trailing `,` on its own list, a trailing `,` inside `case(...)`
wraps `case(...)` while still hugging `| extend`. When the outer operator list itself has a
trailing `,`, the magic trailing comma breaks the outer operator list instead of hugging. In
`join`, a trailing `,` on `on` wraps `on` without forcing a short inline subquery to expand. In
`render ... with (...)`, a trailing `,` (including after a multi-value property like
`ycolumns = revenue, margin,`) wraps `with (...)` with `,` attached to the last property line:

Before:
```ds
from orders
| extend size = case(amount >= 500, "large", "small",)
| extend tier = case(amount >= 500, "large", "small",),
| join (from customers | where active) on customer_id,
| render linechart with (title = "Monthly", xcolumn = month, ycolumns = revenue, margin,)
```

After:
```ds
from orders
| extend size = case(
  amount >= 500, "large",
  "small",
)
| extend
  tier = case(
    amount >= 500, "large",
    "small",
  ),
| join (from customers | where active) on
  customer_id,
| render linechart with (
  title = "Monthly",
  xcolumn = month,
  ycolumns = revenue, margin,
)
```

#### Multi-line lists with trailing commas and comments

Comments inside trailing-comma lists stay attached to their items (at +2 indent inside both
operator lists and delimited `(...)` lists, including a commented-out final item before `)`), while
the trailing `,` stays directly attached to the preceding item:

Before:
```ds
from orders
| project
    order_id , // primary key
    // amount,
    customer_id , // trailing comma after last item
| render barchart with (
    title="Orders",
    // xtitle = "Customer",
)
```

After:
```ds
from orders
| project
  order_id, // primary key
  // amount,
  customer_id, // trailing comma after last item
| render barchart with (
  title = "Orders",
  // xtitle = "Customer",
)
```

### 11. Literals example, wrapped (M2-07 §9)

M2-07's §9 example with its target layout: the long `where` wraps, while every literal stays
verbatim. Quote styles (`'...'`, `"..."`), verbatim strings (`@"..."`, `@'...'`), escape sequences, number
spellings, single-token `datetime(...)` / `timespan(...)` text (including any interior spaces such
as `datetime( 2024-01-31 )` and `timespan( 1d )`), quoted identifiers (`['...']`, `["..."]`), and
multiline `/* ... */` block comment interiors are kept verbatim. By contrast, `long( null )` is four
separate tokens (`long`, `(`, `null`, `)`) and normalizes to `long(null)`. (DataScript strings are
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
| where timestamp >= datetime( 2024-01-31 )
  and wait < timespan( 1d )
  and jitter <= 5µs
  and window == timespan(1.02:03:04)
  and offset == timespan(-90m)
| extend note = "line1\nline2", ["it's"] = long(null), ['let'] = string(null)
| project ['order id'], ["it's"], ['let'], note
```

## Follow-ups

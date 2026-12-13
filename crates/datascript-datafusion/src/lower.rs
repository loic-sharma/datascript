//! Lowering the IR to DataFusion logical plans (ARCHITECTURE.md § Compilation pipeline).
//!
//! Plan nodes map onto `LogicalPlanBuilder` calls one to one. Expressions use DataFusion's own
//! operators only where its semantics are exactly LANGUAGE.md's (comparisons, `and`/`or`/`not`,
//! `in`, `between`, real arithmetic, `CASE`, `coalesce`, casts that widen), and DataFusion's
//! built-in functions only for functions that cannot fail and whose results match (D-094,
//! [`BUILTINS`]); everything else is a UDF from [`crate::udf`] or [`crate::udaf`] that carries
//! the span of its expression. [`SUPPORTED`] lists the catalog functions this backend lowers,
//! and the engine's `Capabilities` are built from it, so a function missing here is `DS4001` at
//! check time.

use std::collections::HashSet;
use std::sync::Arc;

use arrow_schema::{DataType, SchemaRef};
use datafusion::common::{Column, DFSchema, JoinType, ScalarValue};
use datafusion::datasource::listing::{ListingTable, ListingTableConfig};
use datafusion::datasource::provider_as_source;
use datafusion::error::DataFusionError;
use datafusion::functions::expr_fn::{
    ceil, character_length, coalesce, contains, ends_with, exp, floor, lower, nullif, upper,
};
use datafusion::functions_aggregate::expr_fn as agg;
use datafusion::logical_expr::{
    EmptyRelation, LogicalPlan, LogicalPlanBuilder, Operator, binary_expr, cast, when,
};
use datafusion::prelude::{Expr as DfExpr, lit};
use datascript_compiler::Type;
use datascript_compiler::arrow::{JSON_EXTENSION, to_arrow_type};
use datascript_compiler::ir::{
    BinaryOp, Expr, ExprKind, JoinKind, Plan, PlanNode, PrefixOp, SortKey, Value,
};
use datascript_compiler::{SourceRef, operators::op_symbol};
use datascript_diagnostics::codes::{DS4001, DS9001};
use datascript_diagnostics::{Diagnostic, Span};
use datascript_syntax::ast::StringOp;

use crate::checked;
use crate::dynamic;
use crate::errors::{ErrorContext, ScanInfo};
use crate::sources::{Resolved, SourceFile};
use crate::udaf;
use crate::udf::{self, Kernel};

/// The catalog functions this backend implements. `Capabilities::functions` is this list, and a
/// test checks that it is the whole M1 catalog and that each one lowers.
pub(crate) const SUPPORTED: &[&str] = &[
    // Aggregates.
    "count",
    "countif",
    "sum",
    "sumif",
    "avg",
    "min",
    "max",
    "dcount",
    "percentile",
    "stdev",
    "variance",
    "take_any",
    // Conditional.
    "iff",
    "case",
    "coalesce",
    "isnull",
    "isnotnull",
    "isempty",
    "isnotempty",
    // Conversion.
    "tostring",
    "toint",
    "tolong",
    "toreal",
    "tobool",
    "todatetime",
    "totimespan",
    // String.
    "strlen",
    "tolower",
    "toupper",
    "trim",
    "substring",
    "strcat",
    "replace_string",
    "indexof",
    "extract",
    // Datetime.
    "now",
    "ago",
    "bin",
    "startofday",
    "startofweek",
    "startofmonth",
    "startofyear",
    "endofday",
    "endofweek",
    "endofmonth",
    "endofyear",
    "datetime_part",
    "dayofweek",
    "format_datetime",
    "datetime_diff",
    // Math.
    "abs",
    "round",
    "floor",
    "ceiling",
    "sqrt",
    "pow",
    "log",
    "log10",
    "exp",
];

/// The scalar functions of [`SUPPORTED`] that lower to DataFusion built-ins instead of our own
/// UDFs (D-094): each cannot fail, neither on a value nor while DataFusion plans it, and its
/// results match LANGUAGE.md exactly, also after DataFusion's plan rewrites (`simplify`,
/// `preimage`, ordering rules). The string operators `contains` and `endswith` (with `_cs` and
/// `!`), `=~`, `!~`, `in~` and `!in~` lower to built-ins too. `tests/cases/functions/builtins/`
/// pins their edge cases, so a DataFusion upgrade that changes one fails there. Every other
/// scalar function is a UDF; a test checks both directions.
///
/// Not here on purpose: `sqrt` and `pow` (DataFusion fails on `sqrt(-1)` and `0 ^ -1`, we give
/// `NaN` and `inf`); `log` and `log10` (their ordering rules fail while planning a filter over
/// sorted input); `startswith` (against a literal it becomes `LIKE`, whose regex can fail to build);
/// `replace_string` (an empty lookup); `matches regex`, `trim` and `extract` (a pattern can fail
/// to compile); `round` (integer rounding is checked); and every conversion, datetime and
/// arithmetic function (they can fail, D-045).
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "the record of D-094; the lowering test reads it")
)]
pub(crate) const BUILTINS: &[&str] = &["tolower", "toupper", "strlen", "floor", "ceiling", "exp"];

/// Lowers one query plan. Scans are resolved before lowering starts (resolving reads files,
/// lowering does not), and `resolved` holds them in the order [`scans`] lists them.
pub(crate) struct Lowering {
    resolved: Vec<Arc<Resolved>>,
    next_scan: usize,
    /// Joins so far; each gets its own side aliases.
    joins: usize,
    pub(crate) exprs: Exprs,
    pub(crate) errors: ErrorContext,
}

/// The `Scan` nodes of `plan`, in the order lowering meets them.
pub(crate) fn scans(plan: &Plan) -> Vec<&Plan> {
    let mut out = Vec::new();
    let mut stack = vec![plan];
    while let Some(p) = stack.pop() {
        if let PlanNode::Scan { .. } = p.node {
            out.push(p);
        }
        // Reversed, so the first input is visited first.
        stack.extend(p.inputs().into_iter().rev());
    }
    out
}

impl Lowering {
    pub(crate) fn new(resolved: Vec<Arc<Resolved>>, now: i64) -> Self {
        Lowering {
            resolved,
            next_scan: 0,
            joins: 0,
            exprs: Exprs {
                now,
                qualifier: None,
            },
            errors: ErrorContext { scans: Vec::new() },
        }
    }

    /// Lowers `plan`. Chains of single-input nodes are lowered in a loop, so only joins and
    /// unions recurse.
    pub(crate) fn plan(&mut self, plan: &Plan) -> Result<LogicalPlan, Diagnostic> {
        let mut chain = vec![plan];
        while let Some(&last) = chain.last() {
            match last.inputs().as_slice() {
                [only] if !matches!(last.node, PlanNode::Union { .. }) => chain.push(only),
                _ => break,
            }
        }
        let bottom = chain
            .pop()
            .ok_or_else(|| internal(plan.span, "the plan is empty"))?;
        let mut builder = self.leaf(bottom)?;
        for node in chain.into_iter().rev() {
            builder = self.single(node, builder)?;
        }
        builder.build().map_err(|e| self.fail(plan.span, &e))
    }

    fn fail(&self, span: Span, error: &DataFusionError) -> Diagnostic {
        self.errors.diagnostic(span, error)
    }

    /// A node whose inputs (if any) are lowered by recursion.
    fn leaf(&mut self, node: &Plan) -> Result<LogicalPlanBuilder, Diagnostic> {
        let span = node.span;
        let fail = |this: &Self, e: DataFusionError| this.fail(span, &e);
        match &node.node {
            PlanNode::Scan { source } => self.scan(source, node),
            PlanNode::Values { rows } => self.values(rows, &node.schema, span),
            PlanNode::Join {
                left,
                right,
                kind,
                on,
            } => {
                let left_plan = self.plan(left)?;
                let right_plan = self.plan(right)?;
                self.join(node, left, left_plan, right_plan, *kind, on)
            }
            PlanNode::Union { inputs } => {
                let mut builder: Option<LogicalPlanBuilder> = None;
                for input in inputs {
                    let lowered = self.plan(input)?;
                    builder = Some(match builder {
                        None => LogicalPlanBuilder::from(lowered),
                        Some(b) => b.union(lowered).map_err(|e| fail(self, e))?,
                    });
                }
                let builder = builder.ok_or_else(|| internal(span, "a union with no inputs"))?;
                // Name the columns as the node does; the first input's names already match, but
                // its qualifiers do not belong to the union.
                let columns = node
                    .schema
                    .fields()
                    .iter()
                    .enumerate()
                    .map(|(i, f)| {
                        let (qualifier, field) = builder.schema().qualified_field(i);
                        DfExpr::Column(Column::from((qualifier, field))).alias(f.name())
                    })
                    .collect::<Vec<_>>();
                builder.project(columns).map_err(|e| fail(self, e))
            }
            _ => Err(internal(span, "a plan node is missing its input")),
        }
    }

    /// A single-input node over its lowered input.
    fn single(
        &mut self,
        node: &Plan,
        input: LogicalPlanBuilder,
    ) -> Result<LogicalPlanBuilder, Diagnostic> {
        let span = node.span;
        let fail = |e: DataFusionError| self.errors.diagnostic(span, &e);
        let x = &self.exprs;
        Ok(match &node.node {
            PlanNode::Filter { predicate, .. } => input.filter(x.expr(predicate)?).map_err(fail)?,
            PlanNode::Project { columns, .. } => {
                let exprs = columns
                    .iter()
                    .map(|item| Ok(x.expr(&item.expr)?.alias(&item.name)))
                    .collect::<Result<Vec<_>, Diagnostic>>()?;
                input.project(exprs).map_err(fail)?
            }
            PlanNode::Aggregate {
                group_by,
                aggregates,
                ..
            } => {
                let keys = group_by
                    .iter()
                    .map(|item| Ok(x.expr(&item.expr)?.alias(&item.name)))
                    .collect::<Result<Vec<_>, Diagnostic>>()?;
                let aggs = aggregates
                    .iter()
                    .map(|item| Ok(x.aggregate(&item.expr)?.alias(&item.name)))
                    .collect::<Result<Vec<_>, Diagnostic>>()?;
                input.aggregate(keys, aggs).map_err(fail)?
            }
            PlanNode::Sort { keys, .. } => input.sort(x.sort_keys(keys)?).map_err(fail)?,
            PlanNode::Limit { count, .. } => {
                input.limit(0, Some(to_usize(*count))).map_err(fail)?
            }
            PlanNode::TopN { count, keys, .. } => input
                .sort(x.sort_keys(keys)?)
                .and_then(|b| b.limit(0, Some(to_usize(*count))))
                .map_err(fail)?,
            PlanNode::Distinct { .. } => input.distinct().map_err(fail)?,
            PlanNode::Describe { input: input_plan } => {
                return self.describe(node, input_plan, input);
            }
            _ => return Err(internal(span, "a multi-input node in a chain")),
        })
    }

    /// Lowers `describe` as a single aggregate pass over `input`, then unpivots the 1-row
    /// aggregate result into one row per input column in input-column order.
    fn describe(
        &mut self,
        node: &Plan,
        input_plan: &Plan,
        input: LogicalPlanBuilder,
    ) -> Result<LogicalPlanBuilder, Diagnostic> {
        let span = node.span;
        let fail = |e: DataFusionError| self.errors.diagnostic(span, &e);
        let fields = input_plan.schema.fields();
        if fields.is_empty() {
            let schema = DFSchema::try_from(node.schema.as_ref().clone()).map_err(fail)?;
            return Ok(LogicalPlanBuilder::from(LogicalPlan::EmptyRelation(
                EmptyRelation {
                    produce_one_row: false,
                    schema: Arc::new(schema),
                },
            )));
        }

        let describe_udf = |name: &'static str, kernel: Kernel, ret: DataType, arg: DfExpr| {
            udf::udf(name, kernel, ret, span, "`describe`".to_string(), "").call(vec![arg])
        };
        let to_str = |arg: DfExpr| describe_udf("tostring", udf::k_tostring, DataType::Utf8, arg);

        // Classify each input column the same way `getschema` does (DS2008 columns have `None`).
        struct ColMeta {
            name: String,
            type_name: String,
            ty: Option<Type>,
        }
        let cols: Vec<ColMeta> = fields
            .iter()
            .map(|f| {
                let ty = match datascript_compiler::arrow::from_arrow(f) {
                    Ok(t) if t != Type::Guid => Some(t),
                    _ => None,
                };
                let type_name = match ty {
                    Some(t) => t.to_string(),
                    None => datascript_compiler::arrow::UnsupportedArrowType {
                        data_type: f.data_type().clone(),
                        extension: f.extension_type_name().map(str::to_string),
                    }
                    .to_string(),
                };
                ColMeta {
                    name: f.name().clone(),
                    type_name,
                    ty,
                }
            })
            .collect();

        // Pass 1: one global aggregate over all input columns.
        let mut aggs: Vec<DfExpr> = Vec::new();
        aggs.push(agg::count(lit(1i64)).alias("__ds_total"));
        for (i, meta) in cols.iter().enumerate() {
            let (qualifier, df_field) = input.schema().qualified_field(i);
            let col_expr = DfExpr::Column(Column::from((qualifier, df_field)));
            aggs.push(agg::count(col_expr.clone()).alias(format!("__ds_cnt_{i}")));
            match meta.ty {
                Some(ty @ (Type::Int | Type::Long | Type::Real)) => {
                    let hll_in = if ty == Type::Real {
                        describe_udf(
                            "ds_f64_hll_key",
                            udf::k_f64_hll_key,
                            DataType::Int64,
                            col_expr.clone(),
                        )
                    } else {
                        col_expr.clone()
                    };
                    aggs.push(agg::approx_distinct(hll_in).alias(format!("__ds_uniq_{i}")));
                    aggs.push(agg::min(col_expr.clone()).alias(format!("__ds_min_{i}")));
                    aggs.push(agg::max(col_expr.clone()).alias(format!("__ds_max_{i}")));
                    let as_f64 = if ty == Type::Real {
                        col_expr
                    } else {
                        cast(col_expr, DataType::Float64)
                    };
                    aggs.push(agg::avg(as_f64.clone()).alias(format!("__ds_avg_{i}")));
                    aggs.push(agg::stddev(as_f64.clone()).alias(format!("__ds_std_{i}")));
                    aggs.push(
                        udaf::describe_quantile(2500)
                            .call(vec![as_f64.clone()])
                            .alias(format!("__ds_q25_{i}")),
                    );
                    aggs.push(
                        udaf::describe_quantile(5000)
                            .call(vec![as_f64.clone()])
                            .alias(format!("__ds_q50_{i}")),
                    );
                    aggs.push(
                        udaf::describe_quantile(7500)
                            .call(vec![as_f64])
                            .alias(format!("__ds_q75_{i}")),
                    );
                }
                Some(Type::DateTime | Type::TimeSpan) => {
                    aggs.push(
                        agg::approx_distinct(col_expr.clone()).alias(format!("__ds_uniq_{i}")),
                    );
                    aggs.push(agg::min(col_expr.clone()).alias(format!("__ds_min_{i}")));
                    aggs.push(agg::max(col_expr.clone()).alias(format!("__ds_max_{i}")));
                    let as_f64 = cast(cast(col_expr, DataType::Int64), DataType::Float64);
                    aggs.push(
                        udaf::describe_quantile(2500)
                            .call(vec![as_f64.clone()])
                            .alias(format!("__ds_q25_{i}")),
                    );
                    aggs.push(
                        udaf::describe_quantile(5000)
                            .call(vec![as_f64.clone()])
                            .alias(format!("__ds_q50_{i}")),
                    );
                    aggs.push(
                        udaf::describe_quantile(7500)
                            .call(vec![as_f64])
                            .alias(format!("__ds_q75_{i}")),
                    );
                }
                Some(Type::String | Type::Bool) => {
                    aggs.push(
                        agg::approx_distinct(col_expr.clone()).alias(format!("__ds_uniq_{i}")),
                    );
                    aggs.push(agg::min(col_expr.clone()).alias(format!("__ds_min_{i}")));
                    aggs.push(agg::max(col_expr).alias(format!("__ds_max_{i}")));
                }
                // Unsupported Arrow types (DS2008) and M2 `decimal` get only `count` and
                // `null_percentage`.
                Some(Type::Decimal) | None => {}
                Some(Type::Dynamic | Type::Guid | Type::Null | Type::Error) => {}
            }
        }
        let agg_builder = input.aggregate(Vec::<DfExpr>::new(), aggs).map_err(fail)?;

        // Compute the 10 per-column statistics on the single aggregated row so formatting UDFs
        // run once per column rather than once per unpivoted row.
        let total = DfExpr::Column(Column::new_unqualified("__ds_total"));
        let null_str = || lit(ScalarValue::Utf8(None));
        let null_f64 = || lit(ScalarValue::Float64(None));
        let null_i64 = || lit(ScalarValue::Int64(None));

        let build_row_exprs = |i: usize, meta: &ColMeta| -> Result<[DfExpr; 10], Diagnostic> {
            let cnt = DfExpr::Column(Column::new_unqualified(format!("__ds_cnt_{i}")));
            let null_pct = when(
                binary_expr(total.clone(), Operator::Eq, lit(0i64)),
                null_f64(),
            )
            .otherwise(binary_expr(
                binary_expr(
                    cast(
                        binary_expr(total.clone(), Operator::Minus, cnt.clone()),
                        DataType::Float64,
                    ),
                    Operator::Multiply,
                    lit(100.0f64),
                ),
                Operator::Divide,
                cast(total.clone(), DataType::Float64),
            ))
            .map_err(fail)?;
            let col_ref = |prefix: &str| {
                DfExpr::Column(Column::new_unqualified(format!("__ds_{prefix}_{i}")))
            };
            let (uniq, min, max, avg, std, q25, q50, q75) = match meta.ty {
                Some(Type::Int | Type::Long | Type::Real) => (
                    coalesce(vec![cast(col_ref("uniq"), DataType::Int64), lit(0i64)]),
                    to_str(col_ref("min")),
                    to_str(col_ref("max")),
                    col_ref("avg"),
                    col_ref("std"),
                    to_str(col_ref("q25")),
                    to_str(col_ref("q50")),
                    to_str(col_ref("q75")),
                ),
                Some(Type::DateTime) => {
                    let fmt_dt = |e: DfExpr| {
                        describe_udf(
                            "ds_f64_to_datetime_str",
                            udf::k_f64_to_datetime_str,
                            DataType::Utf8,
                            e,
                        )
                    };
                    (
                        coalesce(vec![cast(col_ref("uniq"), DataType::Int64), lit(0i64)]),
                        to_str(col_ref("min")),
                        to_str(col_ref("max")),
                        null_f64(),
                        null_f64(),
                        fmt_dt(col_ref("q25")),
                        fmt_dt(col_ref("q50")),
                        fmt_dt(col_ref("q75")),
                    )
                }
                Some(Type::TimeSpan) => {
                    let fmt_ts = |e: DfExpr| {
                        describe_udf(
                            "ds_f64_to_timespan_str",
                            udf::k_f64_to_timespan_str,
                            DataType::Utf8,
                            e,
                        )
                    };
                    (
                        coalesce(vec![cast(col_ref("uniq"), DataType::Int64), lit(0i64)]),
                        to_str(col_ref("min")),
                        to_str(col_ref("max")),
                        null_f64(),
                        null_f64(),
                        fmt_ts(col_ref("q25")),
                        fmt_ts(col_ref("q50")),
                        fmt_ts(col_ref("q75")),
                    )
                }
                Some(Type::String) => (
                    coalesce(vec![cast(col_ref("uniq"), DataType::Int64), lit(0i64)]),
                    col_ref("min"),
                    col_ref("max"),
                    null_f64(),
                    null_f64(),
                    null_str(),
                    null_str(),
                    null_str(),
                ),
                Some(Type::Bool) => (
                    coalesce(vec![cast(col_ref("uniq"), DataType::Int64), lit(0i64)]),
                    to_str(col_ref("min")),
                    to_str(col_ref("max")),
                    null_f64(),
                    null_f64(),
                    null_str(),
                    null_str(),
                    null_str(),
                ),
                _ => (
                    null_i64(),
                    null_str(),
                    null_str(),
                    null_f64(),
                    null_f64(),
                    null_str(),
                    null_str(),
                    null_str(),
                ),
            };
            Ok([cnt, null_pct, uniq, min, max, avg, std, q25, q50, q75])
        };

        const STAT_NAMES: [&str; 10] = [
            "count",
            "null_percentage",
            "approx_unique",
            "min",
            "max",
            "avg",
            "std",
            "q25",
            "q50",
            "q75",
        ];

        // Single-column input needs no unpivot.
        if cols.len() == 1 {
            let stats = build_row_exprs(0, &cols[0])?;
            let mut proj = vec![
                lit(cols[0].name.clone()).alias("column_name"),
                lit(cols[0].type_name.clone()).alias("column_type"),
            ];
            for (expr, name) in stats.into_iter().zip(STAT_NAMES) {
                proj.push(expr.alias(name));
            }
            return agg_builder.project(proj).map_err(fail);
        }

        // Format every column's stats on the 1-row aggregate result, then cross-join with
        // `Values((0), ..., (k-1))` and unpivot via `CASE` in exact input-column order.
        let mut flat: Vec<DfExpr> = Vec::with_capacity(cols.len() * STAT_NAMES.len());
        for (i, meta) in cols.iter().enumerate() {
            let stats = build_row_exprs(i, meta)?;
            for (expr, stat) in stats.into_iter().zip(STAT_NAMES) {
                flat.push(expr.alias(format!("__ds_s_{stat}_{i}")));
            }
        }
        let stats_plan = agg_builder
            .project(flat)
            .and_then(LogicalPlanBuilder::build)
            .map_err(fail)?;

        let idx_rows: Vec<Vec<DfExpr>> = (0..cols.len()).map(|i| vec![lit(i as i64)]).collect();
        let idx_builder = LogicalPlanBuilder::values(idx_rows)
            .and_then(|b| {
                b.project(vec![
                    DfExpr::Column(Column::new_unqualified("column1")).alias("__ds_idx"),
                ])
            })
            .map_err(fail)?;
        let joined = idx_builder.cross_join(stats_plan).map_err(fail)?;

        let idx = DfExpr::Column(Column::new_unqualified("__ds_idx"));
        let mut unpivoted = vec![
            idx.clone(),
            pick_by_idx(&idx, cols.iter().map(|c| lit(c.name.clone())).collect())
                .map_err(fail)?
                .alias("column_name"),
            pick_by_idx(
                &idx,
                cols.iter().map(|c| lit(c.type_name.clone())).collect(),
            )
            .map_err(fail)?
            .alias("column_type"),
        ];
        for stat in STAT_NAMES {
            let choices: Vec<DfExpr> = (0..cols.len())
                .map(|i| DfExpr::Column(Column::new_unqualified(format!("__ds_s_{stat}_{i}"))))
                .collect();
            unpivoted.push(pick_by_idx(&idx, choices).map_err(fail)?.alias(stat));
        }

        let final_cols: Vec<DfExpr> = node
            .schema
            .fields()
            .iter()
            .map(|f| DfExpr::Column(Column::new_unqualified(f.name())))
            .collect();
        joined
            .project(unpivoted)
            .and_then(|b| b.sort(vec![idx.sort(true, false)]))
            .and_then(|b| b.project(final_cols))
            .map_err(fail)
    }

    fn values(
        &mut self,
        rows: &[Vec<Value>],
        schema: &SchemaRef,
        span: Span,
    ) -> Result<LogicalPlanBuilder, Diagnostic> {
        let fail = |e: DataFusionError| self.errors.diagnostic(span, &e);
        if rows.is_empty() {
            let schema = DFSchema::try_from(schema.as_ref().clone()).map_err(fail)?;
            return Ok(LogicalPlanBuilder::from(LogicalPlan::EmptyRelation(
                EmptyRelation {
                    produce_one_row: false,
                    schema: Arc::new(schema),
                },
            )));
        }
        let exprs = rows
            .iter()
            .map(|row| {
                row.iter()
                    .zip(schema.fields())
                    .map(|(v, f)| Ok(lit(scalar(v, f.data_type()).map_err(fail)?)))
                    .collect::<Result<Vec<_>, Diagnostic>>()
            })
            .collect::<Result<Vec<_>, Diagnostic>>()?;
        let builder = LogicalPlanBuilder::values(exprs).map_err(fail)?;
        let columns = schema
            .fields()
            .iter()
            .enumerate()
            .map(|(i, f)| {
                DfExpr::Column(Column::new_unqualified(format!("column{}", i + 1))).alias(f.name())
            })
            .collect::<Vec<_>>();
        builder.project(columns).map_err(fail)
    }

    fn join(
        &mut self,
        node: &Plan,
        left: &Plan,
        left_plan: LogicalPlan,
        right_plan: LogicalPlan,
        kind: JoinKind,
        on: &[datascript_compiler::ir::JoinCondition],
    ) -> Result<LogicalPlanBuilder, Diagnostic> {
        let span = node.span;
        let fail = |e: DataFusionError| self.errors.diagnostic(span, &e);
        self.joins += 1;
        let (la, ra) = (
            format!("join{}_left", self.joins),
            format!("join{}_right", self.joins),
        );
        let left_plan = LogicalPlanBuilder::from(left_plan)
            .alias(la.as_str())
            .and_then(LogicalPlanBuilder::build)
            .map_err(fail)?;
        let right_plan = LogicalPlanBuilder::from(right_plan)
            .alias(ra.as_str())
            .and_then(LogicalPlanBuilder::build)
            .map_err(fail)?;
        let side = |qualifier: &str| Exprs {
            now: self.exprs.now,
            qualifier: Some(qualifier.to_string()),
        };
        let (lx, rx) = (side(&la), side(&ra));
        let left_keys = on
            .iter()
            .map(|c| lx.expr(&c.left))
            .collect::<Result<Vec<_>, _>>()?;
        let right_keys = on
            .iter()
            .map(|c| rx.expr(&c.right))
            .collect::<Result<Vec<_>, _>>()?;
        let join_type = match kind {
            JoinKind::Inner => JoinType::Inner,
            JoinKind::LeftOuter => JoinType::Left,
            JoinKind::RightOuter => JoinType::Right,
            JoinKind::FullOuter => JoinType::Full,
            JoinKind::LeftSemi => JoinType::LeftSemi,
            JoinKind::LeftAnti => JoinType::LeftAnti,
            JoinKind::RightSemi => JoinType::RightSemi,
            JoinKind::RightAnti => JoinType::RightAnti,
        };
        let joined = LogicalPlanBuilder::from(left_plan)
            .join_with_expr_keys(right_plan, join_type, (left_keys, right_keys), None)
            .map_err(fail)?;
        // Drop the side qualifiers so later nodes refer to columns by name alone.
        let left_names: HashSet<&str> = left
            .schema
            .fields()
            .iter()
            .map(|f| f.name().as_str())
            .collect();
        let only_right = matches!(kind, JoinKind::RightSemi | JoinKind::RightAnti);
        let columns = node
            .schema
            .fields()
            .iter()
            .map(|f| {
                let name = f.name();
                let qualifier = if !only_right && left_names.contains(name.as_str()) {
                    &la
                } else {
                    &ra
                };
                DfExpr::Column(Column::new(Some(qualifier.as_str()), name)).alias(name)
            })
            .collect::<Vec<_>>();
        joined.project(columns).map_err(fail)
    }

    /// Scans a source and casts each column to the type of `plan.schema`.
    ///
    /// Most sources are read by one table ([`Resolved::one_table_schema`]): files with the same
    /// schema, and Parquet files whose schemas differ (D-094). Otherwise each file is read with
    /// its own schema, projected to the merged columns (null where a file lacks one), and the
    /// files are combined with `UNION ALL`, in path order. That keeps CSV columns aligned by name
    /// when headers differ: DataFusion applies a table schema to CSV files by position.
    fn scan(&mut self, source: &SourceRef, plan: &Plan) -> Result<LogicalPlanBuilder, Diagnostic> {
        let span = plan.span;
        let resolved = self
            .resolved
            .get(self.next_scan)
            .cloned()
            .ok_or_else(|| internal(span, "a scan that was not resolved"))?;
        self.next_scan += 1;
        self.errors.scans.push(ScanInfo {
            span,
            source: source.clone(),
            display: source_name(source),
            urls: resolved
                .files
                .iter()
                .map(|f| f.url.prefix().as_ref().to_string())
                .collect(),
        });
        let fail = |e: DataFusionError| self.errors.diagnostic(span, &e);
        let one_table = resolved.one_table_schema();
        let groups: Vec<(SchemaRef, Vec<&SourceFile>)> = match &one_table {
            Some(schema) => vec![(schema.clone(), resolved.files.iter().collect())],
            None => resolved
                .files
                .iter()
                .map(|f| (f.raw.clone(), vec![f]))
                .collect(),
        };
        let mut combined: Option<LogicalPlanBuilder> = None;
        let null_value = resolved.reader.null_value();
        for (i, (raw, files)) in groups.into_iter().enumerate() {
            // With `null_value`, read text and turn the value into null here (see `CsvReader`).
            let read_as = match null_value {
                Some(_) => as_text(&raw),
                None => raw.clone(),
            };
            let urls = files.iter().map(|f| f.url.clone()).collect();
            let config = ListingTableConfig::new_with_multi_paths(urls)
                .with_listing_options(resolved.reader.listing_options())
                .with_schema(read_as.clone());
            let provider = ListingTable::try_new(config).map_err(fail)?;
            let name = format!("source{}_{i}", self.next_scan);
            let builder =
                LogicalPlanBuilder::scan(name, provider_as_source(Arc::new(provider)), None)
                    .map_err(fail)?;
            let columns = plan
                .schema
                .fields()
                .iter()
                .map(|field| scan_column(&read_as, field, null_value))
                .collect::<Vec<_>>();
            let builder = builder.project(columns).map_err(fail)?;
            combined = Some(match combined {
                None => builder,
                Some(before) => before.union(builder.build().map_err(fail)?).map_err(fail)?,
            });
        }
        combined.ok_or_else(|| internal(span, "a source with no files"))
    }
}

/// How a source is named in `DS3008`: its path or table name as written.
pub(crate) fn source_name(source: &SourceRef) -> String {
    match source {
        SourceRef::Table(name) => name.clone(),
        other => other
            .path()
            .map_or_else(|| other.to_string(), str::to_string),
    }
}

fn to_usize(count: u64) -> usize {
    usize::try_from(count).unwrap_or(usize::MAX)
}

/// `CASE WHEN idx = 0 THEN values[0] WHEN idx = 1 THEN values[1] ... ELSE values[k-1] END`.
fn pick_by_idx(idx: &DfExpr, mut values: Vec<DfExpr>) -> Result<DfExpr, DataFusionError> {
    let last = values.pop().expect("pick_by_idx needs at least one value");
    if values.is_empty() {
        return Ok(last);
    }
    let mut builder = when(
        binary_expr(idx.clone(), Operator::Eq, lit(0i64)),
        values[0].clone(),
    );
    for (i, v) in values.into_iter().enumerate().skip(1) {
        builder = builder.when(binary_expr(idx.clone(), Operator::Eq, lit(i as i64)), v);
    }
    builder.otherwise(last)
}

/// Column `target.name()` of a file with schema `raw`, as `target`: cast or serialize nested
/// Arrow columns to `arrow.json` if needed, null if the file does not have it, null where it
/// holds `null_value`. `UInt64` is converted with a check, since values above `i64::MAX` must be
/// an error naming the column (LANGUAGE.md §5.1).
fn scan_column(
    raw: &arrow_schema::Schema,
    target: &arrow_schema::Field,
    null_value: Option<&str>,
) -> DfExpr {
    let name = target.name();
    let target_dt = target.data_type();
    let Ok(field) = raw.field_with_name(name) else {
        return cast(lit(ScalarValue::Null), target_dt.clone()).alias(name);
    };
    let mut column = DfExpr::Column(Column::new_unqualified(name));
    if let Some(text) = null_value {
        column = nullif(column, lit(text));
    }
    if target.extension_type_name() == Some(JSON_EXTENSION) {
        if matches!(
            field.data_type(),
            DataType::Struct(_) | DataType::List(_) | DataType::LargeList(_) | DataType::Map(_, _)
        ) {
            return dynamic::arrow_to_dynamic_udf(Arc::new(field.clone()))
                .call(vec![column])
                .alias(name);
        }
        if field.extension_type_name() == Some(JSON_EXTENSION) {
            return dynamic::normalize_json_udf().call(vec![column]).alias(name);
        }
    }
    if field.data_type() == target_dt {
        column.alias(name)
    } else if field.data_type() == &DataType::UInt64 && target_dt == &DataType::Int64 {
        checked::uint64_to_long(name).call(vec![column]).alias(name)
    } else {
        cast(column, target_dt.clone()).alias(name)
    }
}

/// `schema` with every column read as text.
fn as_text(schema: &arrow_schema::Schema) -> SchemaRef {
    let fields: Vec<arrow_schema::Field> = schema
        .fields()
        .iter()
        .map(|f| arrow_schema::Field::new(f.name(), DataType::Utf8, true))
        .collect();
    Arc::new(arrow_schema::Schema::new(fields))
}

/// A literal as a DataFusion scalar of type `ty`.
fn scalar(value: &Value, ty: &DataType) -> Result<ScalarValue, DataFusionError> {
    Ok(match value {
        Value::Bool(b) => ScalarValue::Boolean(Some(*b)),
        Value::Long(n) => ScalarValue::Int64(Some(*n)),
        Value::Real(x) => ScalarValue::Float64(Some(*x)),
        Value::String(s) | Value::Dynamic(s) => ScalarValue::Utf8(Some(s.clone())),
        Value::DateTime(us) => ScalarValue::TimestampMicrosecond(Some(*us), Some("UTC".into())),
        Value::TimeSpan(us) => ScalarValue::DurationMicrosecond(Some(*us)),
        Value::Null => ScalarValue::try_from(ty)?,
    })
}

/// Lowers scalar and aggregate expressions.
pub(crate) struct Exprs {
    /// `now()` for this run, in µs (D-015).
    pub now: i64,
    /// The table alias column references get inside a join condition.
    pub qualifier: Option<String>,
}

impl Exprs {
    fn sort_keys(
        &self,
        keys: &[SortKey],
    ) -> Result<Vec<datafusion::logical_expr::SortExpr>, Diagnostic> {
        // Null placement is always explicit: DataFusion's defaults differ from LANGUAGE.md §3.4.
        keys.iter()
            .map(|k| Ok(self.expr(&k.expr)?.sort(!k.descending, k.nulls_first)))
            .collect()
    }

    /// A UDF call computing `e`.
    fn kernel(&self, name: &'static str, kernel: Kernel, e: &Expr, args: Vec<DfExpr>) -> DfExpr {
        let what = match &e.kind {
            ExprKind::Call { function, .. } => format!("`{function}`"),
            ExprKind::Binary { op, .. } => format!("`{}`", op_symbol(*op)),
            ExprKind::Unary { .. } => "`-`".to_string(),
            _ => "this expression".to_string(),
        };
        udf::udf(name, kernel, to_arrow_type(e.ty), e.span, what, e.ty.name()).call(args)
    }

    /// A helper UDF whose result is an intermediate value of type `ty` (such as the text form of
    /// a `dynamic` argument of `strcat`); its errors are reported at `e`.
    fn helper(
        &self,
        name: &'static str,
        kernel: Kernel,
        ty: Type,
        e: &Expr,
        args: Vec<DfExpr>,
    ) -> DfExpr {
        udf::udf(
            name,
            kernel,
            to_arrow_type(ty),
            e.span,
            format!("`{}`", name),
            ty.name(),
        )
        .call(args)
    }

    /// Lowercases one side of a case-insensitive comparison (D-094: a built-in).
    fn lower_text(arg: DfExpr) -> DfExpr {
        lower(arg)
    }

    pub(crate) fn expr(&self, e: &Expr) -> Result<DfExpr, Diagnostic> {
        Ok(match &e.kind {
            // `Column::new`, not `col()`, which lowercases unquoted names.
            ExprKind::Column(name) => {
                DfExpr::Column(Column::new(self.qualifier.as_deref(), name.as_str()))
            }
            ExprKind::Literal(value) => lit(scalar(value, &to_arrow_type(e.ty))
                .map_err(|err| internal(e.span, &err.to_string()))?),
            ExprKind::Binary { op, left, right } => self.binary(e, *op, left, right)?,
            ExprKind::Unary { op, operand } => {
                let inner = self.expr(operand)?;
                match op {
                    PrefixOp::Not => DfExpr::Not(Box::new(inner)),
                    PrefixOp::Neg if e.ty == Type::Real => DfExpr::Negative(Box::new(inner)),
                    PrefixOp::Neg => self.kernel("ds_neg", udf::k_neg, e, vec![inner]),
                }
            }
            ExprKind::In {
                expr: lhs,
                list,
                negated,
                case_insensitive,
            } => {
                let has_dynamic =
                    lhs.ty == Type::Dynamic || list.iter().any(|i| i.ty == Type::Dynamic);
                if !case_insensitive && has_dynamic {
                    let l_df = self.expr(lhs)?;
                    let mut combined: Option<DfExpr> = None;
                    for item in list {
                        let r_df = self.expr(item)?;
                        let cmp = self.dyn_eq_expr(e, lhs.ty, l_df.clone(), item.ty, r_df, false);
                        combined = Some(match combined {
                            None => cmp,
                            Some(acc) => binary_expr(acc, Operator::Or, cmp),
                        });
                    }
                    let res = combined.unwrap_or_else(|| lit(false));
                    if *negated {
                        DfExpr::Not(Box::new(res))
                    } else {
                        res
                    }
                } else {
                    let mut lhs = self.expr(lhs)?;
                    let mut list = list
                        .iter()
                        .map(|i| self.expr(i))
                        .collect::<Result<Vec<_>, _>>()?;
                    if *case_insensitive {
                        lhs = Self::lower_text(lhs);
                        list = list.into_iter().map(Self::lower_text).collect();
                    }
                    lhs.in_list(list, *negated)
                }
            }
            ExprKind::Between {
                expr: lhs,
                low,
                high,
                negated,
            } => {
                let (lhs, low, high) = (self.expr(lhs)?, self.expr(low)?, self.expr(high)?);
                if *negated {
                    lhs.not_between(low, high)
                } else {
                    lhs.between(low, high)
                }
            }
            ExprKind::DynamicField { base, field } => {
                dynamic::field_udf(field.clone()).call(vec![self.expr(base)?])
            }
            ExprKind::DynamicIndex { base, index } => {
                let base_df = self.expr(base)?;
                let idx_df = self.expr(index)?;
                self.kernel("ds_dyn_index", dynamic::k_index, e, vec![base_df, idx_df])
            }
            ExprKind::Cast(inner) => cast(self.expr(inner)?, to_arrow_type(e.ty)),
            ExprKind::Call { function, args } => self.call(e, function, args)?,
        })
    }

    fn dyn_eq_expr(
        &self,
        e: &Expr,
        left_ty: Type,
        left: DfExpr,
        right_ty: Type,
        right: DfExpr,
        negate: bool,
    ) -> DfExpr {
        match (left_ty, right_ty) {
            (Type::Dynamic, Type::Dynamic) => {
                let (name, kernel): (&'static str, Kernel) = if negate {
                    ("ds_dyn_neq", dynamic::k_neq)
                } else {
                    ("ds_dyn_eq", dynamic::k_eq)
                };
                self.kernel(name, kernel, e, vec![left, right])
            }
            (Type::Dynamic, _) => {
                let (name, kernel): (&'static str, Kernel) = if negate {
                    ("ds_dyn_neq_scalar", dynamic::k_neq_scalar)
                } else {
                    ("ds_dyn_eq_scalar", dynamic::k_eq_scalar)
                };
                self.kernel(name, kernel, e, vec![left, right])
            }
            (_, Type::Dynamic) => {
                let (name, kernel): (&'static str, Kernel) = if negate {
                    ("ds_dyn_neq_scalar", dynamic::k_neq_scalar)
                } else {
                    ("ds_dyn_eq_scalar", dynamic::k_eq_scalar)
                };
                self.kernel(name, kernel, e, vec![right, left])
            }
            _ => binary_expr(
                left,
                if negate {
                    Operator::NotEq
                } else {
                    Operator::Eq
                },
                right,
            ),
        }
    }

    fn binary(
        &self,
        e: &Expr,
        op: BinaryOp,
        left: &Expr,
        right: &Expr,
    ) -> Result<DfExpr, Diagnostic> {
        let (l, r) = (self.expr(left)?, self.expr(right)?);
        let df = |op: Operator| Ok(binary_expr(l.clone(), op, r.clone()));
        let reals = left.ty == Type::Real && right.ty == Type::Real;
        let has_dynamic = left.ty == Type::Dynamic || right.ty == Type::Dynamic;
        match op {
            BinaryOp::Eq if has_dynamic => Ok(self.dyn_eq_expr(e, left.ty, l, right.ty, r, false)),
            BinaryOp::NotEq if has_dynamic => {
                Ok(self.dyn_eq_expr(e, left.ty, l, right.ty, r, true))
            }
            BinaryOp::Eq => df(Operator::Eq),
            BinaryOp::NotEq => df(Operator::NotEq),
            BinaryOp::Lt => df(Operator::Lt),
            BinaryOp::LtEq => df(Operator::LtEq),
            BinaryOp::Gt => df(Operator::Gt),
            BinaryOp::GtEq => df(Operator::GtEq),
            BinaryOp::And => df(Operator::And),
            BinaryOp::Or => df(Operator::Or),
            // Real arithmetic is IEEE 754 in DataFusion too (LANGUAGE.md §4.1).
            BinaryOp::Add if reals => df(Operator::Plus),
            BinaryOp::Sub if reals => df(Operator::Minus),
            BinaryOp::Mul if reals => df(Operator::Multiply),
            BinaryOp::Div if reals => df(Operator::Divide),
            BinaryOp::Mod if reals => df(Operator::Modulo),
            BinaryOp::Add => Ok(self.kernel("ds_add", udf::k_add, e, vec![l, r])),
            BinaryOp::Sub => Ok(self.kernel("ds_sub", udf::k_sub, e, vec![l, r])),
            BinaryOp::Mul => Ok(self.kernel("ds_mul", udf::k_mul, e, vec![l, r])),
            BinaryOp::Div if e.ty == Type::Real => {
                Ok(self.kernel("ds_div_real", udf::k_div_real, e, vec![l, r]))
            }
            BinaryOp::Div => Ok(self.kernel("ds_div", udf::k_div, e, vec![l, r])),
            BinaryOp::Mod => Ok(self.kernel("ds_mod", udf::k_mod, e, vec![l, r])),
            BinaryOp::EqCi | BinaryOp::NotEqCi => {
                let (l, r) = (Self::lower_text(l), Self::lower_text(r));
                let op = if op == BinaryOp::EqCi {
                    Operator::Eq
                } else {
                    Operator::NotEq
                };
                Ok(binary_expr(l, op, r))
            }
            BinaryOp::String { op, negated } => {
                // `has` is ours (whole terms); the others are built-ins (D-094). The
                // case-insensitive forms compare the lowercased operands, as the kernels did.
                let folded = || (Self::lower_text(l.clone()), Self::lower_text(r.clone()));
                let test = match op {
                    StringOp::Has => self.kernel("has", udf::k_has, e, vec![l, r]),
                    StringOp::HasCs => self.kernel("has_cs", udf::k_has_cs, e, vec![l, r]),
                    StringOp::Contains => {
                        let (l, r) = folded();
                        contains(l, r)
                    }
                    StringOp::ContainsCs => contains(l, r),
                    // Ours: DataFusion turns `starts_with` against a literal into `LIKE`,
                    // whose regex form can fail to build (D-094).
                    StringOp::StartsWith => {
                        self.kernel("startswith", udf::k_startswith, e, vec![l, r])
                    }
                    StringOp::StartsWithCs => {
                        self.kernel("startswith_cs", udf::k_startswith_cs, e, vec![l, r])
                    }
                    StringOp::EndsWith => {
                        let (l, r) = folded();
                        ends_with(l, r)
                    }
                    StringOp::EndsWithCs => ends_with(l, r),
                };
                Ok(if negated {
                    DfExpr::Not(Box::new(test))
                } else {
                    test
                })
            }
            BinaryOp::MatchesRegex => {
                Ok(self.kernel("matches_regex", udf::k_matches_regex, e, vec![l, r]))
            }
        }
    }

    fn call(&self, e: &Expr, function: &str, args: &[Expr]) -> Result<DfExpr, Diagnostic> {
        let lowered = args
            .iter()
            .map(|a| self.expr(a))
            .collect::<Result<Vec<_>, _>>()?;
        let arg = |i: usize| lowered[i].clone();
        let real = |i: usize| {
            if args[i].ty == Type::Real {
                arg(i)
            } else {
                cast(arg(i), DataType::Float64)
            }
        };
        let k =
            |name: &'static str, kernel: Kernel, a: Vec<DfExpr>| self.kernel(name, kernel, e, a);
        let now = lit(ScalarValue::TimestampMicrosecond(
            Some(self.now),
            Some("UTC".into()),
        ));
        Ok(match function {
            "iff" => when(arg(0), arg(1))
                .otherwise(arg(2))
                .map_err(|err| internal(e.span, &err.to_string()))?,
            "case" => {
                let (pairs, last) = lowered.split_at(lowered.len() - 1);
                let mut builder = when(pairs[0].clone(), pairs[1].clone());
                for pair in pairs[2..].chunks(2) {
                    builder = builder.when(pair[0].clone(), pair[1].clone());
                }
                builder
                    .otherwise(last[0].clone())
                    .map_err(|err| internal(e.span, &err.to_string()))?
            }
            "coalesce" => coalesce(lowered),
            "isnull" => arg(0).is_null(),
            "isnotnull" => arg(0).is_not_null(),
            "isempty" if args[0].ty == Type::String => arg(0).is_null().or(arg(0).eq(lit(""))),
            "isempty" if args[0].ty == Type::Dynamic => {
                k("ds_dyn_isempty", dynamic::k_isempty, lowered)
            }
            "isempty" => arg(0).is_null(),
            "isnotempty" if args[0].ty == Type::String => {
                arg(0).is_not_null().and(arg(0).not_eq(lit("")))
            }
            "isnotempty" if args[0].ty == Type::Dynamic => {
                DfExpr::Not(Box::new(k("ds_dyn_isempty", dynamic::k_isempty, lowered)))
            }
            "isnotempty" => arg(0).is_not_null(),
            "tostring" if args[0].ty == Type::Dynamic => {
                k("ds_dyn_tostring", dynamic::k_tostring, lowered)
            }
            "tostring" => k("tostring", udf::k_tostring, lowered),
            "toint" if args[0].ty == Type::Dynamic => k("ds_dyn_toint", dynamic::k_toint, lowered),
            "toint" => k("toint", udf::k_toint, lowered),
            "tolong" if args[0].ty == Type::Dynamic => {
                k("ds_dyn_tolong", dynamic::k_tolong, lowered)
            }
            "tolong" => k("tolong", udf::k_tolong, lowered),
            "toreal" if args[0].ty == Type::Dynamic => {
                k("ds_dyn_toreal", dynamic::k_toreal, lowered)
            }
            "toreal" => k("toreal", udf::k_toreal, lowered),
            "tobool" if args[0].ty == Type::Dynamic => {
                k("ds_dyn_tobool", dynamic::k_tobool, lowered)
            }
            "tobool" => k("tobool", udf::k_tobool, lowered),
            "todatetime" if args[0].ty == Type::Dynamic => {
                k("ds_dyn_todatetime", dynamic::k_todatetime, lowered)
            }
            "todatetime" => k("todatetime", udf::k_todatetime, lowered),
            "totimespan" if args[0].ty == Type::Dynamic => {
                k("ds_dyn_totimespan", dynamic::k_totimespan, lowered)
            }
            "totimespan" => k("totimespan", udf::k_totimespan, lowered),
            // `character_length` counts Unicode scalar values as `Int32` for `Utf8`.
            "strlen" => cast(character_length(arg(0)), DataType::Int64),
            "tolower" => lower(arg(0)),
            "toupper" => upper(arg(0)),
            "trim" => k("trim", udf::k_trim, lowered),
            "substring" => k("substring", udf::k_substring, lowered),
            "strcat" => {
                let converted: Vec<DfExpr> = args
                    .iter()
                    .zip(lowered)
                    .map(|(a, df)| {
                        if a.ty == Type::Dynamic {
                            self.helper(
                                "ds_dyn_tostring",
                                dynamic::k_tostring,
                                Type::String,
                                e,
                                vec![df],
                            )
                        } else {
                            df
                        }
                    })
                    .collect();
                k("strcat", udf::k_strcat, converted)
            }
            "replace_string" => k("replace_string", udf::k_replace_string, lowered),
            "indexof" => k("indexof", udf::k_indexof, lowered),
            "extract" => k("extract", udf::k_extract, lowered),
            "now" if lowered.is_empty() => now,
            "now" => k("ds_add", udf::k_add, vec![now, arg(0)]),
            "ago" => k("ds_sub", udf::k_sub, vec![now, arg(0)]),
            "bin" => k("bin", udf::k_bin, lowered),
            "startofday" => k("startofday", udf::k_startofday, lowered),
            "startofweek" => k("startofweek", udf::k_startofweek, lowered),
            "startofmonth" => k("startofmonth", udf::k_startofmonth, lowered),
            "startofyear" => k("startofyear", udf::k_startofyear, lowered),
            "endofday" => k("endofday", udf::k_endofday, lowered),
            "endofweek" => k("endofweek", udf::k_endofweek, lowered),
            "endofmonth" => k("endofmonth", udf::k_endofmonth, lowered),
            "endofyear" => k("endofyear", udf::k_endofyear, lowered),
            "datetime_part" => k("datetime_part", udf::k_datetime_part, lowered),
            "dayofweek" => k("dayofweek", udf::k_dayofweek, lowered),
            "format_datetime" => k("format_datetime", udf::k_format_datetime, lowered),
            "datetime_diff" => k("datetime_diff", udf::k_datetime_diff, lowered),
            "abs" => k("abs", udf::k_abs, lowered),
            "round" => k("round", udf::k_round, lowered),
            "floor" | "ceiling" if e.ty != Type::Real => cast(arg(0), DataType::Int64),
            "floor" => floor(arg(0)),
            "ceiling" => ceil(arg(0)),
            "sqrt" => k("sqrt", udf::k_sqrt, vec![real(0)]),
            // Ours: DataFusion's ordering rules for `ln`/`log10` fail while planning a filter
            // over a sorted input (D-094).
            "log" => k("log", udf::k_ln, vec![real(0)]),
            "log10" => k("log10", udf::k_log10, vec![real(0)]),
            "exp" => exp(real(0)),
            "pow" => k("pow", udf::k_pow, vec![real(0), real(1)]),
            other if SUPPORTED.contains(&other) => {
                return Err(internal(
                    e.span,
                    &format!("the aggregate `{other}` outside `summarize`"),
                ));
            }
            other => return Err(unsupported(e.span, other)),
        })
    }

    /// An aggregate call of a `PlanNode::Aggregate` item.
    pub(crate) fn aggregate(&self, e: &Expr) -> Result<DfExpr, Diagnostic> {
        let ExprKind::Call { function, args } = &e.kind else {
            return Err(internal(e.span, "an aggregate item that is not a call"));
        };
        let lowered = args
            .iter()
            .map(|a| self.expr(a))
            .collect::<Result<Vec<_>, _>>()?;
        let arg = |i: usize| lowered[i].clone();
        let real = |i: usize| cast(arg(i), DataType::Float64);
        let case_err = |err: DataFusionError| internal(e.span, &err.to_string());
        let sum = |x: DfExpr| {
            if e.ty == Type::Real {
                agg::sum(x)
            } else {
                udaf::checked_sum(function, to_arrow_type(e.ty), e.ty.name(), e.span).call(vec![x])
            }
        };
        Ok(match function.as_str() {
            "count" => agg::count(lit(1i64)),
            "countif" => agg::count(when(arg(0), lit(1i64)).end().map_err(case_err)?),
            "sum" => sum(arg(0)),
            "sumif" => sum(when(arg(1), arg(0)).end().map_err(case_err)?),
            // The mean of a timespan truncates to whole µs.
            "avg" if e.ty == Type::TimeSpan => cast(
                cast(
                    agg::avg(cast(cast(arg(0), DataType::Int64), DataType::Float64)),
                    DataType::Int64,
                ),
                to_arrow_type(Type::TimeSpan),
            ),
            "avg" => agg::avg(real(0)),
            "min" => agg::min(arg(0)),
            "max" => agg::max(arg(0)),
            "dcount" => agg::count_distinct(arg(0)),
            "percentile" => {
                udaf::percentile(to_arrow_type(e.ty), e.span).call(vec![arg(0), real(1)])
            }
            "stdev" => agg::stddev(real(0)),
            "variance" => agg::var_sample(real(0)),
            // The smallest value: any non-null value, and the same one on every run.
            "take_any" => agg::min(arg(0)),
            other if SUPPORTED.contains(&other) => {
                return Err(internal(e.span, &format!("`{other}` used as an aggregate")));
            }
            other => return Err(unsupported(e.span, other)),
        })
    }
}

/// `DS4001` for a function this backend has no mapping for. The capability pass reports it at
/// check time, so this only fires if a plan bypassed checking.
fn unsupported(span: Span, function: &str) -> Diagnostic {
    Diagnostic::error(
        DS4001,
        format!("the DataFusion engine does not support `{function}`"),
    )
    .primary(span, "not supported by this engine")
}

pub(crate) fn internal(span: Span, message: &str) -> Diagnostic {
    Diagnostic::error(DS9001, format!("internal error: {message}"))
        .primary(span, "while running this")
        .note("this is a bug in DataScript; please report it")
}

#[cfg(test)]
mod tests {
    use super::*;
    use datascript_compiler::catalog::{FunctionCatalog, ParamType};
    use datascript_compiler::types::TypeClass;
    use datascript_compiler::{FunctionKind, capabilities::FunctionSupport};

    #[test]
    fn supported_is_the_whole_catalog() {
        let catalog = FunctionCatalog::builtin();
        let mut names: Vec<&str> = catalog.names().collect();
        names.sort_unstable();
        let mut supported = SUPPORTED.to_vec();
        supported.sort_unstable();
        assert_eq!(supported, names);
        let caps = crate::capabilities();
        assert!(matches!(caps.functions, FunctionSupport::Only(_)));
        assert!(names.iter().all(|n| caps.supports_function(catalog, n)));
        assert!(caps.deviations.is_empty());
    }

    /// A type a parameter of this class accepts.
    fn example(ty: ParamType) -> Type {
        let class = match ty {
            ParamType::Class(c) | ParamType::Var(c) => c,
        };
        match class {
            TypeClass::Exact(t) => t,
            TypeClass::Integer | TypeClass::Numeric | TypeClass::Comparable => Type::Long,
            TypeClass::JsonNative | TypeClass::Scalar | TypeClass::Any => Type::String,
        }
    }

    /// Scalar functions that lower to plain DataFusion expressions (`CASE`, `IS NULL`,
    /// `coalesce`), which D-045 already allowed; neither UDFs nor [`BUILTINS`]. `now()` with no
    /// argument (a literal) is the other exception.
    const NATIVE_EXPRESSIONS: &[&str] = &[
        "iff",
        "case",
        "coalesce",
        "isnull",
        "isnotnull",
        "isempty",
        "isnotempty",
    ];

    /// Whether `e` calls one of this crate's span-carrying UDFs anywhere.
    fn uses_our_udf(e: &DfExpr) -> bool {
        use datafusion::common::tree_node::{TreeNode, TreeNodeRecursion};
        let mut found = false;
        e.apply(|node| {
            if let DfExpr::ScalarFunction(f) = node
                && udf::is_ours(&f.func)
            {
                found = true;
                return Ok(TreeNodeRecursion::Stop);
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        found
    }

    /// Every form of every catalog function lowers, so a call the binder accepts never reaches
    /// the "not supported" arm at run time.
    #[test]
    fn every_signature_lowers() {
        let catalog = FunctionCatalog::builtin();
        let exprs = Exprs {
            now: 0,
            qualifier: None,
        };
        let span = Span::new(datascript_diagnostics::FileId(0), 0, 1);
        for name in catalog.names() {
            let def = catalog.lookup(name).unwrap();
            for sig in &def.signatures {
                // The required arguments, then each optional one in turn.
                let mut n = sig.min_args();
                loop {
                    if !sig.accepts_arity(n) {
                        break;
                    }
                    let types: Vec<Type> =
                        (0..n).map(|i| example(sig.param_for(i, n).ty)).collect();
                    let resolved = def.resolve(&types).unwrap();
                    let args = types
                        .iter()
                        .map(|t| Expr {
                            kind: ExprKind::Literal(Value::Null),
                            ty: *t,
                            span,
                        })
                        .collect();
                    let call = Expr {
                        kind: ExprKind::Call {
                            function: name.to_string(),
                            args,
                        },
                        ty: resolved.return_type,
                        span,
                    };
                    let lowered = match def.kind {
                        FunctionKind::Scalar => exprs.expr(&call),
                        FunctionKind::Aggregate => exprs.aggregate(&call),
                    };
                    assert!(lowered.is_ok(), "{name}/{n}: {lowered:?}");
                    if def.kind == FunctionKind::Scalar {
                        let ours = uses_our_udf(&lowered.unwrap());
                        if BUILTINS.contains(&name) {
                            assert!(!ours, "{name}/{n} is in BUILTINS but lowers to our UDF");
                        } else if !NATIVE_EXPRESSIONS.contains(&name) && (name, n) != ("now", 0) {
                            assert!(
                                ours,
                                "{name}/{n} lowers without our UDF: add it to BUILTINS"
                            );
                        }
                    }
                    if sig.max_args().is_none_or(|max| n >= max) {
                        break;
                    }
                    n += 1;
                }
            }
        }
    }

    #[test]
    fn describe_lowers_to_one_aggregate_pass() {
        use arrow_schema::{Field, Schema};
        use datascript_compiler::ir::{Plan, PlanNode};
        use datascript_diagnostics::FileId;

        let span = Span::new(FileId(0), 0, 1);
        let input_schema = Arc::new(Schema::new(vec![
            Field::new("a", DataType::Int64, true),
            Field::new("b", DataType::Float64, true),
            Field::new("c", DataType::Utf8, true),
            Field::new("d", DataType::Boolean, true),
        ]));
        let input = Plan {
            node: PlanNode::Values { rows: Vec::new() },
            schema: input_schema,
            span,
        };
        let out_schema = Arc::new(Schema::new(vec![
            Field::new("column_name", DataType::Utf8, true),
            Field::new("column_type", DataType::Utf8, true),
            Field::new("count", DataType::Int64, true),
            Field::new("null_percentage", DataType::Float64, true),
            Field::new("approx_unique", DataType::Int64, true),
            Field::new("min", DataType::Utf8, true),
            Field::new("max", DataType::Utf8, true),
            Field::new("avg", DataType::Float64, true),
            Field::new("std", DataType::Float64, true),
            Field::new("q25", DataType::Utf8, true),
            Field::new("q50", DataType::Utf8, true),
            Field::new("q75", DataType::Utf8, true),
        ]));
        let describe = Plan {
            node: PlanNode::Describe {
                input: Box::new(input),
            },
            schema: out_schema,
            span,
        };
        let mut lowering = Lowering::new(Vec::new(), 0);
        let plan = lowering.plan(&describe).unwrap();
        let display = plan.display_indent().to_string();
        assert_eq!(
            display.matches("Aggregate:").count(),
            1,
            "expected a single Aggregate pass:\n{display}"
        );
        assert_eq!(
            display.matches("EmptyRelation").count(),
            1,
            "expected the input to be read once:\n{display}"
        );
    }
}

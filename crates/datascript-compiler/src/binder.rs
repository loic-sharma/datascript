//! The binder: resolves `let`s, sources, columns and functions, type-checks expressions, and
//! produces the typed [`Hir`].
//!
//! What it does (M1-05):
//!
//! - **Scopes.** Program-level `let`s, scalar or tabular by their syntax (D-036). A name cannot be
//!   defined twice (`DS1003`). In an expression a column wins over a scalar `let` of the same
//!   name (D-038).
//! - **Expressions** are checked against the operator table (LANGUAGE.md §4.1) and the function
//!   catalog, with conversions made explicit as casts.
//! - **Aggregate context** ([`Agg`]): aggregates only in `summarize`'s aggregate list (`DS2004`),
//!   columns there only inside an aggregate (`DS2005`).
//! - **Recovery.** A name that does not resolve gets the error type, which matches anything
//!   silently (DIAGNOSTICS.md rule 8). A node with a syntax error is not bound at all, so a
//!   syntax error adds no semantic errors (ARCHITECTURE.md § Compilation pipeline).
//!
//! Operator schemas and column naming (M1-16) are in [`ops`], `join` in [`join`], and sources
//! and the engine's file formats (M1-17) in [`sources`]. The other capability checks (DS4001)
//! are where the function or `join` kind is bound. `render` (M1-10) is in [`render`].

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use arrow_schema::{Schema, SchemaRef};
use datascript_diagnostics::codes::{
    DS0003, DS1001, DS1002, DS1003, DS1004, DS1006, DS1031, DS2001, DS2004, DS2005, DS2008, DS2010,
    DS2011, DS2012, DS2050, DS2230, DS2231, DS4001, DS4004,
};
use datascript_diagnostics::{
    Applicability, Diagnostic, FileId, Span, Suggestion, TextEdit, did_you_mean,
};
use datascript_syntax::ast::{self, AstNode, LiteralKind, Operator, PrefixOp, Stmt};
use datascript_syntax::{SyntaxKind, SyntaxNode, display_name, literal};

use crate::Type;
use crate::arg_values::{self, DatetimePart, WeekStart};
use crate::arrow::to_arrow;
use crate::catalog::{CallSite, FunctionCatalog, FunctionKind, ResolveError};
use crate::hir::{
    Column, Expr, ExprKind, Hir, LetBinding, LetValue, Op, Pipeline, Query, Source, Stage,
    Statement,
};

mod join;
mod ops;

/// An argument whose constant value [`Binder::check_constant_arg`] checks.
#[derive(Debug, Clone, Copy)]
enum ConstArg {
    DatetimePart,
    DatetimeFormat,
    WeekStart,
    Regex,
    Percentage,
}

mod render;
mod sources;

use crate::capabilities::Capabilities;
use crate::ir::{BinaryOp, RenderNumber, Value};
use crate::operators::{self, Operand};
use crate::source::{SchemaLookup, SchemaProvider, SourceRef};
pub(crate) use ops::unique_name;
pub(crate) use render::{property_names, property_takes_columns, property_words};

/// The schema after one pipeline stage (for column completion and hover).
#[derive(Debug, Clone, PartialEq)]
pub struct StageSchema {
    /// The stage: the source or the operator.
    pub span: Span,
    pub schema: SchemaRef,
}

/// One resolved reference to a `let` binding recorded by the binder (M4-11).
///
/// Recorded only where the binder actually resolved an identifier to a `let`, honoring
/// position-specific lookup rules: columns win over scalar `let`s under known columns, while
/// `let`s win under unknown columns, in table positions, and in constant positions (`take n`,
/// `top n`, and scalar `render` properties).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LetRef {
    /// Span of the reference identifier.
    pub span: Span,
    /// Unquoted name of the `let` binding it resolved to.
    pub name: String,
    /// Name span of the `let` declaration it resolved to.
    pub def_span: Span,
}

/// The columns an expression can see.
#[derive(Debug, Clone, Copy)]
enum Cols<'c> {
    /// Not in a pipeline (a scalar `let`): there are no rows, so a name must be a `let`.
    NoRows,
    /// In a pipeline whose columns are not known (an error, or a pending source): every name
    /// that is not a `let` silently has the error type.
    Unknown,
    Known(&'c [Column]),
}

impl<'c> Cols<'c> {
    fn of(columns: &'c Option<Vec<Column>>) -> Self {
        match columns {
            Some(columns) => Cols::Known(columns),
            None => Cols::Unknown,
        }
    }
}

/// Whether an expression may call aggregate functions. M1-16 passes the right one for each
/// operator's expressions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Agg {
    /// One value per row: no aggregates. The text says where the expression is, for messages
    /// ("`where`", "`by`", "a `let`").
    Row(&'static str),
    /// An item of `summarize`'s aggregate list: aggregates are allowed, and columns may only be
    /// used inside them.
    Aggregates,
    /// Inside the arguments of this aggregate: no nested aggregates.
    Inside(&'static str),
}

/// Where an expression is bound.
#[derive(Debug, Clone, Copy)]
struct Cx<'c> {
    cols: Cols<'c>,
    agg: Agg,
}

/// What a `let` name stands for.
#[derive(Debug, Clone)]
enum LetEntry {
    Scalar(Expr),
    Table(Arc<Pipeline>),
    Error,
}

pub(crate) struct Binder<'a> {
    file: FileId,
    text: &'a str,
    schemas: &'a dyn SchemaProvider,
    caps: &'a Capabilities,
    catalog: &'static FunctionCatalog,
    /// Nodes that contain a syntax error directly (not inside a smaller expression). They are
    /// not bound, and their value has the error type.
    broken: HashSet<SyntaxNode>,
    lets: HashMap<String, (Span, LetEntry)>,
    /// Whether the current `summarize` item already has a `DS2005`.
    ds2005_reported: bool,
    pub(crate) diagnostics: Vec<Diagnostic>,
    pub(crate) pending: BTreeSet<SourceRef>,
    pub(crate) stage_schemas: Vec<StageSchema>,
    pub(crate) let_refs: Vec<LetRef>,
    /// The pipeline of the query statement being bound: the only place `render` may be
    /// (DS5008).
    query_pipeline: Option<SyntaxNode>,
}

impl<'a> Binder<'a> {
    /// A binder for `program`, whose syntax and lexical errors are `syntax_errors`.
    pub(crate) fn new(
        file: FileId,
        text: &'a str,
        schemas: &'a dyn SchemaProvider,
        caps: &'a Capabilities,
        program: &ast::Program,
        syntax_errors: &[Diagnostic],
    ) -> Self {
        Binder {
            file,
            text,
            schemas,
            caps,
            catalog: FunctionCatalog::builtin(),
            broken: broken_nodes(program.syntax(), file, syntax_errors),
            lets: HashMap::new(),
            ds2005_reported: false,
            diagnostics: Vec::new(),
            pending: BTreeSet::new(),
            stage_schemas: Vec::new(),
            let_refs: Vec::new(),
            query_pipeline: None,
        }
    }

    pub(crate) fn bind_program(&mut self, program: &ast::Program) -> Hir {
        let mut statements = Vec::new();
        for stmt in program.statements() {
            match stmt {
                Stmt::Let(stmt) => {
                    if let Some(binding) = self.bind_let(&stmt) {
                        statements.push(Statement::Let(binding));
                    }
                }
                Stmt::Query(pipeline) => {
                    let span = self.span(&pipeline);
                    self.query_pipeline = Some(pipeline.syntax().clone());
                    let pipeline = self.bind_pipeline(&pipeline);
                    statements.push(Statement::Query(Query { span, pipeline }));
                }
            }
        }
        Hir { statements }
    }

    // --- `let` ---

    fn bind_let(&mut self, stmt: &ast::LetStmt) -> Option<LetBinding> {
        let name_node = stmt.name()?;
        let name = name_node.text()?;
        let name_span = self.span(&name_node);
        let value = if self.broken.contains(stmt.syntax()) {
            LetValue::Error
        } else if stmt.is_tabular() {
            let mut value = stmt.value();
            while let Some(ast::Expr::Paren(paren)) = &value {
                value = paren.inner();
            }
            match value {
                Some(ast::Expr::Pipeline(pipeline)) => {
                    LetValue::Table(self.bind_pipeline(&pipeline))
                }
                _ => LetValue::Error,
            }
        } else {
            match stmt.value() {
                Some(value) => self.bind_scalar_let(&name, &value),
                None => LetValue::Error,
            }
        };

        if let Some((first, _)) = self.lets.get(&name) {
            let first = *first;
            self.diagnostics.push(
                Diagnostic::error(DS1003, format!("`{name}` is already defined"))
                    .primary(name_span, "defined again here")
                    .secondary(first, "first defined here")
                    .help(format!(
                        "a `let` name cannot be reused; give this one another name, such as \
                         `{name}2`"
                    )),
            );
            return None;
        }
        let entry = match &value {
            LetValue::Scalar(expr) => LetEntry::Scalar(expr.clone()),
            LetValue::Table(pipeline) => LetEntry::Table(pipeline.clone()),
            LetValue::Error => LetEntry::Error,
        };
        self.lets.insert(name.clone(), (name_span, entry));
        Some(LetBinding {
            name,
            name_span,
            value,
        })
    }

    fn bind_scalar_let(&mut self, let_name: &str, value: &ast::Expr) -> LetValue {
        // `let alias = orders;` where `orders` is a table (D-036).
        if let ast::Expr::NameRef(name_ref) = value
            && let Some(name) = name_ref.text()
            && let Some((_, LetEntry::Table(_))) = self.lets.get(&name)
        {
            let span = self.span(value);
            self.table_in_scalar_let(let_name, &name, span);
            return LetValue::Error;
        }
        // `let alias = orders;` where `orders` is a host table.
        if let ast::Expr::NameRef(name_ref) = value
            && let Some(name) = name_ref.text()
            && !self.lets.contains_key(&name)
        {
            let span = self.span(value);
            let source = SourceRef::Table(name.clone());
            match self.schemas.schema_of(&source) {
                SchemaLookup::Ready(_) => {
                    self.table_in_scalar_let(let_name, &name, span);
                    return LetValue::Error;
                }
                // Known on the next pass; until then the name has the error type silently.
                SchemaLookup::Pending => {
                    self.pending.insert(source);
                    return LetValue::Error;
                }
                SchemaLookup::Failed(_) => {}
            }
        }
        let cx = Cx {
            cols: Cols::NoRows,
            agg: Agg::Row("a `let`"),
        };
        let expr = self.expr(value, &cx);
        let expr = self.value_sink(expr);
        if expr.ty.is_error() {
            LetValue::Error
        } else {
            LetValue::Scalar(expr)
        }
    }

    /// `DS1006`: `let alias = orders;` where `orders` is a table (D-036).
    fn table_in_scalar_let(&mut self, let_name: &str, name: &str, span: Span) {
        self.diagnostics.push(
            Diagnostic::error(DS1006, format!("`{name}` is a table, not a value"))
                .primary(span, "this names a table")
                .help_with(
                    format!(
                        "a `let` is a table only when its value is a pipeline: \
                         `let {let_name} = from {};`",
                        &self.text[span.range()]
                    ),
                    Suggestion::new(
                        vec![TextEdit::new(Span::empty(self.file, span.start), "from ")],
                        Applicability::MachineApplicable,
                    ),
                ),
        );
    }

    // --- Pipelines ---

    fn bind_pipeline(&mut self, pipeline: &ast::Pipeline) -> Arc<Pipeline> {
        let (source, mut columns) = match pipeline.source() {
            Some(source) => self.bind_source(&source),
            None => (
                Source::Error {
                    span: self.span(pipeline),
                },
                None,
            ),
        };
        let mut stages = Vec::new();
        for op in pipeline.operators() {
            let op_span = self.span(&op);
            let (bound, new_columns) = self.bind_operator(&op, &columns);
            columns = new_columns;
            if let Some(columns) = &columns {
                self.stage_schemas.push(StageSchema {
                    span: op_span,
                    schema: schema_of(columns),
                });
            }
            stages.push(Stage {
                span: op_span,
                op: bound,
                columns: columns.clone(),
            });
        }
        Arc::new(Pipeline {
            source,
            stages,
            columns,
        })
    }

    // --- Operators ---

    /// Binds one operator over `columns`, returning it and the columns after it.
    fn bind_operator(
        &mut self,
        op: &Operator,
        columns: &Option<Vec<Column>>,
    ) -> (Op, Option<Vec<Column>>) {
        if self.broken.contains(op.syntax()) {
            let after = match op {
                Operator::Where(_)
                | Operator::Take(_)
                | Operator::Sort(_)
                | Operator::Top(_)
                | Operator::Render(_) => columns.clone(),
                Operator::Count(_) => Some(Self::count_columns()),
                Operator::GetSchema(_) => Some(Self::getschema_columns()),
                Operator::Describe(_) => Some(Self::describe_columns()),
                Operator::Join(join) => {
                    // Still record the right table's stage schema so `$right.` completion and
                    // hover work while editing `on` (e.g. `$right., ...`), without cascading
                    // semantic errors onto a syntactically broken `join`.
                    if let Some(right) = join.right() {
                        let saved = self.diagnostics.len();
                        let saved_refs = self.let_refs.len();
                        self.bind_source(&right);
                        self.diagnostics.truncate(saved);
                        self.let_refs.truncate(saved_refs);
                    }
                    None
                }
                Operator::Extend(extend) => {
                    // Still bind complete items to record per-item stage schemas so completion and
                    // hover in a later item see columns made by earlier items (D-040), without
                    // cascading errors or leaking an `Op::Extend` into the HIR that lints see.
                    let saved = self.diagnostics.len();
                    let saved_refs = self.let_refs.len();
                    self.bind_extend(extend, columns);
                    self.diagnostics.truncate(saved);
                    self.let_refs.truncate(saved_refs);
                    None
                }
                _ => None,
            };
            return (Op::Error, after);
        }
        let row = |place| Cx {
            cols: Cols::of(columns),
            agg: Agg::Row(place),
        };
        match op {
            Operator::Where(op) => {
                let Some(predicate) = op.predicate() else {
                    return (Op::Error, columns.clone());
                };
                let expr = self.expr(&predicate, &row("`where`"));
                let expr = self.predicate(expr, &row("`where`"));
                (Op::Where(expr), columns.clone())
            }
            Operator::Project(op) => self.bind_project(op, columns),
            Operator::ProjectAway(op) => self.bind_project_away(op, columns),
            Operator::ProjectRename(op) => self.bind_project_rename(op, columns),
            Operator::Extend(op) => self.bind_extend(op, columns),
            Operator::Summarize(op) => self.bind_summarize(op, columns),
            Operator::Sort(op) => {
                let keys: Vec<_> = op
                    .keys()
                    .filter_map(|key| self.bind_sort_key(&key, columns, "`sort`", false))
                    .collect();
                (Op::Sort(keys), columns.clone())
            }
            Operator::Top(op) => {
                let count = op
                    .count()
                    .and_then(|count| self.take_count(&count, "top", columns));
                let key = op
                    .key()
                    .and_then(|key| self.bind_sort_key(&key, columns, "`top`", true));
                match (count, key) {
                    (Some(count), Some(key)) => (Op::Top { count, key }, columns.clone()),
                    _ => (Op::Error, columns.clone()),
                }
            }
            Operator::Take(op) => {
                let keyword = op
                    .syntax()
                    .first_token()
                    .map_or_else(|| "take".to_string(), |t| t.text().to_string());
                let count = op
                    .count()
                    .and_then(|count| self.take_count(&count, &keyword, columns));
                match count {
                    Some(count) => (Op::Take(count), columns.clone()),
                    None => (Op::Error, columns.clone()),
                }
            }
            Operator::Count(_) => (Op::Count, Some(Self::count_columns())),
            Operator::Distinct(op) => self.bind_distinct(op, columns),
            Operator::Join(op) => self.bind_join(op, columns),
            Operator::Union(op) => self.bind_union(op, columns),
            Operator::GetSchema(_) => (Op::GetSchema, Some(Self::getschema_columns())),
            Operator::Describe(op) => {
                if !self.caps.supports_describe() {
                    let span = self.span(op);
                    self.diagnostics.push(
                        Diagnostic::error(DS4001, "`describe` is not supported by this engine")
                            .primary(span, "this engine does not implement `describe`"),
                    );
                }
                (Op::Describe, Some(Self::describe_columns()))
            }
            Operator::Render(op) => self.bind_render(op, columns),
        }
    }

    /// The row count of `take` or `top`: a constant whole number of 0 or more, written as a
    /// literal or as a scalar `let` bound to one (`DS2050`).
    fn take_count(
        &mut self,
        count: &ast::Expr,
        op: &str,
        columns: &Option<Vec<Column>>,
    ) -> Option<u64> {
        if self.broken.contains(count.syntax()) {
            return None;
        }
        let span = self.span(count);
        let expr = self.const_value_of(count).ok()?;
        let (message, label) = match render::const_number(&expr) {
            Some(RenderNumber::Long(n)) => match u64::try_from(n) {
                Ok(n) => return Some(n),
                Err(_) => (
                    format!("the row count of `{op}` cannot be negative"),
                    format!("this is {n}"),
                ),
            },
            Some(RenderNumber::Real(_)) => (
                format!("the row count of `{op}` must be a whole number"),
                "this is `real`".to_string(),
            ),
            None => match &expr.kind {
                ExprKind::Column(word) if expr.ty.is_error() => {
                    let is_column = columns
                        .as_ref()
                        .is_some_and(|cols| cols.iter().any(|c| &c.name == word));
                    let label = if is_column {
                        format!("`{word}` is a column, which can differ from row to row")
                    } else {
                        format!("`{word}` is not a constant")
                    };
                    (format!("the row count of `{op}` must be a constant"), label)
                }
                _ if expr.ty == Type::Long || expr.ty == Type::Int => (
                    format!("the row count of `{op}` must be a constant"),
                    "this is computed".to_string(),
                ),
                _ => (
                    format!("the row count of `{op}` must be a whole number"),
                    format!("this is `{}`", expr.ty),
                ),
            },
        };
        let example = if op == "top" {
            "top 10 by x".to_string()
        } else {
            format!("{op} 10")
        };
        let mut d = Diagnostic::error(DS2050, message)
            .primary(span, label)
            .help(format!(
                "write a whole number of 0 or more, such as `{example}`, or the name of a `let` \
                 bound to one"
            ));
        if let ast::Expr::NameRef(name_ref) = count
            && let Some(name) = name_ref.text()
            && matches!(self.lets.get(&name), Some((_, LetEntry::Scalar(_))))
        {
            d = d.note(format!("`{name}` is defined by a `let`"));
        }
        self.diagnostics.push(d);
        None
    }

    /// Checks the constant arguments of a call whose values the language restricts
    /// (`arg_values`), so a bad one is `DS4004` at check time rather than when the query runs.
    fn check_constant_args(&mut self, function: &str, args: &[Expr]) {
        let checks: &[(usize, ConstArg)] = match function {
            "datetime_part" | "datetime_diff" => &[(0, ConstArg::DatetimePart)],
            "format_datetime" => &[(1, ConstArg::DatetimeFormat)],
            "start_of_week" | "end_of_week" => {
                &[(1, ConstArg::WeekStart), (2, ConstArg::WeekStart)]
            }
            "trim" => &[(1, ConstArg::Regex)],
            "extract" => &[(0, ConstArg::Regex)],
            "percentile" => &[(1, ConstArg::Percentage)],
            _ => &[],
        };
        for &(index, kind) in checks {
            if let Some(arg) = args.get(index) {
                self.check_constant_arg(arg, kind);
            }
        }
    }

    fn check_constant_arg(&mut self, arg: &Expr, kind: ConstArg) {
        let string = || match sources::const_value(arg) {
            Some(Value::String(s)) => Some(s.as_str()),
            _ => None,
        };
        let (result, label) = match kind {
            ConstArg::DatetimePart => match string() {
                Some(s) => (DatetimePart::parse(s).map(|_| ()), "not one of the parts"),
                None => return,
            },
            ConstArg::DatetimeFormat => match string() {
                Some(s) => (arg_values::check_datetime_format(s), "in this format"),
                None => return,
            },
            ConstArg::WeekStart => match string() {
                Some(s) => (WeekStart::parse(s).map(|_| ()), "not a valid week start"),
                None => return,
            },
            ConstArg::Regex => match string() {
                Some(s) => (arg_values::check_regex(s), "this pattern does not compile"),
                None => return,
            },
            ConstArg::Percentage => {
                let p = match render::const_number(arg) {
                    Some(RenderNumber::Long(n)) => n as f64,
                    Some(RenderNumber::Real(x)) => x,
                    None => return,
                };
                (arg_values::check_percentage(p), "must be from 0 to 100")
            }
        };
        if let Err(e) = result {
            let mut d = Diagnostic::error(DS4004, e.message).primary(arg.span, label);
            if let ExprKind::Literal(Value::String(s)) = &arg.kind {
                let candidates = match kind {
                    ConstArg::DatetimePart => Some(arg_values::DATETIME_PARTS),
                    ConstArg::WeekStart => Some(arg_values::WEEK_STARTS),
                    _ => None,
                };
                if let Some(candidates) = candidates
                    && let Some(best) = did_you_mean(s, candidates.iter().copied()).single()
                {
                    d = d.help_with(
                        format!("did you mean `'{best}'`?"),
                        Suggestion::replace(arg.span, format!("'{best}'")),
                    );
                }
            }
            self.diagnostics.push(d.note(e.note));
        }
    }

    /// Binds one item of `summarize`'s aggregate list: it must aggregate (`DS2005`).
    fn aggregate_item(&mut self, expr: &ast::Expr, cols: Cols<'_>) -> Expr {
        self.ds2005_reported = false;
        let cx = Cx {
            cols,
            agg: Agg::Aggregates,
        };
        let bound = self.expr(expr, &cx);
        let bound = self.value_sink(bound);
        let catalog = self.catalog;
        let aggregates = bound.any(&|e| match &e.kind {
            ExprKind::Call { function, .. } => catalog
                .lookup(function)
                .is_ok_and(|f| f.kind == FunctionKind::Aggregate),
            _ => false,
        });
        if !aggregates && !self.ds2005_reported && !bound.ty.is_error() {
            self.diagnostics.push(
                Diagnostic::error(DS2005, "this `summarize` item does not aggregate anything")
                    .primary(bound.span, "not an aggregate")
                    .help(
                        "use an aggregate function, such as `count()` or `sum(amount)`, or \
                         move the expression after `by` to group by it",
                    ),
            );
        }
        bound
    }

    /// Checks that a bound predicate is `bool` (`DS2001`).
    fn predicate(&mut self, expr: Expr, cx: &Cx<'_>) -> Expr {
        match expr.ty {
            Type::Bool | Type::Error => expr,
            Type::Null => convert(expr, Type::Bool),
            ty => {
                let Agg::Row(place) = cx.agg else {
                    return Expr::error(expr.span);
                };
                let text = &self.text[expr.span.range()];
                let mut d = Diagnostic::error(
                    DS2001,
                    format!("{place} needs a `bool` condition, found `{ty}`"),
                )
                .primary(expr.span, format!("this is `{ty}`"));
                if ty.is_numeric() {
                    d = d.help(format!(
                        "to keep the rows where it is not zero, compare it: `{text} != 0`"
                    ));
                } else if ty == Type::String {
                    d = d.help(format!(
                        "to keep the rows where it is not empty, use `is_not_empty({text})`"
                    ));
                } else if ty == Type::Dynamic {
                    d = d.help(format!(
                        "convert it to `bool` with `to_bool({text})`, or compare it, e.g. `{text} == true`"
                    ));
                }
                self.annotate(&mut d, &expr, cx);
                self.diagnostics.push(d);
                Expr::error(expr.span)
            }
        }
    }

    /// A value that must have a type of its own: an untyped `null` there is `DS2009`.
    fn value_sink(&mut self, expr: Expr) -> Expr {
        if expr.ty == Type::Null {
            self.diagnostics.push(operators::untyped_null(expr.span));
            return Expr::error(expr.span);
        }
        expr
    }

    // --- Expressions ---

    fn expr(&mut self, expr: &ast::Expr, cx: &Cx<'_>) -> Expr {
        let span = self.span(expr);
        if self.broken.contains(expr.syntax()) {
            return Expr::error(span);
        }
        match expr {
            ast::Expr::Paren(paren) => match paren.inner() {
                Some(ast::Expr::Pipeline(_)) => self.table_as_value(span, cx),
                Some(inner) => {
                    let mut inner = self.expr(&inner, cx);
                    inner.span = span;
                    inner
                }
                None => Expr::error(span),
            },
            ast::Expr::Pipeline(_) => self.table_as_value(span, cx),
            ast::Expr::NameRef(name_ref) => self.name_ref(name_ref, span, cx),
            ast::Expr::Literal(lit) => self.literal(lit, span),
            ast::Expr::TypedNull(null) => {
                match null.type_token().and_then(|t| Type::from_name(t.text())) {
                    Some(ty) => Expr {
                        kind: ExprKind::Literal(Value::Null),
                        ty,
                        span,
                    },
                    None => Expr::error(span),
                }
            }
            ast::Expr::Dynamic(dyn_lit) => self.dynamic_literal(dyn_lit, span),
            ast::Expr::Prefix(prefix) => self.prefix(prefix, span, cx),
            ast::Expr::Bin(bin) => self.binary(bin, span, cx),
            ast::Expr::Call(call) => self.call(call, span, cx),
            ast::Expr::In(in_expr) => self.in_list(in_expr, span, cx),
            ast::Expr::Between(between) => self.between(between, span, cx),
            ast::Expr::Field(field) => self.field_access(field, span, cx),
            ast::Expr::Index(index) => self.index_access(index, span, cx),
        }
    }

    fn name_ref(&mut self, name_ref: &ast::NameRef, span: Span, cx: &Cx<'_>) -> Expr {
        let Some(name) = name_ref.text() else {
            return Expr::error(span);
        };
        // A bare `count` in `summarize`'s aggregate list most likely forgot its parentheses; a
        // quoted `['count']` means a column.
        let bare_count = cx.agg == Agg::Aggregates
            && name == "count"
            && name_ref
                .token()
                .is_some_and(|t| t.kind() == SyntaxKind::IDENT);
        if let Some(token) = name_ref.token()
            && matches!(
                token.kind(),
                SyntaxKind::DOLLAR_LEFT | SyntaxKind::DOLLAR_RIGHT
            )
        {
            self.diagnostics.push(
                Diagnostic::error(
                    DS1031,
                    format!("`{name}` can only be used in a `join` condition"),
                )
                .primary(span, "not in a `join` condition")
                .help(format!(
                    "`{name}.column` names a column of one side of a `join`, in `on \
                     $left.a == $right.b`; elsewhere, use the column name"
                )),
            );
            return Expr::error(span);
        }
        if let Cols::Known(columns) = cx.cols
            && let Some(column) = columns.iter().find(|c| c.name == name)
        {
            if column.arrow_only.is_some() {
                self.unsupported_arrow_column(span, column);
                return Expr::error(span);
            }
            if column.ty.is_error() {
                return Expr::error(span);
            }
            if cx.agg == Agg::Aggregates && !self.ds2005_reported {
                self.ds2005_reported = true;
                let mut d = Diagnostic::error(DS2005, format!("column `{name}` is not aggregated"))
                    .primary(span, "this has a value on each row")
                    .help(format!(
                        "use it inside an aggregate, such as `sum({name})`, or group by \
                         it: `by {name}`"
                    ));
                if bare_count {
                    // `summarize count` after `| count` most likely forgot the parentheses, but
                    // `sum(count)` and `by count` are as plausible, so the fix is not certain.
                    d = Self::count_call_help(d, span, Applicability::MaybeIncorrect);
                }
                self.diagnostics.push(d);
                return Expr::error(span);
            }
            return Expr {
                kind: ExprKind::Column(name),
                ty: column.ty,
                span,
            };
        }
        match self.lets.get(&name).cloned() {
            Some((def_span, LetEntry::Scalar(value))) => {
                self.let_refs.push(LetRef {
                    span,
                    name: name.clone(),
                    def_span,
                });
                return Expr {
                    ty: value.ty,
                    kind: ExprKind::Let {
                        name,
                        value: Box::new(value),
                    },
                    span,
                };
            }
            Some((_, LetEntry::Table(_))) => {
                self.diagnostics.push(
                    Diagnostic::error(DS1006, format!("`{name}` is a table, not a value"))
                        .primary(span, "this names a table")
                        .note("a table can be read with `from`, or joined with `join`"),
                );
                return Expr::error(span);
            }
            Some((def_span, LetEntry::Error)) => {
                self.let_refs.push(LetRef {
                    span,
                    name,
                    def_span,
                });
                return Expr::error(span);
            }
            None => {}
        }
        match cx.cols {
            Cols::Unknown => {}
            Cols::Known(columns) => {
                // `summarize count` with no `count` column: forgotten parentheses. A similar
                // column name would not aggregate either, so `count()` is the only help.
                let count_call = bare_count;
                let lets = self.scalar_let_names();
                let mut d =
                    Self::unknown_column_diagnostic(&lets, span, &name, columns, !count_call);
                if count_call {
                    d = Self::count_call_help(d, span, Applicability::MachineApplicable);
                }
                self.diagnostics.push(d);
            }
            Cols::NoRows => self.unknown_name(span, &name),
        }
        Expr::error(span)
    }

    /// `DS2010`: a pipeline where a value is expected.
    fn table_as_value(&mut self, span: Span, cx: &Cx<'_>) -> Expr {
        let mut d = Diagnostic::error(DS2010, "a table cannot be used as a value")
            .primary(span, "this is a table");
        if matches!(cx.cols, Cols::NoRows) {
            d = d.help(
                "a `let` defines a table only when the pipeline is its whole value: \
                 `let t = from ...;`",
            );
        }
        self.diagnostics.push(d);
        Expr::error(span)
    }

    /// `DS2012`: field access or indexing on a non-`dynamic` value.
    fn needs_dynamic(&mut self, base: &Expr, span: Span, what: &str) -> Expr {
        if base.ty == Type::Null {
            self.diagnostics.push(operators::untyped_null(base.span));
        } else if !base.ty.is_error() {
            self.diagnostics.push(
                Diagnostic::error(DS2012, format!("{what} needs a `dynamic` value"))
                    .primary(base.span, format!("this is `{}`", base.ty)),
            );
        }
        Expr::error(span)
    }

    /// `DS2008`: column has an Arrow type with no DataScript equivalent.
    pub(super) fn unsupported_arrow_column(&mut self, span: Span, column: &Column) {
        let Some(arrow) = &column.arrow_only else {
            return;
        };
        let name = &column.name;
        let label = match &arrow.extension {
            Some(ext) => format!(
                "this column is `{}` (extension type `{ext}`) in Arrow",
                arrow.data_type
            ),
            None => format!("this column is `{}` in Arrow", arrow.data_type),
        };
        let shown = display_name(name);
        let mut d = Diagnostic::error(
            DS2008,
            format!("column `{name}` has a type DataScript cannot use yet"),
        )
        .primary(span, label)
        .help(format!(
            "it can only be projected as it is: `project {shown}`, `project-away {shown}`"
        ));
        if let Some(source) = &column.read_from {
            d = d.note(format!("column `{name}` was read from {source}"));
        }
        if arrow.extension.as_deref() == Some("arrow.uuid") {
            d = d.note("GUID columns become `guid` values in M2");
        }
        self.diagnostics.push(d);
    }

    /// `DS2231`: `dynamic` value used in `sort by`, `top`, `summarize by`, `distinct`, or `join on`.
    pub(super) fn reject_dynamic_key(&mut self, span: Span, place: &str, text: &str) {
        self.diagnostics.push(
            Diagnostic::error(DS2231, format!("cannot use a `dynamic` value in {place}"))
                .primary(span, "this is `dynamic`")
                .help(format!(
                    "convert it to a scalar first, e.g. `to_string({text})`, `to_long({text})` or \
                     `to_real({text})`"
                )),
        );
    }

    fn field_access(&mut self, field: &ast::FieldExpr, span: Span, cx: &Cx<'_>) -> Expr {
        let Some(base_ast) = field.base() else {
            return Expr::error(span);
        };
        let base = self.expr(&base_ast, cx);
        if base.ty != Type::Dynamic {
            return self.needs_dynamic(&base, span, "field access");
        }
        let Some(name) = field.field().and_then(|f| f.text()) else {
            return Expr::error(span);
        };
        Expr {
            kind: ExprKind::DynamicField {
                base: Box::new(base),
                field: name,
            },
            ty: Type::Dynamic,
            span,
        }
    }

    fn index_access(&mut self, index: &ast::IndexExpr, span: Span, cx: &Cx<'_>) -> Expr {
        let Some(base_ast) = index.base() else {
            return Expr::error(span);
        };
        let base = self.expr(&base_ast, cx);
        let key = match index.key() {
            Some(ast::IndexKey::Quoted(tok)) => {
                let range = tok.text_range();
                let tok_span = Span::new(self.file, range.start().into(), range.end().into());
                match literal::quoted_ident_string(tok.text(), tok_span) {
                    Ok(s) => Expr {
                        kind: ExprKind::Literal(Value::String(s)),
                        ty: Type::String,
                        span: tok_span,
                    },
                    Err(_) => Expr::error(tok_span),
                }
            }
            Some(ast::IndexKey::Expr(e)) => self.expr(&e, cx),
            None => Expr::error(span),
        };
        if base.ty != Type::Dynamic {
            return self.needs_dynamic(&base, span, "indexing");
        }
        if key.ty.is_error() {
            return Expr::error(span);
        }
        if key.ty == Type::Null {
            self.diagnostics.push(operators::untyped_null(key.span));
            return Expr::error(span);
        }
        if !matches!(key.ty, Type::Int | Type::Long | Type::String) {
            let key_text = &self.text[key.span.range()];
            let mut d = Diagnostic::error(
                DS2230,
                format!("cannot index a `dynamic` value with `{}`", key.ty),
            )
            .primary(key.span, format!("this is `{}`", key.ty))
            .note(
                "index a `dynamic` array with an integer (`int` or `long`), or an object with a \
                 `string`",
            );
            d = if matches!(key.ty, Type::Real | Type::Decimal | Type::Dynamic) {
                d.help(format!(
                    "convert the index first: `to_long({key_text})` for an array, or \
                     `to_string({key_text})` for an object"
                ))
            } else {
                d.help(format!(
                    "convert the index to a string for an object key: `to_string({key_text})`"
                ))
            };
            self.diagnostics.push(d);
            return Expr::error(span);
        }
        let key = if key.ty == Type::Int {
            convert(key, Type::Long)
        } else {
            key
        };
        Expr {
            kind: ExprKind::DynamicIndex {
                base: Box::new(base),
                index: Box::new(key),
            },
            ty: Type::Dynamic,
            span,
        }
    }

    fn dynamic_literal(&mut self, dyn_lit: &ast::DynamicLiteral, span: Span) -> Expr {
        let Some(val) = dyn_lit.value() else {
            return Expr::error(span);
        };
        match self.bind_dynamic_value(&val) {
            Some(DynamicLitValue::Null) => Expr {
                kind: ExprKind::Literal(Value::Null),
                ty: Type::Dynamic,
                span,
            },
            Some(DynamicLitValue::Json(json)) => Expr {
                kind: ExprKind::Literal(Value::Dynamic(json)),
                ty: Type::Dynamic,
                span,
            },
            None => Expr::error(span),
        }
    }

    fn bind_dynamic_value(&mut self, val: &ast::DynamicValue) -> Option<DynamicLitValue> {
        if self.broken.contains(val.syntax()) {
            return None;
        }
        match val {
            ast::DynamicValue::Literal(lit) => {
                let (kind, token) = (lit.kind()?, lit.token()?);
                let text = token.text();
                let lit_span = self.span(lit);
                match kind {
                    LiteralKind::Null => Some(DynamicLitValue::Null),
                    LiteralKind::Bool => Some(DynamicLitValue::Json(
                        if token.kind() == SyntaxKind::TRUE_KW {
                            "true"
                        } else {
                            "false"
                        }
                        .to_string(),
                    )),
                    LiteralKind::String => {
                        let s = literal::string(text, lit_span).ok()?;
                        let mut out = String::new();
                        write_json_string(&mut out, &s);
                        Some(DynamicLitValue::Json(out))
                    }
                    LiteralKind::Long => {
                        let n = literal::long(text, lit_span).ok()?;
                        match i64::try_from(n) {
                            Ok(n) => Some(DynamicLitValue::Json(n.to_string())),
                            Err(_) => {
                                self.long_too_large(lit_span, text);
                                None
                            }
                        }
                    }
                    LiteralKind::Real => {
                        let _ = literal::real(text, lit_span).ok()?;
                        Some(DynamicLitValue::Json(normalize_json_real(text)))
                    }
                    LiteralKind::Timespan | LiteralKind::Datetime => None,
                }
            }
            ast::DynamicValue::Neg(prefix) => {
                let operand = prefix.operand()?;
                let ast::Expr::Literal(lit) = operand else {
                    return None;
                };
                if self.broken.contains(lit.syntax()) {
                    return None;
                }
                let (kind, token) = (lit.kind()?, lit.token()?);
                let text = token.text();
                let prefix_span = self.span(prefix);
                match kind {
                    LiteralKind::Long => {
                        let n = literal::long(text, prefix_span).ok()?;
                        let v = 0i64.wrapping_sub_unsigned(n);
                        Some(DynamicLitValue::Json(v.to_string()))
                    }
                    LiteralKind::Real => {
                        let _ = literal::real(text, self.span(&lit)).ok()?;
                        Some(DynamicLitValue::Json(format!(
                            "-{}",
                            normalize_json_real(text)
                        )))
                    }
                    _ => None,
                }
            }
            ast::DynamicValue::Array(arr) => {
                if let Some(tok) = arr.quoted_element_token() {
                    let range = tok.text_range();
                    let tok_span = Span::new(self.file, range.start().into(), range.end().into());
                    let s = literal::quoted_ident_string(tok.text(), tok_span).ok()?;
                    let mut out = String::from("[");
                    write_json_string(&mut out, &s);
                    out.push(']');
                    return Some(DynamicLitValue::Json(out));
                }
                let mut out = String::from("[");
                let mut ok = true;
                for (i, elem) in arr.elements().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    match self.bind_dynamic_value(&elem) {
                        Some(v) => out.push_str(v.as_json()),
                        None => ok = false,
                    }
                }
                out.push(']');
                ok.then_some(DynamicLitValue::Json(out))
            }
            ast::DynamicValue::Object(obj) => {
                // Duplicate keys: last-wins with no diagnostic, keeping written key order (D-075).
                let mut entries: Vec<(String, String)> = Vec::new();
                let mut index_by_key: HashMap<String, usize> = HashMap::new();
                let mut ok = true;
                for entry in obj.entries() {
                    if self.broken.contains(entry.syntax()) {
                        ok = false;
                        continue;
                    }
                    let (Some(key_tok), Some(val_ast)) = (entry.key_token(), entry.value()) else {
                        ok = false;
                        continue;
                    };
                    let range = key_tok.text_range();
                    let key_span = Span::new(self.file, range.start().into(), range.end().into());
                    let Ok(key) = literal::string(key_tok.text(), key_span) else {
                        ok = false;
                        continue;
                    };
                    let Some(val) = self.bind_dynamic_value(&val_ast) else {
                        ok = false;
                        continue;
                    };
                    let json_val = val.as_json().to_string();
                    if let Some(&slot) = index_by_key.get(&key) {
                        entries[slot].1 = json_val;
                    } else {
                        index_by_key.insert(key.clone(), entries.len());
                        entries.push((key, json_val));
                    }
                }
                if !ok {
                    return None;
                }
                let mut out = String::from("{");
                for (i, (k, v)) in entries.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_json_string(&mut out, k);
                    out.push(':');
                    out.push_str(v);
                }
                out.push('}');
                Some(DynamicLitValue::Json(out))
            }
        }
    }

    fn literal(&mut self, lit: &ast::Literal, span: Span) -> Expr {
        let (Some(kind), Some(token)) = (lit.kind(), lit.token()) else {
            return Expr::error(span);
        };
        let text = token.text();
        // Literal errors were reported by the lexer, so they give the error type silently.
        let (value, ty) = match kind {
            LiteralKind::Long => match literal::long(text, span) {
                Ok(n) => match i64::try_from(n) {
                    Ok(n) => (Value::Long(n), Type::Long),
                    Err(_) => {
                        // 2^63 is only valid after a unary minus, which folds it.
                        self.long_too_large(span, text);
                        return Expr::error(span);
                    }
                },
                Err(_) => return Expr::error(span),
            },
            LiteralKind::Real => match literal::real(text, span) {
                Ok(x) => (Value::Real(x), Type::Real),
                Err(_) => return Expr::error(span),
            },
            LiteralKind::String => match literal::string(text, span) {
                Ok(s) => (Value::String(s), Type::String),
                Err(_) => return Expr::error(span),
            },
            LiteralKind::Bool => (Value::Bool(token.kind() == SyntaxKind::TRUE_KW), Type::Bool),
            LiteralKind::Timespan => match literal::timespan(text, span) {
                Ok(Some(us)) => (Value::TimeSpan(us), Type::TimeSpan),
                Ok(None) => (Value::Null, Type::TimeSpan),
                Err(_) => return Expr::error(span),
            },
            LiteralKind::Datetime => match literal::datetime(text, span) {
                Ok(Some(us)) => (Value::DateTime(us), Type::DateTime),
                Ok(None) => (Value::Null, Type::DateTime),
                Err(_) => return Expr::error(span),
            },
            LiteralKind::Null => (Value::Null, Type::Null),
        };
        Expr {
            kind: ExprKind::Literal(value),
            ty,
            span,
        }
    }

    fn long_too_large(&mut self, span: Span, text: &str) {
        let digits: String = text.chars().filter(|c| *c != '_').collect();
        self.diagnostics.push(
            Diagnostic::error(DS0003, "number is too large for a `long`")
                .primary(span, "the largest `long` is 9223372036854775807")
                .help(format!(
                    "for numbers this large, use a `real` by adding a fraction: `{digits}.0`"
                )),
        );
    }

    fn prefix(&mut self, prefix: &ast::PrefixExpr, span: Span, cx: &Cx<'_>) -> Expr {
        let (Some(op), Some(operand)) = (prefix.op(), prefix.operand()) else {
            return Expr::error(span);
        };
        // `-9223372036854775808`: fold the minus into the literal (LANGUAGE.md §1).
        if op == PrefixOp::Neg
            && let ast::Expr::Literal(lit) = &operand
            && lit.kind() == Some(LiteralKind::Long)
            && !self.broken.contains(operand.syntax())
            && let Some(token) = lit.token()
        {
            return match literal::long(token.text(), span) {
                Ok(n) => Expr {
                    kind: ExprKind::Literal(Value::Long(0i64.wrapping_sub_unsigned(n))),
                    ty: Type::Long,
                    span,
                },
                Err(_) => Expr::error(span),
            };
        }
        let operand_expr = self.expr(&operand, cx);
        match operators::unary(op, operand_expr.ty) {
            Ok(typing) => Expr {
                kind: ExprKind::Unary {
                    op,
                    operand: Box::new(convert(operand_expr, typing.operand)),
                },
                ty: typing.result,
                span,
            },
            Err(error) => {
                let mut d = error.diagnostic(self.operand(operand_expr.span));
                self.annotate(&mut d, &operand_expr, cx);
                self.diagnostics.push(d);
                Expr::error(span)
            }
        }
    }

    fn binary(&mut self, bin: &ast::BinExpr, span: Span, cx: &Cx<'_>) -> Expr {
        let (Some(op), Some(lhs), Some(rhs)) = (bin.op(), bin.lhs(), bin.rhs()) else {
            return Expr::error(span);
        };
        let left = self.expr(&lhs, cx);
        let right = self.expr(&rhs, cx);
        self.typed_binary(op, left, right, span, cx)
    }

    fn typed_binary(
        &mut self,
        op: BinaryOp,
        left: Expr,
        right: Expr,
        span: Span,
        cx: &Cx<'_>,
    ) -> Expr {
        match operators::binary(op, left.ty, right.ty) {
            Ok(typing) if typing.result.is_error() => Expr::error(span),
            Ok(typing) => {
                if op == BinaryOp::MatchesRegex {
                    self.check_constant_arg(&right, ConstArg::Regex);
                }
                Expr {
                    kind: ExprKind::Binary {
                        op,
                        left: Box::new(convert(left, typing.left)),
                        right: Box::new(convert(right, typing.right)),
                    },
                    ty: typing.result,
                    span,
                }
            }
            Err(error) => {
                let mut d = error.diagnostic(self.operand(left.span), self.operand(right.span));
                self.annotate(&mut d, &left, cx);
                self.annotate(&mut d, &right, cx);
                self.diagnostics.push(d);
                Expr::error(span)
            }
        }
    }

    fn call(&mut self, call: &ast::CallExpr, span: Span, cx: &Cx<'_>) -> Expr {
        let Some(callee) = call.callee() else {
            return Expr::error(span);
        };
        let Some(name) = callee.text() else {
            return Expr::error(span);
        };
        let callee_span = self.span(&callee);
        let function = match self.catalog.lookup(&name) {
            Ok(function) => function,
            Err(unknown) => {
                let arg_cx = match (cx.agg, unknown.equivalent) {
                    (Agg::Aggregates, Some(ours))
                        if self
                            .catalog
                            .lookup(ours)
                            .is_ok_and(|f| f.kind == FunctionKind::Aggregate) =>
                    {
                        Cx {
                            cols: cx.cols,
                            agg: Agg::Inside(ours),
                        }
                    }
                    _ => *cx,
                };
                // Check the arguments anyway: their mistakes are independent.
                for arg in call.args() {
                    let expr = match arg {
                        ast::Arg::Positional(expr) => Some(expr),
                        ast::Arg::Named(named) => named.expr(),
                    };
                    if let Some(expr) = expr {
                        self.expr(&expr, &arg_cx);
                    }
                }
                self.unknown_function(callee_span, &name, &unknown);
                return Expr::error(span);
            }
        };

        let aggregate = function.kind == FunctionKind::Aggregate;
        let arg_cx = if aggregate {
            match cx.agg {
                Agg::Aggregates => Cx {
                    cols: cx.cols,
                    agg: Agg::Inside(function.name),
                },
                Agg::Row(place) => {
                    let call_text = self.text[span.range()].to_string();
                    self.aggregate_misplaced(callee_span, &call_text, function.name, place);
                    // Check the arguments as if the aggregate were allowed.
                    Cx {
                        cols: cx.cols,
                        agg: Agg::Inside(function.name),
                    }
                }
                Agg::Inside(outer) => {
                    self.diagnostics.push(
                        Diagnostic::error(
                            DS2004,
                            format!(
                                "aggregate function `{}` cannot be used inside another \
                                 aggregate",
                                function.name
                            ),
                        )
                        .primary(callee_span, format!("inside `{outer}`"))
                        .help("aggregate once, or compute the inner value in another `summarize`"),
                    );
                    *cx
                }
            }
        } else {
            *cx
        };

        let mut args = Vec::new();
        let mut named_reported = false;
        for arg in call.args() {
            let expr = match arg {
                ast::Arg::Positional(expr) => Some(expr),
                ast::Arg::Named(named) => {
                    if !named_reported {
                        named_reported = true;
                        let named_span = self.span(&named);
                        let mut d = Diagnostic::error(
                            DS2011,
                            format!("`{}` takes no named arguments", function.name),
                        )
                        .primary(named_span, "named argument");
                        if let Some(value) = named.expr() {
                            let value = &self.text[self.span(&value).range()];
                            let call_text = &self.text[span.range()];
                            let (start, end) = (
                                (named_span.start - span.start) as usize,
                                (named_span.end - span.start) as usize,
                            );
                            let rewrite =
                                format!("{}{value}{}", &call_text[..start], &call_text[end..]);
                            d = d.help(format!("pass the value by position: `{rewrite}`"));
                        }
                        self.diagnostics.push(d.note(signatures_note(function)));
                    }
                    named.expr()
                }
            };
            match expr {
                Some(expr) => args.push(self.expr(&expr, &arg_cx)),
                None => args.push(Expr::error(span)),
            }
        }
        if named_reported {
            return Expr::error(span);
        }

        let types: Vec<Type> = args.iter().map(|a| a.ty).collect();
        if !self.caps.supports_function(self.catalog, function.name) {
            self.diagnostics.push(
                Diagnostic::error(
                    DS4001,
                    format!(
                        "function `{}` is not supported by this engine",
                        function.name
                    ),
                )
                .primary(callee_span, "this engine does not implement it")
                .note(
                    "the function is part of DataScript, but the engine that runs this program \
                     cannot run it",
                ),
            );
        }
        match function.resolve(&types) {
            Ok(resolved) => {
                if resolved.return_type.is_error() {
                    return Expr::error(span);
                }
                self.check_constant_args(function.name, &args);
                if resolved.return_type.is_null() {
                    // Nothing gives the result a type: `abs(null)`, `iff(p, null, null)`.
                    let at = args
                        .iter()
                        .find(|a| a.ty.is_null())
                        .map_or(span, |a| a.span);
                    self.diagnostics.push(operators::untyped_null(at));
                    return Expr::error(span);
                }
                let args = args
                    .into_iter()
                    .zip(&resolved.arg_types)
                    .map(|(arg, ty)| convert(arg, *ty))
                    .collect();
                Expr {
                    kind: ExprKind::Call {
                        function: function.name,
                        args,
                    },
                    ty: resolved.return_type,
                    span,
                }
            }
            Err(error) => {
                let operands: Vec<Operand<'_>> = args
                    .iter()
                    .map(|a| Operand {
                        span: a.span,
                        text: &self.text[a.span.range()],
                    })
                    .collect();
                let site = CallSite {
                    span,
                    args: &operands,
                };
                let mut d = match &error {
                    ResolveError::Arity(e) => e.diagnostic(function, site),
                    ResolveError::ArgType(e) => e.diagnostic(function, site),
                };
                for arg in &args {
                    self.annotate(&mut d, arg, cx);
                }
                self.diagnostics.push(d);
                Expr::error(span)
            }
        }
    }

    fn in_list(&mut self, in_expr: &ast::InExpr, span: Span, cx: &Cx<'_>) -> Expr {
        let (Some(lhs), Some(list)) = (in_expr.lhs(), in_expr.list()) else {
            return Expr::error(span);
        };
        let negated = in_expr.negated();
        let case_insensitive = in_expr.case_insensitive();
        let expr = self.expr(&lhs, cx);
        let mut items = Vec::new();
        for arg in list.args() {
            match arg {
                ast::Arg::Positional(item) => {
                    let item_span = self.span(&item);
                    if self.is_pipeline(&item) {
                        self.diagnostics.push(
                            Diagnostic::error(DS2010, "a table cannot be used as a value")
                                .primary(item_span, "this is a table")
                                .note(
                                    "`in` with a table is not available yet; it is planned for M2",
                                ),
                        );
                        items.push(Expr::error(item_span));
                    } else {
                        items.push(self.expr(&item, cx));
                    }
                }
                // The parser reports `=` in a list; the value still counts.
                ast::Arg::Named(named) => match named.expr() {
                    Some(item) => items.push(self.expr(&item, cx)),
                    None => items.push(Expr::error(span)),
                },
            }
        }
        // Every item is compared with the left side. When either side is `dynamic` (and not
        // case-insensitive), list items widen together to one type without mixing `dynamic` and
        // scalars, then `expr == list_ty` is checked (D-075).
        let has_dynamic = expr.ty == Type::Dynamic || items.iter().any(|i| i.ty == Type::Dynamic);
        if !case_insensitive && has_dynamic {
            let mut list_ty = Type::Null;
            let mut first_typed: Option<&Expr> = None;
            for item in &items {
                if item.ty.is_error() {
                    list_ty = Type::Error;
                    continue;
                }
                match list_ty.common(item.ty) {
                    Some(common) => {
                        if first_typed.is_none() && !item.ty.is_null() {
                            first_typed = Some(item);
                        }
                        list_ty = common;
                    }
                    None => {
                        let prev = first_typed.unwrap_or(item);
                        let mut d = Diagnostic::error(
                            datascript_diagnostics::codes::DS2003,
                            format!("cannot mix `{list_ty}` and `{}` in an `in` list", item.ty),
                        )
                        .primary(item.span, format!("this is `{}`", item.ty))
                        .secondary(prev.span, format!("earlier item is `{list_ty}`"));
                        if list_ty == Type::Dynamic || item.ty == Type::Dynamic {
                            d = d.help(
                                "keep all items in the `in` list as `dynamic`, or convert every \
                                 `dynamic` item to a scalar first",
                            );
                        } else if expr.ty == Type::Dynamic {
                            let lhs = &self.text[expr.span.range()];
                            let a = &self.text[prev.span.range()];
                            let b = &self.text[item.span.range()];
                            let suggestion = if negated {
                                format!("{lhs} != {a} and {lhs} != {b}")
                            } else {
                                format!("{lhs} == {a} or {lhs} == {b}")
                            };
                            d = d.help(format!("compare each value separately: `{suggestion}`"));
                        }
                        self.annotate(&mut d, prev, cx);
                        self.annotate(&mut d, item, cx);
                        self.diagnostics.push(d);
                        return Expr::error(span);
                    }
                }
            }
            if expr.ty.is_error() || list_ty.is_error() {
                return Expr {
                    kind: ExprKind::Error,
                    ty: Type::Bool,
                    span,
                };
            }
            match operators::binary(BinaryOp::Eq, expr.ty, list_ty) {
                Ok(typing) => {
                    return Expr {
                        kind: ExprKind::In {
                            expr: Box::new(convert(expr, typing.left)),
                            list: items
                                .into_iter()
                                .map(|i| convert(i, typing.right))
                                .collect(),
                            negated,
                            case_insensitive: false,
                        },
                        ty: Type::Bool,
                        span,
                    };
                }
                Err(error) => {
                    let bad_item = first_typed.or_else(|| items.first()).unwrap_or(&expr);
                    let mut d =
                        error.diagnostic(self.operand(expr.span), self.operand(bad_item.span));
                    self.annotate(&mut d, &expr, cx);
                    self.annotate(&mut d, bad_item, cx);
                    self.diagnostics.push(d);
                    return Expr::error(span);
                }
            }
        }

        let op = if case_insensitive {
            BinaryOp::EqCi
        } else {
            BinaryOp::Eq
        };
        let mut ty = expr.ty;
        let mut first_typed: Option<&Expr> = (!expr.ty.is_null()).then_some(&expr);
        for item in &items {
            if let Err(error) = operators::binary(op, expr.ty, item.ty) {
                let mut d = error.diagnostic(self.operand(expr.span), self.operand(item.span));
                self.annotate(&mut d, &expr, cx);
                self.diagnostics.push(d);
                return Expr::error(span);
            }
            match ty.common(item.ty) {
                Some(common) => {
                    if !item.ty.is_null()
                        && !item.ty.is_error()
                        && (first_typed.is_none() || common != ty)
                    {
                        first_typed = Some(item);
                    }
                    ty = common;
                }
                None => {
                    let prev = first_typed.unwrap_or(item);
                    let mut d = Diagnostic::error(
                        datascript_diagnostics::codes::DS2003,
                        format!("cannot mix `{ty}` and `{}` in an `in` list", item.ty),
                    )
                    .primary(item.span, format!("this is `{}`", item.ty))
                    .secondary(prev.span, format!("earlier item is `{ty}`"));
                    self.annotate(&mut d, prev, cx);
                    self.annotate(&mut d, item, cx);
                    self.diagnostics.push(d);
                    return Expr::error(span);
                }
            }
        }
        if ty.is_error() || expr.ty.is_error() || items.iter().any(|i| i.ty.is_error()) {
            return Expr {
                kind: ExprKind::Error,
                ty: Type::Bool,
                span,
            };
        }
        if ty.is_null() {
            // `null in (null)`: compare as nothing in particular; the result is null.
            ty = Type::Bool;
        }
        Expr {
            kind: ExprKind::In {
                expr: Box::new(convert(expr, ty)),
                list: items.into_iter().map(|i| convert(i, ty)).collect(),
                negated,
                case_insensitive,
            },
            ty: Type::Bool,
            span,
        }
    }

    fn between(&mut self, between: &ast::BetweenExpr, span: Span, cx: &Cx<'_>) -> Expr {
        let (Some(lhs), Some(low), Some(high)) = (between.lhs(), between.low(), between.high())
        else {
            return Expr::error(span);
        };
        let expr = self.expr(&lhs, cx);
        let low = self.expr(&low, cx);
        let high = self.expr(&high, cx);
        for (op, bound) in [(BinaryOp::GtEq, &low), (BinaryOp::LtEq, &high)] {
            if let Err(error) = operators::binary(op, expr.ty, bound.ty) {
                let mut d = error.diagnostic(self.operand(expr.span), self.operand(bound.span));
                self.annotate(&mut d, &expr, cx);
                self.diagnostics.push(d);
                return Expr::error(span);
            }
        }
        let Some(ty) = expr.ty.common(low.ty).and_then(|t| t.common(high.ty)) else {
            let mut d = Diagnostic::error(
                datascript_diagnostics::codes::DS2003,
                format!(
                    "`between` bounds must have compatible types, found `{}` and `{}`",
                    low.ty, high.ty
                ),
            )
            .primary(high.span, format!("this is `{}`", high.ty))
            .secondary(low.span, format!("lower bound is `{}`", low.ty));
            self.annotate(&mut d, &low, cx);
            self.annotate(&mut d, &high, cx);
            self.diagnostics.push(d);
            return Expr::error(span);
        };
        if ty.is_error() {
            return Expr {
                kind: ExprKind::Error,
                ty: Type::Bool,
                span,
            };
        }
        let ty = if ty.is_null() { Type::Bool } else { ty };
        Expr {
            kind: ExprKind::Between {
                expr: Box::new(convert(expr, ty)),
                low: Box::new(convert(low, ty)),
                high: Box::new(convert(high, ty)),
                negated: between.negated(),
            },
            ty: Type::Bool,
            span,
        }
    }

    // --- Diagnostics ---

    fn aggregate_misplaced(&mut self, span: Span, call: &str, name: &str, place: &str) {
        let mut d = Diagnostic::error(
            DS2004,
            format!("aggregate function `{name}` cannot be used in {place}"),
        )
        .primary(span, "this combines many rows into one value");
        d = match place {
            "`by`" => d.help(
                "`by` lists the grouping keys; put the aggregate before `by`: \
                 `summarize total = sum(amount) by key`",
            ),
            _ => d.help(format!(
                "aggregate in `summarize` first, then use the result: \
                 `| summarize result = {call} by ...`"
            )),
        };
        self.diagnostics.push(d);
    }

    fn unknown_column(&mut self, span: Span, name: &str, columns: &[Column]) {
        let d =
            Self::unknown_column_diagnostic(&self.scalar_let_names(), span, name, columns, true);
        self.diagnostics.push(d);
    }

    /// The help on a bare `count` in `summarize`'s aggregate list: `count()` counts rows.
    fn count_call_help(d: Diagnostic, span: Span, applicability: Applicability) -> Diagnostic {
        d.help_with(
            "to count rows, call `count()`",
            Suggestion::new(vec![TextEdit::new(span, "count()")], applicability),
        )
    }

    /// `DS1001`, with did-you-mean help (when `suggest`) and the columns available at `span`.
    fn unknown_column_diagnostic(
        lets: &[String],
        span: Span,
        name: &str,
        columns: &[Column],
        suggest: bool,
    ) -> Diagnostic {
        let column_names: Vec<&str> = columns.iter().map(|c| c.name.as_str()).collect();
        let candidates = column_names
            .iter()
            .copied()
            .chain(lets.iter().map(String::as_str));
        let suggestions = did_you_mean(name, candidates.filter(|_| suggest));
        let mut d = Diagnostic::error(DS1001, format!("unknown column `{name}`"))
            .primary(span, format!("no column named `{name}` here"));
        if let Some(best) = suggestions.single() {
            let what = if column_names.contains(&best) {
                "a column"
            } else {
                "a `let`"
            };
            d = d.help_with(
                format!("{what} with a similar name exists: `{best}`"),
                Suggestion::replace(span, display_name(best)),
            );
        } else if !suggestions.is_empty() {
            let list: Vec<String> = suggestions
                .names()
                .iter()
                .map(|n| format!("`{n}`"))
                .collect();
            d = d.help(format!("similar names exist: {}", list.join(", ")));
        }
        let available = if column_names.is_empty() {
            "there are no columns at this point".to_string()
        } else {
            format!(
                "columns available at this point: {}",
                column_names.join(", ")
            )
        };
        d.note(available)
    }

    fn unknown_name(&mut self, span: Span, name: &str) {
        let lets = self.scalar_let_names();
        let suggestions = did_you_mean(name, lets.iter().map(String::as_str));
        let mut d = Diagnostic::error(DS1002, format!("unknown name `{name}`"))
            .primary(span, "no `let` with this name is defined before here");
        if let Some(best) = suggestions.single() {
            d = d.help_with(
                format!("a `let` with a similar name exists: `{best}`"),
                Suggestion::replace(span, display_name(best)),
            );
        } else if !suggestions.is_empty() {
            let list: Vec<String> = suggestions
                .names()
                .iter()
                .map(|n| format!("`{n}`"))
                .collect();
            d = d.help(format!("similar names exist: {}", list.join(", ")));
        }
        self.diagnostics
            .push(d.note("a `let` value is computed once, not per row, so it cannot use columns"));
    }

    fn unknown_function(
        &mut self,
        span: Span,
        name: &str,
        unknown: &crate::catalog::UnknownFunction,
    ) {
        if let Some(milestone) = unknown.planned {
            self.diagnostics.push(
                Diagnostic::error(DS1004, format!("function `{name}` is not available yet"))
                    .primary(span, format!("planned for {milestone}"))
                    .note("it is part of the language, but this version does not have it"),
            );
            return;
        }
        let mut d = Diagnostic::error(DS1004, format!("unknown function `{name}`"))
            .primary(span, format!("no function named `{name}`"));
        if let Some(ours) = unknown.equivalent {
            let help = if unknown.is_kql_name && ours == "day_of_week" {
                format!(
                    "`{name}` is KQL's name; DataScript calls it `{ours}`, which returns a number \
                     from 1 (Monday) to 7 (Sunday)"
                )
            } else if unknown.is_kql_name {
                format!("`{name}` is KQL's name; DataScript calls it `{ours}`")
            } else {
                format!("DataScript calls this function `{ours}`")
            };
            d = d.help_with(help, Suggestion::replace(span, ours));
        } else if let Some(best) = unknown.suggestions.single() {
            d = d.help_with(
                format!("a function with a similar name exists: `{best}`"),
                Suggestion::replace(span, best),
            );
        } else if !unknown.suggestions.is_empty() {
            let list: Vec<String> = unknown
                .suggestions
                .names()
                .iter()
                .map(|n| format!("`{n}`"))
                .collect();
            d = d.help(format!(
                "functions with similar names exist: {}",
                list.join(", ")
            ));
        }
        self.diagnostics.push(d);
    }

    /// Adds where an operand's type came from to the label that says its type:
    /// "this is `string` (column `price` was read from products.csv)".
    fn annotate(&self, d: &mut Diagnostic, operand: &Expr, cx: &Cx<'_>) {
        let origin = match (&operand.kind, cx.cols) {
            (ExprKind::Column(name), Cols::Known(columns)) => columns
                .iter()
                .find(|c| &c.name == name)
                .and_then(|c| c.read_from.as_ref())
                .map(|source| format!("column `{name}` was read from {source}")),
            (ExprKind::Let { name, .. }, _) => Some(format!("`{name}` is defined by a `let`")),
            _ => None,
        };
        let Some(origin) = origin else {
            return;
        };
        for label in d.primary.iter_mut().chain(d.secondary.iter_mut()) {
            if label.span == operand.span && label.message.starts_with("this is `") {
                label.message = format!("{} ({origin})", label.message);
            }
        }
    }

    // --- Helpers ---

    fn scalar_let_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self
            .lets
            .iter()
            .filter(|(_, (_, entry))| matches!(entry, LetEntry::Scalar(_)))
            .map(|(name, _)| name.clone())
            .collect();
        names.sort();
        names
    }

    fn is_pipeline(&self, expr: &ast::Expr) -> bool {
        let mut expr = expr.clone();
        loop {
            match expr {
                ast::Expr::Pipeline(_) => return true,
                ast::Expr::Paren(paren) => match paren.inner() {
                    Some(inner) => expr = inner,
                    None => return false,
                },
                _ => return false,
            }
        }
    }

    fn operand(&self, span: Span) -> Operand<'a> {
        Operand {
            span,
            text: &self.text[span.range()],
        }
    }

    fn span(&self, node: &impl AstNode) -> Span {
        node.span(self.file)
    }

    fn first_token_span(&self, node: &SyntaxNode, fallback: Span) -> Span {
        node.first_token()
            .map(|t| {
                let r = t.text_range();
                Span::new(self.file, r.start().into(), r.end().into())
            })
            .unwrap_or(fallback)
    }
}

fn signatures_note(function: &crate::FunctionDef) -> String {
    match function.signature_lines().as_slice() {
        [one] => format!("signature: `{one}`"),
        many => {
            let list: Vec<String> = many.iter().map(|s| format!("`{s}`")).collect();
            format!("`{}` has these forms: {}", function.name, list.join("; "))
        }
    }
}

/// The nodes that directly contain a syntax error: for each error, the innermost expression,
/// operator or `let` around it. An error directly in a pipeline or the program (a missing `|`
/// or `;`, which the parser already repaired) marks nothing; neither does an empty span (an
/// insertion point).
fn broken_nodes(root: &SyntaxNode, file: FileId, errors: &[Diagnostic]) -> HashSet<SyntaxNode> {
    let mut broken = HashSet::new();
    for error in errors.iter().filter(|d| d.is_error()) {
        let Some(label) = &error.primary else {
            continue;
        };
        let span = label.span;
        if span.file != file || span.start == span.end {
            continue;
        }
        // The deepest node containing the span: the last one in preorder.
        let contains = |node: &SyntaxNode| {
            let r = node.text_range();
            u32::from(r.start()) <= span.start && span.end <= u32::from(r.end())
        };
        let Some(deepest) = root.descendants().filter(|n| contains(n)).last() else {
            continue;
        };
        for node in deepest.ancestors() {
            let kind = node.kind();
            if kind == SyntaxKind::PIPELINE || kind == SyntaxKind::PROGRAM {
                break;
            }
            if ast::Expr::can_cast(kind) || Operator::can_cast(kind) || ast::LetStmt::can_cast(kind)
            {
                broken.insert(node);
                break;
            }
        }
    }
    broken
}

/// Converts `expr` to `ty`. Number literals and `null`s are converted in place so plans stay
/// readable.
fn convert(expr: Expr, ty: Type) -> Expr {
    if expr.ty == ty || expr.ty.is_error() || ty.is_error() {
        return expr;
    }
    match expr.kind {
        ExprKind::Literal(Value::Long(n)) if ty == Type::Real => Expr {
            kind: ExprKind::Literal(Value::Real(n as f64)),
            ty,
            span: expr.span,
        },
        ExprKind::Literal(Value::Null) => Expr {
            kind: ExprKind::Literal(Value::Null),
            ty,
            span: expr.span,
        },
        _ => Expr {
            span: expr.span,
            kind: ExprKind::Cast(Box::new(expr)),
            ty,
        },
    }
}

/// The Arrow schema of `columns`; a column with no DataScript type keeps its Arrow type.
fn schema_of(columns: &[Column]) -> SchemaRef {
    Arc::new(Schema::new(
        columns
            .iter()
            .map(|c| match &c.arrow_only {
                Some(arrow) => arrow.to_field(&c.name),
                None => to_arrow(&c.name, c.ty),
            })
            .collect::<Vec<_>>(),
    ))
}

enum DynamicLitValue {
    Null,
    Json(String),
}

impl DynamicLitValue {
    fn as_json(&self) -> &str {
        match self {
            DynamicLitValue::Null => "null",
            DynamicLitValue::Json(s) => s.as_str(),
        }
    }
}

/// Appends `s` as an RFC 8259 JSON string literal to `out`.
fn write_json_string(out: &mut String, s: &str) {
    use std::fmt::Write as _;
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Normalizes a validated DataScript `REAL` token (which may have `_` separators, leading `.`,
/// or trailing `.`) into a valid RFC 8259 JSON number spelling.
fn normalize_json_real(raw: &str) -> String {
    let clean: String = raw.chars().filter(|&c| c != '_').collect();
    let (mantissa, exp) = match clean.find(['e', 'E']) {
        Some(idx) => (&clean[..idx], &clean[idx..]),
        None => (clean.as_str(), ""),
    };
    let (int_raw, frac_raw) = match mantissa.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (mantissa, None),
    };
    let int_trimmed = int_raw.trim_start_matches('0');
    let int_part = if int_trimmed.is_empty() {
        "0"
    } else {
        int_trimmed
    };
    let mut out = String::with_capacity(clean.len() + 2);
    out.push_str(int_part);
    if let Some(frac) = frac_raw {
        out.push('.');
        if frac.is_empty() {
            out.push('0');
        } else {
            out.push_str(frac);
        }
    }
    out.push_str(exp);
    out
}

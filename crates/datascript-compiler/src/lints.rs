//! Warning lints: programs that run, but probably not as intended (DIAGNOSTICS.md § Severity).
//!
//! Lints run on the bound [`Hir`] after the binder, so they see resolved names and types. Every
//! lint is a row of [`LINTS`], which holds its code and default severity; a new lint adds a row
//! and a stage or expression check function. The walk visits every pipeline and scalar `let` once:
//! queries, tabular and scalar `let`s where they are defined, subqueries, and the right side of
//! `join` and `union`. A node with an error is [`Op::Error`] or [`ExprKind::Error`], which no lint
//! matches, so a lint never adds to an error.

use datascript_diagnostics::codes::{DS2102, DS2103, DS2104};
use datascript_diagnostics::{
    Applicability, Code, Diagnostic, FileId, Severity, Span, Suggestion, TextEdit,
};

use crate::Type;
use crate::hir::{Expr, ExprKind, Hir, LetValue, Op, Pipeline, Source, Stage, Statement};
use crate::ir::{BinaryOp, PrefixOp, Value};

/// One lint.
#[derive(Debug, Clone, Copy)]
pub struct Lint {
    pub code: Code,
    /// The severity it is reported with unless configured otherwise.
    pub default_severity: Severity,
    check_stage: Option<fn(&LintCx<'_>, &Stage, &mut Vec<Diagnostic>)>,
    check_expr: Option<fn(&LintCx<'_>, &Expr, &mut Vec<Diagnostic>)>,
}

/// Every lint, in code order.
pub const LINTS: &[Lint] = &[
    Lint {
        code: DS2102,
        default_severity: Severity::Warning,
        check_stage: Some(constant_predicate),
        check_expr: None,
    },
    Lint {
        code: DS2103,
        default_severity: Severity::Warning,
        check_stage: Some(sort_without_direction),
        check_expr: None,
    },
    Lint {
        code: DS2104,
        default_severity: Severity::Warning,
        check_stage: None,
        check_expr: Some(trim_argument_order),
    },
];

/// What a lint's check function gets besides the stage or expression.
struct LintCx<'a> {
    lint: &'a Lint,
    file: FileId,
    text: &'a str,
}

impl LintCx<'_> {
    /// A diagnostic with the lint's code and severity.
    fn diagnostic(&self, message: impl Into<String>) -> Diagnostic {
        Diagnostic::new(self.lint.default_severity, self.lint.code, message).in_file(self.file)
    }

    fn text(&self, span: Span) -> &str {
        &self.text[span.range()]
    }
}

/// Runs every lint over `hir`, the program bound from `text` (file `file`).
pub(crate) fn run(hir: &Hir, file: FileId, text: &str) -> Vec<Diagnostic> {
    let mut out = Vec::new();
    for lint in LINTS {
        let cx = LintCx { lint, file, text };
        for statement in &hir.statements {
            match statement {
                Statement::Query(query) => visit_pipeline(&cx, &query.pipeline, &mut out),
                Statement::Let(binding) => match &binding.value {
                    LetValue::Table(pipeline) => visit_pipeline(&cx, pipeline, &mut out),
                    LetValue::Scalar(expr) => {
                        if cx.lint.check_expr.is_some() {
                            visit_expr(&cx, expr, &mut out);
                        }
                    }
                    LetValue::Error => {}
                },
            }
        }
    }
    out
}

fn visit_pipeline(cx: &LintCx<'_>, pipeline: &Pipeline, out: &mut Vec<Diagnostic>) {
    visit_source(cx, &pipeline.source, out);
    for stage in &pipeline.stages {
        if let Some(check) = cx.lint.check_stage {
            check(cx, stage, out);
        }
        if cx.lint.check_expr.is_some() {
            visit_stage_exprs(cx, stage, out);
        }
        match &stage.op {
            Op::Join(join) => visit_source(cx, &join.right, out),
            Op::Union(sources) => {
                for source in sources {
                    visit_source(cx, source, out);
                }
            }
            _ => {}
        }
    }
}

fn visit_stage_exprs(cx: &LintCx<'_>, stage: &Stage, out: &mut Vec<Diagnostic>) {
    match &stage.op {
        Op::Where(expr) => visit_expr(cx, expr, out),
        Op::Project(items) | Op::Extend(items) => {
            for item in items {
                visit_expr(cx, &item.expr, out);
            }
        }
        Op::Summarize { keys, aggregates } => {
            for item in keys.iter().chain(aggregates) {
                visit_expr(cx, &item.expr, out);
            }
        }
        Op::Sort(keys) => {
            for key in keys {
                visit_expr(cx, &key.expr, out);
            }
        }
        Op::Top { key, .. } => visit_expr(cx, &key.expr, out),
        Op::Take(_)
        | Op::Count
        | Op::Distinct(_)
        | Op::Join(_)
        | Op::Union(_)
        | Op::GetSchema
        | Op::Describe
        | Op::Render(_)
        | Op::Error => {}
    }
}

fn visit_expr(cx: &LintCx<'_>, expr: &Expr, out: &mut Vec<Diagnostic>) {
    if let Some(check) = cx.lint.check_expr {
        check(cx, expr, out);
    }
    // A scalar `let` is linted once, where it is defined.
    if !matches!(expr.kind, ExprKind::Let { .. }) {
        for child in expr.children() {
            visit_expr(cx, child, out);
        }
    }
}

fn visit_source(cx: &LintCx<'_>, source: &Source, out: &mut Vec<Diagnostic>) {
    match source {
        Source::Subquery { pipeline } => visit_pipeline(cx, pipeline, out),
        // A tabular `let` is linted once, where it is defined.
        Source::Let { .. } | Source::Scan { .. } | Source::Error { .. } => {}
    }
}

// --- DS2102: constant `where` condition ---

fn constant_predicate(cx: &LintCx<'_>, stage: &Stage, out: &mut Vec<Diagnostic>) {
    let Op::Where(predicate) = &stage.op else {
        return;
    };
    let diagnostic = match fold(predicate) {
        Some(Value::Bool(true)) => cx
            .diagnostic("`where` condition is always true")
            .primary(
                predicate.span,
                "true for every row, so `where` keeps them all",
            )
            .help("if this is on purpose, remove the `where`: it has no effect"),
        Some(Value::Bool(false)) => cx
            .diagnostic("`where` condition is always false")
            .primary(
                predicate.span,
                "false for every row, so the result is empty",
            )
            .help("to get the columns with no rows, use `take 0`"),
        _ => return,
    };
    out.push(diagnostic);
}

/// The value of `expr` if it is the same for every row, computed from literals with the rules of
/// LANGUAGE.md §4 (nulls included). Only what is certain folds: columns, function calls (which
/// may depend on the clock or on randomness) and scalar `let`s do not (D-051), except that `or`
/// with a `true` side and `and` with a `false` side are constant whatever the other side is.
fn fold(expr: &Expr) -> Option<Value> {
    match &expr.kind {
        ExprKind::Literal(value) => Some(value.clone()),
        ExprKind::Cast(inner) => match (fold(inner)?, expr.ty) {
            (Value::Null, _) => Some(Value::Null),
            (Value::Long(n), Type::Real) => Some(Value::Real(n as f64)),
            (value, ty) if same_type(&value, ty) => Some(value),
            _ => None,
        },
        ExprKind::Unary { op, operand } => match (op, fold(operand)?) {
            (_, Value::Null) => Some(Value::Null),
            (PrefixOp::Not, Value::Bool(b)) => Some(Value::Bool(!b)),
            (PrefixOp::Neg, Value::Long(n)) => n.checked_neg().map(Value::Long),
            (PrefixOp::Neg, Value::Real(x)) => Some(Value::Real(-x)),
            _ => None,
        },
        ExprKind::Binary { op, left, right } => fold_binary(*op, left, right),
        _ => None,
    }
}

fn fold_binary(op: BinaryOp, left: &Expr, right: &Expr) -> Option<Value> {
    let (l, r) = (fold(left), fold(right));
    match op {
        // Three-valued logic: a `true` side decides `or`, a `false` side decides `and`.
        BinaryOp::Or | BinaryOp::And => {
            let decider = op == BinaryOp::Or;
            if [&l, &r].contains(&&Some(Value::Bool(decider))) {
                return Some(Value::Bool(decider));
            }
            match (l?, r?) {
                (Value::Bool(_), Value::Bool(_)) => Some(Value::Bool(!decider)),
                (Value::Null | Value::Bool(_), Value::Null | Value::Bool(_)) => Some(Value::Null),
                _ => None,
            }
        }
        BinaryOp::Eq
        | BinaryOp::NotEq
        | BinaryOp::Lt
        | BinaryOp::LtEq
        | BinaryOp::Gt
        | BinaryOp::GtEq => {
            let (l, r) = (l?, r?);
            if l == Value::Null || r == Value::Null {
                return Some(Value::Null);
            }
            let ordering = match (&l, &r) {
                (Value::Bool(a), Value::Bool(b)) => a.cmp(b),
                (Value::Long(a), Value::Long(b)) => a.cmp(b),
                (Value::Real(a), Value::Real(b)) => a.partial_cmp(b)?,
                (Value::String(a), Value::String(b)) => a.cmp(b),
                (Value::DateTime(a), Value::DateTime(b))
                | (Value::TimeSpan(a), Value::TimeSpan(b)) => a.cmp(b),
                _ => return None,
            };
            Some(Value::Bool(match op {
                BinaryOp::Eq => ordering.is_eq(),
                BinaryOp::NotEq => ordering.is_ne(),
                BinaryOp::Lt => ordering.is_lt(),
                BinaryOp::LtEq => ordering.is_le(),
                BinaryOp::Gt => ordering.is_gt(),
                _ => ordering.is_ge(),
            }))
        }
        BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul => {
            let (l, r) = (l?, r?);
            match (l, r) {
                (Value::Null, _) | (_, Value::Null) => Some(Value::Null),
                (Value::Long(a), Value::Long(b)) => match op {
                    BinaryOp::Add => a.checked_add(b),
                    BinaryOp::Sub => a.checked_sub(b),
                    _ => a.checked_mul(b),
                }
                .map(Value::Long),
                (Value::Real(a), Value::Real(b)) => Some(Value::Real(match op {
                    BinaryOp::Add => a + b,
                    BinaryOp::Sub => a - b,
                    _ => a * b,
                })),
                _ => None,
            }
        }
        _ => None,
    }
}

fn same_type(value: &Value, ty: Type) -> bool {
    matches!(
        (value, ty),
        (Value::Bool(_), Type::Bool)
            | (Value::Long(_), Type::Long)
            | (Value::Real(_), Type::Real)
            | (Value::String(_), Type::String)
            | (Value::DateTime(_), Type::DateTime)
            | (Value::TimeSpan(_), Type::TimeSpan)
            | (Value::Dynamic(_), Type::Dynamic)
    )
}

// --- DS2103: `sort` key without a direction ---

fn sort_without_direction(cx: &LintCx<'_>, stage: &Stage, out: &mut Vec<Diagnostic>) {
    let Op::Sort(keys) = &stage.op else {
        return;
    };
    let mut missing = keys
        .iter()
        .filter(|k| !k.explicit_direction && !matches!(k.expr.kind, ExprKind::Error))
        .map(|k| k.expr.span);
    let Some(first) = missing.next() else {
        return;
    };
    let others: Vec<Span> = missing.collect();
    let edits = std::iter::once(first)
        .chain(others.iter().copied())
        .map(|span| TextEdit::new(Span::empty(cx.file, span.end), " asc"))
        .collect();
    let example = cx.text(first);
    let help = if example.contains('\n') || example.len() > 40 {
        "write the direction: add `asc` after the key, or `desc` for largest first".to_string()
    } else {
        format!("write the direction: `{example} asc`, or `{example} desc` for largest first")
    };
    let mut diagnostic = cx.diagnostic("`sort` key without `asc` or `desc`").primary(
        first,
        "sorted ascending, while KQL sorts descending by default",
    );
    for span in others {
        diagnostic = diagnostic.secondary(span, "this key has no direction either");
    }
    out.push(diagnostic.help_with(
        help,
        Suggestion::new(edits, Applicability::MachineApplicable),
    ));
}

// --- DS2104: `trim(regex, source)` in KQL order ---

fn is_const_string(expr: &Expr) -> bool {
    match &expr.kind {
        ExprKind::Literal(Value::String(_)) => true,
        ExprKind::Let { value, .. } => is_const_string(value),
        _ => false,
    }
}

fn is_constant(expr: &Expr) -> bool {
    match &expr.kind {
        ExprKind::Literal(_) => true,
        ExprKind::Cast(inner) => is_constant(inner),
        ExprKind::Let { value, .. } => is_constant(value),
        _ => false,
    }
}

fn trim_argument_order(cx: &LintCx<'_>, expr: &Expr, out: &mut Vec<Diagnostic>) {
    let ExprKind::Call {
        function: "trim",
        args,
    } = &expr.kind
    else {
        return;
    };
    let [first, second] = args.as_slice() else {
        return;
    };
    if matches!(first.kind, ExprKind::Error)
        || matches!(second.kind, ExprKind::Error)
        || !is_const_string(first)
        || is_constant(second)
    {
        return;
    }
    let first_text = cx.text(first.span);
    let second_text = cx.text(second.span);
    let help = if first_text.contains('\n')
        || second_text.contains('\n')
        || first_text.len() + second_text.len() > 60
    {
        "`trim` takes the text first; swap the arguments if the second one is the text to trim"
            .to_string()
    } else {
        format!("`trim` takes the text first: swap them to `trim({second_text}, {first_text})`")
    };
    out.push(
        cx.diagnostic("`trim` takes the text first")
            .primary(
                first.span,
                "this is a constant; in DataScript, `trim` takes `trim(source, regex)`, unlike KQL",
            )
            .secondary(second.span, "this is not a constant")
            .help_with(
                help,
                Suggestion::new(
                    vec![
                        TextEdit::new(first.span, second_text),
                        TextEdit::new(second.span, first_text),
                    ],
                    Applicability::MaybeIncorrect,
                ),
            ),
    );
}

#[cfg(test)]
mod tests {
    use datascript_diagnostics::codes::{CodeStatus, lookup};

    use super::*;

    #[test]
    fn lints_match_the_registry() {
        assert!(LINTS.windows(2).all(|w| w[0].code < w[1].code));
        for lint in LINTS {
            let info = lookup(lint.code).expect("registered code");
            assert_eq!(info.severity, Some(lint.default_severity), "{}", lint.code);
            assert_eq!(info.status, CodeStatus::Active, "{}", lint.code);
            assert!((2100..2150).contains(&lint.code.number()), "{}", lint.code);
        }
    }

    #[test]
    fn ds2102_overflow_does_not_fold_and_ds2103_long_and_multiline_key_help() {
        use std::sync::Arc;

        use arrow_schema::{DataType, Field, Schema};
        use datascript_diagnostics::SourceFile;

        use crate::{Capabilities, SchemaLookup, SchemaProvider, SourceRef, check};

        struct T;
        impl SchemaProvider for T {
            fn schema_of(&self, _: &SourceRef) -> SchemaLookup {
                SchemaLookup::Ready(Arc::new(Schema::new(vec![
                    Field::new("x", DataType::Int64, true),
                    Field::new(
                        "a_very_long_column_name_exceeding_forty_chars",
                        DataType::Int64,
                        true,
                    ),
                ])))
            }
        }

        // Integer overflow in constant folding returns `None` instead of panicking or warning DS2102.
        for q in [
            "from t | where 9223372036854775807 + 1 == 0",
            "from t | where -(-9223372036854775808) == 0",
            "from t | where 9223372036854775807 * 2 == 0",
            "from t | where -9223372036854775808 - 1 == 0",
        ] {
            let analysis = check(
                &SourceFile::new("q", q),
                FileId(0),
                &T,
                &Capabilities::full(),
            );
            assert!(
                !analysis.diagnostics.iter().any(|d| d.code == DS2102),
                "unexpected DS2102 for `{q}`: {:?}",
                analysis.diagnostics
            );
        }

        // DS2103 with a >40-char first key uses generic help without quoting the key.
        let long_q = "from t | sort by a_very_long_column_name_exceeding_forty_chars";
        let analysis = check(
            &SourceFile::new("q", long_q),
            FileId(0),
            &T,
            &Capabilities::full(),
        );
        let d = analysis
            .diagnostics
            .iter()
            .find(|d| d.code == DS2103)
            .expect("DS2103");
        assert_eq!(
            d.help[0].message,
            "write the direction: add `asc` after the key, or `desc` for largest first"
        );

        // DS2103 with a multiline first key uses the same generic help.
        let multi_q = "from t | sort by x\n+ 1";
        let analysis = check(
            &SourceFile::new("q", multi_q),
            FileId(0),
            &T,
            &Capabilities::full(),
        );
        let d = analysis
            .diagnostics
            .iter()
            .find(|d| d.code == DS2103)
            .expect("DS2103");
        assert_eq!(
            d.help[0].message,
            "write the direction: add `asc` after the key, or `desc` for largest first"
        );
    }

    #[test]
    fn ds2104_scalar_let_once_and_edge_cases() {
        use std::sync::Arc;

        use arrow_schema::{DataType, Field, Schema};
        use datascript_diagnostics::SourceFile;

        use crate::{Capabilities, SchemaLookup, SchemaProvider, SourceRef, check};

        struct T;
        impl SchemaProvider for T {
            fn schema_of(&self, _: &SourceRef) -> SchemaLookup {
                SchemaLookup::Ready(Arc::new(Schema::new(vec![Field::new(
                    "name",
                    DataType::Utf8,
                    true,
                )])))
            }
        }

        let count_ds2104 = |q: &str| {
            check(
                &SourceFile::new("q", q),
                FileId(0),
                &T,
                &Capabilities::full(),
            )
            .diagnostics
            .into_iter()
            .filter(|d| d.code == DS2104)
            .collect::<Vec<_>>()
        };

        // Scalar `let` referenced twice only warns once (where it is defined), with MaybeIncorrect.
        let ds = count_ds2104(
            "let t = trim(@\"\\s+\", to_string(now())); from t | project a = t, b = t",
        );
        assert_eq!(ds.len(), 1);
        assert_eq!(
            ds[0].help[0]
                .suggestion
                .as_ref()
                .expect("swap suggestion")
                .applicability,
            Applicability::MaybeIncorrect
        );

        // A `let` bound to a constant pattern used as arg 0 still warns.
        let ds = count_ds2104("let pat = @\"\\s+\"; from t | extend x = trim(pat, name)");
        assert_eq!(ds.len(), 1);

        // Non-warning cases: 1-arg trim, source first, both constant, null args.
        for ok in [
            "from t | extend x = trim(name)",
            "from t | extend x = trim(name, @\"\\s+\")",
            "from t | extend x = trim(\"  x  \", @\"\\s+\")",
            "from t | extend x = trim(null, name)",
            "from t | extend x = trim(@\"\\s+\", null)",
            "from t | extend x = trim(string(null), name)",
            "from t | extend x = trim(@\"\\s+\", string(null))",
        ] {
            let ds = count_ds2104(ok);
            assert!(ds.is_empty(), "unexpected DS2104 for `{ok}`: {ds:?}");
        }
    }
}

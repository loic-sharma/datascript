//! Unit tests for planning that golden cases cannot express: serde, Arrow-only columns, spans.

use std::collections::HashSet;
use std::sync::Arc;

use arrow_schema::{DataType, Field, Schema};
use datascript_diagnostics::{FileId, SourceFile, codes};

use crate::arrow::to_arrow;
use crate::ir::{Expr, ExprKind, Plan, PlanNode, Program, Value};
use crate::{Capabilities, SchemaLookup, SchemaProvider, SourceRef, Type, compile};

/// Every source has `id: long, tags: list<long>, name: string, meta: dynamic`.
struct Nested;

impl SchemaProvider for Nested {
    fn schema_of(&self, _: &SourceRef) -> SchemaLookup {
        let item = Arc::new(Field::new("item", DataType::Int64, true));
        SchemaLookup::Ready(Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, true),
            Field::new("tags", DataType::List(item), true),
            Field::new("name", DataType::Utf8, true),
            to_arrow("meta", Type::Dynamic),
        ])))
    }
}

fn plan(text: &str) -> Program {
    compile(
        &SourceFile::new("q", text),
        FileId(0),
        &Nested,
        &Capabilities::full(),
    )
    .unwrap_or_else(|d| panic!("{d:?}"))
}

const README_LIKE: &str = "let top = from 'a.csv' \
     | summarize n = count(), avg = sum(id) / count() by name \
     | top 3 by n desc;\n\
     from 'a.csv' \
     | where id > 1 and not (id in (2, 3)) and id between (1 .. 100) \
     | extend neg = -id, flag = true, frac = id + 1.5, ts = datetime(2024-01-01), span = 1h, \
       dyn_val = dynamic({\"k\": [1, 2]}), dyn_k = meta.k, dyn_i = meta[0], missing = long(null) \
     | join kind = fullouter top on name \
     | union (from 'b.csv' | project id, tags, name, meta, neg = -id, flag = false, frac = 0.5, \
       ts = datetime(2024-01-02), span = 2h, dyn_val = dynamic(1), dyn_k = meta.k, dyn_i = meta[0], \
       missing = long(null)) \
     | sort by id asc | distinct id, name | take 5 \
     | render barchart with (title = 'Top', xcolumn = name, ycolumns = id);\n\
     from 'a.csv' | getschema;\n\
     from 'a.csv' | describe";

#[test]
fn the_ir_round_trips_through_serde() {
    let program = plan(README_LIKE);
    let json = serde_json::to_string(&program).expect("serializes");
    let back: Program = serde_json::from_str(&json).expect("deserializes");
    assert_eq!(back, program);
    assert_eq!(back.explain(), program.explain());
    assert!(back.queries[0].render.is_some());
    assert!(back.queries[0].render_span.is_some());
}

/// A column with no DataScript type keeps its Arrow type through scans and projections.
#[test]
fn projection_only_columns_keep_their_arrow_type() {
    let program = plan("from 'x.parquet' | project tags, id | project-rename t = tags | take 1");
    let query = &program.queries[0];
    let list = DataType::List(Arc::new(Field::new("item", DataType::Int64, true)));
    assert_eq!(query.output_schema.field(0).name(), "t");
    assert_eq!(query.output_schema.field(0).data_type(), &list);
    assert_eq!(
        program.explain(),
        "Limit: 1\n\
         \x20 Project: t = tags, id\n\
         \x20   Project: tags, id\n\
         \x20     Scan: 'x.parquet' (id: long, tags: arrow List(Int64), name: string, meta: dynamic)\n"
    );
    // `getschema` names the Arrow type.
    let program = plan("from 'x.parquet' | getschema");
    let PlanNode::Values { rows } = &program.queries[0].root.node else {
        panic!("not a Values node");
    };
    assert_eq!(rows[1][2].to_string(), "\"List(Int64)\"");
}

#[test]
fn arrow_only_columns_fail_compile_with_ds2008_not_ice() {
    for query in [
        "from 'a.parquet' | join 'b.parquet' on tags",
        "from 'a.parquet' | union (from 'b.parquet' | project id, tags = 1, name, meta)",
        "from 'a.parquet' | union (from 'b.parquet' | project id, name, meta)",
        "from 'a.parquet' | project id, tags | distinct *",
    ] {
        let errs = compile(
            &SourceFile::new("q", query),
            FileId(0),
            &Nested,
            &Capabilities::full(),
        )
        .expect_err(&format!("expected compile error for `{query}`"));
        assert!(!errs.is_empty(), "{query}");
        assert!(
            errs.iter().all(|d| d.code == codes::DS2008),
            "expected DS2008 (never DS9001) for `{query}`, got {errs:?}"
        );
    }
    // Table with both `arrow_only` and `dynamic` reports both DS2008 and DS2231 on `distinct *`.
    let both = compile(
        &SourceFile::new("q", "from 'a.parquet' | distinct *"),
        FileId(0),
        &Nested,
        &Capabilities::full(),
    )
    .expect_err("distinct * should fail");
    let codes: Vec<_> = both.iter().map(|d| d.code).collect();
    assert_eq!(codes, vec![codes::DS2008, codes::DS2231]);
}

/// Every node and expression points into the query text, so runtime errors can be traced back.
#[test]
fn every_node_and_expression_has_a_span_in_the_source() {
    let len = README_LIKE.len() as u32;
    let mut plan_kinds: HashSet<&'static str> = HashSet::new();
    let mut expr_kinds: HashSet<&'static str> = HashSet::new();
    let mut value_kinds: HashSet<&'static str> = HashSet::new();

    fn check_value(v: &Value, value_kinds: &mut HashSet<&'static str>) {
        let tag = match v {
            Value::Bool(_) => "Bool",
            Value::Long(_) => "Long",
            Value::Real(_) => "Real",
            Value::String(_) => "String",
            Value::DateTime(_) => "DateTime",
            Value::TimeSpan(_) => "TimeSpan",
            Value::Dynamic(_) => "Dynamic",
            Value::Null => "Null",
        };
        value_kinds.insert(tag);
    }

    fn check_expr(
        e: &Expr,
        len: u32,
        expr_kinds: &mut HashSet<&'static str>,
        value_kinds: &mut HashSet<&'static str>,
    ) {
        assert!(e.span.end <= len && !e.span.is_empty(), "{e}: {:?}", e.span);
        match &e.kind {
            ExprKind::Column(_) => {
                expr_kinds.insert("Column");
            }
            ExprKind::Literal(v) => {
                expr_kinds.insert("Literal");
                check_value(v, value_kinds);
            }
            ExprKind::Binary { left, right, .. } => {
                expr_kinds.insert("Binary");
                check_expr(left, len, expr_kinds, value_kinds);
                check_expr(right, len, expr_kinds, value_kinds);
            }
            ExprKind::Unary { operand, .. } => {
                expr_kinds.insert("Unary");
                check_expr(operand, len, expr_kinds, value_kinds);
            }
            ExprKind::Cast(operand) => {
                expr_kinds.insert("Cast");
                check_expr(operand, len, expr_kinds, value_kinds);
            }
            ExprKind::Call { args, .. } => {
                expr_kinds.insert("Call");
                args.iter()
                    .for_each(|a| check_expr(a, len, expr_kinds, value_kinds));
            }
            ExprKind::In { expr, list, .. } => {
                expr_kinds.insert("In");
                check_expr(expr, len, expr_kinds, value_kinds);
                list.iter()
                    .for_each(|i| check_expr(i, len, expr_kinds, value_kinds));
            }
            ExprKind::Between {
                expr, low, high, ..
            } => {
                expr_kinds.insert("Between");
                check_expr(expr, len, expr_kinds, value_kinds);
                check_expr(low, len, expr_kinds, value_kinds);
                check_expr(high, len, expr_kinds, value_kinds);
            }
            ExprKind::DynamicField { base, .. } => {
                expr_kinds.insert("DynamicField");
                check_expr(base, len, expr_kinds, value_kinds);
            }
            ExprKind::DynamicIndex { base, index } => {
                expr_kinds.insert("DynamicIndex");
                check_expr(base, len, expr_kinds, value_kinds);
                check_expr(index, len, expr_kinds, value_kinds);
            }
        }
    }

    fn check_plan(
        p: &Plan,
        len: u32,
        plan_kinds: &mut HashSet<&'static str>,
        expr_kinds: &mut HashSet<&'static str>,
        value_kinds: &mut HashSet<&'static str>,
    ) {
        assert!(p.span.end <= len && !p.span.is_empty(), "{:?}", p.node);
        match &p.node {
            PlanNode::Scan { .. } => {
                plan_kinds.insert("Scan");
            }
            PlanNode::Values { rows } => {
                plan_kinds.insert("Values");
                for row in rows {
                    for v in row {
                        check_value(v, value_kinds);
                    }
                }
            }
            PlanNode::Filter { predicate, .. } => {
                plan_kinds.insert("Filter");
                check_expr(predicate, len, expr_kinds, value_kinds);
            }
            PlanNode::Project { columns, .. } => {
                plan_kinds.insert("Project");
                columns
                    .iter()
                    .for_each(|c| check_expr(&c.expr, len, expr_kinds, value_kinds));
            }
            PlanNode::Aggregate {
                group_by,
                aggregates,
                ..
            } => {
                plan_kinds.insert("Aggregate");
                group_by
                    .iter()
                    .chain(aggregates)
                    .for_each(|c| check_expr(&c.expr, len, expr_kinds, value_kinds));
            }
            PlanNode::Sort { keys, .. } => {
                plan_kinds.insert("Sort");
                keys.iter()
                    .for_each(|k| check_expr(&k.expr, len, expr_kinds, value_kinds));
            }
            PlanNode::Limit { .. } => {
                plan_kinds.insert("Limit");
            }
            PlanNode::TopN { keys, .. } => {
                plan_kinds.insert("TopN");
                keys.iter()
                    .for_each(|k| check_expr(&k.expr, len, expr_kinds, value_kinds));
            }
            PlanNode::Distinct { .. } => {
                plan_kinds.insert("Distinct");
            }
            PlanNode::Join { on, .. } => {
                plan_kinds.insert("Join");
                on.iter().for_each(|c| {
                    check_expr(&c.left, len, expr_kinds, value_kinds);
                    check_expr(&c.right, len, expr_kinds, value_kinds);
                });
            }
            PlanNode::Union { .. } => {
                plan_kinds.insert("Union");
            }
            PlanNode::Describe { .. } => {
                plan_kinds.insert("Describe");
            }
        }
        for input in p.inputs() {
            check_plan(input, len, plan_kinds, expr_kinds, value_kinds);
        }
    }

    let program = plan(README_LIKE);
    assert_eq!(program.queries.len(), 3);
    for query in &program.queries {
        assert!(query.span.end <= len && !query.span.is_empty());
        check_plan(
            &query.root,
            len,
            &mut plan_kinds,
            &mut expr_kinds,
            &mut value_kinds,
        );
        assert_eq!(query.output_schema, query.root.schema);
        if query.render.is_some() {
            let render_span = query
                .render_span
                .expect("render query must carry render_span");
            assert!(render_span.end <= len && !render_span.is_empty());
            assert!(README_LIKE[render_span.range()].starts_with("render"));
        } else {
            assert!(query.render_span.is_none());
        }
    }
    assert_eq!(plan_kinds.len(), 12, "covered PlanNodes: {plan_kinds:?}");
    assert_eq!(expr_kinds.len(), 10, "covered ExprKinds: {expr_kinds:?}");
    assert_eq!(value_kinds.len(), 8, "covered Values: {value_kinds:?}");
}

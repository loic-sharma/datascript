//! Unit tests for the binder that golden cases cannot express: rendering against the documented
//! example, stage schemas, pending sources, and the shape of the HIR.

use std::collections::HashMap;
use std::sync::Arc;

use arrow_schema::{DataType, Field, Schema, SchemaRef, TimeUnit};
use datascript_diagnostics::{Applicability, Code, FileId, Renderer, SourceFile, SourceMap, codes};

use crate::hir::{LetValue, Statement};
use crate::{
    Capabilities, NoSchemas, SchemaLookup, SchemaProvider, SourceError, SourceRef, Type, check,
};

/// A provider that knows `orders.csv`.
struct Orders;

fn orders_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("order_id", DataType::Utf8, true),
        Field::new("customer_id", DataType::Utf8, true),
        Field::new("amount", DataType::Float64, true),
        Field::new(
            "timestamp",
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            true,
        ),
    ]))
}

impl SchemaProvider for Orders {
    fn schema_of(&self, source: &SourceRef) -> SchemaLookup {
        match source {
            SourceRef::Path(path) if path == "orders.csv" => SchemaLookup::Ready(orders_schema()),
            _ => SchemaLookup::Failed(SourceError::NotFound { nearby: Vec::new() }),
        }
    }
}

/// The DS1001 example at the top of DIAGNOSTICS.md, rendered from a real check.
#[test]
fn ds1001_renders_as_documented() {
    let text =
        "from 'orders.csv'\n| where amount > 0\n| summarize revenue = sum(amout) by customer_id\n";
    let mut sources = SourceMap::new();
    let file = sources.add("top_customers.ds", text);
    let analysis = check(
        &SourceFile::new("top_customers.ds", text),
        file,
        &Orders,
        &Capabilities::full(),
    );
    let d = analysis
        .diagnostics
        .iter()
        .find(|d| d.code == codes::DS1001)
        .expect("a DS1001");
    let rendered = Renderer::terminal(false).render(d, &sources);

    let doc = include_str!("../../../docs/DIAGNOSTICS.md").replace('\r', "");
    let documented = doc
        .split("```")
        .find(|block| block.contains("error[DS1001]"))
        .expect("DIAGNOSTICS.md has the DS1001 example")
        .trim_start_matches('\n');
    assert_eq!(rendered, documented);
}

#[test]
fn stage_schemas_follow_each_stage() {
    let text = "from 'orders.csv' | where amount > 1 | project order_id, amount | take 2";
    let analysis = check(
        &SourceFile::new("q", text),
        FileId(0),
        &Orders,
        &Capabilities::full(),
    );
    assert!(
        analysis.diagnostics.is_empty(),
        "{:?}",
        analysis.diagnostics
    );
    let shapes: Vec<(&str, usize)> = analysis
        .stage_schemas
        .iter()
        .map(|s| (&text[s.span.range()], s.schema.fields().len()))
        .collect();
    assert_eq!(
        shapes,
        [
            ("'orders.csv'", 4),
            ("where amount > 1", 4),
            ("project order_id, amount", 2),
            ("take 2", 2),
        ]
    );
}

/// Every name the binder makes up is snake_case (D-072).
#[test]
fn generated_names_are_snake_case() {
    let cases: &[(&str, &[&str])] = &[
        ("from 'orders.csv' | project amount + 1", &["column_1"]),
        (
            "from 'orders.csv' | project amount + 1, amount * 2",
            &["column_1", "column_2"],
        ),
        (
            "from 'orders.csv' | project column_1 = amount, amount + 1",
            &["column_1", "column_2"],
        ),
        (
            "from 'orders.csv' | project column_1 = amount | extend column_1 + 1",
            &["column_1", "column_2"],
        ),
        (
            "from 'orders.csv' | summarize sum(amount) * 2",
            &["column_1"],
        ),
        (
            "from 'orders.csv' | summarize count() by concat(order_id, customer_id)",
            &["column_1", "count_"],
        ),
        ("from 'orders.csv' | count", &["count"]),
        (
            "from 'orders.csv' | getschema",
            &["column_name", "column_ordinal", "data_type"],
        ),
    ];
    for &(text, expected) in cases {
        let analysis = check(
            &SourceFile::new("q", text),
            FileId(0),
            &Orders,
            &Capabilities::full(),
        );
        assert!(
            analysis.diagnostics.is_empty(),
            "{text}: {:?}",
            analysis.diagnostics
        );
        let last = analysis.stage_schemas.last().expect("a stage schema");
        let names: Vec<&str> = last
            .schema
            .fields()
            .iter()
            .map(|f| f.name().as_str())
            .collect();
        assert_eq!(names, expected, "{text}");
    }
}

/// `summarize count` suggests `count()`: certain with no `count` column (`DS1001`), uncertain
/// after `| count` (`DS2005`), where `sum(count)` and `by count` fit as well. A quoted
/// `['count']` names a column and gets no such help.
#[test]
fn summarize_count_suggests_count_call() {
    /// Each diagnostic's code, with each help's message and fix applicability.
    type Found = Vec<(Code, Vec<(String, Option<Applicability>)>)>;
    let fixes = |text: &str| -> Found {
        let analysis = check(
            &SourceFile::new("q", text),
            FileId(0),
            &Orders,
            &Capabilities::full(),
        );
        analysis
            .diagnostics
            .iter()
            .map(|d| {
                let helps = d
                    .help
                    .iter()
                    .map(|h| {
                        let fix = h.suggestion.as_ref().map(|s| {
                            assert_eq!(s.edits.len(), 1);
                            assert_eq!(&text[s.edits[0].span.range()], "count");
                            assert_eq!(s.edits[0].replacement, "count()");
                            s.applicability
                        });
                        (h.message.clone(), fix)
                    })
                    .collect();
                (d.code, helps)
            })
            .collect()
    };
    let call = "to count rows, call `count()`".to_string();
    assert_eq!(
        fixes("from 'orders.csv' | summarize count"),
        [(
            codes::DS1001,
            vec![(call.clone(), Some(Applicability::MachineApplicable))]
        )]
    );
    let after_count = fixes("from 'orders.csv' | count | summarize count");
    assert_eq!(after_count.len(), 1);
    assert_eq!(after_count[0].0, codes::DS2005);
    assert_eq!(
        after_count[0].1.last(),
        Some(&(call, Some(Applicability::MaybeIncorrect)))
    );
    for text in [
        "from 'orders.csv' | summarize ['count']",
        "from 'orders.csv' | count | summarize ['count']",
        "from 'orders.csv' | summarize sum(count)",
        "from 'orders.csv' | summarize count() by count",
    ] {
        let found = fixes(text);
        assert_eq!(found.len(), 1, "{text}: {found:?}");
        assert!(
            found[0]
                .1
                .iter()
                .all(|(message, _)| !message.contains("count()")),
            "{text}: {found:?}"
        );
    }
}

#[test]
fn pending_sources_are_silent_then_bind() {
    let text = "let big = from 'orders.csv' | where amount > 1;\nfrom big | where amout > 2";
    let src = SourceFile::new("q", text);
    let first = check(&src, FileId(0), &NoSchemas, &Capabilities::full());
    assert!(first.diagnostics.is_empty(), "{:?}", first.diagnostics);
    assert_eq!(
        first.pending_sources,
        [SourceRef::Path("orders.csv".into())]
    );
    let second = check(&src, FileId(0), &Orders, &Capabilities::full());
    assert!(second.pending_sources.is_empty());
    let codes: Vec<_> = second.diagnostics.iter().map(|d| d.code).collect();
    assert_eq!(codes, [codes::DS1001]);
}

#[test]
fn lets_are_typed_and_inlined() {
    let text =
        "let n = 1 + 2;\nlet r = n * 1.5;\nlet t = from 'orders.csv' | where amount > r;\nfrom t";
    let analysis = check(
        &SourceFile::new("q", text),
        FileId(0),
        &Orders,
        &Capabilities::full(),
    );
    assert!(
        analysis.diagnostics.is_empty(),
        "{:?}",
        analysis.diagnostics
    );
    let types: HashMap<&str, Option<Type>> = analysis
        .hir
        .statements
        .iter()
        .filter_map(|s| match s {
            Statement::Let(binding) => Some((
                binding.name.as_str(),
                match &binding.value {
                    LetValue::Scalar(e) => Some(e.ty),
                    _ => None,
                },
            )),
            Statement::Query(_) => None,
        })
        .collect();
    assert_eq!(types["n"], Some(Type::Long));
    assert_eq!(types["r"], Some(Type::Real));
    assert_eq!(types["t"], None);
    let program = crate::program_of(analysis, FileId(0)).expect("plans");
    assert_eq!(
        program.explain(),
        "Filter: amount > (cast(1 + 2, real) * 1.5)\n  Scan: 'orders.csv' (order_id: string, customer_id: string, amount: real, timestamp: datetime)\n"
    );
}

/// A cache that knows the sources it was given, and answers `Pending` for the rest, like the
/// session's (D-022).
struct Cache(HashMap<SourceRef, SchemaRef>);

impl SchemaProvider for Cache {
    fn schema_of(&self, source: &SourceRef) -> SchemaLookup {
        match self.0.get(source) {
            Some(schema) => SchemaLookup::Ready(schema.clone()),
            None => SchemaLookup::Pending,
        }
    }
}

/// Every kind of source is found on the first pass, silently, and bound on the second.
#[test]
fn two_passes_bind_every_kind_of_source() {
    let text = "let p = 'orders.csv';\n\
                let alias = hosted;\n\
                from p | where amout > 1;\n\
                from read_csv(p, delimiter = ';') | take 1;\n\
                from hosted | union 'logs/*.csv';\n\
                from missing | take 1";
    let src = SourceFile::new("q", text);
    let first = check(
        &src,
        FileId(0),
        &Cache(HashMap::new()),
        &Capabilities::full(),
    );
    assert!(first.diagnostics.is_empty(), "{:?}", first.diagnostics);
    let reader = SourceRef::Reader(crate::ReaderCall {
        function: "read_csv".into(),
        path: "orders.csv".into(),
        options: vec![("delimiter".into(), crate::OptionValue::String(";".into()))],
    });
    let mut expected = vec![
        SourceRef::Path("orders.csv".into()),
        SourceRef::Glob("logs/*.csv".into()),
        reader.clone(),
        SourceRef::Table("hosted".into()),
        SourceRef::Table("missing".into()),
    ];
    expected.sort();
    assert_eq!(first.pending_sources, expected);

    // The session fetches them; `missing` does not exist.
    struct Fetched(Cache);
    impl SchemaProvider for Fetched {
        fn schema_of(&self, source: &SourceRef) -> SchemaLookup {
            match self.0.schema_of(source) {
                SchemaLookup::Pending => SchemaLookup::Failed(SourceError::NotFound {
                    nearby: vec!["hosted".into()],
                }),
                found => found,
            }
        }
    }
    let cache = Cache(
        [
            SourceRef::Path("orders.csv".into()),
            SourceRef::Glob("logs/*.csv".into()),
            reader,
            SourceRef::Table("hosted".into()),
        ]
        .into_iter()
        .map(|s| (s, orders_schema()))
        .collect(),
    );
    let second = check(&src, FileId(0), &Fetched(cache), &Capabilities::full());
    assert!(second.pending_sources.is_empty());
    let found: Vec<_> = second
        .diagnostics
        .iter()
        .map(|d| (d.code, d.message.clone()))
        .collect();
    assert_eq!(
        found,
        [
            (
                codes::DS1006,
                "`hosted` is a table, not a value".to_string()
            ),
            (codes::DS1001, "unknown column `amout`".to_string()),
            (codes::DS1002, "unknown table `missing`".to_string()),
        ]
    );
}

/// A column with no DataScript type can be projected, but not used (DS2008).
#[test]
fn projection_only_columns() {
    struct Nested;
    impl SchemaProvider for Nested {
        fn schema_of(&self, _: &SourceRef) -> SchemaLookup {
            let item = Arc::new(Field::new("item", DataType::Int64, true));
            SchemaLookup::Ready(Arc::new(Schema::new(vec![
                Field::new("id", DataType::Int64, true),
                Field::new("tags", DataType::List(item), true),
            ])))
        }
    }
    let text = "from 'x.csv' | project id, tags | project-rename t = tags | where t > 1";
    let analysis = check(
        &SourceFile::new("q", text),
        FileId(0),
        &Nested,
        &Capabilities::full(),
    );
    let ds2008: Vec<_> = analysis
        .diagnostics
        .iter()
        .map(|d| (d.code, d.message.as_str()))
        .collect();
    assert_eq!(
        ds2008,
        [(
            codes::DS2008,
            "column `t` has a type DataScript cannot use yet"
        )]
    );
}

/// The engine's deviations reach the analysis without a diagnostic.
#[test]
fn deviations_are_carried_through() {
    use crate::capabilities::Deviation;
    let caps = Capabilities {
        deviations: [Deviation::IntegerOverflowUnchecked].into(),
        ..Capabilities::full()
    };
    let analysis = check(
        &SourceFile::new("q", "from 'orders.csv' | take 1"),
        FileId(0),
        &Orders,
        &caps,
    );
    assert!(analysis.diagnostics.is_empty());
    assert_eq!(analysis.deviations, [Deviation::IntegerOverflowUnchecked]);
}

/// DS2103's machine-applicable fix silences it: every key without a direction gets `asc`.
#[test]
fn ds2103_fix_silences_the_warning() {
    let codes_of = |text: &str| {
        let analysis = check(
            &SourceFile::new("q.ds", text),
            FileId(0),
            &Orders,
            &Capabilities::full(),
        );
        assert!(!analysis.has_errors(), "{:?}", analysis.diagnostics);
        analysis.diagnostics
    };
    let text = "from 'orders.csv' | sort by amount, order_id desc, customer_id nulls last\n";
    let diagnostics = codes_of(text);
    let [warning] = diagnostics.as_slice() else {
        panic!("expected one warning: {diagnostics:?}");
    };
    assert_eq!(warning.code, codes::DS2103);
    let suggestion = warning.help[0].suggestion.as_ref().expect("a fix");
    let mut fixed = text.to_string();
    for edit in suggestion.edits.iter().rev() {
        fixed.replace_range(edit.span.range(), &edit.replacement);
    }
    assert_eq!(
        fixed,
        "from 'orders.csv' | sort by amount asc, order_id desc, customer_id asc nulls last\n"
    );
    assert_eq!(codes_of(&fixed), Vec::new());
}

/// Did-you-mean edits quote names that contain spaces or are reserved words.
#[test]
fn did_you_mean_edits_quote_names() {
    struct WeirdNames;
    impl SchemaProvider for WeirdNames {
        fn schema_of(&self, source: &SourceRef) -> SchemaLookup {
            match source {
                SourceRef::Path(path) if path == "t.csv" => {
                    SchemaLookup::Ready(Arc::new(Schema::new(vec![
                        Field::new("order date", DataType::Utf8, true),
                        Field::new("null", DataType::Int64, true),
                        Field::new("id", DataType::Int64, true),
                    ])))
                }
                _ => SchemaLookup::Failed(SourceError::NotFound { nearby: Vec::new() }),
            }
        }
    }

    let apply_fix = |text: &str, expected_code: datascript_diagnostics::Code, want_edit: &str| {
        let analysis = check(
            &SourceFile::new("q.ds", text),
            FileId(0),
            &WeirdNames,
            &Capabilities::full(),
        );
        let d = analysis
            .diagnostics
            .iter()
            .find(|d| d.code == expected_code)
            .unwrap_or_else(|| {
                panic!(
                    "expected {expected_code} for `{text}`, got {:?}",
                    analysis.diagnostics
                )
            });
        let suggestion = d
            .help
            .iter()
            .find_map(|h| h.suggestion.as_ref())
            .unwrap_or_else(|| panic!("expected suggestion on {d:?}"));
        assert_eq!(suggestion.edits.len(), 1);
        assert_eq!(suggestion.edits[0].replacement, want_edit, "for `{text}`");
        let mut fixed = text.to_string();
        fixed.replace_range(
            suggestion.edits[0].span.range(),
            &suggestion.edits[0].replacement,
        );
        let rechecked = check(
            &SourceFile::new("q.ds", &fixed),
            FileId(0),
            &WeirdNames,
            &Capabilities::full(),
        );
        assert!(
            !rechecked.has_errors(),
            "fixed query `{fixed}` still has errors: {:?}",
            rechecked.diagnostics
        );
    };

    // Binder::unknown_column
    apply_fix(
        "from 't.csv' | project order_date",
        codes::DS1001,
        "['order date']",
    );
    apply_fix("from 't.csv' | project nul", codes::DS1001, "['null']");

    // Binder::unknown_name
    apply_fix(
        "let ['my val'] = 1;\nlet x = my_val;\nfrom 't.csv'",
        codes::DS1002,
        "['my val']",
    );
    apply_fix(
        "let ['null'] = 1;\nlet x = nul;\nfrom 't.csv'",
        codes::DS1002,
        "['null']",
    );

    // Binder::missing_key (join ... on key)
    apply_fix(
        "from 't.csv' | join 't.csv' on order_date",
        codes::DS1001,
        "['order date']",
    );
    apply_fix(
        "from 't.csv' | join 't.csv' on nul",
        codes::DS1001,
        "['null']",
    );

    // Binder::missing_column (join ... on $left.a == $right.b)
    apply_fix(
        "from 't.csv' | join 't.csv' on $left.order_date == $right.['order date']",
        codes::DS1001,
        "['order date']",
    );
    apply_fix(
        "from 't.csv' | join 't.csv' on $left.['null'] == $right.nul",
        codes::DS1001,
        "['null']",
    );

    // Binder::unknown_table
    apply_fix(
        "let ['my table'] = from 't.csv';\nfrom my_table",
        codes::DS1002,
        "['my table']",
    );
    apply_fix(
        "let ['true'] = from 't.csv';\nfrom tru",
        codes::DS1002,
        "['true']",
    );
}

/// `Analysis::stage_schemas` preserves Arrow-only types instead of turning them into `Null`.
#[test]
fn stage_schemas_preserve_arrow_only_types() {
    struct Nested;
    impl SchemaProvider for Nested {
        fn schema_of(&self, _: &SourceRef) -> SchemaLookup {
            let item = Arc::new(Field::new("item", DataType::Int64, true));
            SchemaLookup::Ready(Arc::new(Schema::new(vec![
                Field::new("id", DataType::Int64, true),
                Field::new("tags", DataType::List(item), true),
            ])))
        }
    }
    let list_type = DataType::List(Arc::new(Field::new("item", DataType::Int64, true)));
    let text = "from 'x.csv' | project id, tags | project-rename t = tags";
    let analysis = check(
        &SourceFile::new("q", text),
        FileId(0),
        &Nested,
        &Capabilities::full(),
    );
    assert!(
        analysis.diagnostics.is_empty(),
        "{:?}",
        analysis.diagnostics
    );
    assert_eq!(analysis.stage_schemas.len(), 3);
    assert_eq!(
        analysis.stage_schemas[0]
            .schema
            .field_with_name("tags")
            .unwrap()
            .data_type(),
        &list_type
    );
    assert_eq!(
        analysis.stage_schemas[1]
            .schema
            .field_with_name("tags")
            .unwrap()
            .data_type(),
        &list_type
    );
    assert_eq!(
        analysis.stage_schemas[2]
            .schema
            .field_with_name("t")
            .unwrap()
            .data_type(),
        &list_type
    );
}

#[test]
fn arrow_json_column_is_ds2008_and_preserves_extension_metadata() {
    use crate::arrow::{JSON_EXTENSION, to_arrow};
    use crate::types::Type;

    struct WithJson;
    impl SchemaProvider for WithJson {
        fn schema_of(&self, _: &SourceRef) -> SchemaLookup {
            SchemaLookup::Ready(Arc::new(Schema::new(vec![
                Field::new("id", DataType::Int64, true),
                to_arrow("props", Type::Dynamic),
            ])))
        }
    }

    let proj = check(
        &SourceFile::new("q", "from 'x.ndjson' | project id, props"),
        FileId(0),
        &WithJson,
        &Capabilities::full(),
    );
    assert!(proj.diagnostics.is_empty(), "{:?}", proj.diagnostics);
    assert_eq!(
        proj.stage_schemas[0]
            .schema
            .field_with_name("props")
            .unwrap()
            .extension_type_name(),
        Some(JSON_EXTENSION)
    );
    let program = crate::program_of(proj, FileId(0)).unwrap();
    assert_eq!(
        program.queries[0]
            .output_schema
            .field_with_name("props")
            .unwrap()
            .extension_type_name(),
        Some(JSON_EXTENSION)
    );

    let ok = check(
        &SourceFile::new(
            "q",
            "from 'x.ndjson' | where props == 'x' | extend a = props.a",
        ),
        FileId(0),
        &WithJson,
        &Capabilities::full(),
    );
    assert!(ok.diagnostics.is_empty(), "{:?}", ok.diagnostics);
    let program = crate::program_of(ok, FileId(0)).unwrap();
    assert_eq!(
        program.queries[0]
            .output_schema
            .field_with_name("a")
            .unwrap()
            .extension_type_name(),
        Some(JSON_EXTENSION)
    );
}

#[test]
fn arrow_uuid_column_is_ds2008_and_preserves_extension_metadata() {
    use crate::arrow::{UUID_EXTENSION, to_arrow};
    struct WithUuid;
    impl SchemaProvider for WithUuid {
        fn schema_of(&self, _source: &SourceRef) -> SchemaLookup {
            SchemaLookup::Ready(Arc::new(Schema::new(vec![
                to_arrow("id", Type::Long),
                to_arrow("uid", Type::Guid),
            ])))
        }
    }
    let proj = check(
        &SourceFile::new("q", "from 'x.parquet' | project id, uid"),
        FileId(0),
        &WithUuid,
        &Capabilities::full(),
    );
    assert!(proj.diagnostics.is_empty(), "{:?}", proj.diagnostics);
    let program = crate::program_of(proj, FileId(0)).unwrap();
    assert_eq!(
        program.queries[0]
            .output_schema
            .field_with_name("uid")
            .unwrap()
            .extension_type_name(),
        Some(UUID_EXTENSION)
    );

    let bad = check(
        &SourceFile::new("q", "from 'x.parquet' | where uid == 'x'"),
        FileId(0),
        &WithUuid,
        &Capabilities::full(),
    );
    assert_eq!(bad.diagnostics.len(), 1);
    assert_eq!(bad.diagnostics[0].code, codes::DS2008);
    assert!(
        bad.diagnostics[0]
            .primary
            .as_ref()
            .unwrap()
            .message
            .contains("`FixedSizeBinary(16)` (extension type `arrow.uuid`)"),
        "{:?}",
        bad.diagnostics[0]
    );
}

#[test]
fn bad_pattern_utf8_char_index_and_verbatim_spans() {
    struct BadGlob {
        reason: &'static str,
        position: usize,
    }
    impl SchemaProvider for BadGlob {
        fn schema_of(&self, _source: &SourceRef) -> SchemaLookup {
            SchemaLookup::Failed(SourceError::BadPattern {
                reason: self.reason.to_string(),
                position: self.position,
            })
        }
    }

    // `日` is 3 bytes, char index 1 is `[` (byte offset 3).
    let cases = [
        ("from '日[a.csv'", "invalid range pattern", 1, "["),
        ("from 'café/日[a.csv'", "invalid range pattern", 6, "["),
        ("from @'日[a.csv'", "invalid range pattern", 1, "["),
        (
            "from '日/foo**bar.csv'",
            "recursive wildcards must form a single path component",
            2,
            "*",
        ),
        // Escaped literal falls back to the whole string span cleanly.
        (
            r"from 'a\t[b.csv'",
            "invalid range pattern",
            2,
            r"'a\t[b.csv'",
        ),
        // Out-of-range position falls back to the whole string span cleanly.
        ("from '日[a.csv'", "invalid range pattern", 99, "'日[a.csv'"),
    ];
    for (text, reason, position, expected_slice) in cases {
        let provider = BadGlob { reason, position };
        let analysis = check(
            &SourceFile::new("q", text),
            FileId(0),
            &provider,
            &Capabilities::full(),
        );
        assert_eq!(analysis.diagnostics.len(), 1, "{text}");
        let d = &analysis.diagnostics[0];
        assert_eq!(d.code, codes::DS3009, "{text}");
        let span = d.primary.as_ref().unwrap().span;
        assert_eq!(&text[span.range()], expected_slice, "{text}");
    }
}

#[test]
fn arrow_only_columns_rejected_in_join_union_and_distinct_star() {
    struct TwoTables;
    impl SchemaProvider for TwoTables {
        fn schema_of(&self, source: &SourceRef) -> SchemaLookup {
            let item = Arc::new(Field::new("item", DataType::Int64, true));
            match source {
                SourceRef::Path(p) if p == "a.parquet" => {
                    SchemaLookup::Ready(Arc::new(Schema::new(vec![
                        Field::new("id", DataType::Int64, true),
                        Field::new("fixed", DataType::FixedSizeList(item, 2), true),
                        Field::new("raw", DataType::Binary, true),
                    ])))
                }
                SourceRef::Path(p) if p == "b.parquet" => {
                    SchemaLookup::Ready(Arc::new(Schema::new(vec![
                        Field::new("id", DataType::Int64, true),
                        Field::new("fixed", DataType::Int64, true),
                    ])))
                }
                SourceRef::Path(p) if p == "c.parquet" => SchemaLookup::Ready(Arc::new(
                    Schema::new(vec![Field::new("id", DataType::Int64, true)]),
                )),
                _ => SchemaLookup::Failed(SourceError::NotFound { nearby: Vec::new() }),
            }
        }
    }

    for query in [
        "from 'a.parquet' | join 'a.parquet' on fixed",
        "from 'a.parquet' | join 'b.parquet' on fixed",
        "from 'a.parquet' | join 'a.parquet' on $left.fixed == $right.fixed",
        "from 'a.parquet' | join 'b.parquet' on $left.fixed == $right.id",
        "from 'a.parquet' | union 'b.parquet'",
        "from 'b.parquet' | union 'a.parquet'",
        "from 'a.parquet' | union 'c.parquet'",
        "from 'c.parquet' | union 'a.parquet'",
        "from 'a.parquet' | distinct *",
        "from 'a.parquet' | project id, fixed | distinct *",
    ] {
        let analysis = check(
            &SourceFile::new("q", query),
            FileId(0),
            &TwoTables,
            &Capabilities::full(),
        );
        assert!(
            !analysis.diagnostics.is_empty(),
            "expected DS2008 for `{query}`, got none"
        );
        assert!(
            analysis.diagnostics.iter().all(|d| d.code == codes::DS2008),
            "expected only DS2008 for `{query}`, got {:?}",
            analysis.diagnostics
        );
    }

    // Identical `arrow_only` columns across both sides of `union` still succeed.
    let ok = check(
        &SourceFile::new("q", "from 'a.parquet' | union 'a.parquet'"),
        FileId(0),
        &TwoTables,
        &Capabilities::full(),
    );
    assert!(ok.diagnostics.is_empty(), "{:?}", ok.diagnostics);
    crate::program_of(ok, FileId(0)).expect("identical arrow_only union plans cleanly");

    // When the `arrow_only` column comes from the right-hand table, the DS2008 note names that
    // source rather than the left-hand scalar table.
    let rhs_arrow = check(
        &SourceFile::new("q", "from 'b.parquet' | union 'a.parquet'"),
        FileId(0),
        &TwoTables,
        &Capabilities::full(),
    );
    let fixed_diag = rhs_arrow
        .diagnostics
        .iter()
        .find(|d| d.message.contains("`fixed`"))
        .expect("DS2008 for `fixed`");
    assert!(
        fixed_diag
            .notes
            .iter()
            .any(|n| n == "column `fixed` was read from a.parquet"),
        "expected note blaming `a.parquet`, got {:?}",
        fixed_diag.notes
    );
}

#[test]
fn null_in_list_secondary_label_points_at_widened_item() {
    let text = "from 'orders.csv' | where null in (1, 2.5, 'a')";
    let analysis = check(
        &SourceFile::new("q", text),
        FileId(0),
        &Orders,
        &Capabilities::full(),
    );
    assert_eq!(analysis.diagnostics.len(), 1);
    let d = &analysis.diagnostics[0];
    assert_eq!(d.code, codes::DS2003);
    assert_eq!(d.secondary.len(), 1);
    assert_eq!(&text[d.secondary[0].span.range()], "2.5");
    assert_eq!(d.secondary[0].message, "earlier item is `real`");
}

#[test]
fn union_arrow_only_does_not_cascade_or_leak_unknown_after_prior_error() {
    struct Tables;
    impl SchemaProvider for Tables {
        fn schema_of(&self, source: &SourceRef) -> SchemaLookup {
            let item = Arc::new(Field::new("item", DataType::Int64, true));
            match source {
                SourceRef::Path(p) if p == "a.parquet" => {
                    SchemaLookup::Ready(Arc::new(Schema::new(vec![
                        Field::new("id", DataType::Int64, true),
                        Field::new("fixed", DataType::FixedSizeList(item, 2), true),
                    ])))
                }
                SourceRef::Path(p) if p == "b.parquet" => {
                    SchemaLookup::Ready(Arc::new(Schema::new(vec![
                        Field::new("id", DataType::Int64, true),
                        Field::new("fixed", DataType::Int64, true),
                    ])))
                }
                _ => SchemaLookup::Failed(SourceError::NotFound { nearby: Vec::new() }),
            }
        }
    }

    let render_all = |query: &str| {
        let mut sources = SourceMap::new();
        let file = sources.add("q.ds", query);
        let analysis = check(
            &SourceFile::new("q.ds", query),
            file,
            &Tables,
            &Capabilities::full(),
        );
        let rendered: Vec<String> = analysis
            .diagnostics
            .iter()
            .map(|d| Renderer::terminal(false).render(d, &sources))
            .collect();
        (analysis.diagnostics, rendered)
    };

    // 3-table conflicting union: `a` (arrow_only) + `b` (long) + `a` (arrow_only) must report
    // only the first DS2008 conflict and never cascade a second DS2008 mentioning `unknown`.
    let (diags, rendered) = render_all("from 'a.parquet' | union 'b.parquet', 'a.parquet'");
    assert_eq!(diags.len(), 1, "expected 1 diagnostic, got {diags:?}");
    assert_eq!(diags[0].code, codes::DS2008);
    assert!(
        !rendered[0].contains("unknown"),
        "rendered diagnostic leaked `unknown`:\n{}",
        rendered[0]
    );

    // Prior error on left or right column unioned with an `arrow_only` column must stay silent
    // in `union` (one root cause, one error) and never leak `unknown`.
    for (query, expected_code) in [
        (
            "from 'a.parquet' | extend fixed = nope | union 'a.parquet'",
            codes::DS1001,
        ),
        (
            "from 'a.parquet' | union (from 'b.parquet' | extend fixed = nope)",
            codes::DS1001,
        ),
        (
            "from 'a.parquet' | extend fixed = 1 + 'x' | union 'a.parquet'",
            codes::DS2003,
        ),
        (
            "from 'a.parquet' | union (from 'b.parquet' | extend fixed = 1 + 'x')",
            codes::DS2003,
        ),
    ] {
        let (diags, rendered) = render_all(query);
        assert_eq!(
            diags.len(),
            1,
            "expected 1 diagnostic for `{query}`, got {diags:?}"
        );
        assert_eq!(diags[0].code, expected_code, "for `{query}`");
        assert!(
            !rendered[0].contains("`unknown`"),
            "rendered diagnostic leaked `` `unknown` `` for `{query}`:\n{}",
            rendered[0]
        );
        if expected_code != codes::DS1001 {
            assert!(
                !rendered[0].contains("unknown"),
                "rendered diagnostic leaked `unknown` for `{query}`:\n{}",
                rendered[0]
            );
        }
    }
}

#[test]
fn reader_source_checks_sandbox_before_unsupported_format() {
    struct SandboxedProvider {
        pending: bool,
        outside: bool,
    }
    impl SchemaProvider for SandboxedProvider {
        fn is_sandboxed(&self) -> bool {
            true
        }
        fn schema_of(&self, _source: &SourceRef) -> SchemaLookup {
            if self.pending {
                SchemaLookup::Pending
            } else if self.outside {
                SchemaLookup::Failed(SourceError::OutsideSandbox {
                    root: "/workspace".to_string(),
                })
            } else {
                SchemaLookup::Failed(SourceError::NotFound { nearby: Vec::new() })
            }
        }
    }

    let mut caps = Capabilities::full();
    caps.formats
        .remove(&crate::capabilities::SourceFormat::Parquet);

    // Pass 1: pending defers to the engine without leaking DS4001.
    let pass1 = check(
        &SourceFile::new("q", "from read_parquet('/etc/passwd')"),
        FileId(0),
        &SandboxedProvider {
            pending: true,
            outside: false,
        },
        &caps,
    );
    assert!(pass1.diagnostics.is_empty(), "{:?}", pass1.diagnostics);
    assert_eq!(pass1.pending_sources.len(), 1);

    // Pass 2 (outside sandbox): reports DS3007 instead of DS4001.
    let outside = check(
        &SourceFile::new("q", "from read_parquet('/etc/passwd')"),
        FileId(0),
        &SandboxedProvider {
            pending: false,
            outside: true,
        },
        &caps,
    );
    assert_eq!(outside.diagnostics.len(), 1);
    assert_eq!(outside.diagnostics[0].code, codes::DS3007);

    // Pass 2 (inside sandbox): falls through to DS4001.
    let inside = check(
        &SourceFile::new("q", "from read_parquet('local.parquet')"),
        FileId(0),
        &SandboxedProvider {
            pending: false,
            outside: false,
        },
        &caps,
    );
    assert_eq!(inside.diagnostics.len(), 1);
    assert_eq!(inside.diagnostics[0].code, codes::DS4001);
}

#[test]
fn empty_caps_formats_and_tilde_notes() {
    struct Missing;
    impl SchemaProvider for Missing {
        fn schema_of(&self, source: &SourceRef) -> SchemaLookup {
            match source {
                SourceRef::Glob(_) => SchemaLookup::Failed(SourceError::NoMatches),
                _ => SchemaLookup::Failed(SourceError::NotFound { nearby: Vec::new() }),
            }
        }
    }

    let mut caps = Capabilities::full();
    caps.formats.clear();
    let empty_caps = check(
        &SourceFile::new("q", "from 'orders.csv'"),
        FileId(0),
        &Missing,
        &caps,
    );
    assert_eq!(empty_caps.diagnostics.len(), 1);
    assert_eq!(empty_caps.diagnostics[0].code, codes::DS4001);
    assert!(
        empty_caps.diagnostics[0]
            .notes
            .iter()
            .any(|n| n == "this engine reads no files"),
        "{:?}",
        empty_caps.diagnostics[0].notes
    );

    let tilde_file = check(
        &SourceFile::new("q", "from '~/orders.csv'"),
        FileId(0),
        &Missing,
        &Capabilities::full(),
    );
    assert_eq!(tilde_file.diagnostics[0].code, codes::DS3001);
    assert!(
        tilde_file.diagnostics[0]
            .notes
            .iter()
            .any(|n| n.contains("`~` is not expanded")),
        "{:?}",
        tilde_file.diagnostics[0].notes
    );

    let tilde_glob = check(
        &SourceFile::new("q", "from '~/logs/**/*.csv'"),
        FileId(0),
        &Missing,
        &Capabilities::full(),
    );
    assert_eq!(tilde_glob.diagnostics[0].code, codes::DS3004);
    assert!(
        tilde_glob.diagnostics[0]
            .notes
            .iter()
            .any(|n| n.contains("`~` is not expanded")),
        "{:?}",
        tilde_glob.diagnostics[0].notes
    );
    assert!(
        tilde_glob.diagnostics[0]
            .notes
            .iter()
            .any(|n| n.contains("`**` matches any number of directories")),
        "{:?}",
        tilde_glob.diagnostics[0].notes
    );
}

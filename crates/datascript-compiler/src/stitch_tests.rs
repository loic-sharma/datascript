use std::collections::BTreeMap;
use std::sync::Arc;

use arrow_schema::{DataType, Field, Schema};
use datascript_diagnostics::codes::{
    DS0004, DS0101, DS0106, DS0112, DS1001, DS1003, DS1085, DS2003, DS2102, DS2103, DS4004,
};
use datascript_diagnostics::{Diagnostic, FileId, MAX_ERRORS_PER_FILE, Severity, Span};

use crate::ide::{self, CompletionKind};
use crate::notebook::Cell;
use crate::source::{SchemaLookup, SchemaProvider, SourceRef};
use crate::stitch::{
    CellDiagnostic, CellMode, CellRunPlan, CellUtf16Span, LetColumn, LetSummary, LetSummaryKind,
    StitchError, StitchedProgram,
};
use crate::{Analysis, Capabilities, check};

/// Mock schema provider for stitcher tests.
struct MockSchemas {
    tables: BTreeMap<String, Arc<Schema>>,
}

impl MockSchemas {
    fn orders() -> Self {
        let mut tables = BTreeMap::new();
        tables.insert(
            "orders.csv".to_string(),
            Arc::new(Schema::new(vec![
                Field::new("order_id", DataType::Utf8, false),
                Field::new("customer_id", DataType::Utf8, false),
                Field::new("amount", DataType::Float64, false),
            ])),
        );
        tables.insert(
            "customers.csv".to_string(),
            Arc::new(Schema::new(vec![
                Field::new("customer_id", DataType::Utf8, false),
                Field::new("name", DataType::Utf8, false),
            ])),
        );
        MockSchemas { tables }
    }
}

impl SchemaProvider for MockSchemas {
    fn schema_of(&self, source: &SourceRef) -> SchemaLookup {
        let key = match source {
            SourceRef::Path(path) | SourceRef::Glob(path) => path.as_str(),
            SourceRef::Reader(call) => call.path.as_str(),
            SourceRef::Table(name) => name.as_str(),
        };
        match self.tables.get(key) {
            Some(schema) => SchemaLookup::Ready(schema.clone()),
            None => SchemaLookup::Failed(crate::SourceError::NotFound {
                nearby: self.tables.keys().cloned().collect(),
            }),
        }
    }
}

fn analyze_stitched(stitched: &StitchedProgram, schemas: &dyn SchemaProvider) -> Analysis {
    let src = stitched.source("<notebook>");
    check(
        &src,
        StitchedProgram::FILE_ID,
        schemas,
        &Capabilities::full(),
    )
}

fn check_stitched(stitched: &StitchedProgram, schemas: &dyn SchemaProvider) -> Vec<Diagnostic> {
    analyze_stitched(stitched, schemas).diagnostics
}

#[test]
fn low_level_segments_map_offsets_ranges_and_exclusive_ends() {
    let mut p = StitchedProgram::new(FileId(2));
    p.push("abc", FileId(0), 10);
    // Adjacent segment from another file with no glue: exclusive end of `abc` stays in FileId(0).
    p.push("def", FileId(1), 20);
    p.push_glue(StitchedProgram::GLUE, FileId(1), 23);
    p.push("ghi", FileId(2), 0);

    assert_eq!(p.map_offset(0), (FileId(0), 10));
    assert_eq!(p.map_offset(2), (FileId(0), 12));
    assert_eq!(p.map_offset(3), (FileId(1), 20));
    assert_eq!(
        p.map_span(Span::new(StitchedProgram::FILE_ID, 0, 3)),
        Span::new(FileId(0), 10, 13)
    );
    assert_eq!(
        p.map_span(Span::new(StitchedProgram::FILE_ID, 3, 6)),
        Span::new(FileId(1), 20, 23)
    );
    // Span inside glue collapses to the glue anchor.
    assert_eq!(
        p.map_span(Span::new(StitchedProgram::FILE_ID, 6, 9)),
        Span::empty(FileId(1), 23)
    );
    // Cross-file span shrinks to its start.
    assert_eq!(
        p.map_span(Span::new(StitchedProgram::FILE_ID, 1, 10)),
        Span::empty(FileId(0), 11)
    );
    assert_eq!(p.stitched_offset(FileId(0), 12), Some(2));
    assert_eq!(p.stitched_offset(FileId(1), 23), Some(6));
    assert_eq!(p.stitched_offset(FileId(2), 0), Some(9));
    assert_eq!(p.stitched_offset(FileId(2), 3), Some(12));
    assert_eq!(p.stitched_offset(FileId(9), 0), None);
    assert_eq!(p.map_range(9, 12), Some((FileId(2), 0, 3)));
}

#[test]
fn whole_notebook_stitches_datascript_cells_and_maps_cross_cell_ds1003() {
    let cells = vec![
        Cell::markdown("# Title\nIntro prose."),
        Cell::datascript("let threshold = 100 // trailing comment"),
        Cell::markdown("More notes"),
        Cell::datascript("let threshold = 200;\nfrom 'orders.csv' | where amount > threshold"),
    ];
    let stitched = StitchedProgram::whole_notebook(&cells);
    let raw = check_stitched(&stitched, &MockSchemas::orders());
    let diags = stitched.map_diagnostics(raw);

    assert_eq!(diags.len(), 1, "{diags:?}");
    let d = &diags[0];
    assert_eq!(d.code, DS1003);
    // Primary in cell index 3 (`let threshold = 200;`), secondary in cell index 1.
    let primary = d.primary.as_ref().unwrap().span;
    assert_eq!(primary, Span::new(FileId(3), 4, 13));
    assert_eq!(d.secondary.len(), 1);
    assert_eq!(d.secondary[0].span, Span::new(FileId(1), 4, 13));

    // UTF-16 mapping agrees on 0-based cell indexes (Markdown cells counted).
    let utf16 =
        stitched.map_diagnostics_utf16(check_stitched(&stitched, &MockSchemas::orders()), &cells);
    assert_eq!(utf16.len(), 1);
    assert_eq!(utf16[0].code, "DS1003");
    assert_eq!(utf16[0].cell_index, Some(3));
    assert_eq!(
        utf16[0].primary.as_ref().unwrap().span,
        CellUtf16Span {
            cell_index: 3,
            start: 4,
            end: 13,
            line: 1,
            column: 5,
            end_line: 1,
            end_column: 14,
        }
    );
    assert_eq!(utf16[0].secondary[0].span.cell_index, 1);
    assert_eq!(utf16[0].secondary[0].span.line, 1);
    assert_eq!(utf16[0].secondary[0].span.column, 5);
}

#[test]
fn whole_notebook_handles_markdown_only_and_empty_cells() {
    let md_only = vec![Cell::markdown("# Only prose")];
    let stitched = StitchedProgram::whole_notebook(&md_only);
    assert!(stitched.is_empty());
    assert!(check_stitched(&stitched, &MockSchemas::orders()).is_empty());

    let with_empty = vec![
        Cell::datascript("let x = 10"),
        Cell::datascript(""),
        Cell::datascript("from 'orders.csv' | where amount > x"),
    ];
    let stitched = StitchedProgram::whole_notebook(&with_empty);
    assert!(check_stitched(&stitched, &MockSchemas::orders()).is_empty());
    // Empty cell 1 still maps offset 0 forward cleanly.
    assert!(stitched.stitched_offset(FileId(1), 0).is_some());
}

#[test]
fn utf16_span_mapping_handles_multibyte_utf8_emoji_and_crlf() {
    // Line 1 has `é` (2 UTF-8 bytes, 1 UTF-16 unit) and `😀` (4 UTF-8 bytes, 2 UTF-16 units).
    // Line 2 has `['李雷']` (6 UTF-16 units, 10 UTF-8 bytes) before the type error `"é😀" + 1`.
    let cell_text = "let a = \"é😀\";\r\nfrom 'orders.csv' | extend ['李雷'] = \"é😀\" + 1";
    let cells = vec![Cell::markdown("# 😀"), Cell::datascript(cell_text)];
    let stitched = StitchedProgram::whole_notebook(&cells);
    let utf16 =
        stitched.map_diagnostics_utf16(check_stitched(&stitched, &MockSchemas::orders()), &cells);
    assert_eq!(utf16.len(), 1, "{utf16:?}");
    let d: &CellDiagnostic = &utf16[0];
    assert_eq!(d.code, "DS2003");
    assert_eq!(d.cell_index, Some(1));

    // Line 1: `let a = "é😀";\r\n` -> 9 + 1 + 2 + 4 = 16 UTF-16 units.
    // Line 2 prefix: `from 'orders.csv' | extend ` (27) + `['李雷']` (6) + ` = ` (3) = 36 UTF-16 units.
    // `"é😀"` has 1 (`"`) + 1 (`é`) + 2 (`😀`) + 1 (`"`) = 5 UTF-16 units.
    let primary = d.primary.as_ref().unwrap().span;
    assert_eq!(
        primary,
        CellUtf16Span {
            cell_index: 1,
            start: 16 + 36,
            end: 16 + 36 + 5,
            line: 2,
            column: 37,
            end_line: 2,
            end_column: 42,
        }
    );

    // JSON serialization uses camelCase keys per D-025 / WEB_UI.md §6.
    let json = serde_json::to_value(d).unwrap();
    assert_eq!(json["cellIndex"], 1);
    assert_eq!(json["primary"]["span"]["cellIndex"], 1);
    assert_eq!(json["primary"]["span"]["endLine"], 2);
    assert_eq!(json["primary"]["span"]["endColumn"], 42);
}

#[test]
fn for_cell_validates_target_index_kind_and_statement_index() {
    let cells = vec![
        Cell::markdown("# Header"),
        Cell::datascript("let x = 1;\nfrom 'orders.csv' | take 1"),
    ];
    assert_eq!(
        StitchedProgram::for_cell(&cells, 2, CellMode::Cell).unwrap_err(),
        StitchError::CellOutOfBounds { index: 2, len: 2 }
    );
    assert_eq!(
        StitchedProgram::for_cell(&cells, 0, CellMode::Cell).unwrap_err(),
        StitchError::NotDataScriptCell { index: 0 }
    );
    assert_eq!(
        StitchedProgram::for_cell(&cells, 1, CellMode::Statement { statement_index: 1 })
            .unwrap_err(),
        StitchError::StatementOutOfBounds {
            cell_index: 1,
            statement_index: 1,
            query_count: 1,
        }
    );
}

#[test]
fn ds1085_fires_once_for_upstream_let_type_error_and_points_at_reference() {
    let cells = vec![
        Cell::markdown("# Revenue"),
        Cell::datascript("let orders = 1 + \"bad\";\nlet second = 2 + \"also bad\";"),
        Cell::datascript("from orders | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 2, CellMode::Cell).unwrap();
    assert!(!stitched.has_upstream_syntax_error());
    let analysis = analyze_stitched(&stitched, &MockSchemas::orders());
    let diags = stitched.map_cell_diagnostics(&analysis);

    assert_eq!(diags.len(), 1, "{diags:?}");
    let d = &diags[0];
    assert_eq!(d.code, DS1085);
    assert_eq!(d.severity, Severity::Error);
    assert_eq!(
        d.message,
        "cannot run this cell because `orders` (cell 2) has errors"
    );
    // Primary span points at `orders` in cell 3 (`from orders | take 5`, bytes 5..11).
    let primary = d.primary.as_ref().unwrap();
    assert_eq!(primary.span, Span::new(FileId(2), 5, 11));
    // Secondary points at `let orders = 1 + "bad"` in cell 2.
    assert_eq!(d.secondary.len(), 1);
    assert_eq!(d.secondary[0].span, Span::new(FileId(1), 0, 22));
    assert_eq!(d.secondary[0].message, "`orders` is defined here");
    assert_eq!(d.help.len(), 1);
    assert_eq!(
        d.help[0].message,
        "fix the error in cell 2, then run this cell again"
    );
}

#[test]
fn unused_broken_upstream_let_does_not_block_and_compiles_cleanly() {
    let cells = vec![
        Cell::datascript(
            "let broken_scalar = 1 + \"x\";\n\
             let broken_table = from 'missing.csv' | where bad_col > 1;\n\
             let good = 100;",
        ),
        Cell::datascript("from 'orders.csv' | where amount > good | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let analysis = analyze_stitched(&stitched, &MockSchemas::orders());
    assert!(analysis.has_errors(), "upstream errors exist in analysis");
    let diags = stitched.map_cell_diagnostics(&analysis);
    assert!(
        diags.is_empty(),
        "unused broken lets must not block: {diags:?}"
    );

    let (program, warnings) = stitched
        .compile_cell(analysis)
        .expect("target cell must plan cleanly despite unused broken upstream lets");
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(program.queries.len(), 1);
}

#[test]
fn ds1085_fires_for_duplicate_upstream_let_only_when_used() {
    let cells_used = vec![
        Cell::datascript("let x = 1;"),
        Cell::datascript("let x = 2;"),
        Cell::datascript("from 'orders.csv' | where amount > x"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_used, 2, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));

    assert_eq!(diags.len(), 1, "{diags:?}");
    let d = &diags[0];
    assert_eq!(d.code, DS1085);
    assert_eq!(
        d.message,
        "cannot run this cell because `x` (cell 2) has errors"
    );
    // Primary span points at `x` in cell 3 (`from 'orders.csv' | where amount > x`, bytes 35..36).
    assert_eq!(
        d.primary.as_ref().unwrap().span,
        Span::new(FileId(2), 35, 36)
    );
    // Secondary points at the duplicate `let x = 2` in cell 2.
    assert_eq!(d.secondary[0].span, Span::new(FileId(1), 0, 9));

    // When the duplicate `let` is not used, the target cell compiles cleanly.
    let cells_unused = vec![
        Cell::datascript("let x = 1;"),
        Cell::datascript("let x = 2;"),
        Cell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_unused, 2, CellMode::Cell).unwrap();
    let analysis = analyze_stitched(&stitched, &MockSchemas::orders());
    assert!(stitched.compile_cell(analysis).is_ok());

    // Indirect use of a duplicated `let` blocks and names the chain.
    let cells_indirect = vec![
        Cell::datascript("let x = 1;"),
        Cell::datascript("let x = 2;"),
        Cell::datascript("let y = x + 1;"),
        Cell::datascript("from 'orders.csv' | where amount > y"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_indirect, 3, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `x` (cell 2) has errors (used via `y`)"
    );
    assert_eq!(
        &cells_indirect[3].text[diags[0].primary.as_ref().unwrap().span.range()],
        "y"
    );
    assert_eq!(diags[0].secondary[0].span, Span::new(FileId(1), 0, 9));

    // A duplicate `let`'s RHS referencing an unrelated broken `let` must NOT blame that unrelated
    // `let`: the active binding of `a` (cell 1) does not depend on `unrelated`.
    let cells_dup_rhs = vec![
        Cell::datascript("let unrelated = 1 + \"bad\";"),
        Cell::datascript("let a = 100;"),
        Cell::datascript("let a = unrelated + 1;"),
        Cell::datascript("from 'orders.csv' | where amount > a"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_dup_rhs, 3, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 3) has errors"
    );
}

#[test]
fn ds1085_fires_for_unsplit_upstream_cell_and_respects_document_order() {
    // Upstream cell cannot be split into statements (`)))`).
    let cells = vec![
        Cell::datascript(")))"),
        Cell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because cell 1 has a syntax error"
    );
    assert_eq!(
        diags[0].primary.as_ref().unwrap().span,
        Span::new(FileId(1), 0, 26)
    );
    assert_eq!(diags[0].secondary[0].span, Span::new(FileId(0), 0, 3));

    // Unclosed block comment hides a `let` (`DS0006`).
    let cells = vec![
        Cell::datascript("/* unclosed\nlet hidden = 1;"),
        Cell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because cell 1 has a syntax error"
    );

    // Missing `;` between two upstream `let`s (`DS0106`) blocks when `a` is used, and does not
    // block when `a` is unused (even when `b` is used).
    let cells_uses_a = vec![
        Cell::datascript("let a = 1\nlet b = 2"),
        Cell::datascript("from 'orders.csv' | where amount > a"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_uses_a, 1, CellMode::Cell).unwrap();
    assert!(!stitched.has_upstream_syntax_error());
    let diags = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 1) has errors"
    );

    let cells_uses_b = vec![
        Cell::datascript("let a = 1\nlet b = 2"),
        Cell::datascript("from 'orders.csv' | where amount > b"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_uses_b, 1, CellMode::Cell).unwrap();
    assert!(
        stitched
            .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
            .is_ok()
    );

    // Unused broken `let` in cell 1 does NOT steal the error from an unsplit syntax error in cell 2.
    let cells_unused_then_unsplit = vec![
        Cell::datascript("let first = 1 + \"x\";"),
        Cell::datascript(")))"),
        Cell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched =
        StitchedProgram::for_cell(&cells_unused_then_unsplit, 2, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because cell 2 has a syntax error"
    );

    // Used broken `let` in cell 1 DOES win over a later unsplit syntax error in cell 2.
    let cells_used_then_unsplit = vec![
        Cell::datascript("let first = 1 + \"x\";"),
        Cell::datascript(")))"),
        Cell::datascript("from 'orders.csv' | where amount > first"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_used_then_unsplit, 2, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `first` (cell 1) has errors"
    );

    // Earlier unsplit syntax error in cell 1 wins over later used semantic `let` error in cell 2.
    let cells = vec![
        Cell::datascript(")))"),
        Cell::datascript("let second = 1 + \"x\";"),
        Cell::datascript("from 'orders.csv' | where amount > second"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 2, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because cell 1 has a syntax error"
    );
}

#[test]
fn ds1085_handles_unnamed_broken_upstream_let_and_quoted_let_names() {
    // `let = 1;` has no `let` name -> falls back to "cell 1 has a syntax error".
    let cells = vec![
        Cell::datascript("let = 1;"),
        Cell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because cell 1 has a syntax error"
    );

    // Quoted `let` name `['my orders']` matches `from ['my orders']` in target cell.
    let cells = vec![
        Cell::datascript("let ['my orders'] = 1 + \"x\";"),
        Cell::datascript("from ['my orders'] | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `my orders` (cell 1) has errors"
    );
    assert_eq!(
        diags[0].primary.as_ref().unwrap().span,
        Span::new(FileId(1), 5, 18)
    );
}

#[test]
fn ds1085_does_not_fire_for_upstream_query_errors_or_upstream_warnings() {
    // Upstream cell has a valid `let` with warnings (`DS2102` + `DS2103`) AND broken queries
    // (both a semantic unknown-column error and a syntax error inside a query).
    let cells = vec![
        Cell::datascript(
            "let base = from 'orders.csv' | where true | sort by amount;\n\
             from 'orders.csv' | where unknown_col == 1;\n\
             from 'orders.csv' | where amount = 1;\n\
             from 'orders.csv' | where amount >",
        ),
        Cell::datascript("from base | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    assert!(!stitched.has_upstream_syntax_error());

    // Raw check emits the upstream warnings (DS2102, DS2103) from `let base`.
    let analysis = analyze_stitched(&stitched, &MockSchemas::orders());
    assert!(
        analysis.diagnostics.iter().any(|d| d.code == DS2102),
        "{:?}",
        analysis.diagnostics
    );
    assert!(
        analysis.diagnostics.iter().any(|d| d.code == DS2103),
        "{:?}",
        analysis.diagnostics
    );

    // `map_cell_diagnostics` drops upstream warnings and emits no `DS1085`.
    let diags = stitched.map_cell_diagnostics(&analysis);
    assert!(diags.is_empty(), "expected no diagnostics, got {diags:?}");
}

#[test]
fn target_cell_errors_and_warnings_are_reported_normally() {
    let cells = vec![
        Cell::datascript("let x = 1;"),
        Cell::datascript("let x = 2;\nfrom 'orders.csv' | where bad_col > x | sort by amount"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));

    assert!(diags.iter().all(|d| d.code != DS1085), "{diags:?}");
    let ds1003 = diags.iter().find(|d| d.code == DS1003).expect("DS1003");
    assert_eq!(ds1003.primary.as_ref().unwrap().span.file, FileId(1));
    assert_eq!(ds1003.secondary[0].span.file, FileId(0));
    assert!(diags.iter().any(|d| d.code == DS1001));
    assert!(diags.iter().any(|d| d.code == DS2103));
}

#[test]
fn statement_mode_ignores_broken_neighbouring_queries_and_preserves_local_lets() {
    let cells = vec![
        Cell::datascript("let min_amt = 10.0;"),
        Cell::datascript(
            "from 'orders.csv' | where ===;\n\
             let cap = min_amt + 5.0;\n\
             from 'orders.csv' | where amount > cap;\n\
             from 'orders.csv' | where unknown_col > 1",
        ),
    ];

    // Query index 1 (`from 'orders.csv' | where amount > cap`) succeeds cleanly even though
    // queries 0 and 2 in the same cell are broken.
    let stitched =
        StitchedProgram::for_cell(&cells, 1, CellMode::Statement { statement_index: 1 }).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.is_empty(), "{diags:?}");

    // Query index 2 still reports its own `DS1001` mapped to the right offset in cell 2.
    let stitched =
        StitchedProgram::for_cell(&cells, 1, CellMode::Statement { statement_index: 2 }).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1001);
    let span = diags[0].primary.as_ref().unwrap().span;
    assert_eq!(span.file, FileId(1));
    assert_eq!(&cells[1].text[span.range()], "unknown_col");

    // Whole-cell mode still catches the broken queries in cell 2.
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.iter().any(|d| d.code == DS0101), "{diags:?}");
    assert!(diags.iter().any(|d| d.code == DS1001), "{diags:?}");
}

#[test]
fn bindings_mode_validates_target_lets_and_ignores_half_typed_query() {
    let cells = vec![
        Cell::datascript("let base = 100;"),
        Cell::datascript(
            "let doubled = base * 2;\n\
             from 'orders.csv' | where amount >",
        ),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.is_empty(), "{diags:?}");

    // An error inside a target `let` is still caught in `Bindings` mode.
    let cells_bad = vec![
        Cell::datascript("let base = 100;"),
        Cell::datascript("let bad = base + \"oops\";\nfrom 'orders.csv' | where"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_bad, 1, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS2003);
    assert_eq!(diags[0].primary.as_ref().unwrap().span.file, FileId(1));
}

#[test]
fn ide_stitching_includes_unreferenced_upstream_lets_for_completion() {
    let cells = vec![
        Cell::markdown("# Setup"),
        Cell::datascript(
            "let orders = from 'orders.csv';\n\
             let threshold = 50;",
        ),
        Cell::datascript("from "),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 2, CellMode::Cell).unwrap();
    let src = stitched.source("<notebook>");
    let analysis = check(
        &src,
        StitchedProgram::FILE_ID,
        &MockSchemas::orders(),
        &Capabilities::full(),
    );
    let cursor = stitched
        .stitched_offset(StitchedProgram::cell_file_id(2), 5)
        .expect("cursor inside target cell") as usize;
    let completions = ide::complete(&src, &analysis, cursor);

    assert!(
        completions
            .items
            .iter()
            .any(|i| i.kind == CompletionKind::Table && i.label == "orders"),
        "expected upstream tabular let `orders` in completions: {:?}",
        completions.items
    );
    let mapped_range = stitched.map_range(completions.start, completions.end);
    assert_eq!(mapped_range, Some((FileId(2), 5, 5)));
}

#[test]
fn utf16_suggestions_and_cell_diagnostics_utf16_map_accurately() {
    // Suggestion edits (`=` -> `==` DS0110 and `sort by amount` -> `asc` DS2103) after emoji + CRLF.
    let cell_text =
        "let tag = \"é😀\";\r\nfrom 'orders.csv' | where order_id = \"😀\" | sort by amount";
    let cells = vec![Cell::markdown("# Intro"), Cell::datascript(cell_text)];
    let stitched = StitchedProgram::whole_notebook(&cells);
    let utf16 =
        stitched.map_diagnostics_utf16(check_stitched(&stitched, &MockSchemas::orders()), &cells);

    let ds0110 = utf16.iter().find(|d| d.code == "DS0110").expect("DS0110");
    assert_eq!(ds0110.cell_index, Some(1));
    let edit = &ds0110.help[0].suggestion.as_ref().unwrap().edits[0];
    assert_eq!(edit.replacement, "==");
    // Line 1: `let tag = "é😀";\r\n` -> 11 + 1 + 2 + 4 = 18 UTF-16 units.
    // Line 2: `from 'orders.csv' | where order_id ` -> 35 UTF-16 units; `=` is at 18 + 35 = 53..54.
    assert_eq!(
        edit.span,
        CellUtf16Span {
            cell_index: 1,
            start: 53,
            end: 54,
            line: 2,
            column: 36,
            end_line: 2,
            end_column: 37,
        }
    );

    let ds2103 = utf16.iter().find(|d| d.code == "DS2103").expect("DS2103");
    let sort_edit = &ds2103.help[0].suggestion.as_ref().unwrap().edits[0];
    assert_eq!(sort_edit.replacement, " asc");
    // Line 2 length: 35 + `= "` (3) + `😀` (2) + `" | sort by amount` (18) = 58 UTF-16 units.
    assert_eq!(
        sort_edit.span,
        CellUtf16Span {
            cell_index: 1,
            start: 18 + 58,
            end: 18 + 58,
            line: 2,
            column: 59,
            end_line: 2,
            end_column: 59,
        }
    );

    // `map_cell_diagnostics_utf16` maps `DS1085` primary and cross-cell secondary UTF-16 spans.
    let nb = vec![
        Cell::markdown("# 😀"),
        Cell::datascript("let x = \"😀\" + 1;"),
        Cell::datascript("from 'orders.csv' | extend tag = \"😀\" | where amount > x"),
    ];
    let stitched = StitchedProgram::for_cell(&nb, 2, CellMode::Cell).unwrap();
    let utf16 = stitched
        .map_cell_diagnostics_utf16(&analyze_stitched(&stitched, &MockSchemas::orders()), &nb);
    assert_eq!(utf16.len(), 1, "{utf16:?}");
    assert_eq!(utf16[0].code, "DS1085");
    assert_eq!(utf16[0].cell_index, Some(2));
    // `from 'orders.csv' | extend tag = "` (34) + `😀` (2) + `" | where amount > ` (19) = 55.
    assert_eq!(
        utf16[0].primary.as_ref().unwrap().span,
        CellUtf16Span {
            cell_index: 2,
            start: 55,
            end: 56,
            line: 1,
            column: 56,
            end_line: 1,
            end_column: 57,
        }
    );
    // Secondary label points to `let x = "😀" + 1` in cell index 1 (9 + 2 + 5 = 16 UTF-16 units).
    assert_eq!(
        utf16[0].secondary[0].span,
        CellUtf16Span {
            cell_index: 1,
            start: 0,
            end: 16,
            line: 1,
            column: 1,
            end_line: 1,
            end_column: 17,
        }
    );
}

#[test]
fn statement_mode_ignores_trailing_lets_and_preserves_adjacent_missing_semicolon() {
    // A broken `let` below the selected query cannot be in scope for it and must not block it.
    let cells = vec![Cell::datascript(
        "from 'orders.csv' | take 1;\n\
         let broken_below = 1 + \"x\";",
    )];
    let stitched =
        StitchedProgram::for_cell(&cells, 0, CellMode::Statement { statement_index: 0 }).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.is_empty(), "{diags:?}");

    // Adjacent included statements without `;` still report `DS0106` in both `Statement` and `Bindings`.
    let missing_semi_stmt = vec![Cell::datascript("let a = 1\nfrom 'orders.csv' | take 1")];
    let stitched = StitchedProgram::for_cell(
        &missing_semi_stmt,
        0,
        CellMode::Statement { statement_index: 0 },
    )
    .unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.iter().any(|d| d.code == DS0106), "{diags:?}");

    let missing_semi_bindings = vec![Cell::datascript("let a = 1\nlet b = 2")];
    let stitched =
        StitchedProgram::for_cell(&missing_semi_bindings, 0, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.iter().any(|d| d.code == DS0106), "{diags:?}");
}

#[test]
fn ds1085_catches_ds0153_after_upstream_tabular_let_only_when_used() {
    let cells_used = vec![
        Cell::datascript("let a = from 'orders.csv' | project amount from 'customers.csv'"),
        Cell::datascript("from a | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_used, 1, CellMode::Cell).unwrap();
    assert!(!stitched.has_upstream_syntax_error());
    let diags = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 1) has errors"
    );

    let cells_unused = vec![
        Cell::datascript("let a = from 'orders.csv' | project amount from 'customers.csv'"),
        Cell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_unused, 1, CellMode::Cell).unwrap();
    assert!(
        stitched
            .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
            .is_ok()
    );
}

#[test]
fn ds1085_works_in_statement_bindings_empty_cell_and_alongside_target_errors() {
    // `Statement` mode: excluded query 0 references `broken`, selected query 1 does not ->
    // query 1 compiles cleanly without `DS1085`, while query 0 still emits `DS1085`.
    let cells = vec![
        Cell::datascript("let broken = 1 + \"x\";"),
        Cell::datascript(
            "from 'orders.csv' | where amount > broken;\n\
             from 'customers.csv' | take 1",
        ),
    ];
    let stitched =
        StitchedProgram::for_cell(&cells, 1, CellMode::Statement { statement_index: 1 }).unwrap();
    assert!(
        stitched
            .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
            .is_ok()
    );

    let stitched_q0 =
        StitchedProgram::for_cell(&cells, 1, CellMode::Statement { statement_index: 0 }).unwrap();
    let diags =
        stitched_q0.map_cell_diagnostics(&analyze_stitched(&stitched_q0, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        &cells[1].text[diags[0].primary.as_ref().unwrap().span.range()],
        "broken"
    );

    // `Bindings` mode: target `let` references `broken` -> primary points at `broken`.
    let cells_b = vec![
        Cell::datascript("let broken = 1 + \"x\";"),
        Cell::datascript("let y = broken + 1;\nfrom 'orders.csv' | where"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_b, 1, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        &cells_b[1].text[diags[0].primary.as_ref().unwrap().span.range()],
        "broken"
    );

    // Empty target cell behind an unsplit upstream cell still gets a valid empty primary span.
    let cells_empty_unsplit = vec![Cell::datascript(")))"), Cell::datascript("")];
    let stitched = StitchedProgram::for_cell(&cells_empty_unsplit, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].primary.as_ref().unwrap().span,
        Span::empty(FileId(1), 0)
    );

    // Simultaneous broken upstream `let` + upstream warning + target-cell error:
    // keeps target error alongside one `DS1085`, drops upstream error and upstream warning.
    let cells_both = vec![
        Cell::datascript(
            "let warn_t = from 'orders.csv' | where true;\n\
             let broken = 1 + \"x\";",
        ),
        Cell::datascript("from 'orders.csv' | where bad_col > broken"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_both, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    let codes: Vec<_> = diags.iter().map(|d| d.code).collect();
    assert_eq!(codes, [DS1085, DS1001], "{diags:?}");
}

#[test]
fn ds1085_respects_binder_lookup_order_across_positions() {
    // Non-`let` positions (join key after `on`, render column prop, callee, field, column
    // shadowing a broken `let`) must NOT emit `DS1085`.
    let non_blocking = [
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | join 'customers.csv' on x",
        ),
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | render barchart with (xcolumn = x)",
        ),
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | extend y = x(1)",
        ),
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | extend y = amount.x",
        ),
        // Column `amount` wins over broken `let amount` in row expressions and `distinct`.
        (
            "let amount = 1 + \"bad\";",
            "from 'orders.csv' | where amount > 10 | project amount",
        ),
        (
            "let amount = 1 + \"bad\";",
            "from 'orders.csv' | distinct amount",
        ),
        (
            "let amount = 1 + \"bad\";",
            "from 'orders.csv' | project-away amount",
        ),
        (
            "let amount = 1 + \"bad\";",
            "from 'orders.csv' | project-rename total = amount",
        ),
        // Earlier `extend` item creates column `x`, which shadows broken `let x` in later item.
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | extend x = 1, y = x + 1",
        ),
    ];

    for (upstream, target) in non_blocking {
        let cells = vec![Cell::datascript(upstream), Cell::datascript(target)];
        let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
        let diags =
            stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
        assert!(
            diags.iter().all(|d| d.code != DS1085),
            "did not expect DS1085 for target `{target}`: {diags:?}"
        );
    }

    // Real `let` positions MUST emit `DS1085` pointing at the exact identifier span.
    let blocking = [
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | join x on customer_id",
            "x",
        ),
        ("let x = 1 + \"bad\";", "from 'orders.csv' | union x", "x"),
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | render barchart with (title = x)",
            "x",
        ),
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | render barchart with (ymin = x)",
            "x",
        ),
        ("let x = 1 + \"bad\";", "from 'orders.csv' | take x", "x"),
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | top x by amount desc",
            "x",
        ),
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | extend y = abs(x)",
            "x",
        ),
        ("let x = 1 + \"bad\";", "from read_csv(x) | take 1", "x"),
        (
            "let x = 1 + \"bad\";",
            "from read_csv('orders.csv', delimiter = x) | take 1",
            "x",
        ),
        // Constant position (`take amount`) resolves to `let amount` even though column `amount`
        // exists, and points at `take`'s `amount`, not `where`'s `amount`.
        (
            "let amount = 1 + \"bad\";",
            "from 'orders.csv' | where amount > 10 | take amount",
            "amount",
        ),
        // Under unknown columns (`missing.csv`), `let` wins over unknown columns.
        (
            "let x = 1 + \"bad\";",
            "from 'missing.csv' | where amount > x",
            "x",
        ),
    ];

    for (upstream, target, expected_snippet) in blocking {
        let cells = vec![Cell::datascript(upstream), Cell::datascript(target)];
        let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
        let diags =
            stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
        let ds1085 = diags
            .iter()
            .find(|d| d.code == DS1085)
            .unwrap_or_else(|| panic!("expected DS1085 for target `{target}`, got {diags:?}"));
        let span = ds1085.primary.as_ref().unwrap().span;
        assert_eq!(&target[span.range()], expected_snippet, "target: {target}");
        if target.contains("| take amount") {
            assert_eq!(
                span.start as usize,
                target.rfind("amount").unwrap(),
                "must point at `take amount`, not `where amount`"
            );
        }
    }
}

#[test]
fn ds1085_tracks_indirect_chains_and_tie_breaks_deterministically() {
    // 2-hop chain across scalar and tabular upstream `let`s: `c` -> `b` -> `a` (broken in cell 1).
    let cells = vec![
        Cell::datascript("let a = 1 + \"bad\";"),
        Cell::datascript("let b = a + 1;"),
        Cell::datascript("let c = from 'orders.csv' | where amount > b;"),
        Cell::datascript("from c | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 3, CellMode::Cell).unwrap();
    let diags = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert_eq!(diags.len(), 1, "{diags:?}");
    let d = &diags[0];
    assert_eq!(d.code, DS1085);
    assert_eq!(
        d.message,
        "cannot run this cell because `a` (cell 1) has errors (used via `c` -> `b`)"
    );
    assert_eq!(
        &cells[3].text[d.primary.as_ref().unwrap().span.range()],
        "c"
    );
    assert_eq!(d.primary.as_ref().unwrap().message, "depends on broken `a`");
    assert_eq!(d.secondary[0].span, Span::new(FileId(0), 0, 17));
    assert_eq!(d.secondary[0].message, "`a` is defined here");
    assert_eq!(
        d.help[0].message,
        "fix the error in cell 1, then run this cell again"
    );

    // Direct reference beats indirect reference to the same broken root cause.
    let cells_direct_wins = vec![
        Cell::datascript("let a = 1 + \"bad\";"),
        Cell::datascript("let b = a + 1;"),
        Cell::datascript("from 'orders.csv' | where amount > b and amount > a"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_direct_wins, 2, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 1) has errors"
    );
    assert_eq!(
        &cells_direct_wins[2].text[diags[0].primary.as_ref().unwrap().span.range()],
        "a"
    );

    // Diamond dependency picks shortest chain (`c` -> `a`, not `c` -> `b` -> `a`).
    let cells_diamond = vec![
        Cell::datascript("let a = 1 + \"bad\";"),
        Cell::datascript("let b = a + 1;"),
        Cell::datascript("let c = b + a;"),
        Cell::datascript("from 'orders.csv' | where amount > c"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_diamond, 3, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 1) has errors (used via `c`)"
    );

    // Column shadowing inside an intermediate upstream `let` breaks the dependency chain.
    let cells_shadowed_upstream = vec![
        Cell::datascript("let amount = 1 + \"bad\";"),
        Cell::datascript("let big = from 'orders.csv' | where amount > 10;"),
        Cell::datascript("from big | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_shadowed_upstream, 2, CellMode::Cell).unwrap();
    assert!(
        stitched
            .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
            .is_ok()
    );

    // Non-error-typed broken upstream `let` (e.g. `DS4004` constant arg error, or broken tabular
    // `let` with known columns) still blocks both direct and indirect users.
    let cells_typed_err = vec![
        Cell::datascript("let bad_part = datetime_part('bogus', datetime(2024-01-01));"),
        Cell::datascript("let wrapped = bad_part + 1;"),
        Cell::datascript("from 'orders.csv' | where amount > wrapped"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_typed_err, 2, CellMode::Cell).unwrap();
    let diags = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `bad_part` (cell 1) has errors (used via `wrapped`)"
    );

    let cells_broken_table_chain = vec![
        Cell::datascript("let t1 = from 'orders.csv' | where amount > \"bad\";"),
        Cell::datascript("let t2 = from t1 | take 10;"),
        Cell::datascript("from t2 | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_broken_table_chain, 2, CellMode::Cell).unwrap();
    let diags = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `t1` (cell 1) has errors (used via `t2`)"
    );
}

#[test]
fn markdown_only_whole_notebook_does_not_attribute_locationless_diagnostics_to_markdown_cell() {
    let cells = vec![Cell::markdown("# Only prose")];
    let stitched = StitchedProgram::whole_notebook(&cells);
    let ds0004 = Diagnostic::warning(DS0004, "program has no query to run")
        .in_file(StitchedProgram::FILE_ID);
    let utf16 = stitched.map_diagnostics_utf16(vec![ds0004], &cells);
    assert_eq!(utf16.len(), 1);
    assert_eq!(utf16[0].code, "DS0004");
    assert_eq!(utf16[0].cell_index, None);
}

#[test]
fn into_run_plan_distinguishes_execute_from_check_only() {
    // Clean upstream, semantic error inside a stitched `let`, or per-`let` boundary `DS0106` ->
    // `Execute` (`compile_cell` / `Session::start_cell` enforces precise blocking).
    for upstream in [
        "let a = 1 + \"x\";",
        "let a = 1\nfrom 'orders.csv' | take 1",
    ] {
        let cells = vec![
            Cell::datascript(upstream),
            Cell::datascript("from 'orders.csv' | take 1"),
        ];
        let plan = StitchedProgram::for_cell(&cells, 1, CellMode::Cell)
            .unwrap()
            .into_run_plan();
        assert!(
            matches!(plan, CellRunPlan::Execute(_)),
            "expected Execute for upstream: {upstream}"
        );
    }

    // Unsplit upstream cell (`)))`) or unclosed block comment (`DS0006`) -> `CheckOnly` so
    // callers never execute a cell behind an unparseable upstream cell (D-067).
    for upstream in [")))", "/* unclosed\nlet hidden = 1;"] {
        let cells = vec![
            Cell::datascript(upstream),
            Cell::datascript("from 'orders.csv' | take 1"),
        ];
        let plan = StitchedProgram::for_cell(&cells, 1, CellMode::Cell)
            .unwrap()
            .into_run_plan();
        let CellRunPlan::CheckOnly(stitched) = plan else {
            panic!("expected CheckOnly for upstream: {upstream}");
        };
        let diags =
            stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
        assert_eq!(diags.len(), 1, "{upstream}: {diags:?}");
        assert_eq!(diags[0].code, DS1085, "{upstream}: {diags:?}");
    }
}

#[test]
fn verbatim_gaps_between_adjacent_included_statements_report_stray_tokens() {
    let cells = vec![Cell::datascript("let a = 1;\n);\nlet b = a")];
    let stitched = StitchedProgram::for_cell(&cells, 0, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(&analyze_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.iter().any(|d| d.code == DS0112), "{diags:?}");
}

#[test]
fn in_scope_lets_summarizes_scalar_tabular_and_broken_bindings_per_cell() {
    let mut schemas = MockSchemas::orders();
    schemas.tables.insert(
        "raw.parquet".to_string(),
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("payload", DataType::Binary, true),
        ])),
    );

    let cells = vec![
        Cell::markdown("# Revenue notebook"),
        Cell::datascript("let min_amount = 100;\nlet neg = -5;\nlet path = 'orders.csv';"),
        Cell::markdown("Filter orders"),
        Cell::datascript(
            "let big = from path | where amount > min_amount | project order_id, amount;\n\
             let computed = min_amount + 1;",
        ),
        Cell::datascript(
            "let raw = from 'raw.parquet';\n\
             let bad_scalar = 1 + 'nope';\n\
             let bad_table = from 'missing.csv';\n\
             let min_amount = 999;\n\
             from big | take 5",
        ),
    ];

    let stitched = StitchedProgram::whole_notebook(&cells);
    let src = stitched.source("<notebook>");
    let analysis = check(
        &src,
        StitchedProgram::FILE_ID,
        &schemas,
        &Capabilities::full(),
    );
    let scopes = stitched.in_scope_lets(&analysis, &cells);
    assert_eq!(scopes.len(), cells.len());

    // Markdown cells have no DataScript scope.
    assert!(scopes[0].is_empty());
    assert!(scopes[2].is_empty());

    // Cell 1 sees its own scalar lets with types and constant values.
    assert_eq!(
        scopes[1],
        vec![
            LetSummary {
                name: "min_amount".into(),
                kind: LetSummaryKind::Scalar,
                cell_index: 1,
                ty: Some("long".into()),
                value: Some("100".into()),
                columns: None,
            },
            LetSummary {
                name: "neg".into(),
                kind: LetSummaryKind::Scalar,
                cell_index: 1,
                ty: Some("long".into()),
                value: Some("-5".into()),
                columns: None,
            },
            LetSummary {
                name: "path".into(),
                kind: LetSummaryKind::Scalar,
                cell_index: 1,
                ty: Some("string".into()),
                value: Some("\"orders.csv\"".into()),
                columns: None,
            },
        ]
    );

    // Cell 3 sees cell 1's lets plus its own tabular & computed scalar lets.
    assert_eq!(scopes[3].len(), 5);
    assert_eq!(
        scopes[3][3],
        LetSummary {
            name: "big".into(),
            kind: LetSummaryKind::Table,
            cell_index: 3,
            ty: None,
            value: None,
            columns: Some(vec![
                LetColumn {
                    name: "order_id".into(),
                    ty: "string".into(),
                    arrow_type: None,
                },
                LetColumn {
                    name: "amount".into(),
                    ty: "real".into(),
                    arrow_type: None,
                },
            ]),
        }
    );
    assert_eq!(
        scopes[3][4],
        LetSummary {
            name: "computed".into(),
            kind: LetSummaryKind::Scalar,
            cell_index: 3,
            ty: Some("long".into()),
            value: None,
            columns: None,
        }
    );

    // Cell 4 adds projection-only Arrow columns, broken scalar/table lets, and skips duplicate
    // `min_amount` (which triggered DS1003).
    assert_eq!(scopes[4].len(), 8);
    assert_eq!(
        scopes[4][5],
        LetSummary {
            name: "raw".into(),
            kind: LetSummaryKind::Table,
            cell_index: 4,
            ty: None,
            value: None,
            columns: Some(vec![
                LetColumn {
                    name: "id".into(),
                    ty: "long".into(),
                    arrow_type: None,
                },
                LetColumn {
                    name: "payload".into(),
                    ty: "Binary".into(),
                    arrow_type: Some("Binary".into()),
                },
            ]),
        }
    );
    assert_eq!(
        scopes[4][6],
        LetSummary {
            name: "bad_scalar".into(),
            kind: LetSummaryKind::Scalar,
            cell_index: 4,
            ty: None,
            value: None,
            columns: None,
        }
    );
    assert_eq!(
        scopes[4][7],
        LetSummary {
            name: "bad_table".into(),
            kind: LetSummaryKind::Table,
            cell_index: 4,
            ty: None,
            value: None,
            columns: None,
        }
    );
    // Only the original `min_amount` from cell 1 appears.
    assert_eq!(
        scopes[4]
            .iter()
            .filter(|s| s.name == "min_amount")
            .map(|s| s.cell_index)
            .collect::<Vec<_>>(),
        vec![1]
    );
}

#[test]
fn in_scope_lets_handles_empty_and_markdown_only_notebooks() {
    let empty: Vec<Cell> = Vec::new();
    let stitched = StitchedProgram::whole_notebook(&empty);
    let analysis = check(
        &stitched.source("<empty>"),
        StitchedProgram::FILE_ID,
        &MockSchemas::orders(),
        &Capabilities::full(),
    );
    assert!(stitched.in_scope_lets(&analysis, &empty).is_empty());

    let md = vec![Cell::markdown("# Only prose")];
    let stitched = StitchedProgram::whole_notebook(&md);
    let analysis = check(
        &stitched.source("<md>"),
        StitchedProgram::FILE_ID,
        &MockSchemas::orders(),
        &Capabilities::full(),
    );
    assert_eq!(stitched.in_scope_lets(&analysis, &md), vec![vec![]]);
}

#[test]
fn in_scope_lets_handles_const_unary_aliases_quoted_names_and_error_fallback() {
    let cells = vec![
        Cell::datascript(
            "let a = 5;\n\
             let b = a;\n\
             let c = -a;\n\
             let d = -1.5;\n\
             let e = -1h;\n\
             let f = not true;\n\
             let n = -long(null);\n\
             let ['my var'] = 42;",
        ),
        Cell::datascript("let tbl = from 'orders.csv';\nfrom tbl | take 1"),
    ];

    let stitched = StitchedProgram::whole_notebook(&cells);
    let mut analysis = check(
        &stitched.source("<consts>"),
        StitchedProgram::FILE_ID,
        &MockSchemas::orders(),
        &Capabilities::full(),
    );
    let scopes = stitched.in_scope_lets(&analysis, &cells);
    assert_eq!(scopes.len(), 2);

    let cell0: Vec<(&str, LetSummaryKind, Option<&str>, Option<&str>)> = scopes[0]
        .iter()
        .map(|s| (s.name.as_str(), s.kind, s.ty.as_deref(), s.value.as_deref()))
        .collect();
    assert_eq!(
        cell0,
        vec![
            ("a", LetSummaryKind::Scalar, Some("long"), Some("5")),
            ("b", LetSummaryKind::Scalar, Some("long"), Some("5")),
            ("c", LetSummaryKind::Scalar, Some("long"), Some("-5")),
            ("d", LetSummaryKind::Scalar, Some("real"), Some("-1.5")),
            ("e", LetSummaryKind::Scalar, Some("timespan"), Some("-1h")),
            ("f", LetSummaryKind::Scalar, Some("bool"), Some("false")),
            ("n", LetSummaryKind::Scalar, Some("long"), Some("null")),
            ("my var", LetSummaryKind::Scalar, Some("long"), Some("42")),
        ]
    );

    // Force `tbl` to `LetValue::Error` to directly exercise the lazy AST fallback recovering
    // `LetSummaryKind::Table` from syntax.
    for stmt in &mut analysis.hir.statements {
        if let crate::hir::Statement::Let(b) = stmt
            && b.name == "tbl"
        {
            b.value = crate::hir::LetValue::Error;
        }
    }
    let scopes_err = stitched.in_scope_lets(&analysis, &cells);
    let broken_t = scopes_err[1].last().unwrap();
    assert_eq!(
        broken_t,
        &LetSummary {
            name: "tbl".into(),
            kind: LetSummaryKind::Table,
            cell_index: 1,
            ty: None,
            value: None,
            columns: None,
        }
    );
}

#[test]
fn many_unused_upstream_errors_do_not_starve_used_let_or_target_diagnostics() {
    // 55 unused broken upstream `let`s exceed `MAX_ERRORS_PER_FILE` (50).
    let mut unused = String::new();
    for i in 0..55 {
        unused.push_str(&format!("let unused_{i} = 1 + \"x\";\n"));
    }

    // (a) A used broken upstream `let` past error #50 (both `LetEntry::Error` and typed `DS4004`)
    //     must still emit `DS1085` (never `DS9001` or silent execution).
    for (used_decl, used_name) in [
        ("let late_err = 1 + \"x\";", "late_err"),
        (
            "let late_typed = datetime_part('bogus', datetime(2024-01-01));",
            "late_typed",
        ),
    ] {
        let cells = vec![
            Cell::datascript(format!("{unused}{used_decl}")),
            Cell::datascript(format!("from 'orders.csv' | where amount > {used_name}")),
        ];
        let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
        let analysis = analyze_stitched(&stitched, &MockSchemas::orders());
        // Live/raw `analysis.diagnostics` stays capped at MAX_ERRORS_PER_FILE.
        assert_eq!(
            analysis.diagnostics.iter().filter(|d| d.is_error()).count(),
            MAX_ERRORS_PER_FILE
        );
        let errs = stitched.compile_cell(analysis).unwrap_err();
        assert_eq!(errs.len(), 1, "{used_name}: {errs:?}");
        assert_eq!(errs[0].code, DS1085, "{used_name}: {errs:?}");
        assert!(
            errs[0].message.contains(&format!("`{used_name}` (cell 1)")),
            "{}",
            errs[0].message
        );
    }

    // (b) Target-cell errors past upstream error #50 must still be reported (never dropped or
    //     turned into `DS9001`, and never executed).
    let cells_target_err = vec![
        Cell::datascript(unused.clone()),
        Cell::datascript(
            "from 'orders.csv' | where unknown_col > datetime_part('bogus', datetime(2024-01-01))",
        ),
    ];
    let stitched = StitchedProgram::for_cell(&cells_target_err, 1, CellMode::Cell).unwrap();
    let errs = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    let codes: Vec<_> = errs.iter().map(|d| d.code).collect();
    assert_eq!(codes, [DS1001, DS4004], "{errs:?}");

    // (c) Clean target cell behind 55 unused broken upstream `let`s still compiles cleanly.
    let cells_clean = vec![
        Cell::datascript(unused),
        Cell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_clean, 1, CellMode::Cell).unwrap();
    assert!(
        stitched
            .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
            .is_ok()
    );
}

#[test]
fn unused_upstream_ds0100_too_deep_does_not_leak_parser_state_into_target_cell() {
    let deep = format!("let deep = {}1{};", "(".repeat(270), ")".repeat(270));

    // Unclosed `(` in target cell must still report `DS0112` (not silenced by upstream `too_deep`).
    let cells_unclosed = vec![
        Cell::datascript(deep.clone()),
        Cell::datascript("from 'orders.csv' | where (amount > 1"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_unclosed, 1, CellMode::Cell).unwrap();
    let errs = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert!(
        errs.iter().any(|d| d.code == DS0112),
        "expected DS0112 in target cell after upstream DS0100, got {errs:?}"
    );
    assert!(errs.iter().all(|d| d.code != DS1085), "{errs:?}");

    // `dynamic([1, 2, 3])` in target cell must still parse and compile cleanly without truncation.
    let cells_dyn = vec![
        Cell::datascript(deep),
        Cell::datascript("from 'orders.csv' | extend d = dynamic([1, 2, 3]) | take 1"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_dyn, 1, CellMode::Cell).unwrap();
    let analysis = analyze_stitched(&stitched, &MockSchemas::orders());
    let (program, warnings) = stitched
        .compile_cell(analysis)
        .expect("dynamic literal must compile cleanly after unused upstream DS0100");
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(program.queries.len(), 1);
    assert!(
        program.explain().contains("[1,2,3]"),
        "dynamic literal was truncated: {}",
        program.explain()
    );
}

#[test]
fn ds1085_edge_cases_local_lets_const_exprs_duplicates_and_broken_recovery() {
    // 1. Target-cell local `let` referencing a broken upstream `let` (directly and via chain).
    let cells_local_direct = vec![
        Cell::datascript("let a = 1 + \"bad\";"),
        Cell::datascript("let local_b = a + 1;\nfrom 'orders.csv' | where amount > local_b"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_local_direct, 1, CellMode::Cell).unwrap();
    let diags = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 1) has errors"
    );
    let primary = diags[0].primary.as_ref().unwrap().span;
    assert_eq!(primary.file, FileId(1));
    assert_eq!(&cells_local_direct[1].text[primary.range()], "a");

    let cells_local_indirect = vec![
        Cell::datascript("let a = 1 + \"bad\";"),
        Cell::datascript("let b = a + 1;"),
        Cell::datascript("let local_c = b + 1;\nfrom 'orders.csv' | where amount > local_c"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_local_indirect, 2, CellMode::Cell).unwrap();
    let diags = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 1) has errors (used via `b`)"
    );
    let primary = diags[0].primary.as_ref().unwrap().span;
    assert_eq!(primary.file, FileId(2));
    assert_eq!(&cells_local_indirect[2].text[primary.range()], "b");

    // 2. Non-`NameRef` constant expressions (`take -bad`, `ymin = -bad`) and parenthesized
    //    source `from (bad)`.
    for target in [
        "from 'orders.csv' | take -bad",
        "from 'orders.csv' | render linechart with (ymin = -bad)",
        "from (bad) | take 1",
    ] {
        let cells = vec![
            Cell::datascript("let bad = 1 + \"x\";"),
            Cell::datascript(target),
        ];
        let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
        let diags = stitched
            .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
            .unwrap_err();
        let ds1085 = diags
            .iter()
            .find(|d| d.code == DS1085)
            .unwrap_or_else(|| panic!("expected DS1085 for `{target}`, got {diags:?}"));
        assert_eq!(
            &target[ds1085.primary.as_ref().unwrap().span.range()],
            "bad",
            "target: {target}"
        );
    }

    // 3. Target-cell `DS1003` duplicating an unused broken upstream `let` emits only `DS1003`
    //    (with secondary label in cell 1) and no `DS1085`.
    let cells_target_dup = vec![
        Cell::datascript("let a = 1 + \"x\";"),
        Cell::datascript("let a = 10;\nfrom 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_target_dup, 1, CellMode::Cell).unwrap();
    let diags = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1003);
    assert_eq!(diags[0].secondary[0].span.file, FileId(0));

    // 4. Duplicate upstream `let` declared *after* an intermediate `let` used it still blocks
    //    downstream users of that intermediate `let`.
    let cells_late_dup = vec![
        Cell::datascript("let a = 1;"),
        Cell::datascript("let b = a + 1;"),
        Cell::datascript("let a = 2;"),
        Cell::datascript("from 'orders.csv' | where amount > b"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_late_dup, 3, CellMode::Cell).unwrap();
    let diags = stitched
        .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
        .unwrap_err();
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 3) has errors (used via `b`)"
    );

    // 5. Speculative broken-node recovery (`extend` / `join` with a non-empty syntax error token
    //    inside the operator) truncates `let_refs` alongside diagnostics per D-038, reporting
    //    only the target syntax error.
    for target in [
        "from 'orders.csv' | extend x = bad, ,",
        "from 'orders.csv' | join bad on ,",
    ] {
        let cells_broken_op = vec![
            Cell::datascript("let bad = 1 + \"x\";"),
            Cell::datascript(target),
        ];
        let stitched = StitchedProgram::for_cell(&cells_broken_op, 1, CellMode::Cell).unwrap();
        let diags = stitched
            .compile_cell(analyze_stitched(&stitched, &MockSchemas::orders()))
            .unwrap_err();
        assert!(
            diags.iter().any(|d| d.code == DS0101),
            "{target}: {diags:?}"
        );
        assert!(
            diags.iter().all(|d| d.code != DS1085),
            "{target}: {diags:?}"
        );
    }
}

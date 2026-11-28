use std::collections::BTreeMap;
use std::sync::Arc;

use arrow_schema::{DataType, Field, Schema};
use datascript_diagnostics::codes::{
    DS0004, DS0101, DS0106, DS0112, DS1001, DS1003, DS1085, DS2003, DS2102, DS2103,
};
use datascript_diagnostics::{Diagnostic, FileId, Severity, Span};

use crate::ide::{self, CompletionKind};
use crate::source::{SchemaLookup, SchemaProvider, SourceRef};
use crate::stitch::{
    CellDiagnostic, CellMode, CellRunPlan, CellUtf16Span, NotebookCell, StitchError,
    StitchedProgram,
};
use crate::{Capabilities, check};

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
                Field::new("orderId", DataType::Utf8, false),
                Field::new("customerId", DataType::Utf8, false),
                Field::new("amount", DataType::Float64, false),
            ])),
        );
        tables.insert(
            "customers.csv".to_string(),
            Arc::new(Schema::new(vec![
                Field::new("customerId", DataType::Utf8, false),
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

fn check_stitched(stitched: &StitchedProgram, schemas: &dyn SchemaProvider) -> Vec<Diagnostic> {
    let src = stitched.source("<notebook>");
    check(
        &src,
        StitchedProgram::FILE_ID,
        schemas,
        &Capabilities::full(),
    )
    .diagnostics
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
        NotebookCell::markdown("# Title\nIntro prose."),
        NotebookCell::datascript("let threshold = 100 // trailing comment"),
        NotebookCell::markdown("More notes"),
        NotebookCell::datascript(
            "let threshold = 200;\nfrom 'orders.csv' | where amount > threshold",
        ),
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
    let md_only = vec![NotebookCell::markdown("# Only prose")];
    let stitched = StitchedProgram::whole_notebook(&md_only);
    assert!(stitched.is_empty());
    assert!(check_stitched(&stitched, &MockSchemas::orders()).is_empty());

    let with_empty = vec![
        NotebookCell::datascript("let x = 10"),
        NotebookCell::datascript(""),
        NotebookCell::datascript("from 'orders.csv' | where amount > x"),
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
    let cells = vec![
        NotebookCell::markdown("# 😀"),
        NotebookCell::datascript(cell_text),
    ];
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
        NotebookCell::markdown("# Header"),
        NotebookCell::datascript("let x = 1;\nfrom 'orders.csv' | take 1"),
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
        NotebookCell::markdown("# Revenue"),
        NotebookCell::datascript("let orders = 1 + \"bad\";\nlet second = 2 + \"also bad\";"),
        NotebookCell::datascript("from orders | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 2, CellMode::Cell).unwrap();
    assert!(!stitched.has_upstream_syntax_error());
    let raw = check_stitched(&stitched, &MockSchemas::orders());
    let diags = stitched.map_cell_diagnostics(raw);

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
fn ds1085_falls_back_to_first_statement_when_unreferenced() {
    let cells = vec![
        NotebookCell::datascript("let broken = 1 + \"x\";"),
        NotebookCell::datascript("from 'orders.csv' | take 5;\nfrom 'customers.csv' | take 1"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));

    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `broken` (cell 1) has errors"
    );
    // Falls back to cell 2's first statement (`from 'orders.csv' | take 5`, bytes 0..26).
    assert_eq!(
        diags[0].primary.as_ref().unwrap().span,
        Span::new(FileId(1), 0, 26)
    );
}

#[test]
fn ds1085_fires_for_duplicate_upstream_let_ds1003() {
    let cells = vec![
        NotebookCell::datascript("let x = 1;"),
        NotebookCell::datascript("let x = 2;"),
        NotebookCell::datascript("from 'orders.csv' | where amount > x"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 2, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));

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
}

#[test]
fn ds1085_fires_for_unsplit_upstream_cell_and_respects_document_order() {
    // Upstream cell cannot be split into statements (`)))`).
    let cells = vec![
        NotebookCell::datascript(")))"),
        NotebookCell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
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
        NotebookCell::datascript("/* unclosed\nlet hidden = 1;"),
        NotebookCell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because cell 1 has a syntax error"
    );

    // Missing `;` between two upstream `let`s (`DS0106`) still blocks and names the first `let`.
    let cells = vec![
        NotebookCell::datascript("let a = 1\nlet b = 2"),
        NotebookCell::datascript("from 'orders.csv' | where amount > a"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 1) has errors"
    );

    // Earlier semantic `let` error in cell 1 wins over later unsplit syntax error in cell 2.
    let cells = vec![
        NotebookCell::datascript("let first = 1 + \"x\";"),
        NotebookCell::datascript(")))"),
        NotebookCell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 2, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `first` (cell 1) has errors"
    );

    // Earlier unsplit syntax error in cell 1 wins over later semantic `let` error in cell 2.
    let cells = vec![
        NotebookCell::datascript(")))"),
        NotebookCell::datascript("let second = 1 + \"x\";"),
        NotebookCell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 2, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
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
        NotebookCell::datascript("let = 1;"),
        NotebookCell::datascript("from 'orders.csv' | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because cell 1 has a syntax error"
    );

    // Quoted `let` name `['my orders']` matches `from ['my orders']` in target cell.
    let cells = vec![
        NotebookCell::datascript("let ['my orders'] = 1 + \"x\";"),
        NotebookCell::datascript("from ['my orders'] | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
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
        NotebookCell::datascript(
            "let base = from 'orders.csv' | where true | sort by amount;\n\
             from 'orders.csv' | where unknown_col == 1;\n\
             from 'orders.csv' | where amount = 1;\n\
             from 'orders.csv' | where amount >",
        ),
        NotebookCell::datascript("from base | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    assert!(!stitched.has_upstream_syntax_error());

    // Raw check emits the upstream warnings (DS2102, DS2103) from `let base`.
    let raw = check_stitched(&stitched, &MockSchemas::orders());
    assert!(raw.iter().any(|d| d.code == DS2102), "{raw:?}");
    assert!(raw.iter().any(|d| d.code == DS2103), "{raw:?}");

    // `map_cell_diagnostics` drops upstream warnings and emits no `DS1085`.
    let diags = stitched.map_cell_diagnostics(raw);
    assert!(diags.is_empty(), "expected no diagnostics, got {diags:?}");
}

#[test]
fn target_cell_errors_and_warnings_are_reported_normally() {
    let cells = vec![
        NotebookCell::datascript("let x = 1;"),
        NotebookCell::datascript(
            "let x = 2;\nfrom 'orders.csv' | where bad_col > x | sort by amount",
        ),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));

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
        NotebookCell::datascript("let min_amt = 10.0;"),
        NotebookCell::datascript(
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
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.is_empty(), "{diags:?}");

    // Query index 2 still reports its own `DS1001` mapped to the right offset in cell 2.
    let stitched =
        StitchedProgram::for_cell(&cells, 1, CellMode::Statement { statement_index: 2 }).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1001);
    let span = diags[0].primary.as_ref().unwrap().span;
    assert_eq!(span.file, FileId(1));
    assert_eq!(&cells[1].text[span.range()], "unknown_col");

    // Whole-cell mode still catches the broken queries in cell 2.
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.iter().any(|d| d.code == DS0101), "{diags:?}");
    assert!(diags.iter().any(|d| d.code == DS1001), "{diags:?}");
}

#[test]
fn bindings_mode_validates_target_lets_and_ignores_half_typed_query() {
    let cells = vec![
        NotebookCell::datascript("let base = 100;"),
        NotebookCell::datascript(
            "let doubled = base * 2;\n\
             from 'orders.csv' | where amount >",
        ),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.is_empty(), "{diags:?}");

    // An error inside a target `let` is still caught in `Bindings` mode.
    let cells_bad = vec![
        NotebookCell::datascript("let base = 100;"),
        NotebookCell::datascript("let bad = base + \"oops\";\nfrom 'orders.csv' | where"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_bad, 1, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS2003);
    assert_eq!(diags[0].primary.as_ref().unwrap().span.file, FileId(1));
}

#[test]
fn ide_stitching_includes_unreferenced_upstream_lets_for_completion() {
    let cells = vec![
        NotebookCell::markdown("# Setup"),
        NotebookCell::datascript(
            "let orders = from 'orders.csv';\n\
             let threshold = 50;",
        ),
        NotebookCell::datascript("from "),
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
        "let tag = \"é😀\";\r\nfrom 'orders.csv' | where orderId = \"😀\" | sort by amount";
    let cells = vec![
        NotebookCell::markdown("# Intro"),
        NotebookCell::datascript(cell_text),
    ];
    let stitched = StitchedProgram::whole_notebook(&cells);
    let utf16 =
        stitched.map_diagnostics_utf16(check_stitched(&stitched, &MockSchemas::orders()), &cells);

    let ds0110 = utf16.iter().find(|d| d.code == "DS0110").expect("DS0110");
    assert_eq!(ds0110.cell_index, Some(1));
    let edit = &ds0110.help[0].suggestion.as_ref().unwrap().edits[0];
    assert_eq!(edit.replacement, "==");
    // Line 1: `let tag = "é😀";\r\n` -> 11 + 1 + 2 + 4 = 18 UTF-16 units.
    // Line 2: `from 'orders.csv' | where orderId ` -> 34 UTF-16 units; `=` is at 18 + 34 = 52..53.
    assert_eq!(
        edit.span,
        CellUtf16Span {
            cell_index: 1,
            start: 52,
            end: 53,
            line: 2,
            column: 35,
            end_line: 2,
            end_column: 36,
        }
    );

    let ds2103 = utf16.iter().find(|d| d.code == "DS2103").expect("DS2103");
    let sort_edit = &ds2103.help[0].suggestion.as_ref().unwrap().edits[0];
    assert_eq!(sort_edit.replacement, " asc");
    // Line 2 length: 34 + `= "` (3) + `😀` (2) + `" | sort by amount` (18) = 57 UTF-16 units.
    assert_eq!(
        sort_edit.span,
        CellUtf16Span {
            cell_index: 1,
            start: 18 + 57,
            end: 18 + 57,
            line: 2,
            column: 58,
            end_line: 2,
            end_column: 58,
        }
    );

    // `map_cell_diagnostics_utf16` maps `DS1085` primary and cross-cell secondary UTF-16 spans.
    let nb = vec![
        NotebookCell::markdown("# 😀"),
        NotebookCell::datascript("let x = \"😀\" + 1;"),
        NotebookCell::datascript("from 'orders.csv' | extend tag = \"😀\" | where amount > x"),
    ];
    let stitched = StitchedProgram::for_cell(&nb, 2, CellMode::Cell).unwrap();
    let utf16 =
        stitched.map_cell_diagnostics_utf16(check_stitched(&stitched, &MockSchemas::orders()), &nb);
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
    let cells = vec![NotebookCell::datascript(
        "from 'orders.csv' | take 1;\n\
         let broken_below = 1 + \"x\";",
    )];
    let stitched =
        StitchedProgram::for_cell(&cells, 0, CellMode::Statement { statement_index: 0 }).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.is_empty(), "{diags:?}");

    // Adjacent included statements without `;` still report `DS0106` in both `Statement` and `Bindings`.
    let missing_semi_stmt = vec![NotebookCell::datascript(
        "let a = 1\nfrom 'orders.csv' | take 1",
    )];
    let stitched = StitchedProgram::for_cell(
        &missing_semi_stmt,
        0,
        CellMode::Statement { statement_index: 0 },
    )
    .unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.iter().any(|d| d.code == DS0106), "{diags:?}");

    let missing_semi_bindings = vec![NotebookCell::datascript("let a = 1\nlet b = 2")];
    let stitched =
        StitchedProgram::for_cell(&missing_semi_bindings, 0, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.iter().any(|d| d.code == DS0106), "{diags:?}");
}

#[test]
fn ds1085_catches_ds0153_after_upstream_tabular_let() {
    let cells = vec![
        NotebookCell::datascript("let a = from 'orders.csv' | project amount from 'customers.csv'"),
        NotebookCell::datascript("from a | take 5"),
    ];
    let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
    assert!(stitched.has_upstream_syntax_error());
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].message,
        "cannot run this cell because `a` (cell 1) has errors"
    );
}

#[test]
fn ds1085_works_in_statement_bindings_empty_cell_and_alongside_target_errors() {
    // `Statement` mode: excluded query 0 references `broken`, selected query 1 does not ->
    // primary span falls back to query 1 (not query 0).
    let cells = vec![
        NotebookCell::datascript("let broken = 1 + \"x\";"),
        NotebookCell::datascript(
            "from 'orders.csv' | where amount > broken;\n\
             from 'customers.csv' | take 1",
        ),
    ];
    let stitched =
        StitchedProgram::for_cell(&cells, 1, CellMode::Statement { statement_index: 1 }).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    let primary = diags[0].primary.as_ref().unwrap().span;
    assert_eq!(
        &cells[1].text[primary.range()],
        "from 'customers.csv' | take 1"
    );

    // `Bindings` mode: target `let` references `broken` -> primary points at `broken`.
    let cells_b = vec![
        NotebookCell::datascript("let broken = 1 + \"x\";"),
        NotebookCell::datascript("let y = broken + 1;\nfrom 'orders.csv' | where"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_b, 1, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        &cells_b[1].text[diags[0].primary.as_ref().unwrap().span.range()],
        "broken"
    );

    // Empty target cell still gets a valid empty primary span in the target cell.
    let cells_empty = vec![
        NotebookCell::datascript("let broken = 1 + \"x\";"),
        NotebookCell::datascript(""),
    ];
    let stitched = StitchedProgram::for_cell(&cells_empty, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert_eq!(diags.len(), 1, "{diags:?}");
    assert_eq!(diags[0].code, DS1085);
    assert_eq!(
        diags[0].primary.as_ref().unwrap().span,
        Span::empty(FileId(1), 0)
    );

    // Simultaneous broken upstream `let` + upstream warning + target-cell error:
    // keeps target error alongside one `DS1085`, drops upstream error and upstream warning.
    let cells_both = vec![
        NotebookCell::datascript(
            "let warn_t = from 'orders.csv' | where true;\n\
             let broken = 1 + \"x\";",
        ),
        NotebookCell::datascript("from 'orders.csv' | where bad_col > broken"),
    ];
    let stitched = StitchedProgram::for_cell(&cells_both, 1, CellMode::Cell).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    let codes: Vec<_> = diags.iter().map(|d| d.code).collect();
    assert_eq!(codes, [DS1085, DS1001], "{diags:?}");
}

#[test]
fn ds1085_primary_span_filters_non_let_positions() {
    // Non-`let` positions (join key after `on`, render column prop, callee, field) must NOT be
    // picked as the broken `let` reference; scalar render prop (`title`), `join` right table,
    // `take` count, and call argument MUST be picked.
    let cases = [
        // `x` only appears as join key after `on` -> falls back to full statement.
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | join 'customers.csv' on x",
            "from 'orders.csv' | join 'customers.csv' on x",
        ),
        // `x` appears as `join` right table before `on` -> points at `x`.
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | join x on customerId",
            "x",
        ),
        // `x` only appears as `render` column property -> falls back to full statement.
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | render barchart with (xcolumn = x)",
            "from 'orders.csv' | render barchart with (xcolumn = x)",
        ),
        // `x` appears as scalar `render` title property -> points at `x`.
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | render barchart with (title = x)",
            "x",
        ),
        // `x` appears as `take` count -> points at `x`.
        ("let x = 1 + \"bad\";", "from 'orders.csv' | take x", "x"),
        // `x` only appears as callee `x(1)` -> falls back to full statement.
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | extend y = x(1)",
            "from 'orders.csv' | extend y = x(1)",
        ),
        // `x` appears as call argument -> points at `x`.
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | extend y = abs(x)",
            "x",
        ),
        // `x` only appears as field access `a.x` -> falls back to full statement.
        (
            "let x = 1 + \"bad\";",
            "from 'orders.csv' | extend y = amount.x",
            "from 'orders.csv' | extend y = amount.x",
        ),
    ];

    for (upstream, target, expected_snippet) in cases {
        let cells = vec![
            NotebookCell::datascript(upstream),
            NotebookCell::datascript(target),
        ];
        let stitched = StitchedProgram::for_cell(&cells, 1, CellMode::Cell).unwrap();
        let diags =
            stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
        let ds1085 = diags.iter().find(|d| d.code == DS1085).expect("DS1085");
        let span = ds1085.primary.as_ref().unwrap().span;
        assert_eq!(&target[span.range()], expected_snippet, "target: {target}");
    }
}

#[test]
fn markdown_only_whole_notebook_does_not_attribute_locationless_diagnostics_to_markdown_cell() {
    let cells = vec![NotebookCell::markdown("# Only prose")];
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
    // Clean upstream or semantic error inside a stitched `let` -> `Execute` (Session::start sees
    // the error in the stitched text and refuses to execute).
    let semantic_err = vec![
        NotebookCell::datascript("let a = 1 + \"x\";"),
        NotebookCell::datascript("from 'orders.csv' | take 1"),
    ];
    let plan = StitchedProgram::for_cell(&semantic_err, 1, CellMode::Cell)
        .unwrap()
        .into_run_plan();
    assert!(matches!(plan, CellRunPlan::Execute(_)));

    // Unsplit upstream cell (`)))`), unclosed block comment (`DS0006`), or missing `;` after
    // upstream `let` (`DS0106`) -> `CheckOnly` so callers never invoke `Session::start`.
    for upstream in [
        ")))",
        "/* unclosed\nlet hidden = 1;",
        "let a = 1\nfrom 'orders.csv' | take 1",
    ] {
        let cells = vec![
            NotebookCell::datascript(upstream),
            NotebookCell::datascript("from 'orders.csv' | take 1"),
        ];
        let plan = StitchedProgram::for_cell(&cells, 1, CellMode::Cell)
            .unwrap()
            .into_run_plan();
        let CellRunPlan::CheckOnly(stitched) = plan else {
            panic!("expected CheckOnly for upstream: {upstream}");
        };
        let diags =
            stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
        assert_eq!(diags.len(), 1, "{upstream}: {diags:?}");
        assert_eq!(diags[0].code, DS1085, "{upstream}: {diags:?}");
    }
}

#[test]
fn verbatim_gaps_between_adjacent_included_statements_report_stray_tokens() {
    let cells = vec![NotebookCell::datascript("let a = 1;\n);\nlet b = a")];
    let stitched = StitchedProgram::for_cell(&cells, 0, CellMode::Bindings).unwrap();
    let diags = stitched.map_cell_diagnostics(check_stitched(&stitched, &MockSchemas::orders()));
    assert!(diags.iter().any(|d| d.code == DS0112), "{diags:?}");
}

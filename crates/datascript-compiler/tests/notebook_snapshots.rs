//! Rendered-output snapshot tests for notebook `StitchedProgram` diagnostics (`DS1085` and
//! cross-cell `DS1003`, M4-08).
//!
//! Fixtures live in `crates/datascript-compiler/tests/notebooks/*.json` with matching `*.expected`
//! files holding the exact plain-rendered diagnostic text (code, message, primary span, secondary
//! label, help, cell number, and cell-local line and column).
//!
//! Run `DS_BLESS=1 cargo test -p datascript-compiler --test notebook_snapshots` to update expected
//! snapshots and review every diff carefully.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_schema::{DataType, Field, Schema};
use datascript_compiler::{
    Capabilities, CellMode, NotebookCell, SchemaLookup, SchemaProvider, SourceError, SourceRef,
    StitchedProgram, check,
};
use datascript_diagnostics::Renderer;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    mode: FixtureMode,
    #[serde(default)]
    schemas: BTreeMap<String, Vec<ColumnSpec>>,
    cells: Vec<NotebookCell>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum FixtureMode {
    Whole,
    #[serde(rename_all = "camelCase")]
    Cell {
        target_cell_index: usize,
        #[serde(default)]
        cell_mode: Option<String>,
        #[serde(default)]
        statement_index: Option<usize>,
    },
}

#[derive(Deserialize)]
struct ColumnSpec {
    name: String,
    #[serde(rename = "type")]
    ty: String,
}

struct FixtureSchemas {
    tables: BTreeMap<String, Arc<Schema>>,
}

impl FixtureSchemas {
    fn from_spec(spec: &BTreeMap<String, Vec<ColumnSpec>>) -> Self {
        let mut tables = BTreeMap::new();
        for (table, cols) in spec {
            let fields: Vec<Field> = cols
                .iter()
                .map(|c| {
                    let dt = match c.ty.as_str() {
                        "string" => DataType::Utf8,
                        "long" => DataType::Int64,
                        "real" => DataType::Float64,
                        "bool" => DataType::Boolean,
                        other => panic!("unsupported column type `{other}` in fixture"),
                    };
                    Field::new(&c.name, dt, true)
                })
                .collect();
            tables.insert(table.clone(), Arc::new(Schema::new(fields)));
        }
        FixtureSchemas { tables }
    }
}

impl SchemaProvider for FixtureSchemas {
    fn schema_of(&self, source: &SourceRef) -> SchemaLookup {
        let key = match source {
            SourceRef::Path(path) | SourceRef::Glob(path) => path.as_str(),
            SourceRef::Reader(call) => call.path.as_str(),
            SourceRef::Table(name) => name.as_str(),
        };
        match self.tables.get(key) {
            Some(schema) => SchemaLookup::Ready(schema.clone()),
            None => SchemaLookup::Failed(SourceError::NotFound {
                nearby: self.tables.keys().cloned().collect(),
            }),
        }
    }
}

fn render_fixture(path: &Path) -> String {
    let raw = fs::read_to_string(path)
        .unwrap_or_else(|e| panic!("cannot read fixture {}: {e}", path.display()));
    let fixture: Fixture = serde_json::from_str(&raw)
        .unwrap_or_else(|e| panic!("invalid JSON fixture {}: {e}", path.display()));
    let schemas = FixtureSchemas::from_spec(&fixture.schemas);
    let sources = StitchedProgram::cell_source_map(&fixture.cells);

    let mapped = match fixture.mode {
        FixtureMode::Whole => {
            let stitched = StitchedProgram::whole_notebook(&fixture.cells);
            let src = stitched.source("<notebook>");
            let analysis = check(
                &src,
                StitchedProgram::FILE_ID,
                &schemas,
                &Capabilities::full(),
            );
            stitched.map_diagnostics(analysis.diagnostics)
        }
        FixtureMode::Cell {
            target_cell_index,
            cell_mode,
            statement_index,
        } => {
            let mode = match cell_mode.as_deref().unwrap_or("cell") {
                "cell" => CellMode::Cell,
                "statement" => CellMode::Statement {
                    statement_index: statement_index.expect("statementIndex required"),
                },
                "bindings" => CellMode::Bindings,
                other => panic!("unknown cellMode `{other}` in {}", path.display()),
            };
            let stitched = StitchedProgram::for_cell(&fixture.cells, target_cell_index, mode)
                .unwrap_or_else(|e| panic!("for_cell failed on {}: {e}", path.display()));
            let src = stitched.source("<notebook>");
            let analysis = check(
                &src,
                StitchedProgram::FILE_ID,
                &schemas,
                &Capabilities::full(),
            );
            stitched.map_cell_diagnostics(analysis.diagnostics)
        }
    };

    Renderer::plain().render_all(&mapped, &sources)
}

#[test]
fn notebook_diagnostic_snapshots() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("notebooks");
    let mut fixtures: Vec<PathBuf> = fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", dir.display()))
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            (path.extension().and_then(|s| s.to_str()) == Some("json")).then_some(path)
        })
        .collect();
    fixtures.sort();
    assert!(
        !fixtures.is_empty(),
        "expected notebook fixtures under {}",
        dir.display()
    );

    let bless = std::env::var_os("DS_BLESS").is_some();
    for path in fixtures {
        let actual = render_fixture(&path);
        let expected_path = path.with_extension("expected");
        if bless {
            fs::write(&expected_path, &actual).unwrap_or_else(|e| {
                panic!("cannot write {}: {e}", expected_path.display());
            });
            continue;
        }
        let expected = fs::read_to_string(&expected_path)
            .unwrap_or_else(|e| {
                panic!(
                    "missing snapshot {} (run with DS_BLESS=1 to generate): {e}",
                    expected_path.display()
                )
            })
            .replace("\r\n", "\n");
        assert_eq!(
            actual,
            expected,
            "snapshot mismatch for {}\n--- actual ---\n{actual}--- expected ---\n{expected}",
            path.display()
        );
    }
}

//! Running a document: the `datascript/run` request and the Run CodeLens (M3-05, M3-06, D-054).
//!
//! `datascript/run` runs the server's current text of an open document, unsaved edits included:
//! - With `format: "text"` (default, M3-05): returns the text `ds run --format table` prints for
//!   it, produced through [`datascript_engine::printer`].
//! - With `format: "arrow"` (M3-06): streams each query result directly into an Arrow IPC Stream
//!   capped at `maxRows` (default 10,000 per D-066), returning per-result columns, base64-encoded
//!   Arrow IPC bytes, resolved [`RenderSpec`], and UTF-16 JSON diagnostics (without `DS5001`,
//!   because the results panel draws charts).

use std::io::{self, Write};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use arrow_schema::SchemaRef;
use datascript_compiler::ir::RenderSpec;
use datascript_diagnostics::codes::DS9001;
use datascript_diagnostics::json::{JSON_VERSION, JsonDiagnostic, JsonReport};
use datascript_diagnostics::{Diagnostic, Renderer, SourceMap, Span};
use datascript_engine::printer::{self, Format, Frontend, Layout, Sink};
use datascript_engine::{ExecContext, Session};
use datascript_syntax::ast::{AstNode, Stmt};
use serde::{Deserialize, Serialize};
use tower_lsp_server::ls_types::{CodeLens, Command, TextDocumentIdentifier, Uri};

use crate::convert;
use crate::document::{FILE, PreparedDoc};

/// The method name of the run request.
pub const RUN_METHOD: &str = "datascript/run";

/// The client command a "▶ Run" CodeLens invokes, with the document URI and the 1-based
/// statement number as arguments.
pub const RUN_STATEMENT_COMMAND: &str = "datascript.runStatement";

/// The client command a "▶ Run file" CodeLens invokes, with the document URI as argument.
pub const RUN_FILE_COMMAND: &str = "datascript.runFile";

/// Rows per table when the client does not say for `format: "text"`, as `ds run --max-rows`
/// defaults to.
const DEFAULT_MAX_ROWS: usize = 100;

/// Rows per result when the client does not say for `format: "arrow"` (UI display cap, D-066).
pub const DEFAULT_PANEL_MAX_ROWS: usize = 10_000;

/// Maximum rows allowed per result for `format: "arrow"`, keeping stdio JSON/base64 payloads
/// bounded even if a client configures a very large `maxRows`.
pub const MAX_PANEL_MAX_ROWS: usize = 1_000_000;

/// Output format requested from `datascript/run`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RunFormat {
    /// Terminal text output, matching `ds run --format table` (M3-05, D-054).
    #[default]
    Text,
    /// Structured per-result Arrow IPC streams, `RenderSpec`s, and JSON diagnostics for the
    /// VS Code results panel (M3-06, D-065, D-066).
    Arrow,
}

/// The params of `datascript/run`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunParams {
    /// An open document. Its text as the server has it runs, saved or not.
    pub text_document: TextDocumentIdentifier,
    /// The query statement to run (1-based, counting query statements only), with the `let`s
    /// it needs, like `ds run --statement`. Without it the whole document runs.
    #[serde(default)]
    pub statement: Option<usize>,
    /// Rows per table/result:
    /// - For `format: "text"`: like `ds run --max-rows`; 0 shows every row. Default 100.
    /// - For `format: "arrow"`: UI display cap (must be at least 1). Default 10,000 (D-066).
    #[serde(default)]
    pub max_rows: Option<usize>,
    /// Whether to color diagnostics with ANSI escapes, as `ds run` does on a color terminal
    /// (used only for `format: "text"`).
    #[serde(default)]
    pub color: bool,
    /// Output format: `"text"` (default, M3-05) or `"arrow"` (M3-06).
    #[serde(default)]
    pub format: RunFormat,
}

/// Column metadata in an Arrow run result, matching `web/src/runtime/types.ts`'s `SchemaColumn`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrowColumn {
    /// Column name.
    pub name: String,
    /// DataScript type name, or the raw Arrow type name for projection-only columns.
    #[serde(rename = "type")]
    pub ty: String,
    /// Raw Arrow type name when the column has no DataScript equivalent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arrow_type: Option<String>,
}

/// One query statement's result when `format` is `"arrow"` (M3-06).
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrowQueryResult {
    /// 0-based index of this query among the document's query statements.
    pub statement_index: usize,
    /// Number of distinct `SourceRef`s scanned by this query's logical plan.
    pub source_count: usize,
    /// Output columns in schema order (present even for 0-row results).
    pub columns: Vec<ArrowColumn>,
    /// Base64-encoded Arrow IPC Stream bytes holding the schema and up to `rowLimit` rows.
    pub arrow_ipc: String,
    /// Number of rows encoded in `arrowIpc` (at most `rowLimit`).
    pub rows: usize,
    /// Whether more rows were available past `rowLimit` (D-066).
    pub truncated: bool,
    /// Wall-clock execution duration for this statement in milliseconds.
    pub duration_ms: u64,
    /// Resolved `RenderSpec`, present when the query ends with `| render`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render: Option<RenderSpec>,
    /// Per-result UTF-16 JSON diagnostics (`DS4060` when truncated, or a mid-stream runtime error).
    #[serde(default)]
    pub diagnostics: Vec<JsonDiagnostic>,
}

/// The result of `datascript/run`.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    /// What `ds run --format table` prints for this run on a terminal, standard error and
    /// standard output in the order they are written. Lines end in `\n`. Empty for
    /// `format: "arrow"`.
    #[serde(default)]
    pub output: String,
    /// Whether the program failed: errors from checking, or a runtime error. `ds run` exits
    /// with 1 then.
    pub failed: bool,
    /// Effective row cap enforced on every result (present for `format: "arrow"`, D-066).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_limit: Option<usize>,
    /// Total wall-clock run duration in milliseconds (present for `format: "arrow"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Effective `now()` clock in microseconds since Unix epoch UTC (present for `format: "arrow"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now_micros: Option<i64>,
    /// Diagnostics JSON schema version (`JSON_VERSION`, present for `format: "arrow"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostics_version: Option<u32>,
    /// Check-phase diagnostics (compile errors, warnings, infos) plus any query-start runtime
    /// error (present for `format: "arrow"`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub diagnostics: Vec<JsonDiagnostic>,
    /// Per-query Arrow IPC results (present for `format: "arrow"`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub results: Vec<ArrowQueryResult>,
}

/// What a run produced, for the server to reply with and to publish.
#[derive(Debug, Default)]
pub(crate) struct Ran {
    pub result: RunResult,
    /// The runtime error that stopped the program, if one did.
    pub runtime_error: Option<Diagnostic>,
}

/// Why a run did not start.
#[derive(Debug)]
pub(crate) enum RunRefused {
    /// `statement` is 0 or past the last query statement.
    StatementOutOfRange { asked: usize, queries: usize },
    /// `maxRows` was outside `1..=MAX_PANEL_MAX_ROWS` for `format: "arrow"`.
    InvalidRowLimit,
}

impl RunRefused {
    pub fn message(&self) -> String {
        match self {
            RunRefused::StatementOutOfRange { asked, queries } => format!(
                "statement {asked} is out of range: the document has {}",
                printer::count(*queries, "query statement", "query statements")
            ),
            RunRefused::InvalidRowLimit => {
                "`maxRows` must be between 1 and 1,000,000 when `format` is `\"arrow\"`".into()
            }
        }
    }
}

/// Runs `doc` in the requested [`RunFormat`] and returns the response plus any runtime error.
pub(crate) async fn run(
    session: &Session,
    doc: &PreparedDoc,
    ctx: &ExecContext,
    params: &RunParams,
) -> Result<Ran, RunRefused> {
    match params.format {
        RunFormat::Text => run_text(session, doc, ctx, params).await,
        RunFormat::Arrow => run_arrow(session, doc, ctx, params).await,
    }
}

/// Runs `doc` as `ds run --format table` would and returns what it prints.
async fn run_text(
    session: &Session,
    doc: &PreparedDoc,
    ctx: &ExecContext,
    params: &RunParams,
) -> Result<Ran, RunRefused> {
    let raw = doc.raw();
    let mut sources = SourceMap::new();
    let mapped = sources.add(raw.name(), raw.text());
    debug_assert_eq!(mapped, FILE, "the document is the only file of its run");
    let renderer = Renderer::terminal(params.color);
    let mut ran = Ran::default();

    let (program_src, program_file) = doc.program_source();
    let mut run = session.start(program_src, program_file, ctx).await;
    if run.has_errors() {
        let mapped = doc.map_diagnostics(run.diagnostics);
        ran.result.output = renderer.render_all(&mapped, &sources);
        ran.result.failed = true;
        return Ok(ran);
    }
    if let Some(asked) = params.statement {
        let queries = run.queries().len();
        if asked == 0 || asked > queries {
            return Err(RunRefused::StatementOutOfRange { asked, queries });
        }
        run.select(asked - 1);
    }

    let mut diagnostics = std::mem::take(&mut run.diagnostics);
    diagnostics.extend(printer::chart_not_drawn(printer::charts_of(run.queries())));
    let diagnostics = doc.map_diagnostics(diagnostics);
    let mut output = renderer.render_all(&diagnostics, &sources);

    let buffer = SharedBuffer::default();
    let mut sink = Sink::writer(Box::new(buffer.clone()));
    let layout = Layout {
        format: Format::Table,
        max_rows: params.max_rows.unwrap_or(DEFAULT_MAX_ROWS),
        frontend: Frontend::Run,
    };
    let line_of = |span: Span| Some(raw.line_col(doc.map_span(span).start).line);
    // Writing to memory cannot fail.
    let streamed = printer::stream_results(&mut sink, layout, &mut run, &line_of)
        .await
        .unwrap_or_default();
    drop(run);
    output.push_str(&String::from_utf8_lossy(&buffer.take()));
    if let Some(error) = streamed.error {
        let error = doc.map_diagnostic(error);
        output.push_str(&renderer.render(&error, &sources));
        ran.result.failed = true;
        ran.runtime_error = Some(error);
    }
    ran.result.output = output;
    Ok(ran)
}

/// Runs `doc` and returns per-result Arrow IPC streams, resolved `RenderSpec`s, and UTF-16 JSON
/// diagnostics capped at `row_limit` (default 10,000, D-066).
async fn run_arrow(
    session: &Session,
    doc: &PreparedDoc,
    ctx: &ExecContext,
    params: &RunParams,
) -> Result<Ran, RunRefused> {
    let row_limit = params.max_rows.unwrap_or(DEFAULT_PANEL_MAX_ROWS);
    if row_limit == 0 || row_limit > MAX_PANEL_MAX_ROWS {
        return Err(RunRefused::InvalidRowLimit);
    }

    let raw = doc.raw();
    let mut sources = SourceMap::new();
    let mapped = sources.add(raw.name(), raw.text());
    debug_assert_eq!(mapped, FILE, "the document is the only file of its run");

    let run_start = Instant::now();
    let mut ran = Ran {
        result: RunResult {
            row_limit: Some(row_limit),
            now_micros: Some(ctx.now_micros),
            diagnostics_version: Some(JSON_VERSION),
            ..RunResult::default()
        },
        runtime_error: None,
    };

    let (program_src, program_file) = doc.program_source();
    let mut run = session.start(program_src, program_file, ctx).await;
    if run.has_errors() {
        let mapped = doc.map_diagnostics(run.diagnostics);
        ran.result.diagnostics = JsonReport::new(&mapped, &sources).diagnostics;
        ran.result.failed = true;
        ran.result.duration_ms = Some(elapsed_ms(run_start));
        return Ok(ran);
    }
    if let Some(asked) = params.statement {
        let queries = run.queries().len();
        if asked == 0 || asked > queries {
            return Err(RunRefused::StatementOutOfRange { asked, queries });
        }
        run.select(asked - 1);
    }

    // Do not emit DS5001 ("charts are not drawn on the command line"): the VS Code results panel
    // draws charts from each result's `RenderSpec`.
    let check_diags = doc.map_diagnostics(std::mem::take(&mut run.diagnostics));
    let mut run_diags = JsonReport::new(&check_diags, &sources).diagnostics;
    let mut results = Vec::new();
    let mut query_ordinal = 0usize;

    while let Some(started) = run.next_query().await {
        let statement_index = match params.statement {
            Some(asked) => asked - 1,
            None => query_ordinal,
        };
        query_ordinal += 1;

        let query = match started {
            Ok(query) => query,
            Err(diag) => {
                let mapped = doc.map_diagnostic(diag);
                run_diags
                    .extend(JsonReport::new(std::slice::from_ref(&mapped), &sources).diagnostics);
                ran.result.failed = true;
                ran.runtime_error = Some(mapped);
                break;
            }
        };

        let stmt_start = Instant::now();
        let limited = query.limit(Some(row_limit));
        let collected = match limited.collect_arrow_ipc().await {
            Ok(collected) => collected,
            Err(io_err) => {
                let err = Diagnostic::error(
                    DS9001,
                    format!("internal error: failed to encode Arrow IPC result: {io_err}"),
                )
                .in_file(FILE);
                run_diags.extend(JsonReport::new(std::slice::from_ref(&err), &sources).diagnostics);
                ran.result.failed = true;
                ran.runtime_error = Some(err);
                break;
            }
        };

        let columns = columns_from_arrow_schema(&collected.schema);
        let mut stmt_diags = Vec::new();
        let mut stmt_failed = false;

        if let Some(err) = collected.error {
            let mapped = doc.map_diagnostic(err);
            stmt_diags.extend(JsonReport::new(std::slice::from_ref(&mapped), &sources).diagnostics);
            ran.result.failed = true;
            ran.runtime_error = Some(mapped);
            stmt_failed = true;
        } else if let Some(trunc) = collected.truncation_diagnostic {
            let mapped = doc.map_diagnostic(trunc);
            stmt_diags.extend(JsonReport::new(std::slice::from_ref(&mapped), &sources).diagnostics);
        }

        results.push(ArrowQueryResult {
            statement_index,
            source_count: collected.source_count,
            columns,
            arrow_ipc: base64_encode(&collected.ipc_bytes),
            rows: collected.rows,
            truncated: collected.truncated,
            duration_ms: elapsed_ms(stmt_start),
            render: collected.render,
            diagnostics: stmt_diags,
        });

        if stmt_failed {
            break;
        }
    }

    ran.result.diagnostics = run_diags;
    ran.result.results = results;
    ran.result.duration_ms = Some(elapsed_ms(run_start));
    Ok(ran)
}

fn elapsed_ms(since: Instant) -> u64 {
    u64::try_from(since.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn columns_from_arrow_schema(schema: &SchemaRef) -> Vec<ArrowColumn> {
    schema
        .fields()
        .iter()
        .map(
            |field| match datascript_compiler::arrow::from_arrow(field) {
                Ok(ty) => ArrowColumn {
                    name: field.name().clone(),
                    ty: ty.name().to_owned(),
                    arrow_type: None,
                },
                Err(_) => ArrowColumn {
                    name: field.name().clone(),
                    ty: field.data_type().to_string(),
                    arrow_type: Some(field.data_type().to_string()),
                },
            },
        )
        .collect()
}

/// Standard RFC 4648 base64 encoder with `=` padding.
fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// A `Write` over shared memory, so the text can be read back after the sink is done.
#[derive(Debug, Clone, Default)]
struct SharedBuffer(Arc<Mutex<Vec<u8>>>);

impl SharedBuffer {
    fn take(&self) -> Vec<u8> {
        std::mem::take(&mut *self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }
}

impl Write for SharedBuffer {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// The Run CodeLenses of `doc`: "▶ Run" over each query statement, and "▶ Run file" after it over
/// the first one when there are several. `let` statements get none. Each lens's range covers its
/// whole statement, so a client can find the statement at the cursor.
pub(crate) fn code_lenses(doc: &PreparedDoc, uri: &Uri) -> Vec<CodeLens> {
    let (program_src, program_file) = doc.program_source();
    let parse = datascript_syntax::parse(program_src.text(), program_file);
    let queries: Vec<Span> = parse
        .program()
        .statements()
        .filter_map(|stmt| match stmt {
            Stmt::Query(query) => Some(doc.map_span(query.span(program_file))),
            Stmt::Let(_) => None,
        })
        .collect();
    let uri_arg = serde_json::Value::String(uri.as_str().to_owned());
    let mut lenses = Vec::with_capacity(queries.len() + 1);
    for (index, &span) in queries.iter().enumerate() {
        let range = convert::range_of(doc.raw(), span);
        lenses.push(CodeLens {
            range,
            command: Some(Command {
                title: "▶ Run".into(),
                command: RUN_STATEMENT_COMMAND.into(),
                arguments: Some(vec![uri_arg.clone(), serde_json::json!(index + 1)]),
            }),
            data: None,
        });
        if index == 0 && queries.len() > 1 {
            lenses.push(CodeLens {
                range,
                command: Some(Command {
                    title: "▶ Run file".into(),
                    command: RUN_FILE_COMMAND.into(),
                    arguments: Some(vec![uri_arg.clone()]),
                }),
                data: None,
            });
        }
    }
    lenses
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc_4648_vectors() {
        // RFC 4648 §10 test vectors.
        let cases = [
            (b"".as_slice(), ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"foob", "Zm9vYg=="),
            (b"fooba", "Zm9vYmE="),
            (b"foobar", "Zm9vYmFy"),
            (
                &[0x00, 0x10, 0x83, 0x10, 0x51, 0x87, 0x20, 0x92, 0x8b],
                "ABCDEFGHIJKL",
            ),
            (&[0xff, 0xef, 0xfe], "/+/+"),
        ];
        for (input, expected) in cases {
            assert_eq!(base64_encode(input), expected, "input: {input:?}");
        }
    }

    #[test]
    fn run_result_omits_empty_results_on_wire_and_deserializes_default() {
        let empty = RunResult {
            row_limit: Some(DEFAULT_PANEL_MAX_ROWS),
            duration_ms: Some(1),
            now_micros: Some(0),
            diagnostics_version: Some(JSON_VERSION),
            ..RunResult::default()
        };
        let wire = serde_json::to_value(&empty).unwrap();
        assert!(
            wire.get("results").is_none(),
            "empty results must be omitted on the wire: {wire}"
        );
        assert!(
            wire.get("diagnostics").is_none(),
            "empty diagnostics must be omitted on the wire: {wire}"
        );
        let round_trip: RunResult = serde_json::from_value(wire).unwrap();
        assert!(!round_trip.failed);
        assert!(round_trip.results.is_empty());
        assert!(round_trip.diagnostics.is_empty());
    }

    #[test]
    fn columns_from_arrow_schema_marks_projection_only_columns() {
        use arrow_schema::{DataType, Field, Schema};

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("bin", DataType::Binary, true),
        ]));
        let cols = columns_from_arrow_schema(&schema);
        assert_eq!(
            cols,
            vec![
                ArrowColumn {
                    name: "id".into(),
                    ty: "long".into(),
                    arrow_type: None,
                },
                ArrowColumn {
                    name: "bin".into(),
                    ty: "Binary".into(),
                    arrow_type: Some("Binary".into()),
                },
            ]
        );
    }
}

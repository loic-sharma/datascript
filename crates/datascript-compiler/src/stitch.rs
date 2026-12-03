//! Segment stitching, span mapping, and notebook `DS1085` diagnostics (M4-08, D-064).
//!
//! [`StitchedProgram`] combines snippets from multiple inputs or notebook cells into one
//! DataScript program separated by `\n;\n` glue, and maps byte offsets, spans, and diagnostics
//! back to their originating inputs or cells (including UTF-16 positions per D-025).
//!
//! It serves:
//! - whole-notebook checking and execution ([`StitchedProgram::whole_notebook`]),
//! - single-cell runs, full-result export, and IDE requests ([`StitchedProgram::for_cell`]),
//! - `DS1085` upstream-error blocking ([`StitchedProgram::map_cell_diagnostics`]), and
//! - the REPL's saved-`let` prefixing via the low-level [`push`](StitchedProgram::push) /
//!   [`push_glue`](StitchedProgram::push_glue) builder methods.
//!
//! This module is pure (no I/O, no async, no DataFusion) and builds for `wasm32-unknown-unknown`.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fmt;

use datascript_diagnostics::codes::{self, DS1085, DS9001};
use datascript_diagnostics::{
    Applicability, Diagnostic, Diagnostics, FileId, Label, LineCol, Severity, SourceFile,
    SourceMap, Span,
};
use datascript_syntax::SyntaxKind;
use datascript_syntax::ast::{AstNode, PrefixOp, Stmt};
use serde::{Deserialize, Serialize};

use crate::hir::{self, ExprKind, LetValue, Statement};
use crate::ir::Value;
use crate::notebook::{Cell, CellKind};
use crate::{Analysis, Program};

/// Which part of the target cell [`StitchedProgram::for_cell`] includes (WEB_UI.md §3, D-067).
///
/// In [`CellMode::Statement`] and [`CellMode::Bindings`], consecutive included statements with no
/// skipped statement between them preserve the original text in the gap verbatim (so syntax errors
/// such as a missing `;` or stray tokens between them still report diagnostics); synthetic `\n;\n`
/// glue is inserted only where one or more statements were omitted in between.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CellMode {
    /// Every statement of the target cell (`mode: "cell"`, and IDE requests).
    Cell,
    /// The target cell's `let` statements preceding `statement_index` plus the single 0-based
    /// query statement at `statement_index` (`mode: "statement"`, and full-result export; D-067).
    /// Queries and `let` statements written after the target query are omitted.
    Statement {
        /// 0-based index among the target cell's own query statements, ignoring `let` statements.
        statement_index: usize,
    },
    /// Only the target cell's `let` statements (`mode: "bindings"`).
    Bindings,
}

/// Execution plan for a stitched notebook cell, returned by [`StitchedProgram::into_run_plan`]
/// (D-067, M4-11).
///
/// Callers executing or exporting a cell should branch on this enum:
/// - [`CellRunPlan::Execute`]: safe to execute via `Session::start_cell` (or `Session::check` +
///   [`StitchedProgram::compile_cell`]), which blocks on any broken upstream `let` the target cell
///   actually uses (directly or through a chain, including boundary `DS0106`/`DS0153`) while
///   allowing execution when only unused upstream `let`s have errors.
/// - [`CellRunPlan::CheckOnly`]: an upstream cell could not be split into statements (top-level
///   syntax error or unclosed block comment `DS0006`) and might hide a `let` the target cell
///   references. Call `Session::check` (never `Session::start` or `Session::start_cell`, though
///   `start_cell` also guards `has_upstream_syntax_error`) and pass the analysis to
///   [`StitchedProgram::map_cell_diagnostics`] so no query runs while `DS1085` reports the
///   earliest blocking upstream error.
#[derive(Debug, Clone)]
pub enum CellRunPlan {
    /// Safe to execute via `Session::start_cell` (or `Session::check` +
    /// [`StitchedProgram::compile_cell`]).
    Execute(StitchedProgram),
    /// Must not be executed; run `Session::check` and pass the analysis to
    /// [`StitchedProgram::map_cell_diagnostics`] to emit `DS1085` for the earliest blocking
    /// upstream error.
    CheckOnly(StitchedProgram),
}

/// Why [`StitchedProgram::for_cell`] could not build a program for the requested target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StitchError {
    /// `target_cell_index` is outside the cell list.
    CellOutOfBounds {
        /// Requested 0-based cell index.
        index: usize,
        /// Number of cells in the notebook.
        len: usize,
    },
    /// The target cell is not a DataScript cell (e.g. Markdown).
    NotDataScriptCell {
        /// 0-based index of the non-DataScript cell.
        index: usize,
    },
    /// `statement_index` is past the target cell's query statements in [`CellMode::Statement`].
    StatementOutOfBounds {
        /// 0-based index of the target cell.
        cell_index: usize,
        /// Requested 0-based query statement index.
        statement_index: usize,
        /// Number of query statements parsed in the target cell.
        query_count: usize,
    },
}

impl fmt::Display for StitchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StitchError::CellOutOfBounds { index, len } => {
                write!(
                    f,
                    "cell index {index} is out of bounds for notebook with {len} cells"
                )
            }
            StitchError::NotDataScriptCell { index } => {
                write!(f, "cell {} is not a DataScript cell", index + 1)
            }
            StitchError::StatementOutOfBounds {
                cell_index,
                statement_index,
                query_count,
            } => write!(
                f,
                "statement index {statement_index} is out of bounds for cell {} ({query_count} query statements)",
                cell_index + 1
            ),
        }
    }
}

impl std::error::Error for StitchError {}

/// A span inside one notebook cell, with all offsets and columns counted in UTF-16 code units
/// (D-025, WEB_UI.md §6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellUtf16Span {
    /// 0-based index of the cell in the notebook (Markdown cells included).
    pub cell_index: usize,
    /// Start offset in UTF-16 code units from the start of the cell.
    pub start: u32,
    /// End offset (exclusive) in UTF-16 code units from the start of the cell.
    pub end: u32,
    /// 1-based start line within the cell.
    pub line: u32,
    /// 1-based start column in UTF-16 code units within the cell.
    pub column: u32,
    /// 1-based end line within the cell.
    pub end_line: u32,
    /// 1-based end column (exclusive) in UTF-16 code units within the cell.
    pub end_column: u32,
}

impl CellUtf16Span {
    /// Converts a cell-local byte [`Span`] (whose [`FileId`] is `FileId(cell_index as u32)`) into
    /// a UTF-16 cell span using `sources` (built with [`StitchedProgram::cell_source_map`]).
    ///
    /// Returns `None` if `span.file` is not present in `sources`.
    pub fn from_span(span: Span, sources: &SourceMap) -> Option<Self> {
        let file = sources.get(span.file)?;
        let LineCol { line, column } = file.utf16_line_col(span.start);
        let LineCol {
            line: end_line,
            column: end_column,
        } = file.utf16_line_col(span.end);
        Some(CellUtf16Span {
            cell_index: span.file.0 as usize,
            start: file.utf16_offset(span.start),
            end: file.utf16_offset(span.end),
            line,
            column,
            end_line,
            end_column,
        })
    }
}

/// A diagnostic label mapped to a notebook cell in UTF-16 coordinates (D-025).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellLabel {
    /// Where the label points.
    pub span: CellUtf16Span,
    /// Short label text, possibly empty.
    pub message: String,
}

/// A text edit inside a [`CellSuggestion`], in UTF-16 coordinates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellTextEdit {
    /// The cell span to replace.
    pub span: CellUtf16Span,
    /// The replacement text.
    pub replacement: String,
}

/// A machine-applicable or advisory fix mapped to notebook cells in UTF-16 coordinates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellSuggestion {
    /// How safe it is to apply automatically.
    pub applicability: Applicability,
    /// The edits, in order.
    pub edits: Vec<CellTextEdit>,
}

/// A help line inside a [`CellDiagnostic`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellHelp {
    /// What to do, in words.
    pub message: String,
    /// Optional structured fix.
    pub suggestion: Option<CellSuggestion>,
}

/// A diagnostic mapped to notebook cells with UTF-16 positions (D-025, WEB_UI.md §6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellDiagnostic {
    /// Stable diagnostic code such as `"DS1001"` or `"DS1085"`.
    pub code: String,
    /// Severity (`"error"`, `"warning"`, or `"info"`).
    pub severity: Severity,
    /// One-line message.
    pub message: String,
    /// 0-based cell index the diagnostic belongs to (`primary`'s cell, else `file`'s cell).
    pub cell_index: Option<usize>,
    /// Primary label, if located.
    pub primary: Option<CellLabel>,
    /// Secondary labels (may point into other cells, e.g. `DS1003` or `DS1085`).
    pub secondary: Vec<CellLabel>,
    /// Help lines with optional suggestions.
    pub help: Vec<CellHelp>,
    /// Note lines.
    pub notes: Vec<String>,
}

/// One output column of a tabular `let` binding in a [`LetSummary`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LetColumn {
    /// Column name.
    pub name: String,
    /// DataScript type name (e.g. `"string"`, `"real"`), or the Arrow type for a projection-only
    /// column (`DS2008`).
    #[serde(rename = "type")]
    pub ty: String,
    /// Underlying Arrow type when the column has no DataScript type (projection-only, `DS2008`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arrow_type: Option<String>,
}

/// Whether a [`LetSummary`] binds a scalar value or a table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LetSummaryKind {
    /// A scalar expression (`let threshold = 100;`).
    Scalar,
    /// A tabular pipeline (`let orders = from 'orders.csv';`).
    Table,
}

/// Summary of one in-scope `let` binding for a notebook cell (M4-01, M4-17 Scope tab).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LetSummary {
    /// Unquoted binding name.
    pub name: String,
    /// Whether this `let` is scalar or tabular.
    pub kind: LetSummaryKind,
    /// 0-based index of the cell that defines this `let` (Markdown cells included).
    pub cell_index: usize,
    /// Inferred DataScript type for scalar `let`s (`None` when unknown or for tabular `let`s).
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "type")]
    pub ty: Option<String>,
    /// Constant literal value for scalar `let`s when known (formatted as DataScript text).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Inferred output columns for tabular `let`s (`None` when unknown or for scalar `let`s).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub columns: Option<Vec<LetColumn>>,
}

impl CellDiagnostic {
    /// Converts a cell-mapped [`Diagnostic`] into a [`CellDiagnostic`] with UTF-16 positions
    /// using `sources` (built with [`StitchedProgram::cell_source_map`]).
    pub fn from_diagnostic(d: &Diagnostic, sources: &SourceMap) -> Self {
        let map_label = |label: &Label| {
            CellUtf16Span::from_span(label.span, sources).map(|span| CellLabel {
                span,
                message: label.message.clone(),
            })
        };
        let primary = d.primary.as_ref().and_then(map_label);
        let cell_index = primary.as_ref().map(|l| l.span.cell_index).or_else(|| {
            let file = d.file_id()?;
            sources.get(file)?;
            Some(file.0 as usize)
        });
        let secondary = d.secondary.iter().filter_map(map_label).collect();
        let help = d
            .help
            .iter()
            .map(|h| CellHelp {
                message: h.message.clone(),
                suggestion: h.suggestion.as_ref().and_then(|s| {
                    let edits: Option<Vec<CellTextEdit>> = s
                        .edits
                        .iter()
                        .map(|e| {
                            CellUtf16Span::from_span(e.span, sources).map(|span| CellTextEdit {
                                span,
                                replacement: e.replacement.clone(),
                            })
                        })
                        .collect();
                    edits.map(|edits| CellSuggestion {
                        applicability: s.applicability,
                        edits,
                    })
                }),
            })
            .collect();
        CellDiagnostic {
            code: d.code.to_string(),
            severity: d.severity,
            message: d.message.clone(),
            cell_index,
            primary,
            secondary,
            help,
            notes: d.notes.clone(),
        }
    }
}

/// One piece of a [`StitchedProgram`].
#[derive(Debug, Clone, PartialEq, Eq)]
struct Segment {
    /// Byte offset where this segment starts in the stitched text.
    start: u32,
    /// Originating file (or cell `FileId`).
    file: FileId,
    /// Byte offset where this segment starts in `file`.
    local: u32,
    /// Byte length that maps 1:1; `None` for synthetic glue, all of which maps to `(file, local)`.
    len: Option<u32>,
}

/// Metadata for one upstream `let` statement prepended ahead of a target cell.
#[derive(Debug, Clone, PartialEq, Eq)]
struct UpstreamLet {
    cell_index: usize,
    /// Unquoted `let` name, or `None` when a syntax error omitted the name (`let = 1`).
    name: Option<String>,
    /// Span of the `let` statement in its own cell (`FileId(cell_index as u32)`).
    local_span: Span,
    /// Start byte offset in the stitched program.
    stitched_start: u32,
    /// Exclusive end byte offset in the stitched program, including the trailing [`StitchedProgram::GLUE`].
    stitched_end_with_glue: u32,
    /// Whether this `let` had a boundary syntax error (`DS0106` or `DS0153`) in its cell that
    /// stitching with [`StitchedProgram::GLUE`] would otherwise mask.
    has_boundary_error: bool,
}

/// One broken upstream statement or unsplit syntax error candidate for `DS1085`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct BrokenUpstream {
    cell_index: usize,
    name: Option<String>,
    local_span: Span,
}

impl BrokenUpstream {
    fn order_key(&self) -> (usize, u32) {
        (self.cell_index, self.local_span.start)
    }
}

/// Notebook cell-stitching metadata retained for `DS1085` diagnostics.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CellContext {
    /// Byte offset in the stitched text where the target cell begins.
    upstream_end: u32,
    /// Prepended upstream `let` statements in document order.
    upstream_lets: Vec<UpstreamLet>,
    /// Earliest upstream cell that could not be split into statements (top-level `ERROR` node or
    /// unclosed block comment `DS0006`). Always blocks because it might hide a `let` the target
    /// cell references (D-067).
    first_unsplit_error: Option<BrokenUpstream>,
    /// Fallback primary span in the target cell when `DS1085` has no specific reference span
    /// (an unsplit upstream cell or an unnamed upstream `let` syntax error).
    target_fallback_span: Span,
}

/// One combined DataScript program stitched from multiple inputs or notebook cells, with exact
/// offset and diagnostic mapping back to the originating sources.
#[derive(Debug, Clone)]
pub struct StitchedProgram {
    text: String,
    segments: Vec<Segment>,
    /// Originating file for location-less diagnostics (e.g. `DS0004`, untraceable engine errors).
    default_file: FileId,
    /// Present for single-cell programs built by [`StitchedProgram::for_cell`].
    cell_context: Option<Box<CellContext>>,
}

impl StitchedProgram {
    /// The synthetic [`FileId`] of a stitched program's combined text.
    ///
    /// Pass this id to [`crate::check`], [`crate::compile`], or `Session::check` / `Session::start`.
    /// Every span in this file is mapped back to its originating input or cell by
    /// [`map_span`](Self::map_span) and [`map_diagnostic`](Self::map_diagnostic).
    pub const FILE_ID: FileId = FileId(u32::MAX);

    /// Separator inserted between stitched statements or cells.
    ///
    /// The leading newline terminates any trailing `//` line comment so the `;` is never swallowed.
    pub const GLUE: &'static str = "\n;\n";

    /// Creates an empty stitched program whose location-less diagnostics map to `default_file`.
    pub fn new(default_file: FileId) -> Self {
        StitchedProgram {
            text: String::new(),
            segments: Vec::new(),
            default_file,
            cell_context: None,
        }
    }

    /// Returns the [`FileId`] assigned to notebook cell `cell_index` (0-based, Markdown included).
    ///
    /// # Panics
    ///
    /// If `cell_index` does not fit in `u32` or equals `u32::MAX`.
    pub fn cell_file_id(cell_index: usize) -> FileId {
        let id = u32::try_from(cell_index).expect("notebook has fewer than 2^32 cells");
        assert!(
            id != Self::FILE_ID.0,
            "cell index collides with StitchedProgram::FILE_ID"
        );
        FileId(id)
    }

    /// Builds a [`SourceMap`] containing every cell in `cells` at `FileId(i as u32)`, named
    /// `"cell 1"`, `"cell 2"`, … (1-based, counting all cells including Markdown).
    ///
    /// Pass this map to `Renderer::render_all` to render cell-mapped diagnostics, or to
    /// [`CellDiagnostic::from_diagnostic`] to convert them to UTF-16 JSON form.
    pub fn cell_source_map(cells: &[Cell]) -> SourceMap {
        let mut map = SourceMap::new();
        for (i, cell) in cells.iter().enumerate() {
            let id = map.add(format!("cell {}", i + 1), cell.text.as_str());
            debug_assert_eq!(id, Self::cell_file_id(i));
        }
        map
    }

    /// Stitches every DataScript cell of a notebook in document order for whole-notebook checking
    /// (`POST /api/check`, `ds check`, `ds run`).
    ///
    /// Markdown cells are skipped in the stitched text while keeping their 0-based cell indexes
    /// in the resulting [`FileId`]s (`FileId(cell_index as u32)`).
    pub fn whole_notebook(cells: &[Cell]) -> Self {
        let default_file = cells
            .iter()
            .position(|c| c.kind == CellKind::DataScript)
            .map(Self::cell_file_id)
            .unwrap_or(Self::FILE_ID);
        let mut program = StitchedProgram::new(default_file);
        let mut last_ds: Option<(FileId, u32)> = None;
        for (i, cell) in cells.iter().enumerate() {
            if cell.kind != CellKind::DataScript {
                continue;
            }
            if let Some((prev_file, prev_end)) = last_ds {
                program.push_glue(Self::GLUE, prev_file, prev_end);
            }
            let file = Self::cell_file_id(i);
            program.push(&cell.text, file, 0);
            last_ds = Some((file, len32(&cell.text)));
        }
        program
    }

    /// Stitches one notebook cell for interactive execution, export, or IDE requests
    /// (WEB_UI.md §3, §6, D-067).
    ///
    /// Prepends every upstream `let` statement from DataScript cells before `target_cell_index` in
    /// document order (upstream queries are omitted), parsing upstream cells with recovery and
    /// recording any upstream cell that cannot be split into statements. Then appends the part of
    /// `cells[target_cell_index]` selected by `mode`, preserving verbatim gaps between adjacent
    /// included statements so missing semicolons or stray tokens between them are not masked.
    ///
    /// Callers that execute or export the result should convert it via
    /// [`into_run_plan`](Self::into_run_plan) so unsplit upstream cells are checked rather than
    /// executed.
    pub fn for_cell(
        cells: &[Cell],
        target_cell_index: usize,
        mode: CellMode,
    ) -> Result<Self, StitchError> {
        let Some(target_cell) = cells.get(target_cell_index) else {
            return Err(StitchError::CellOutOfBounds {
                index: target_cell_index,
                len: cells.len(),
            });
        };
        if target_cell.kind != CellKind::DataScript {
            return Err(StitchError::NotDataScriptCell {
                index: target_cell_index,
            });
        }

        let target_file = Self::cell_file_id(target_cell_index);
        let mut program = StitchedProgram::new(target_file);
        let mut upstream_lets = Vec::new();
        let mut first_unsplit_error: Option<BrokenUpstream> = None;

        for (cell_index, cell) in cells[..target_cell_index].iter().enumerate() {
            if cell.kind != CellKind::DataScript {
                continue;
            }
            let file = Self::cell_file_id(cell_index);
            let parsed = datascript_syntax::parse(&cell.text, file);
            let ast_program = parsed.program();
            let cell_lets_start = upstream_lets.len();

            for stmt in ast_program.statements() {
                if let Stmt::Let(let_stmt) = stmt {
                    let local_span = let_stmt.span(file);
                    let name = let_stmt.name().and_then(|n| n.text());
                    let stitched_start = program.len();
                    program.push(&cell.text[local_span.range()], file, local_span.start);
                    program.push_glue(Self::GLUE, file, local_span.end);
                    let stitched_end_with_glue = program.len();
                    upstream_lets.push(UpstreamLet {
                        cell_index,
                        name,
                        local_span,
                        stitched_start,
                        stitched_end_with_glue,
                        has_boundary_error: false,
                    });
                }
            }

            // Record upstream syntax errors that prevent splitting this cell cleanly into
            // statements (and could hide a `let`), and flag any upstream `let` with a boundary
            // error (`DS0106`, `DS0153`) that stitching with `GLUE` would otherwise mask.
            for child in ast_program.syntax().children() {
                if child.kind() == SyntaxKind::ERROR {
                    let r = child.text_range();
                    record_earliest(
                        &mut first_unsplit_error,
                        BrokenUpstream {
                            cell_index,
                            name: None,
                            local_span: Span::new(file, r.start().into(), r.end().into()),
                        },
                    );
                }
            }
            let cell_lets = &mut upstream_lets[cell_lets_start..];
            for err in &parsed.errors {
                if err.code == codes::DS0006 {
                    let span = err
                        .primary
                        .as_ref()
                        .map_or_else(|| Span::empty(file, 0), |l| l.span);
                    record_earliest(
                        &mut first_unsplit_error,
                        BrokenUpstream {
                            cell_index,
                            name: None,
                            local_span: span,
                        },
                    );
                } else if err.code == codes::DS0106
                    && let Some(primary) = &err.primary
                    && let Some(broken_let) = cell_lets
                        .iter_mut()
                        .find(|u| u.local_span.end == primary.span.start)
                {
                    broken_let.has_boundary_error = true;
                } else if err.code == codes::DS0153
                    && let Some(broken_let) = cell_lets
                        .iter_mut()
                        .find(|u| err.secondary.iter().any(|l| l.span.end == u.local_span.end))
                {
                    broken_let.has_boundary_error = true;
                }
            }
        }

        let upstream_end = program.len();
        let target_parsed = datascript_syntax::parse(&target_cell.text, target_file);
        let target_program = target_parsed.program();
        let target_fallback_span;

        match mode {
            CellMode::Cell => {
                program.push(&target_cell.text, target_file, 0);
                target_fallback_span = target_program
                    .statements()
                    .next()
                    .map(|stmt| stmt.span(target_file))
                    .or_else(|| {
                        target_program
                            .syntax()
                            .children()
                            .find(|c| c.kind() == SyntaxKind::ERROR)
                            .map(|n| {
                                let r = n.text_range();
                                Span::new(target_file, r.start().into(), r.end().into())
                            })
                    })
                    .unwrap_or_else(|| Span::empty(target_file, 0));
            }
            CellMode::Statement { statement_index } => {
                let mut included: Vec<(usize, Stmt)> = Vec::new();
                let mut query_count = 0usize;
                let mut found = false;
                for (stmt_index, stmt) in target_program.statements().enumerate() {
                    match &stmt {
                        Stmt::Let(_) => included.push((stmt_index, stmt)),
                        Stmt::Query(_) => {
                            if query_count == statement_index {
                                included.push((stmt_index, stmt));
                                query_count += 1;
                                found = true;
                                break;
                            }
                            query_count += 1;
                        }
                    }
                }
                if !found {
                    return Err(StitchError::StatementOutOfBounds {
                        cell_index: target_cell_index,
                        statement_index,
                        query_count,
                    });
                }
                target_fallback_span = included
                    .first()
                    .map(|(_, s)| s.span(target_file))
                    .unwrap_or_else(|| Span::empty(target_file, 0));
                push_target_statements(&mut program, &target_cell.text, target_file, &included);
            }
            CellMode::Bindings => {
                let lets: Vec<(usize, Stmt)> = target_program
                    .statements()
                    .enumerate()
                    .filter(|(_, s)| matches!(s, Stmt::Let(_)))
                    .collect();
                target_fallback_span = lets
                    .first()
                    .map(|(_, s)| s.span(target_file))
                    .unwrap_or_else(|| Span::empty(target_file, 0));
                if lets.is_empty() {
                    program.push("", target_file, 0);
                } else {
                    push_target_statements(&mut program, &target_cell.text, target_file, &lets);
                }
            }
        }

        program.cell_context = Some(Box::new(CellContext {
            upstream_end,
            upstream_lets,
            first_unsplit_error,
            target_fallback_span,
        }));
        Ok(program)
    }

    /// Appends user text `text`, which starts at byte offset `local` of `file`.
    pub fn push(&mut self, text: &str, file: FileId, local: u32) {
        self.segments.push(Segment {
            start: self.len(),
            file,
            local,
            len: Some(len32(text)),
        });
        self.text.push_str(text);
    }

    /// Appends synthetic glue text. Every offset inside it maps to `(file, local)`.
    pub fn push_glue(&mut self, text: &str, file: FileId, local: u32) {
        self.segments.push(Segment {
            start: self.len(),
            file,
            local,
            len: None,
        });
        self.text.push_str(text);
    }

    /// The combined stitched source text.
    pub fn text(&self) -> &str {
        &self.text
    }

    /// Byte length of the combined stitched text.
    pub fn len(&self) -> u32 {
        len32(&self.text)
    }

    /// Whether the combined stitched text is empty.
    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    /// The file id that location-less diagnostics map to.
    pub fn default_file(&self) -> FileId {
        self.default_file
    }

    /// Builds a [`SourceFile`] holding the stitched text under display name `name`.
    pub fn source(&self, name: impl Into<String>) -> SourceFile {
        SourceFile::new(name, self.text.clone())
    }

    /// Whether stitching detected an upstream cell that cannot be split into statements (top-level
    /// syntax error or unclosed block comment `DS0006`).
    ///
    /// Prefer [`into_run_plan`](Self::into_run_plan) in execution and export paths so the
    /// `Execute` vs `CheckOnly` branch is enforced by the type system (D-067).
    pub fn has_upstream_syntax_error(&self) -> bool {
        self.cell_context
            .as_ref()
            .is_some_and(|ctx| ctx.first_unsplit_error.is_some())
    }

    /// Classifies this stitched program for interactive execution or export (D-067).
    ///
    /// Returns [`CellRunPlan::CheckOnly`] when [`has_upstream_syntax_error`](Self::has_upstream_syntax_error)
    /// is `true`, and [`CellRunPlan::Execute`] otherwise.
    pub fn into_run_plan(self) -> CellRunPlan {
        if self.has_upstream_syntax_error() {
            CellRunPlan::CheckOnly(self)
        } else {
            CellRunPlan::Execute(self)
        }
    }

    /// Maps a byte `offset` in the stitched text back to `(file, local_byte_offset)`.
    pub fn map_offset(&self, offset: u32) -> (FileId, u32) {
        let index = self.segments.partition_point(|s| s.start <= offset);
        let Some(segment) = index.checked_sub(1).map(|i| &self.segments[i]) else {
            return (self.default_file, 0);
        };
        match segment.len {
            Some(len) => (
                segment.file,
                segment.local + (offset - segment.start).min(len),
            ),
            None => (segment.file, segment.local),
        }
    }

    /// Maps an exclusive end byte offset (`end > start`) back to `(file, local_byte_offset)`.
    ///
    /// Using `<` rather than `<=` ensures the exclusive end of one segment does not spill into an
    /// immediately following segment from a different file.
    fn map_end_offset(&self, end: u32) -> (FileId, u32) {
        let index = self.segments.partition_point(|s| s.start < end);
        let Some(segment) = index.checked_sub(1).map(|i| &self.segments[i]) else {
            return (self.default_file, 0);
        };
        match segment.len {
            Some(len) => (segment.file, segment.local + (end - segment.start).min(len)),
            None => (segment.file, segment.local),
        }
    }

    /// Maps a byte offset `local` in `file` forward into the stitched text, if that position is
    /// included in a non-glue segment.
    pub fn stitched_offset(&self, file: FileId, local: u32) -> Option<u32> {
        self.segments.iter().find_map(|s| {
            let len = s.len?;
            (s.file == file && s.local <= local && local <= s.local + len)
                .then(|| s.start + (local - s.local))
        })
    }

    /// Maps a [`Span`] from [`Self::FILE_ID`] back to its originating file and local byte offsets.
    ///
    /// Spans already pointing to another file are returned unchanged. A span that crosses two
    /// different inputs shrinks to an empty span at its start.
    pub fn map_span(&self, span: Span) -> Span {
        if span.file != Self::FILE_ID {
            return span;
        }
        let (file, start) = self.map_offset(span.start);
        if span.is_empty() {
            return Span::empty(file, start);
        }
        let (end_file, end) = self.map_end_offset(span.end);
        if end_file == file && end >= start {
            Span::new(file, start, end)
        } else {
            Span::empty(file, start)
        }
    }

    /// Maps a [`Span`] from [`Self::FILE_ID`] back to `(cell_index, local_span)`.
    ///
    /// Returns `None` if the mapped span's file is still [`Self::FILE_ID`].
    pub fn map_cell_span(&self, span: Span) -> Option<(usize, Span)> {
        let mapped = self.map_span(span);
        (mapped.file != Self::FILE_ID).then_some((mapped.file.0 as usize, mapped))
    }

    /// Maps a byte range `[start..end)` in the stitched text back to `(file, local_start, local_end)`.
    pub fn map_range(&self, start: usize, end: usize) -> Option<(FileId, usize, usize)> {
        let start = u32::try_from(start).ok()?;
        let end = u32::try_from(end).ok()?;
        let mapped = self.map_span(Span::new(Self::FILE_ID, start, end));
        Some((mapped.file, mapped.start as usize, mapped.end as usize))
    }

    /// Rewrites every span in `d` (primary label, secondary labels, suggestion edits, and `file`)
    /// from [`Self::FILE_ID`] back to its originating input or cell.
    pub fn map_diagnostic(&self, mut d: Diagnostic) -> Diagnostic {
        for label in d.primary.iter_mut().chain(d.secondary.iter_mut()) {
            label.span = self.map_span(label.span);
        }
        for help in &mut d.help {
            for edit in help.suggestion.iter_mut().flat_map(|s| s.edits.iter_mut()) {
                edit.span = self.map_span(edit.span);
            }
        }
        if d.file == Some(Self::FILE_ID) {
            d.file = Some(self.default_file);
        }
        d
    }

    /// Maps diagnostics from checking a whole notebook (or custom stitched program) back to their
    /// originating files/cells, keeping every diagnostic.
    pub fn map_diagnostics(&self, diagnostics: Vec<Diagnostic>) -> Vec<Diagnostic> {
        diagnostics
            .into_iter()
            .map(|d| self.map_diagnostic(d))
            .collect()
    }

    /// Maps diagnostics from checking a whole notebook directly to UTF-16 [`CellDiagnostic`]s
    /// (D-025).
    pub fn map_diagnostics_utf16(
        &self,
        diagnostics: Vec<Diagnostic>,
        cells: &[Cell],
    ) -> Vec<CellDiagnostic> {
        let sources = Self::cell_source_map(cells);
        self.map_diagnostics(diagnostics)
            .iter()
            .map(|d| CellDiagnostic::from_diagnostic(d, &sources))
            .collect()
    }

    /// Applies the single-cell run `DS1085` rule (WEB_UI.md §3, D-064, D-076) and maps remaining
    /// diagnostics back to their cells:
    ///
    /// - Drops every diagnostic whose primary span falls in the prepended upstream text (both
    ///   errors and warnings; live check shows them on their own cells).
    /// - Blocks with one [`DS1085`] error if an upstream cell cannot be split into statements (or
    ///   has an unnamed `let` syntax error), or if the target cell references a broken upstream
    ///   `let` directly or through a chain of upstream `let`s (naming the chain when indirect).
    ///   Unused broken upstream `let`s do not block.
    /// - Keeps and maps all diagnostics located in the target cell (including secondary labels
    ///   pointing back to upstream cells, such as cross-cell `DS1003`).
    ///
    /// On a program not built with [`StitchedProgram::for_cell`], this falls back to
    /// [`map_diagnostics`](Self::map_diagnostics).
    pub fn map_cell_diagnostics(&self, analysis: &Analysis) -> Vec<Diagnostic> {
        let Some(ctx) = &self.cell_context else {
            return self.map_diagnostics(analysis.diagnostics.clone());
        };

        let mut unconditional_block = ctx.first_unsplit_error.clone();
        let mut direct_broken: BTreeMap<String, BrokenUpstream> = BTreeMap::new();

        for u in &ctx.upstream_lets {
            if u.has_boundary_error {
                let broken = BrokenUpstream {
                    cell_index: u.cell_index,
                    name: u.name.clone(),
                    local_span: u.local_span,
                };
                match &u.name {
                    Some(name) => record_earliest_for(&mut direct_broken, name, broken),
                    None => record_earliest(&mut unconditional_block, broken),
                }
            }
        }

        let all_diags = analysis.uncapped_diagnostics();
        let mut kept = Vec::with_capacity(all_diags.len());
        for d in all_diags {
            let upstream_start = d
                .primary
                .as_ref()
                .filter(|l| l.span.file == Self::FILE_ID && l.span.start < ctx.upstream_end)
                .map(|l| l.span.start);

            if let Some(start) = upstream_start {
                if d.is_error() {
                    match find_upstream_let(&ctx.upstream_lets, start) {
                        Some(u) => {
                            let broken = BrokenUpstream {
                                cell_index: u.cell_index,
                                name: u.name.clone(),
                                local_span: u.local_span,
                            };
                            match &u.name {
                                Some(name) => {
                                    record_earliest_for(&mut direct_broken, name, broken);
                                }
                                None => record_earliest(&mut unconditional_block, broken),
                            }
                        }
                        None => {
                            let mapped = self.map_span(
                                d.primary
                                    .as_ref()
                                    .expect("upstream_start came from primary")
                                    .span,
                            );
                            record_earliest(
                                &mut unconditional_block,
                                BrokenUpstream {
                                    cell_index: mapped.file.0 as usize,
                                    name: None,
                                    local_span: mapped,
                                },
                            );
                        }
                    }
                }
                continue;
            }

            kept.push(self.map_diagnostic(d.clone()));
        }

        // Map each named upstream `let` to its active (first) declaration, matching the binder's
        // `DS1003` rule, then build the active dependency graph and target-cell uses from the
        // binder's exact `let_refs`.
        let mut active_let_index: BTreeMap<&str, usize> = BTreeMap::new();
        for (idx, u) in ctx.upstream_lets.iter().enumerate() {
            if let Some(name) = &u.name {
                active_let_index.entry(name.as_str()).or_insert(idx);
            }
        }

        let mut upstream_deps: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        let mut target_uses: BTreeMap<&str, Span> = BTreeMap::new();

        for let_ref in &analysis.let_refs {
            if let_ref.span.file != Self::FILE_ID || let_ref.def_span.file != Self::FILE_ID {
                continue;
            }
            // Only references resolving to an upstream `let` participate in upstream blocking.
            if let_ref.def_span.start >= ctx.upstream_end {
                continue;
            }
            if let_ref.span.start < ctx.upstream_end {
                if let Some(owner_idx) =
                    find_upstream_let_index(&ctx.upstream_lets, let_ref.span.start)
                    && let Some(owner_name) = ctx.upstream_lets[owner_idx].name.as_deref()
                    && active_let_index.get(owner_name) == Some(&owner_idx)
                {
                    let deps = upstream_deps.entry(owner_name).or_default();
                    if !deps.contains(&let_ref.name.as_str()) {
                        deps.push(let_ref.name.as_str());
                    }
                }
            } else {
                let mapped = self.map_span(let_ref.span);
                target_uses
                    .entry(let_ref.name.as_str())
                    .and_modify(|existing| {
                        if mapped.start < existing.start {
                            *existing = mapped;
                        }
                    })
                    .or_insert(mapped);
            }
        }

        let mut best: Option<UpstreamBlock<'_>> = unconditional_block.map(|broken| UpstreamBlock {
            broken,
            primary_span: ctx.target_fallback_span,
            via: Vec::new(),
        });

        if !direct_broken.is_empty() {
            for (&start_name, &ref_span) in &target_uses {
                let mut visited: HashSet<&str> = HashSet::new();
                let mut queue: VecDeque<(&str, Vec<&str>)> = VecDeque::new();
                visited.insert(start_name);
                queue.push_back((start_name, Vec::new()));

                while let Some((current, via)) = queue.pop_front() {
                    if let Some(broken) = direct_broken.get(current) {
                        let candidate = UpstreamBlock {
                            broken: broken.clone(),
                            primary_span: ref_span,
                            via: via.clone(),
                        };
                        if best
                            .as_ref()
                            .is_none_or(|cur| candidate.rank() < cur.rank())
                        {
                            best = Some(candidate);
                        }
                    }
                    if let Some(deps) = upstream_deps.get(current) {
                        for &dep in deps {
                            if visited.insert(dep) {
                                let mut next_via = via.clone();
                                next_via.push(current);
                                queue.push_back((dep, next_via));
                            }
                        }
                    }
                }
            }
        }

        if let Some(block) = best {
            kept.insert(0, build_ds1085(&block));
        }

        Diagnostics::cap_errors(kept)
    }

    /// Runs [`map_cell_diagnostics`](Self::map_cell_diagnostics) and converts the result to UTF-16
    /// [`CellDiagnostic`]s (D-025).
    pub fn map_cell_diagnostics_utf16(
        &self,
        analysis: &Analysis,
        cells: &[Cell],
    ) -> Vec<CellDiagnostic> {
        let sources = Self::cell_source_map(cells);
        self.map_cell_diagnostics(analysis)
            .iter()
            .map(|d| CellDiagnostic::from_diagnostic(d, &sources))
            .collect()
    }

    /// Resolves a checked cell-stitched [`Analysis`] under the precise upstream blocking rule
    /// (WEB_UI.md §3, D-064, D-076) and, if no errors remain, plans the target cell's queries.
    ///
    /// - Drops all upstream diagnostics (errors and warnings).
    /// - Blocks with [`DS1085`] when an unsplit upstream cell exists or when the target cell uses
    ///   a broken upstream `let` directly or through a chain.
    /// - Ignores unused broken upstream `let`s so the target cell's queries still plan cleanly.
    ///
    /// Returned diagnostics (both `Ok` non-error diagnostics and `Err` diagnostics) are mapped to
    /// cell [`FileId`]s. Planned query spans remain in [`Self::FILE_ID`] so runtime diagnostics
    /// map cleanly through [`map_diagnostics`](Self::map_diagnostics) and
    /// [`map_diagnostics_utf16`](Self::map_diagnostics_utf16).
    pub fn compile_cell(
        &self,
        analysis: Analysis,
    ) -> Result<(Program, Vec<Diagnostic>), Vec<Diagnostic>> {
        let mut diagnostics = self.map_cell_diagnostics(&analysis);
        if diagnostics.iter().any(Diagnostic::is_error) {
            return Err(diagnostics);
        }
        if let Some(source) = analysis.pending_sources.first() {
            diagnostics.push(
                Diagnostic::error(
                    DS9001,
                    format!("internal error: the schema of {source} was never looked up"),
                )
                .in_file(self.default_file)
                .note("this is a bug in DataScript; please report it"),
            );
            return Err(diagnostics);
        }
        let mut queries = Vec::new();
        let mut internal = Vec::new();
        for query in analysis.hir.queries() {
            match crate::plan::plan_query(query) {
                Ok(plan) => queries.push(plan),
                Err(d) => internal.push(self.map_diagnostic(d)),
            }
        }
        if !internal.is_empty() {
            return Err(internal);
        }
        Ok((Program { queries }, diagnostics))
    }

    /// Returns, for each cell in `cells` (0-based, Markdown cells included), the `let` bindings
    /// visible to that cell in document order (M4-01, M4-17).
    ///
    /// `analysis` must come from checking this stitched program (`StitchedProgram::FILE_ID`).
    /// For a DataScript cell at index `i`, every active `let` defined in cells `0..=i` is
    /// included with its defining `cell_index`, kind (`scalar` or `table`), and inferred type,
    /// constant value, or output columns when known. Duplicate `let` definitions (`DS1003`) are
    /// ignored by the binder and omitted here, so only the active binding is reported. Markdown
    /// cells have an empty scope list.
    pub fn in_scope_lets(&self, analysis: &Analysis, cells: &[Cell]) -> Vec<Vec<LetSummary>> {
        // Lazily parsed only when a `LetValue::Error` needs its syntactic scalar-vs-table kind.
        let mut syntactic_tabular: Option<BTreeMap<(u32, u32), bool>> = None;

        let mut defined: Vec<LetSummary> = Vec::new();
        for stmt in &analysis.hir.statements {
            let Statement::Let(binding) = stmt else {
                continue;
            };
            let Some((cell_index, _)) = self.map_cell_span(binding.name_span) else {
                continue;
            };
            let (kind, ty, value, columns) = match &binding.value {
                LetValue::Scalar(expr) => (
                    LetSummaryKind::Scalar,
                    (!expr.ty.is_error()).then(|| expr.ty.name().to_owned()),
                    const_expr_value(expr).map(|v| v.to_string()),
                    None,
                ),
                LetValue::Table(pipeline) => (
                    LetSummaryKind::Table,
                    None,
                    None,
                    pipeline.columns.as_ref().map(|cols| {
                        cols.iter()
                            .map(|c| match &c.arrow_only {
                                Some(arrow) => LetColumn {
                                    name: c.name.clone(),
                                    ty: arrow.to_string(),
                                    arrow_type: Some(arrow.to_string()),
                                },
                                None => LetColumn {
                                    name: c.name.clone(),
                                    ty: c.ty.name().to_owned(),
                                    arrow_type: None,
                                },
                            })
                            .collect()
                    }),
                ),
                LetValue::Error => {
                    let map = syntactic_tabular.get_or_insert_with(|| {
                        let parsed = datascript_syntax::parse(&self.text, Self::FILE_ID);
                        let mut m = BTreeMap::new();
                        for stmt in parsed.program().statements() {
                            if let Stmt::Let(let_stmt) = stmt
                                && let Some(name_node) = let_stmt.name()
                            {
                                let span = name_node.span(Self::FILE_ID);
                                m.insert((span.start, span.end), let_stmt.is_tabular());
                            }
                        }
                        m
                    });
                    let is_tabular = map
                        .get(&(binding.name_span.start, binding.name_span.end))
                        .copied()
                        .unwrap_or(false);
                    let kind = if is_tabular {
                        LetSummaryKind::Table
                    } else {
                        LetSummaryKind::Scalar
                    };
                    (kind, None, None, None)
                }
            };
            defined.push(LetSummary {
                name: binding.name.clone(),
                kind,
                cell_index,
                ty,
                value,
                columns,
            });
        }

        let mut per_cell = Vec::with_capacity(cells.len());
        for (i, cell) in cells.iter().enumerate() {
            if cell.kind != CellKind::DataScript {
                per_cell.push(Vec::new());
                continue;
            }
            let visible = defined
                .iter()
                .filter(|summary| summary.cell_index <= i)
                .cloned()
                .collect();
            per_cell.push(visible);
        }
        per_cell
    }
}

fn const_expr_value(expr: &hir::Expr) -> Option<Value> {
    match &expr.kind {
        ExprKind::Let { value, .. } => const_expr_value(value),
        ExprKind::Literal(value) => Some(value.clone()),
        ExprKind::Unary {
            op: PrefixOp::Neg,
            operand,
        } => match const_expr_value(operand)? {
            Value::Null => Some(Value::Null),
            Value::Long(n) => n.checked_neg().map(Value::Long),
            Value::Real(x) => Some(Value::Real(-x)),
            Value::TimeSpan(us) => us.checked_neg().map(Value::TimeSpan),
            _ => None,
        },
        ExprKind::Unary {
            op: PrefixOp::Not,
            operand,
        } => match const_expr_value(operand)? {
            Value::Null => Some(Value::Null),
            Value::Bool(b) => Some(Value::Bool(!b)),
            _ => None,
        },
        ExprKind::Cast(inner) => match const_expr_value(inner)? {
            Value::Null => Some(Value::Null),
            v if inner.ty == expr.ty => Some(v),
            Value::Long(n) if expr.ty == crate::Type::Real => Some(Value::Real(n as f64)),
            _ => None,
        },
        _ => None,
    }
}

fn len32(text: &str) -> u32 {
    u32::try_from(text.len()).expect("stitched programs must be smaller than 4 GiB")
}

/// One blocking upstream cause and the target-cell reference (and optional intermediate `let`
/// chain) that reaches it.
struct UpstreamBlock<'a> {
    broken: BrokenUpstream,
    primary_span: Span,
    /// Intermediate upstream `let` names from the target cell's reference to `broken` (empty for
    /// direct references and unconditional unsplit syntax errors).
    via: Vec<&'a str>,
}

impl UpstreamBlock<'_> {
    /// Deterministic selection order: earliest broken root cause in document order, then shortest
    /// chain (direct beats indirect), then earliest reference in the target cell.
    fn rank(&self) -> (usize, u32, usize, u32) {
        let (cell_index, start) = self.broken.order_key();
        (cell_index, start, self.via.len(), self.primary_span.start)
    }
}

fn build_ds1085(block: &UpstreamBlock<'_>) -> Diagnostic {
    let cell_num = block.broken.cell_index + 1;
    let (message, primary_msg, secondary_msg) = match &block.broken.name {
        Some(name) if block.via.is_empty() => (
            format!("cannot run this cell because `{name}` (cell {cell_num}) has errors"),
            "references broken binding".to_string(),
            format!("`{name}` is defined here"),
        ),
        Some(name) => {
            let chain = block
                .via
                .iter()
                .map(|n| format!("`{n}`"))
                .collect::<Vec<_>>()
                .join(" -> ");
            (
                format!(
                    "cannot run this cell because `{name}` (cell {cell_num}) has errors (used via {chain})"
                ),
                format!("depends on broken `{name}`"),
                format!("`{name}` is defined here"),
            )
        }
        None => (
            format!("cannot run this cell because cell {cell_num} has a syntax error"),
            "blocked by upstream error".to_string(),
            "syntax error here".to_string(),
        ),
    };
    Diagnostic::error(DS1085, message)
        .primary(block.primary_span, primary_msg)
        .secondary(block.broken.local_span, secondary_msg)
        .help(format!(
            "fix the error in cell {cell_num}, then run this cell again"
        ))
}

fn record_earliest(slot: &mut Option<BrokenUpstream>, candidate: BrokenUpstream) {
    if slot
        .as_ref()
        .is_none_or(|cur| candidate.order_key() < cur.order_key())
    {
        *slot = Some(candidate);
    }
}

fn record_earliest_for(
    map: &mut BTreeMap<String, BrokenUpstream>,
    name: &str,
    candidate: BrokenUpstream,
) {
    match map.get_mut(name) {
        Some(cur) if candidate.order_key() < cur.order_key() => *cur = candidate,
        Some(_) => {}
        None => {
            map.insert(name.to_string(), candidate);
        }
    }
}

fn find_upstream_let_index(lets: &[UpstreamLet], stitched_offset: u32) -> Option<usize> {
    let idx = lets.partition_point(|u| u.stitched_start <= stitched_offset);
    idx.checked_sub(1)
        .filter(|&i| stitched_offset < lets[i].stitched_end_with_glue)
}

fn find_upstream_let(lets: &[UpstreamLet], stitched_offset: u32) -> Option<&UpstreamLet> {
    find_upstream_let_index(lets, stitched_offset).map(|i| &lets[i])
}

fn push_target_statements(
    program: &mut StitchedProgram,
    target_text: &str,
    target_file: FileId,
    stmts: &[(usize, Stmt)],
) {
    // Preserve verbatim gaps between consecutive included statements so syntax errors like a
    // missing `;` (`DS0106`) are never masked by synthetic glue; insert `GLUE` only where one or
    // more statements were omitted in between.
    let mut prev: Option<(usize, u32)> = None;
    for (stmt_index, stmt) in stmts {
        let span = stmt.span(target_file);
        if let Some((prev_index, prev_end)) = prev {
            if prev_index + 1 == *stmt_index {
                program.push(
                    &target_text[prev_end as usize..span.start as usize],
                    target_file,
                    prev_end,
                );
            } else {
                program.push_glue(StitchedProgram::GLUE, target_file, prev_end);
            }
        }
        program.push(&target_text[span.range()], target_file, span.start);
        prev = Some((*stmt_index, span.end));
    }
}

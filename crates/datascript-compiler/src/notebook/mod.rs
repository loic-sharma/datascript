//! `.dsnb` Markdown notebook parser, lossless serializer, and source-position mapping.
//!
//! DataScript notebooks are plain-text UTF-8 Markdown files whose top-level `ds` / `datascript`
//! fenced code blocks are DataScript cells and whose surrounding prose blocks are Markdown cells
//! (WEB_UI.md §2, D-064). A leading UTF-8 BOM (`\u{FEFF}`) is skipped before scanning and
//! preserved on lossless save.
//!
//! This module is pure (no filesystem, no async, no extra dependencies) and builds for
//! `wasm32-unknown-unknown`, so `datascript-server`, `ds run`/`ds check`/`ds lsp`, and
//! `datascript-wasm` share one canonical implementation.
//!
//! # Intentional CommonMark scanner limits (tracked in M4-18)
//!
//! The scanner is a lightweight line-based top-level block/fence scanner rather than a full
//! CommonMark parser. Both parser and serializer run the same scanner, so round-trips remain
//! lossless and self-consistent, with two known divergences from CommonMark rendering:
//! - **Lazy list continuation**: an unindented paragraph continuation line immediately after a
//!   list item (`- item\ncontinued\n  ```ds`) closes the list on the continuation line, so a
//!   following 2–3 space indented `ds` fence parses as a DataScript cell rather than staying
//!   inside the list item.
//! - **Multi-line HTML blocks**: HTML blocks such as `<!--\n```ds\n...\n```\n-->` or `<pre>` /
//!   `<div>` blocks are not tracked as opaque blocks, so a top-level `ds` fence inside a
//!   multi-line HTML comment still parses as a DataScript cell.

mod parse;
mod scanner;
mod serialize;

use std::ops::Range;

use datascript_diagnostics::{Diagnostic, FileId, Span};
use serde::{Deserialize, Serialize};

use crate::notebook::parse::{CellLayoutMeta, CellPositionMap, NotebookLayoutMeta};
use crate::stitch::StitchedProgram;

/// The kind of a `.dsnb` notebook cell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CellKind {
    /// A DataScript code cell.
    DataScript,
    /// A Markdown prose cell.
    Markdown,
}

/// Line ending convention detected in a `.dsnb` file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LineEnding {
    /// Unix line feed (`\n`).
    Lf,
    /// Windows carriage return + line feed (`\r\n`).
    CrLf,
}

impl LineEnding {
    /// The line ending string (`"\n"` or `"\r\n"`).
    pub fn as_str(self) -> &'static str {
        match self {
            LineEnding::Lf => "\n",
            LineEnding::CrLf => "\r\n",
        }
    }
}

/// A cell's kind and normalized text, without file-position or raw-byte metadata.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Cell {
    /// Whether this cell is DataScript code or Markdown prose.
    pub kind: CellKind,
    /// Normalized cell text: LF line endings, fences excluded for DataScript cells, and
    /// leading/trailing blank lines trimmed for Markdown cells.
    pub text: String,
}

impl Cell {
    /// Creates a DataScript cell.
    pub fn datascript(text: impl Into<String>) -> Self {
        Cell {
            kind: CellKind::DataScript,
            text: text.into(),
        }
    }

    /// Creates a Markdown cell.
    pub fn markdown(text: impl Into<String>) -> Self {
        Cell {
            kind: CellKind::Markdown,
            text: text.into(),
        }
    }
}

/// Optional YAML frontmatter (`--- ... ---` starting on line 1) preserved verbatim on round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Frontmatter {
    /// Exact original bytes of the frontmatter block, from line 1's opening `---` through the
    /// closing `---` (excluding the closing line's terminator).
    pub raw: String,
    /// Byte range of `raw` in the source `.dsnb` file.
    pub byte_range: Range<usize>,
}

/// A position inside the original `.dsnb` file, produced by mapping from a cell's normalized text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FilePosition {
    /// Byte offset from the start of the `.dsnb` file.
    pub byte_offset: usize,
    /// 1-based line number in the `.dsnb` file.
    pub line: u32,
    /// 1-based character column in the `.dsnb` file (for terminal and plain diagnostic renderers).
    pub column: u32,
    /// 1-based UTF-16 code-unit column in the `.dsnb` file (for LSP and JSON diagnostics, D-025).
    pub utf16_column: u32,
    /// UTF-16 code-unit offset from the start of the `.dsnb` file (D-025).
    pub utf16_offset: u32,
}

/// One cell parsed from a `.dsnb` file, carrying its normalized text, raw byte range, and
/// cell-to-file source position map.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCell {
    /// Whether this cell is DataScript code or Markdown prose.
    pub kind: CellKind,
    /// Normalized cell text (LF line endings, no fences for DataScript, leading/trailing blank
    /// lines trimmed for Markdown).
    pub text: String,
    pub(crate) positions: CellPositionMap,
    pub(crate) layout: CellLayoutMeta,
}

impl ParsedCell {
    /// Extracts the plain [`Cell`] (`{ kind, text }`).
    pub fn to_cell(&self) -> Cell {
        Cell {
            kind: self.kind,
            text: self.text.clone(),
        }
    }

    /// Byte range of this cell in the original `.dsnb` file, including opening/closing fences for
    /// DataScript cells and excluding inter-cell separators or `<!-- ds:cell -->` delimiters.
    pub fn raw_range(&self) -> Range<usize> {
        self.layout.raw_range.clone()
    }

    /// Byte range of this cell's body lines in the original `.dsnb` file (excludes opening and
    /// closing fence lines for DataScript cells; equals [`raw_range`](Self::raw_range) for
    /// Markdown cells).
    pub fn content_range(&self) -> Range<usize> {
        self.layout.content_range.clone()
    }

    /// Whether this cell ended with an unclosed top-level code fence running to EOF.
    pub fn has_unclosed_fence(&self) -> bool {
        self.layout.unclosed_fence.is_some()
    }

    /// Maps a byte offset inside [`self.text`](Self::text) back to its [`FilePosition`] in the
    /// `.dsnb` file, accounting for fence lines, stripped indentation, unescaped `:literal` markers,
    /// and CRLF line endings.
    ///
    /// Out-of-range offsets are clamped to `self.text.len()`, and offsets inside a multi-byte
    /// UTF-8 character move back to the character's starting byte boundary.
    pub fn file_position(&self, cell_byte_offset: usize) -> FilePosition {
        self.positions.file_position(&self.text, cell_byte_offset)
    }

    /// Maps a byte range inside [`self.text`](Self::text) back to a byte range in the `.dsnb`
    /// file.
    pub fn file_byte_range(&self, cell_byte_range: Range<usize>) -> Range<usize> {
        let start = self.file_position(cell_byte_range.start).byte_offset;
        let end = self.file_position(cell_byte_range.end).byte_offset;
        start..end
    }

    /// Maps a byte range inside [`self.text`](Self::text) back to a [`Span`] pointing into `file`.
    ///
    /// # Panics
    ///
    /// Panics if the mapped file offsets exceed `u32::MAX`.
    pub fn file_span(&self, cell_byte_range: Range<usize>, file: FileId) -> Span {
        let range = self.file_byte_range(cell_byte_range);
        Span::new(
            file,
            u32::try_from(range.start).expect("notebook larger than 4 GiB"),
            u32::try_from(range.end).expect("notebook larger than 4 GiB"),
        )
    }

    /// Reverse-maps a byte offset in the `.dsnb` file to a byte offset in [`self.text`](Self::text).
    ///
    /// Returns `None` if `file_byte_offset` lies outside this cell's body lines (for example on a
    /// fence line or in a separator). Offsets in a DataScript body line's stripped leading
    /// indentation map to the start of that normalized line, and offsets inside a multi-byte UTF-8
    /// character clamp back to the character's starting byte boundary.
    pub fn cell_offset_from_file_byte(&self, file_byte_offset: usize) -> Option<usize> {
        self.positions
            .cell_offset_from_file_byte(&self.text, file_byte_offset)
    }
}

/// A parsed `.dsnb` notebook.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notebook {
    /// Optional YAML frontmatter at line 1, preserved verbatim.
    pub frontmatter: Option<Frontmatter>,
    /// Cells in document order.
    pub cells: Vec<ParsedCell>,
    /// Dominant line ending of the source file (`CrLf` if CRLF lines outnumber LF lines, else `Lf`).
    pub line_ending: LineEnding,
    pub(crate) layout: NotebookLayoutMeta,
}

impl Notebook {
    /// Returns the notebook's cells as plain [`Cell`] values (`{ kind, text }`).
    pub fn to_cells(&self) -> Vec<Cell> {
        self.cells.iter().map(ParsedCell::to_cell).collect()
    }

    /// Finds the cell containing `file_byte_offset` in its body lines, returning
    /// `(cell_index, cell_byte_offset)`.
    pub fn cell_at_file_byte(&self, file_byte_offset: usize) -> Option<(usize, usize)> {
        for (idx, cell) in self.cells.iter().enumerate() {
            if let Some(local) = cell.cell_offset_from_file_byte(file_byte_offset) {
                return Some((idx, local));
            }
        }
        None
    }

    /// Finds the DataScript cell body containing `file_byte_offset`, returning
    /// `(cell_index, cell_byte_offset)`.
    ///
    /// Returns `None` when `file_byte_offset` lies in Markdown prose, frontmatter, a separator,
    /// on a fence line (including the closing fence of a zero-line `` ```ds\n``` `` cell), or at
    /// the end of an unclosed opening fence with no trailing newline. An unclosed empty fence
    /// followed by a newline (`` ```ds\n ``) matches at the new body line.
    pub fn datascript_cell_at_file_byte(&self, file_byte_offset: usize) -> Option<(usize, usize)> {
        for (idx, cell) in self.cells.iter().enumerate() {
            if cell.kind != CellKind::DataScript {
                continue;
            }
            if cell.positions.lines.is_empty()
                && !(cell.has_unclosed_fence()
                    && cell.positions.empty_pos.byte_offset > cell.layout.raw_range.end)
            {
                continue;
            }
            if let Some(local) = cell.cell_offset_from_file_byte(file_byte_offset) {
                return Some((idx, local));
            }
        }
        None
    }

    /// Maps a [`Span`] from `stitched` ([`StitchedProgram::FILE_ID`]) back to a [`Span`] in the
    /// original `.dsnb` file (`file`), accounting for Markdown prose, fence lines, stripped
    /// indentation, and CRLF line endings.
    ///
    /// Spans already pointing to another file are returned unchanged. If `stitched` has no
    /// DataScript cells, spans in [`StitchedProgram::FILE_ID`] map to an empty span at byte 0 of
    /// `file`.
    pub fn map_stitched_span(&self, stitched: &StitchedProgram, span: Span, file: FileId) -> Span {
        if span.file != StitchedProgram::FILE_ID {
            return span;
        }
        let cell_span = stitched.map_span(span);
        if cell_span.file == StitchedProgram::FILE_ID {
            return Span::empty(file, 0);
        }
        let Some(cell) = self.cells.get(cell_span.file.0 as usize) else {
            return Span::empty(file, 0);
        };
        cell.file_span(cell_span.start as usize..cell_span.end as usize, file)
    }

    /// Maps a byte range `range` in `stitched`'s combined text back to a byte range in the
    /// original `.dsnb` file.
    ///
    /// Returns `None` if `range` does not map to a cell in this notebook.
    pub fn map_stitched_range(
        &self,
        stitched: &StitchedProgram,
        range: Range<usize>,
    ) -> Option<Range<usize>> {
        let (cell_file, local_start, local_end) = stitched.map_range(range.start, range.end)?;
        if cell_file == StitchedProgram::FILE_ID {
            return None;
        }
        let cell = self.cells.get(cell_file.0 as usize)?;
        Some(cell.file_byte_range(local_start..local_end))
    }

    /// Rewrites every span in `diagnostic` (primary label, secondary labels, suggestion edits, and
    /// location-less `file`) from `stitched` ([`StitchedProgram::FILE_ID`]) to exact byte spans in
    /// the original `.dsnb` file (`file`).
    pub fn map_stitched_diagnostic(
        &self,
        stitched: &StitchedProgram,
        mut diagnostic: Diagnostic,
        file: FileId,
    ) -> Diagnostic {
        for label in diagnostic
            .primary
            .iter_mut()
            .chain(diagnostic.secondary.iter_mut())
        {
            label.span = self.map_stitched_span(stitched, label.span, file);
        }
        for help in &mut diagnostic.help {
            for edit in help.suggestion.iter_mut().flat_map(|s| s.edits.iter_mut()) {
                edit.span = self.map_stitched_span(stitched, edit.span, file);
            }
        }
        if diagnostic.file == Some(StitchedProgram::FILE_ID) {
            diagnostic.file = Some(file);
        }
        diagnostic
    }

    /// Maps every diagnostic from checking or running `stitched` back to exact byte spans in the
    /// original `.dsnb` file (`file`).
    pub fn map_stitched_diagnostics(
        &self,
        stitched: &StitchedProgram,
        diagnostics: Vec<Diagnostic>,
        file: FileId,
    ) -> Vec<Diagnostic> {
        diagnostics
            .into_iter()
            .map(|d| self.map_stitched_diagnostic(stitched, d, file))
            .collect()
    }
}

/// Parses a `.dsnb` Markdown notebook into its frontmatter and cells.
pub fn parse(text: &str) -> Notebook {
    parse::parse_notebook(text)
}

/// Normalizes a cell list: converts CRLF/CR to LF, trims leading/trailing blank lines from
/// Markdown cells, and drops empty/whitespace-only Markdown cells.
pub fn normalize_cells(cells: &[Cell]) -> Vec<Cell> {
    serialize::normalize_cells(cells)
}

/// Serializes `cells` canonically to `.dsnb` Markdown (LF line endings, `` ```ds `` fences widened
/// as needed, `\n\n` separators, `<!-- ds:cell -->` between adjacent Markdown cells, and boundary
/// escaping).
pub fn serialize(cells: &[Cell]) -> String {
    serialize::serialize_cells(cells)
}

/// Serializes `cells` losslessly against `base_text` by content-diffing `(kind, text)` (WEB_UI.md
/// §2).
///
/// Untouched cells keep their exact original bytes, line endings, and fence styles; modified or
/// new cells are serialized canonically. Frontmatter is preserved verbatim, separators are
/// recomputed whenever neighbours change, and cell-boundary safety rules are enforced for every
/// cell in its new position.
pub fn serialize_with_base(base_text: &str, cells: &[Cell]) -> String {
    serialize::serialize_cells_with_base(base_text, cells)
}

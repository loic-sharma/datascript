//! Open documents, incremental text changes, and `.dsnb` notebook preparation.

use std::ops::Range;

use datascript_compiler::notebook::{self, Notebook};
use datascript_compiler::{CellMode, StitchedProgram};
use datascript_diagnostics::{Diagnostic, FileId, SourceFile, Span};
use tower_lsp_server::ls_types::{self as lsp, Position, TextDocumentContentChangeEvent};

use crate::convert;

/// Every open document is represented as file 0: the server checks one document at a time.
pub(crate) const FILE: FileId = FileId(0);

/// A prepared `.ds` script or `.dsnb` notebook for checking, running, or IDE queries.
///
/// For `.ds` scripts, the program text is the document text itself. For `.dsnb` notebooks, the
/// Markdown file is parsed (M4-13) and its DataScript cells are stitched (M4-08), while all spans,
/// ranges, and diagnostics map back to exact positions in the original `.dsnb` buffer.
#[derive(Debug, Clone)]
pub(crate) struct PreparedNotebook {
    notebook: Notebook,
    stitched: StitchedProgram,
    stitched_src: SourceFile,
}

#[derive(Debug, Clone)]
pub(crate) enum PreparedDoc {
    Script {
        raw: SourceFile,
    },
    Notebook {
        raw: SourceFile,
        inner: Box<PreparedNotebook>,
    },
}

impl PreparedDoc {
    /// Prepares a whole `.ds` script or whole `.dsnb` notebook (for diagnostics, code actions,
    /// navigation, rename, symbols, semantic tokens, CodeLens, and `datascript/run`).
    pub(crate) fn whole(name: String, text: String, is_notebook: bool) -> Self {
        let raw = SourceFile::new(name, text);
        if !is_notebook {
            return PreparedDoc::Script { raw };
        }
        let notebook = notebook::parse(raw.text());
        let cells = notebook.to_cells();
        let stitched = StitchedProgram::whole_notebook(&cells);
        let stitched_src = stitched.source(raw.name());
        PreparedDoc::Notebook {
            raw,
            inner: Box::new(PreparedNotebook {
                notebook,
                stitched,
                stitched_src,
            }),
        }
    }

    /// Prepares a document for a cursor IDE request (`completion`, `hover`, `signature_help`) at
    /// `position`, returning the prepared document and the byte offset inside its program text.
    ///
    /// For `.dsnb` notebooks, returns `None` when `position` lies outside a DataScript cell body
    /// (Markdown prose, frontmatter, separators, or fence lines). Otherwise stitches all upstream
    /// `let`s plus the cursor's cell via [`StitchedProgram::for_cell`] (`CellMode::Cell`).
    pub(crate) fn for_cursor(
        name: String,
        text: String,
        is_notebook: bool,
        position: Position,
    ) -> Option<(Self, usize)> {
        let file_byte = offset_at(&text, position);
        let raw = SourceFile::new(name, text);
        if !is_notebook {
            return Some((PreparedDoc::Script { raw }, file_byte));
        }
        let notebook = notebook::parse(raw.text());
        let (cell_idx, local_byte) = notebook.datascript_cell_at_file_byte(file_byte)?;
        let cells = notebook.to_cells();
        let stitched = StitchedProgram::for_cell(&cells, cell_idx, CellMode::Cell).ok()?;
        let local_u32 = u32::try_from(local_byte).ok()?;
        let stitched_offset =
            stitched.stitched_offset(StitchedProgram::cell_file_id(cell_idx), local_u32)? as usize;
        let stitched_src = stitched.source(raw.name());
        Some((
            PreparedDoc::Notebook {
                raw,
                inner: Box::new(PreparedNotebook {
                    notebook,
                    stitched,
                    stitched_src,
                }),
            },
            stitched_offset,
        ))
    }

    /// Maps an LSP `position` in the original document to a byte offset inside the prepared
    /// program text, returning `None` if `position` is outside any DataScript cell body.
    pub(crate) fn cursor_offset(&self, position: Position) -> Option<usize> {
        let file_byte = offset_at(self.raw().text(), position);
        match self {
            PreparedDoc::Script { .. } => Some(file_byte),
            PreparedDoc::Notebook { inner, .. } => {
                let (cell_idx, local_byte) =
                    inner.notebook.datascript_cell_at_file_byte(file_byte)?;
                let local_u32 = u32::try_from(local_byte).ok()?;
                inner
                    .stitched
                    .stitched_offset(StitchedProgram::cell_file_id(cell_idx), local_u32)
                    .map(|o| o as usize)
            }
        }
    }

    /// The original document buffer (`.ds` or `.dsnb`), used for UTF-16 LSP positions and
    /// diagnostic rendering.
    pub(crate) fn raw(&self) -> &SourceFile {
        match self {
            PreparedDoc::Script { raw } | PreparedDoc::Notebook { raw, .. } => raw,
        }
    }

    /// The [`SourceFile`] and [`FileId`] to pass to compiler and session entry points.
    pub(crate) fn program_source(&self) -> (&SourceFile, FileId) {
        match self {
            PreparedDoc::Script { raw } => (raw, FILE),
            PreparedDoc::Notebook { inner, .. } => (&inner.stitched_src, StitchedProgram::FILE_ID),
        }
    }

    /// Maps a [`Span`] from the prepared program back to a [`Span`] in [`Self::raw`].
    pub(crate) fn map_span(&self, span: Span) -> Span {
        match self {
            PreparedDoc::Script { .. } => span,
            PreparedDoc::Notebook { inner, .. } => {
                inner
                    .notebook
                    .map_stitched_span(&inner.stitched, span, FILE)
            }
        }
    }

    /// Maps a byte range `[start..end)` in the prepared program back to a byte range in
    /// [`Self::raw`].
    pub(crate) fn map_byte_range(&self, start: usize, end: usize) -> Option<Range<usize>> {
        match self {
            PreparedDoc::Script { .. } => Some(start..end),
            PreparedDoc::Notebook { inner, .. } => inner
                .notebook
                .map_stitched_range(&inner.stitched, start..end),
        }
    }

    /// Maps a byte range `[start..end)` in the prepared program to a UTF-16 LSP [`lsp::Range`] in
    /// [`Self::raw`].
    pub(crate) fn map_range_to_lsp(&self, start: usize, end: usize) -> lsp::Range {
        let (_, file) = self.program_source();
        let mapped = self.map_span(Span::new(file, start as u32, end as u32));
        convert::range_of(self.raw(), mapped)
    }

    /// 1-based line number in [`Self::raw`] corresponding to byte `offset` in the prepared program.
    pub(crate) fn line_of(&self, offset: usize) -> usize {
        let (_, file) = self.program_source();
        let mapped = self.map_span(Span::empty(file, offset as u32));
        self.raw().line_col(mapped.start).line as usize
    }

    /// Maps one diagnostic from the prepared program back to [`Self::raw`].
    pub(crate) fn map_diagnostic(&self, diagnostic: Diagnostic) -> Diagnostic {
        match self {
            PreparedDoc::Script { .. } => diagnostic,
            PreparedDoc::Notebook { inner, .. } => {
                inner
                    .notebook
                    .map_stitched_diagnostic(&inner.stitched, diagnostic, FILE)
            }
        }
    }

    /// Maps every diagnostic from the prepared program back to [`Self::raw`].
    pub(crate) fn map_diagnostics(&self, diagnostics: Vec<Diagnostic>) -> Vec<Diagnostic> {
        match self {
            PreparedDoc::Script { .. } => diagnostics,
            PreparedDoc::Notebook { inner, .. } => {
                inner
                    .notebook
                    .map_stitched_diagnostics(&inner.stitched, diagnostics, FILE)
            }
        }
    }
}

/// The byte offset of an LSP position in `text`.
///
/// Lines end at `\n`, `\r\n` or a lone `\r` (as in `SourceFile`); characters are UTF-16 code
/// units. Following the LSP, a character past the end of its line means the end of the line, and
/// a line past the end of the text means the end of the text. A position inside a surrogate pair
/// moves back to the start of the character.
pub(crate) fn offset_at(text: &str, position: Position) -> usize {
    let bytes = text.as_bytes();
    let mut line_start = 0;
    for _ in 0..position.line {
        let Some(rel) = bytes[line_start..]
            .iter()
            .position(|&b| b == b'\n' || b == b'\r')
        else {
            return text.len();
        };
        let end = line_start + rel;
        line_start = if bytes[end] == b'\r' && bytes.get(end + 1) == Some(&b'\n') {
            end + 2
        } else {
            end + 1
        };
    }
    let mut units = 0u32;
    for (i, c) in text[line_start..].char_indices() {
        if c == '\n' || c == '\r' {
            return line_start + i;
        }
        units += c.len_utf16() as u32;
        if units > position.character {
            return line_start + i;
        }
    }
    text.len()
}

/// Applies the changes of one `textDocument/didChange` notification, in order.
///
/// A change without a range replaces the whole text.
pub(crate) fn apply_changes(text: &mut String, changes: Vec<TextDocumentContentChangeEvent>) {
    for change in changes {
        match change.range {
            Some(range) => {
                let start = offset_at(text, range.start);
                let end = offset_at(text, range.end).max(start);
                text.replace_range(start..end, &change.text);
            }
            None => *text = change.text,
        }
    }
}

#[cfg(test)]
mod tests {
    use tower_lsp_server::ls_types::Range;

    use super::*;

    fn pos(line: u32, character: u32) -> Position {
        Position { line, character }
    }

    #[test]
    fn offsets_count_utf16_and_every_line_break() {
        let text = "a😀b\r\ncd\ref\n";
        assert_eq!(offset_at(text, pos(0, 0)), 0);
        assert_eq!(offset_at(text, pos(0, 1)), 1);
        assert_eq!(offset_at(text, pos(0, 2)), 1); // inside the surrogate pair
        assert_eq!(offset_at(text, pos(0, 3)), 5);
        assert_eq!(offset_at(text, pos(0, 9)), 6); // past the end of the line
        assert_eq!(offset_at(text, pos(1, 0)), 8);
        assert_eq!(offset_at(text, pos(2, 1)), 12); // after a lone `\r`
        assert_eq!(offset_at(text, pos(3, 0)), text.len());
        assert_eq!(offset_at(text, pos(7, 3)), text.len());
    }

    #[test]
    fn incremental_and_full_changes() {
        let mut text = String::from("from t\n| take 5\n");
        let edit = |start, end, new: &str| TextDocumentContentChangeEvent {
            range: Some(Range { start, end }),
            range_length: None,
            text: new.into(),
        };
        apply_changes(
            &mut text,
            vec![
                edit(pos(1, 7), pos(1, 8), "10"),
                edit(pos(0, 5), pos(0, 6), "orders"),
            ],
        );
        assert_eq!(text, "from orders\n| take 10\n");
        apply_changes(&mut text, vec![edit(pos(2, 0), pos(2, 0), "| count")]);
        assert_eq!(text, "from orders\n| take 10\n| count");
        apply_changes(
            &mut text,
            vec![TextDocumentContentChangeEvent {
                range: None,
                range_length: None,
                text: "x".into(),
            }],
        );
        assert_eq!(text, "x");
    }

    #[test]
    fn incremental_changes_across_and_after_surrogate_pairs_and_inverted_ranges() {
        let edit = |start, end, new: &str| TextDocumentContentChangeEvent {
            range: Some(Range { start, end }),
            range_length: None,
            text: new.into(),
        };

        // Edit after a surrogate pair (`😀` is 2 UTF-16 units): `a` = 0..1, `😀` = 1..3, `b` = 3..4.
        let mut text = String::from("a😀bc");
        apply_changes(&mut text, vec![edit(pos(0, 3), pos(0, 4), "B")]);
        assert_eq!(text, "a😀Bc");

        // Edit across a surrogate pair (replacing `😀B` at UTF-16 1..4).
        apply_changes(&mut text, vec![edit(pos(0, 1), pos(0, 4), "XY")]);
        assert_eq!(text, "aXYc");

        // Edit whose start or end lands inside a surrogate pair clamps back to its start boundary
        // without splitting UTF-8 bytes or panicking.
        let mut emoji = String::from("x😀y");
        apply_changes(&mut emoji, vec![edit(pos(0, 2), pos(0, 3), "!")]);
        assert_eq!(emoji, "x!y");
        let mut emoji_end = String::from("x😀y");
        apply_changes(&mut emoji_end, vec![edit(pos(0, 1), pos(0, 2), "!")]);
        assert_eq!(emoji_end, "x!😀y");

        // Inverted range (`range.start > range.end`) on the same line and across lines clamps
        // `end` to `start`, inserting at `start` without panicking.
        let mut multi = String::from("first\nsecond");
        apply_changes(&mut multi, vec![edit(pos(0, 5), pos(0, 2), "!")]);
        assert_eq!(multi, "first!\nsecond");
        apply_changes(&mut multi, vec![edit(pos(1, 3), pos(0, 1), "_")]);
        assert_eq!(multi, "first!\nsec_ond");
    }
}

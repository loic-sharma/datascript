//! `.dsnb` notebook parser and cell-to-file source position mapping.

use std::ops::Range;

use crate::notebook::scanner::{
    HtmlBlockKind, LITERAL_SUFFIX, LineAction, MarkdownScanner, OpenFence, RawLine, UTF8_BOM,
    is_blank_line, is_fence_close, is_frontmatter_delimiter, split_lines, strip_leading_spaces,
    utf16_len,
};
use crate::notebook::{CellKind, FilePosition, Frontmatter, LineEnding, Notebook, ParsedCell};

/// Mapping metadata for one line of a parsed cell's normalized text back to the `.dsnb` file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MappedLine {
    /// Byte offset of the start of this line in `ParsedCell::text`.
    pub norm_start: usize,
    /// Byte offset of the end of this line's content in `ParsedCell::text` (before `\n` or EOF).
    pub norm_end: usize,
    /// 1-based line number in the `.dsnb` file.
    pub file_line: u32,
    /// Byte offset of the start of this physical line in the `.dsnb` file.
    pub file_line_byte_start: usize,
    /// Byte offset in the `.dsnb` file where this line's unstripped content begins.
    pub file_content_byte_start: usize,
    /// Byte offset of `content_end` of this physical line in the `.dsnb` file.
    pub file_content_byte_end: usize,
    /// 1-based character column of `file_content_byte_start` in the `.dsnb` file.
    pub file_content_char_col: u32,
    /// 1-based UTF-16 column of `file_content_byte_start` in the `.dsnb` file.
    pub file_content_utf16_col: u32,
    /// UTF-16 offset from the start of the `.dsnb` file to `file_content_byte_start`.
    pub file_content_utf16_offset: u32,
    /// Byte offset within the normalized line where one `:literal` (8 ASCII bytes) was removed
    /// during unescaping, if any.
    pub unescaped_at: Option<usize>,
}

/// Position map owned by each [`ParsedCell`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CellPositionMap {
    /// One entry per line of `ParsedCell::text` (empty if `text` has 0 body lines).
    pub lines: Vec<MappedLine>,
    /// File position to return when `lines` is empty (e.g. an empty ` ```ds\n``` ` cell).
    pub empty_pos: FilePosition,
}

impl CellPositionMap {
    /// Maps a byte offset inside `cell_text` to its [`FilePosition`] in the `.dsnb` file.
    pub(crate) fn file_position(&self, cell_text: &str, cell_byte_offset: usize) -> FilePosition {
        if self.lines.is_empty() {
            return self.empty_pos;
        }
        let mut offset = cell_byte_offset.min(cell_text.len());
        while !cell_text.is_char_boundary(offset) {
            offset -= 1;
        }
        let idx = self
            .lines
            .partition_point(|l| l.norm_start <= offset)
            .saturating_sub(1);
        let line = &self.lines[idx];
        let clamped = offset.min(line.norm_end);
        let prefix = &cell_text[line.norm_start..clamped];
        let mut delta_bytes = clamped - line.norm_start;
        let mut delta_chars = prefix.chars().count() as u32;
        let mut delta_utf16 = utf16_len(prefix);
        if line.unescaped_at.is_some_and(|at| delta_bytes >= at) {
            let removed = LITERAL_SUFFIX.len();
            delta_bytes += removed;
            delta_chars += removed as u32;
            delta_utf16 += removed as u32;
        }
        FilePosition {
            byte_offset: line.file_content_byte_start + delta_bytes,
            line: line.file_line,
            column: line.file_content_char_col + delta_chars,
            utf16_column: line.file_content_utf16_col + delta_utf16,
            utf16_offset: line.file_content_utf16_offset + delta_utf16,
        }
    }

    /// Reverse-maps a byte offset in the `.dsnb` file to a byte offset in `cell_text`, or `None`
    /// if `file_byte_offset` does not fall inside this cell's body lines.
    pub(crate) fn cell_offset_from_file_byte(
        &self,
        cell_text: &str,
        file_byte_offset: usize,
    ) -> Option<usize> {
        if self.lines.is_empty() {
            return (file_byte_offset == self.empty_pos.byte_offset).then_some(0);
        }
        let idx = self
            .lines
            .partition_point(|l| l.file_line_byte_start <= file_byte_offset)
            .checked_sub(1)?;
        let line = &self.lines[idx];
        if file_byte_offset > line.file_content_byte_end {
            return None;
        }
        if file_byte_offset <= line.file_content_byte_start {
            return Some(line.norm_start);
        }
        let rel_file = file_byte_offset - line.file_content_byte_start;
        let rel_norm = match line.unescaped_at {
            Some(at) if rel_file >= at + LITERAL_SUFFIX.len() => rel_file - LITERAL_SUFFIX.len(),
            Some(at) if rel_file > at => at,
            _ => rel_file,
        };
        let mut offset = (line.norm_start + rel_norm).min(line.norm_end);
        while !cell_text.is_char_boundary(offset) {
            offset -= 1;
        }
        Some(offset)
    }
}

/// Internal per-cell metadata kept for lossless serialization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CellLayoutMeta {
    /// Byte range in the source file covering the cell itself (no separator or delimiter).
    pub raw_range: Range<usize>,
    /// Byte range of the cell's body lines (excludes fences for DataScript cells).
    pub content_range: Range<usize>,
    /// Separator bytes between this cell and the next cell (empty for the last cell).
    pub sep_after: Range<usize>,
    /// For a cell whose top-level fence ran unclosed to EOF, the open fence details.
    pub unclosed_fence: Option<OpenFence>,
    /// For a Markdown cell whose top-level CommonMark §4.6 HTML block (types 1–5) ran unclosed to
    /// EOF, the HTML block kind so the serializer can close it before a following cell.
    pub unclosed_html: Option<HtmlBlockKind>,
    /// Leading spaces (`0..=3`) of a DataScript cell's opening fence.
    pub fence_indent: usize,
    /// True for a Markdown cell whose first line is a `---` frontmatter delimiter.
    pub starts_with_frontmatter_delim: bool,
    /// Minimum open list `content_indent` at the end of a Markdown cell, if any.
    pub ends_with_open_list_indent: Option<usize>,
}

/// File-level layout metadata preserved for [`serialize_with_base`](crate::notebook::serialize_with_base).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NotebookLayoutMeta {
    /// Whether the source file started with a UTF-8 BOM (`\u{FEFF}`).
    pub has_bom: bool,
    /// Bytes before cell 0:
    /// - when `frontmatter` is `Some`, bytes from `frontmatter.byte_range.end` to `cells[0].raw_range.start`;
    /// - when `frontmatter` is `None`, bytes after any leading BOM to `cells[0].raw_range.start`.
    pub leading_sep: Range<usize>,
    /// Bytes after the last cell (or after frontmatter / BOM when there are 0 cells) to EOF.
    pub trailing_bytes: Range<usize>,
}

/// Parses a `.dsnb` Markdown document into a [`Notebook`].
pub(crate) fn parse_notebook(text: &str) -> Notebook {
    let has_bom = text.starts_with(UTF8_BOM);
    let bom_bytes = if has_bom { UTF8_BOM.len() } else { 0 };
    let lines = split_lines(text, true);
    let line_ending = detect_line_ending(&lines);

    // 1. Optional YAML frontmatter starting on line 1 (`--- ... ---`, after any leading BOM).
    let mut line_idx = 0usize;
    let frontmatter = parse_frontmatter(text, &lines, &mut line_idx);
    let content_origin = frontmatter
        .as_ref()
        .map_or(bom_bytes, |fm| fm.byte_range.end);

    // 2. Scan lines into Markdown and DataScript cells.
    let mut cells: Vec<ParsedCell> = Vec::new();
    let mut scanner = MarkdownScanner::new();
    let mut pending_md: Vec<PendingMdLine> = Vec::new();

    while line_idx < lines.len() {
        let raw = lines[line_idx];
        match scanner.step(raw.content, false) {
            LineAction::TopLevelDsFence(open) => {
                // Finish any preceding Markdown cell.
                if let Some(md_cell) = finalize_markdown_cell(&pending_md, &lines, None, None) {
                    cells.push(md_cell);
                }
                pending_md.clear();
                scanner.reset();

                // Read DataScript cell body until matching closing fence or EOF.
                let open_idx = line_idx;
                line_idx += 1;
                let mut close_idx: Option<usize> = None;
                while line_idx < lines.len() {
                    if is_fence_close(lines[line_idx].content, open.fence_char, open.fence_len) {
                        close_idx = Some(line_idx);
                        line_idx += 1;
                        break;
                    }
                    line_idx += 1;
                }
                let ds_cell = build_datascript_cell(&lines, open_idx, close_idx, open);
                cells.push(ds_cell);
            }
            LineAction::TopLevelCellDelimiter(_) => {
                if let Some(md_cell) = finalize_markdown_cell(&pending_md, &lines, None, None) {
                    cells.push(md_cell);
                }
                pending_md.clear();
                scanner.reset();
                line_idx += 1;
            }
            LineAction::TopLevelEscapedDsFence { open, .. } => {
                let remove_start = open.tag_end - LITERAL_SUFFIX.len();
                pending_md.push(PendingMdLine {
                    line_idx,
                    unescaped_at: Some(remove_start),
                    list_indent_after: scanner.min_open_list_indent(),
                });
                line_idx += 1;
            }
            LineAction::TopLevelEscapedCellMarker(marker) => {
                let remove_start = marker.insert_offset - LITERAL_SUFFIX.len();
                pending_md.push(PendingMdLine {
                    line_idx,
                    unescaped_at: Some(remove_start),
                    list_indent_after: scanner.min_open_list_indent(),
                });
                line_idx += 1;
            }
            LineAction::Markdown => {
                pending_md.push(PendingMdLine {
                    line_idx,
                    unescaped_at: None,
                    list_indent_after: scanner.min_open_list_indent(),
                });
                line_idx += 1;
            }
        }
    }

    // Flush trailing Markdown cell, recording if a top-level fence or HTML block remained open to EOF.
    let unclosed_md_fence = scanner.open_top_level_fence();
    let unclosed_md_html = scanner.open_top_level_unclosed_html();
    if let Some(md_cell) =
        finalize_markdown_cell(&pending_md, &lines, unclosed_md_fence, unclosed_md_html)
    {
        cells.push(md_cell);
    }

    // 3. Populate inter-cell separators and file leading/trailing ranges.
    for i in 0..cells.len().saturating_sub(1) {
        let sep_start = cells[i].layout.raw_range.end;
        let sep_end = cells[i + 1].layout.raw_range.start;
        cells[i].layout.sep_after = sep_start..sep_end;
    }

    let (leading_sep, trailing_bytes) =
        if let (Some(first), Some(last)) = (cells.first(), cells.last()) {
            (
                content_origin..first.layout.raw_range.start,
                last.layout.raw_range.end..text.len(),
            )
        } else {
            (content_origin..content_origin, content_origin..text.len())
        };

    Notebook {
        frontmatter,
        cells,
        line_ending,
        layout: NotebookLayoutMeta {
            has_bom,
            leading_sep,
            trailing_bytes,
        },
    }
}

struct PendingMdLine {
    line_idx: usize,
    unescaped_at: Option<usize>,
    list_indent_after: Option<usize>,
}

fn finalize_markdown_cell(
    pending: &[PendingMdLine],
    lines: &[RawLine<'_>],
    unclosed_fence: Option<OpenFence>,
    unclosed_html: Option<HtmlBlockKind>,
) -> Option<ParsedCell> {
    let first = pending
        .iter()
        .position(|p| !is_blank_line(lines[p.line_idx].content))?;
    let last = pending
        .iter()
        .rposition(|p| !is_blank_line(lines[p.line_idx].content))?;
    let slice = &pending[first..=last];

    let mut text = String::new();
    let mut mapped_lines = Vec::with_capacity(slice.len());

    for (idx, item) in slice.iter().enumerate() {
        if idx > 0 {
            text.push('\n');
        }
        let raw = lines[item.line_idx];
        let norm_start = text.len();
        if let Some(remove_at) = item.unescaped_at {
            text.push_str(&raw.content[..remove_at]);
            text.push_str(&raw.content[remove_at + LITERAL_SUFFIX.len()..]);
        } else {
            text.push_str(raw.content);
        }
        let norm_end = text.len();
        mapped_lines.push(MappedLine {
            norm_start,
            norm_end,
            file_line: raw.line_index as u32 + 1,
            file_line_byte_start: raw.start,
            file_content_byte_start: raw.start,
            file_content_byte_end: raw.content_end,
            file_content_char_col: 1 + raw.col_offset,
            file_content_utf16_col: 1 + raw.col_offset,
            file_content_utf16_offset: raw.utf16_start,
            unescaped_at: item.unescaped_at,
        });
    }

    let first_raw = lines[slice[0].line_idx];
    let last_raw = lines[slice[slice.len() - 1].line_idx];
    let raw_range = first_raw.start..last_raw.content_end;
    let starts_with_frontmatter_delim = is_frontmatter_delimiter(first_raw.content);
    let ends_with_open_list_indent = slice[slice.len() - 1].list_indent_after;

    let empty_pos = FilePosition {
        byte_offset: first_raw.start,
        line: first_raw.line_index as u32 + 1,
        column: 1 + first_raw.col_offset,
        utf16_column: 1 + first_raw.col_offset,
        utf16_offset: first_raw.utf16_start,
    };

    Some(ParsedCell {
        kind: CellKind::Markdown,
        text,
        positions: CellPositionMap {
            lines: mapped_lines,
            empty_pos,
        },
        layout: CellLayoutMeta {
            raw_range: raw_range.clone(),
            content_range: raw_range,
            sep_after: 0..0,
            unclosed_fence,
            unclosed_html,
            fence_indent: 0,
            starts_with_frontmatter_delim,
            ends_with_open_list_indent,
        },
    })
}

fn build_datascript_cell(
    lines: &[RawLine<'_>],
    open_idx: usize,
    close_idx: Option<usize>,
    open: crate::notebook::scanner::FenceOpen,
) -> ParsedCell {
    let body_start_idx = open_idx + 1;
    let body_end_idx = close_idx.unwrap_or(lines.len());
    let body_slice = &lines[body_start_idx..body_end_idx];

    let mut text = String::new();
    let mut mapped_lines = Vec::with_capacity(body_slice.len());

    for (idx, raw) in body_slice.iter().enumerate() {
        if idx > 0 {
            text.push('\n');
        }
        let stripped = strip_leading_spaces(raw.content, open.indent);
        let norm_start = text.len();
        text.push_str(&raw.content[stripped..]);
        let norm_end = text.len();
        mapped_lines.push(MappedLine {
            norm_start,
            norm_end,
            file_line: raw.line_index as u32 + 1,
            file_line_byte_start: raw.start,
            file_content_byte_start: raw.start + stripped,
            file_content_byte_end: raw.content_end,
            // Stripped characters are ASCII spaces (1 byte = 1 char = 1 UTF-16 unit).
            file_content_char_col: 1 + raw.col_offset + stripped as u32,
            file_content_utf16_col: 1 + raw.col_offset + stripped as u32,
            file_content_utf16_offset: raw.utf16_start + stripped as u32,
            unescaped_at: None,
        });
    }

    let open_raw = lines[open_idx];
    let last_raw = match close_idx {
        Some(ci) => lines[ci],
        None => lines[lines.len() - 1],
    };
    let raw_range = open_raw.start..last_raw.content_end;

    let (content_range, empty_pos) =
        if let (Some(first_body), Some(last_body)) = (body_slice.first(), body_slice.last()) {
            (
                first_body.start..last_body.content_end,
                FilePosition {
                    byte_offset: mapped_lines[0].file_content_byte_start,
                    line: mapped_lines[0].file_line,
                    column: mapped_lines[0].file_content_char_col,
                    utf16_column: mapped_lines[0].file_content_utf16_col,
                    utf16_offset: mapped_lines[0].file_content_utf16_offset,
                },
            )
        } else if let Some(ci) = close_idx {
            let close_raw = lines[ci];
            (
                close_raw.start..close_raw.start,
                FilePosition {
                    byte_offset: close_raw.start,
                    line: close_raw.line_index as u32 + 1,
                    column: 1 + close_raw.col_offset,
                    utf16_column: 1 + close_raw.col_offset,
                    utf16_offset: close_raw.utf16_start,
                },
            )
        } else {
            // Unclosed empty fence at EOF (` ```ds ` or ` ```ds\n `).
            let pos = if open_raw.eol.is_empty() {
                let content_chars = open_raw.content.chars().count() as u32;
                let content_utf16 = utf16_len(open_raw.content);
                FilePosition {
                    byte_offset: open_raw.end,
                    line: open_raw.line_index as u32 + 1,
                    column: 1 + open_raw.col_offset + content_chars,
                    utf16_column: 1 + open_raw.col_offset + content_utf16,
                    utf16_offset: open_raw.utf16_start + content_utf16,
                }
            } else {
                let line_utf16 = utf16_len(open_raw.content) + open_raw.eol.len() as u32;
                FilePosition {
                    byte_offset: open_raw.end,
                    line: open_raw.line_index as u32 + 2,
                    column: 1,
                    utf16_column: 1,
                    utf16_offset: open_raw.utf16_start + line_utf16,
                }
            };
            (open_raw.end..open_raw.end, pos)
        };

    let unclosed_fence = if close_idx.is_none() {
        Some(OpenFence {
            fence_char: open.fence_char,
            fence_len: open.fence_len,
            list_indent: None,
        })
    } else {
        None
    };

    ParsedCell {
        kind: CellKind::DataScript,
        text,
        positions: CellPositionMap {
            lines: mapped_lines,
            empty_pos,
        },
        layout: CellLayoutMeta {
            raw_range,
            content_range,
            sep_after: 0..0,
            unclosed_fence,
            unclosed_html: None,
            fence_indent: open.indent,
            starts_with_frontmatter_delim: false,
            ends_with_open_list_indent: None,
        },
    }
}

fn parse_frontmatter(
    text: &str,
    lines: &[RawLine<'_>],
    line_idx: &mut usize,
) -> Option<Frontmatter> {
    let first = lines.first()?;
    if !is_frontmatter_delimiter(first.content) {
        return None;
    }
    for (idx, line) in lines.iter().enumerate().skip(1) {
        if is_frontmatter_delimiter(line.content) {
            let byte_range = first.start..line.content_end;
            *line_idx = idx + 1;
            return Some(Frontmatter {
                raw: text[byte_range.clone()].to_string(),
                byte_range,
            });
        }
    }
    None
}

fn detect_line_ending(lines: &[RawLine<'_>]) -> LineEnding {
    let mut crlf = 0usize;
    let mut lf = 0usize;
    for line in lines {
        match line.eol {
            "\r\n" => crlf += 1,
            "\n" => lf += 1,
            _ => {}
        }
    }
    if crlf > lf {
        LineEnding::CrLf
    } else {
        LineEnding::Lf
    }
}

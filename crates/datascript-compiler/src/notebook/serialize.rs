//! Canonical and lossless content-diff `.dsnb` serializer.

use crate::notebook::parse::parse_notebook;
use crate::notebook::scanner::{
    HtmlBlockKind, LITERAL_SUFFIX, LineAction, MarkdownScanner, OpenFence, UTF8_BOM, is_blank_line,
    is_frontmatter_delimiter, normalize_line_endings, split_lines,
};
use crate::notebook::{Cell, CellKind, LineEnding, ParsedCell};

const CELL_DELIMITER: &str = "<!-- ds:cell -->";

/// Maximum `rem_m * rem_n` DP table size in [`match_cells`] (~4 MiB of `u32` entries). Above this
/// threshold, Phase 1 (O(m·n) LCS) is skipped and Phase 2's greedy document-order match handles
/// all cells with O(m) memory.
const MAX_LCS_DP_CELLS: usize = 1_000_000;

/// Normalizes a cell list according to WEB_UI.md §2:
///
/// - converts CRLF and lone CR line endings to LF;
/// - trims leading and trailing blank lines from Markdown cells;
/// - drops empty or whitespace-only Markdown cells.
pub(crate) fn normalize_cells(cells: &[Cell]) -> Vec<Cell> {
    let mut out = Vec::with_capacity(cells.len());
    for cell in cells {
        let lf = normalize_line_endings(&cell.text);
        match cell.kind {
            CellKind::DataScript => out.push(Cell {
                kind: CellKind::DataScript,
                text: lf,
            }),
            CellKind::Markdown => {
                if let Some(trimmed) = trim_markdown_blank_lines(&lf) {
                    out.push(Cell {
                        kind: CellKind::Markdown,
                        text: trimmed,
                    });
                }
            }
        }
    }
    out
}

/// Serializes `cells` canonically using LF line endings.
pub(crate) fn serialize_cells(cells: &[Cell]) -> String {
    let norm = normalize_cells(cells);
    if norm.is_empty() {
        return String::new();
    }

    let eol = LineEnding::Lf.as_str();
    let mut out = String::new();

    // Prevent a leading Markdown cell starting with `---` from being read back as frontmatter.
    if norm[0].kind == CellKind::Markdown && first_line_is_frontmatter_delim(&norm[0].text) {
        out.push_str(eol);
    }

    for (idx, cell) in norm.iter().enumerate() {
        if idx > 0 {
            write_canonical_separator(&mut out, norm[idx - 1].kind, cell.kind, eol);
        }
        let has_following = idx + 1 < norm.len();
        write_canonical_cell(&mut out, cell, eol, has_following);
    }

    out.push_str(eol);
    out
}

/// Serializes `cells` against `base_text`, preserving exact bytes and line endings of untouched
/// cells and frontmatter while keeping cell boundaries intact in every position.
pub(crate) fn serialize_cells_with_base(base_text: &str, cells: &[Cell]) -> String {
    let base = parse_notebook(base_text);
    let norm = normalize_cells(cells);

    // Unchanged notebook fast path: when normalized cells match what is already on disk, return
    // `base_text` byte-for-byte (preserving whitespace-only files, stray `<!-- ds:cell -->` lines,
    // leading BOM, and an unclosed leading `---` Markdown cell without rewriting the file).
    if base.cells.len() == norm.len()
        && base
            .cells
            .iter()
            .zip(norm.iter())
            .all(|(b, c)| cells_equal(b, c))
    {
        return base_text.to_string();
    }

    let eol = base.line_ending.as_str();

    if norm.is_empty() {
        let mut out = String::new();
        if base.layout.has_bom {
            out.push_str(UTF8_BOM);
        }
        if let Some(fm) = &base.frontmatter {
            out.push_str(&fm.raw);
            if base.cells.is_empty() {
                out.push_str(&base_text[base.layout.trailing_bytes.clone()]);
            } else {
                out.push_str(eol);
            }
        }
        return out;
    }

    let matched = match_cells(&base.cells, &norm);
    let mut out = String::with_capacity(base_text.len());
    if base.layout.has_bom {
        out.push_str(UTF8_BOM);
    }

    // 1. Frontmatter and leading prefix before cell 0.
    match &base.frontmatter {
        Some(fm) => {
            out.push_str(&fm.raw);
            if matched[0] == Some(0) {
                out.push_str(&base_text[base.layout.leading_sep.clone()]);
            } else {
                out.push_str(eol);
                out.push_str(eol);
            }
        }
        None => {
            let cell0_starts_with_delim = match matched[0] {
                Some(bi) => base.cells[bi].layout.starts_with_frontmatter_delim,
                None => {
                    norm[0].kind == CellKind::Markdown
                        && first_line_is_frontmatter_delim(&norm[0].text)
                }
            };
            if matched[0] == Some(0) && !base.layout.leading_sep.is_empty() {
                out.push_str(&base_text[base.layout.leading_sep.clone()]);
            } else if cell0_starts_with_delim {
                out.push_str(eol);
            }
        }
    }

    // 2. Emit cells and recompute separators from neighbours.
    let mut prev_open_list_indent: Option<usize> = None;

    for idx in 0..norm.len() {
        let mut reused_sep = false;
        if idx > 0 {
            if let (Some(prev_b), Some(curr_b)) = (matched[idx - 1], matched[idx])
                && curr_b == prev_b + 1
            {
                out.push_str(&base_text[base.cells[prev_b].layout.sep_after.clone()]);
                reused_sep = true;
            } else {
                write_canonical_separator(&mut out, norm[idx - 1].kind, norm[idx].kind, eol);
            }
        }

        let has_following = idx + 1 < norm.len();

        if let Some(base_idx) = matched[idx] {
            let bc = &base.cells[base_idx];
            // If an untouched indented DataScript cell was moved right after a Markdown cell that
            // ends in an open list item whose content indent would capture the fence, emit the
            // DataScript cell canonically at indent 0 so it breaks out of the list cleanly.
            let captured_by_list = !reused_sep
                && bc.kind == CellKind::DataScript
                && prev_open_list_indent.is_some_and(|w| bc.layout.fence_indent >= w);

            if captured_by_list {
                write_canonical_cell(&mut out, &norm[idx], eol, has_following);
                prev_open_list_indent = None;
            } else {
                let raw = &base_text[bc.layout.raw_range.clone()];
                out.push_str(raw);
                if has_following {
                    if let Some(fence) = bc.layout.unclosed_fence {
                        let cell_eol = detect_slice_line_ending(raw).unwrap_or(base.line_ending);
                        append_closing_fence(&mut out, fence, cell_eol.as_str());
                    } else if let Some(html) = bc.layout.unclosed_html {
                        let cell_eol = detect_slice_line_ending(raw).unwrap_or(base.line_ending);
                        append_closing_html(&mut out, html, cell_eol.as_str());
                    }
                }
                prev_open_list_indent = bc.layout.ends_with_open_list_indent;
            }
        } else {
            prev_open_list_indent = write_canonical_cell(&mut out, &norm[idx], eol, has_following);
        }
    }

    // 3. Trailing newline / bytes after the last cell.
    let last_idx = norm.len() - 1;
    if base
        .cells
        .len()
        .checked_sub(1)
        .is_some_and(|last_base| matched[last_idx] == Some(last_base))
    {
        out.push_str(&base_text[base.layout.trailing_bytes.clone()]);
    } else {
        out.push_str(eol);
    }

    out
}

/// Matches incoming normalized cells to base cells by `(kind, text)`:
/// 1. Longest common subsequence (pairing duplicates earliest-first in document order).
/// 2. Each remaining unmatched incoming cell pairs with the first remaining unmatched base cell of
///    identical `(kind, text)` (so moved cells keep their original bytes).
fn match_cells(base: &[ParsedCell], incoming: &[Cell]) -> Vec<Option<usize>> {
    let m = base.len();
    let n = incoming.len();
    let mut matched = vec![None; n];
    if m == 0 || n == 0 {
        return matched;
    }

    let mut base_used = vec![false; m];

    // Fast path: pair identical leading prefix directly (guaranteed earliest-first in LCS).
    let mut prefix = 0usize;
    while prefix < m && prefix < n && cells_equal(&base[prefix], &incoming[prefix]) {
        matched[prefix] = Some(prefix);
        base_used[prefix] = true;
        prefix += 1;
    }

    let rem_m = m - prefix;
    let rem_n = n - prefix;

    if rem_m > 0 && rem_n > 0 && rem_m.saturating_mul(rem_n) <= MAX_LCS_DP_CELLS {
        let base_rem = &base[prefix..];
        let inc_rem = &incoming[prefix..];
        let cols = rem_n + 1;
        let mut dp = vec![0u32; (rem_m + 1) * cols];

        for i in (0..rem_m).rev() {
            for j in (0..rem_n).rev() {
                dp[i * cols + j] = if cells_equal(&base_rem[i], &inc_rem[j]) {
                    1 + dp[(i + 1) * cols + (j + 1)]
                } else {
                    dp[(i + 1) * cols + j].max(dp[i * cols + (j + 1)])
                };
            }
        }

        // Reconstruct the lexicographically earliest `(j, i)` LCS so duplicates on either side
        // always pair earliest-first in document order.
        let mut i = 0usize;
        let mut j = 0usize;
        while i < rem_m && j < rem_n {
            let rem = dp[i * cols + j];
            if rem == 0 {
                break;
            }
            let mut found = None;
            'search: for j_cand in j..rem_n {
                if dp[i * cols + j_cand] < rem {
                    break;
                }
                for i_cand in i..rem_m {
                    if dp[i_cand * cols + j_cand] < rem {
                        break;
                    }
                    if cells_equal(&base_rem[i_cand], &inc_rem[j_cand])
                        && 1 + dp[(i_cand + 1) * cols + (j_cand + 1)] == rem
                    {
                        found = Some((i_cand, j_cand));
                        break 'search;
                    }
                }
            }
            let Some((i_match, j_match)) = found else {
                break;
            };
            matched[prefix + j_match] = Some(prefix + i_match);
            base_used[prefix + i_match] = true;
            i = i_match + 1;
            j = j_match + 1;
        }
    }

    // Phase 2: pair leftover incoming cells with the first leftover identical base cell.
    for j in 0..n {
        if matched[j].is_some() {
            continue;
        }
        for i in 0..m {
            if !base_used[i] && cells_equal(&base[i], &incoming[j]) {
                matched[j] = Some(i);
                base_used[i] = true;
                break;
            }
        }
    }

    matched
}

fn cells_equal(base: &ParsedCell, incoming: &Cell) -> bool {
    base.kind == incoming.kind && base.text == incoming.text
}

fn write_canonical_separator(out: &mut String, prev: CellKind, next: CellKind, eol: &str) {
    if prev == CellKind::Markdown && next == CellKind::Markdown {
        out.push_str(eol);
        out.push_str(eol);
        out.push_str(CELL_DELIMITER);
        out.push_str(eol);
        out.push_str(eol);
    } else {
        out.push_str(eol);
        out.push_str(eol);
    }
}

/// Emits one cell canonically, returning `min_open_list_indent` if a Markdown cell ended inside an
/// open list item.
fn write_canonical_cell(
    out: &mut String,
    cell: &Cell,
    eol: &str,
    has_following_cell: bool,
) -> Option<usize> {
    match cell.kind {
        CellKind::DataScript => {
            let fence_len = (max_backtick_run(&cell.text) + 1).max(3);
            for _ in 0..fence_len {
                out.push('`');
            }
            out.push_str("ds");
            out.push_str(eol);
            if !cell.text.is_empty() {
                push_with_eol(out, &cell.text, eol);
                out.push_str(eol);
            }
            for _ in 0..fence_len {
                out.push('`');
            }
            None
        }
        CellKind::Markdown => {
            let mut scanner = MarkdownScanner::new();
            let lines: Vec<&str> = cell.text.split('\n').collect();
            for (idx, &line) in lines.iter().enumerate() {
                if idx > 0 {
                    out.push_str(eol);
                }
                match scanner.step(line, true) {
                    LineAction::TopLevelDsFence(open)
                    | LineAction::TopLevelEscapedDsFence { open, .. } => {
                        out.push_str(&line[..open.tag_end]);
                        out.push_str(LITERAL_SUFFIX);
                        out.push_str(&line[open.tag_end..]);
                    }
                    LineAction::TopLevelCellDelimiter(marker)
                    | LineAction::TopLevelEscapedCellMarker(marker) => {
                        out.push_str(&line[..marker.insert_offset]);
                        out.push_str(LITERAL_SUFFIX);
                        out.push_str(&line[marker.insert_offset..]);
                    }
                    LineAction::Markdown => {
                        out.push_str(line);
                    }
                }
            }
            if has_following_cell {
                if let Some(fence) = scanner.open_top_level_fence() {
                    append_closing_fence(out, fence, eol);
                } else if let Some(html) = scanner.open_top_level_unclosed_html() {
                    append_closing_html(out, html, eol);
                }
            }
            scanner.min_open_list_indent()
        }
    }
}

fn push_closing_eol(out: &mut String, eol: &str) {
    // If `out` ends with a lone `\r` (e.g. an untouched unclosed DataScript cell whose final body
    // line was empty after a CR-terminated line), pushing `\n` directly would fuse into a single
    // `\r\n` and drop that empty line on reparse. Emit `\r\n` so the previous `\r` stays its own
    // break.
    if out.ends_with('\r') && eol == "\n" {
        out.push_str("\r\n");
    } else {
        out.push_str(eol);
    }
}

fn append_closing_fence(out: &mut String, fence: OpenFence, eol: &str) {
    push_closing_eol(out, eol);
    let ch = fence.fence_char as char;
    for _ in 0..fence.fence_len {
        out.push(ch);
    }
}

fn append_closing_html(out: &mut String, html: HtmlBlockKind, eol: &str) {
    if let Some(closer) = html.closing_line() {
        push_closing_eol(out, eol);
        out.push_str(closer);
    }
}

fn max_backtick_run(text: &str) -> usize {
    let mut best = 0usize;
    let mut cur = 0usize;
    for b in text.bytes() {
        if b == b'`' {
            cur += 1;
            best = best.max(cur);
        } else {
            cur = 0;
        }
    }
    best
}

fn push_with_eol(out: &mut String, lf_text: &str, eol: &str) {
    if eol == "\n" {
        out.push_str(lf_text);
        return;
    }
    let mut first = true;
    for part in lf_text.split('\n') {
        if !first {
            out.push_str(eol);
        }
        out.push_str(part);
        first = false;
    }
}

fn trim_markdown_blank_lines(lf_text: &str) -> Option<String> {
    let lines: Vec<&str> = lf_text.split('\n').collect();
    let first = lines.iter().position(|l| !is_blank_line(l))?;
    let last = lines.iter().rposition(|l| !is_blank_line(l))?;
    Some(lines[first..=last].join("\n"))
}

fn first_line_is_frontmatter_delim(lf_text: &str) -> bool {
    let first_line = lf_text.split('\n').next().unwrap_or("");
    is_frontmatter_delimiter(first_line)
}

fn detect_slice_line_ending(slice: &str) -> Option<LineEnding> {
    let lines = split_lines(slice, false);
    let mut crlf = 0usize;
    let mut lf = 0usize;
    for line in lines {
        match line.eol {
            "\r\n" => crlf += 1,
            "\n" => lf += 1,
            _ => {}
        }
    }
    if crlf == 0 && lf == 0 {
        None
    } else if crlf > lf {
        Some(LineEnding::CrLf)
    } else {
        Some(LineEnding::Lf)
    }
}

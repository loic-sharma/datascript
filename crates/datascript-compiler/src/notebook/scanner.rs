//! Shared line-based CommonMark fence, list, frontmatter, and cell-marker scanner.
//!
//! Both the `.dsnb` parser and serializer run this same state machine so they always agree on
//! which fences and `<!-- ds:cell -->` lines are top-level. See the parent module docs for the two
//! intentional CommonMark divergences (lazy list continuation and multi-line HTML blocks, M4-18).

/// UTF-8 Byte Order Mark skipped at the start of a `.dsnb` file and preserved on save.
pub(crate) const UTF8_BOM: &str = "\u{FEFF}";

/// One physical line sliced out of a source string.
#[derive(Debug, Clone, Copy)]
pub(crate) struct RawLine<'a> {
    /// 0-based line index in the source.
    pub line_index: usize,
    /// Byte offset of the start of this line's scannable content (3 on line 0 when a leading UTF-8
    /// BOM is present, otherwise the physical line start).
    pub start: usize,
    /// Byte offset of the end of the line content (before any line terminator).
    pub content_end: usize,
    /// Byte offset of the end of this line including its terminator.
    pub end: usize,
    /// Line text without its terminator (and without any leading UTF-8 BOM on line 0).
    pub content: &'a str,
    /// Line terminator (`"\n"`, `"\r\n"`, `"\r"`, or `""` at EOF).
    pub eol: &'a str,
    /// UTF-16 code-unit offset at `start`.
    pub utf16_start: u32,
    /// Extra 0-based column offset before `start` on this line (`1` on line 0 when a leading UTF-8
    /// BOM was skipped, `0` otherwise). Both character and UTF-16 lengths of `\u{FEFF}` are 1.
    pub col_offset: u32,
}

/// Splits `text` into physical lines, treating `\r\n`, `\n`, and lone `\r` as line terminators
/// (matching `datascript_diagnostics::SourceFile` and CommonMark §2.2).
///
/// When `skip_bom` is true and `text` starts with [`UTF8_BOM`], line 0 begins after the 3-byte BOM
/// with `utf16_start = 1` and `col_offset = 1`.
pub(crate) fn split_lines(text: &str, skip_bom: bool) -> Vec<RawLine<'_>> {
    let mut lines = Vec::new();
    let bytes = text.as_bytes();
    let len = bytes.len();
    let has_bom = skip_bom && text.starts_with(UTF8_BOM);
    let mut pos = if has_bom { UTF8_BOM.len() } else { 0 };
    let mut utf16_pos = u32::from(has_bom);
    let mut line_index = 0usize;

    while pos < len {
        let start = pos;
        let line_utf16_start = utf16_pos;
        let col_offset = u32::from(has_bom && line_index == 0);
        let mut content_end = len;
        let mut end = len;

        // Scan forward for `\n` or `\r`, tracking UTF-16 code units in one pass.
        for (rel, ch) in text[pos..].char_indices() {
            if ch == '\n' {
                content_end = pos + rel;
                end = content_end + 1;
                utf16_pos += 1;
                break;
            }
            if ch == '\r' {
                content_end = pos + rel;
                if bytes.get(content_end + 1) == Some(&b'\n') {
                    end = content_end + 2;
                    utf16_pos += 2;
                } else {
                    end = content_end + 1;
                    utf16_pos += 1;
                }
                break;
            }
            utf16_pos += ch.len_utf16() as u32;
        }

        lines.push(RawLine {
            line_index,
            start,
            content_end,
            end,
            content: &text[start..content_end],
            eol: &text[content_end..end],
            utf16_start: line_utf16_start,
            col_offset,
        });
        pos = end;
        line_index += 1;
    }

    lines
}

/// Counts UTF-16 code units in `s`.
pub(crate) fn utf16_len(s: &str) -> u32 {
    s.chars().map(|c| c.len_utf16() as u32).sum()
}

/// Normalizes `\r\n` and lone `\r` to `\n`.
pub(crate) fn normalize_line_endings(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(ch);
        }
    }
    out
}

/// CommonMark §2.2 blank line: empty or only ASCII spaces and tabs.
pub(crate) fn is_blank_line(line: &str) -> bool {
    line.bytes().all(|b| b == b' ' || b == b'\t')
}

/// Whether `line` is a YAML frontmatter delimiter (`---` at column 0 with optional trailing
/// spaces/tabs).
pub(crate) fn is_frontmatter_delimiter(line: &str) -> bool {
    line.strip_prefix("---")
        .is_some_and(|rest| rest.bytes().all(|b| b == b' ' || b == b'\t'))
}

/// Suffix repeated for stacking escapes on `<!-- ds:cell -->` and Markdown `ds`/`datascript` tags.
pub(crate) const LITERAL_SUFFIX: &str = ":literal";

/// Parsed `<!-- ds:cell(:literal)* -->` standalone line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CellMarker {
    /// Number of `:literal` suffixes present (0 means an active cell delimiter).
    pub literal_count: usize,
    /// Byte offset inside `line` immediately after `<!-- ds:cell` and any `:literal` suffixes
    /// (right before `" -->"`).
    pub insert_offset: usize,
}

/// Matches a standalone `<!-- ds:cell(:literal)* -->` line at 0–3 leading spaces.
pub(crate) fn parse_cell_marker(line: &str) -> Option<CellMarker> {
    let leading_spaces = count_leading_spaces(line);
    if leading_spaces > 3 {
        return None;
    }
    let after_indent = &line[leading_spaces..];
    let trimmed = after_indent.trim_end_matches([' ', '\t']);
    let middle = trimmed.strip_prefix("<!-- ds:cell")?.strip_suffix(" -->")?;
    let literal_count = count_literal_suffixes(middle)?;
    let insert_offset = leading_spaces + "<!-- ds:cell".len() + middle.len();
    Some(CellMarker {
        literal_count,
        insert_offset,
    })
}

/// Parsed CommonMark opening code fence on a line (relative to a container slice).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FenceOpen {
    /// Number of leading ASCII spaces (`0..=3`) before the fence characters.
    pub indent: usize,
    /// Fence character: `` b'`' `` or `b'~'`.
    pub fence_char: u8,
    /// Number of fence characters (`>= 3`).
    pub fence_len: usize,
    /// Byte range of the first info-string token within the line passed to [`parse_fence_open`],
    /// if the info string has at least one token.
    pub tag_start: usize,
    pub tag_end: usize,
}

impl FenceOpen {
    /// Returns the first whitespace-delimited token of the info string (`""` if none).
    pub(crate) fn tag<'a>(&self, line: &'a str) -> &'a str {
        &line[self.tag_start..self.tag_end]
    }
}

/// Parses a CommonMark §4.5 opening code fence starting at 0–3 leading ASCII spaces.
pub(crate) fn parse_fence_open(line: &str) -> Option<FenceOpen> {
    let indent = count_leading_spaces(line);
    if indent > 3 {
        return None;
    }
    let bytes = line.as_bytes();
    let &fence_char = bytes.get(indent)?;
    if fence_char != b'`' && fence_char != b'~' {
        return None;
    }
    let mut fence_end = indent;
    while fence_end < bytes.len() && bytes[fence_end] == fence_char {
        fence_end += 1;
    }
    let fence_len = fence_end - indent;
    if fence_len < 3 {
        return None;
    }
    let info = &line[fence_end..];
    // CommonMark §4.5: backtick fence info strings cannot contain backticks.
    if fence_char == b'`' && info.as_bytes().contains(&b'`') {
        return None;
    }
    let mut tag_start = fence_end;
    while tag_start < bytes.len() && matches!(bytes[tag_start], b' ' | b'\t') {
        tag_start += 1;
    }
    let mut tag_end = tag_start;
    while tag_end < bytes.len() && !matches!(bytes[tag_end], b' ' | b'\t') {
        tag_end += 1;
    }
    Some(FenceOpen {
        indent,
        fence_char,
        fence_len,
        tag_start,
        tag_end,
    })
}

/// Checks whether `line` is a CommonMark §4.5 closing fence for `(fence_char, fence_len)`.
pub(crate) fn is_fence_close(line: &str, fence_char: u8, fence_len: usize) -> bool {
    let indent = count_leading_spaces(line);
    if indent > 3 {
        return false;
    }
    let bytes = line.as_bytes();
    let mut i = indent;
    while i < bytes.len() && bytes[i] == fence_char {
        i += 1;
    }
    if i - indent < fence_len {
        return false;
    }
    bytes[i..].iter().all(|&b| b == b' ' || b == b'\t')
}

/// If `tag` is `ds`, `datascript`, or either followed by one or more `:literal` suffixes,
/// returns `Some(literal_count)`.
pub(crate) fn parse_ds_tag(tag: &str) -> Option<usize> {
    let rest = tag
        .strip_prefix("datascript")
        .or_else(|| tag.strip_prefix("ds"))?;
    count_literal_suffixes(rest)
}

/// Strips up to `max_spaces` leading ASCII spaces (`' '`) from `line`, returning how many bytes
/// were stripped.
pub(crate) fn strip_leading_spaces(line: &str, max_spaces: usize) -> usize {
    count_leading_spaces(line).min(max_spaces)
}

fn count_leading_spaces(s: &str) -> usize {
    s.bytes().take_while(|&b| b == b' ').count()
}

fn count_literal_suffixes(mut s: &str) -> Option<usize> {
    let mut count = 0;
    while !s.is_empty() {
        s = s.strip_prefix(LITERAL_SUFFIX)?;
        count += 1;
    }
    Some(count)
}

/// An open code fence being tracked by [`ScannerState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct OpenFence {
    pub fence_char: u8,
    pub fence_len: usize,
    /// When `Some(w)`, this fence was opened inside a list item whose content indent is `w`.
    /// A non-blank line with indent `< w` closes the list item and this fence with it.
    pub list_indent: Option<usize>,
}

/// An active CommonMark list item on the scanner's stack.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ListFrame {
    /// Column width required for subsequent lines to continue this list item.
    content_indent: usize,
    /// True if the list item started with nothing on its marker line (`-\n`).
    blank_start: bool,
    /// True once a non-blank content line has appeared inside this list item.
    has_content: bool,
}

/// Top-level CommonMark block-structure state for Markdown regions.
///
/// Tracks:
/// - top-level non-DS fenced code blocks (so ` ```ds ` or `<!-- ds:cell -->` inside them stay raw);
/// - active list items and fences opened inside list items (so `ds` fences inside lists stay
///   Markdown);
/// - paragraph state (for CommonMark's list-interruption rules).
#[derive(Debug, Clone, Default)]
pub(crate) struct MarkdownScanner {
    list_stack: Vec<ListFrame>,
    open_fence: Option<OpenFence>,
    in_paragraph: bool,
}

/// Classification of one line scanned inside a Markdown context.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LineAction {
    /// Top-level `ds` or `datascript` fence opening (starts a DataScript cell during parsing, or
    /// gets escaped to `:literal` when serializing a Markdown cell).
    TopLevelDsFence(FenceOpen),
    /// Top-level `ds:literal+` or `datascript:literal+` fence opening (stays Markdown; unescaped
    /// on parse, escaped on serialize).
    TopLevelEscapedDsFence {
        open: FenceOpen,
        literal_count: usize,
    },
    /// Top-level `<!-- ds:cell -->` delimiter (splits Markdown cells on parse; escaped on
    /// serialize).
    TopLevelCellDelimiter(CellMarker),
    /// Top-level `<!-- ds:cell:literal+ -->` escaped marker (unescaped on parse, escaped on
    /// serialize).
    TopLevelEscapedCellMarker(CellMarker),
    /// Ordinary Markdown line (including non-DS fences, list-nested fences, blockquote lines,
    /// closing fences, and fence body lines).
    Markdown,
}

impl MarkdownScanner {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// If a **top-level** (not list-nested) code fence is currently open, returns it.
    pub(crate) fn open_top_level_fence(&self) -> Option<OpenFence> {
        self.open_fence.filter(|f| f.list_indent.is_none())
    }

    /// If the scanner is currently inside one or more open list items, returns the minimum
    /// (outermost) `content_indent` that would be captured by an open list item on a following
    /// line.
    pub(crate) fn min_open_list_indent(&self) -> Option<usize> {
        self.list_stack.first().map(|f| f.content_indent)
    }

    /// Resets the scanner to top-level state (used after a DataScript cell or `<!-- ds:cell -->`).
    pub(crate) fn reset(&mut self) {
        self.list_stack.clear();
        self.open_fence = None;
        self.in_paragraph = false;
    }

    /// Advances the scanner by one line.
    ///
    /// When `enter_top_level_ds_fence` is `false` (parser mode), a `TopLevelDsFence` does NOT
    /// enter a Markdown fence because the caller switches to reading a DataScript cell.
    /// When `enter_top_level_ds_fence` is `true` (serializer mode, scanning inside a Markdown
    /// cell), a `TopLevelDsFence` WILL be written as `:literal`, so the scanner enters an open
    /// top-level fence to match what the parser will see on reload.
    pub(crate) fn step(&mut self, line: &str, enter_top_level_ds_fence: bool) -> LineAction {
        // 1. Inside an open code fence.
        if let Some(fence) = self.open_fence {
            if is_blank_line(line) {
                return LineAction::Markdown;
            }
            if let Some(list_w) = fence.list_indent {
                let (indent_cols, rest) = strip_columns(line, list_w);
                if indent_cols < list_w {
                    // Non-blank line with indent less than the list item terminates both the list
                    // item and its fence; fall through to re-process this line at the outer level.
                    self.open_fence = None;
                    self.pop_lists_for_indent(indent_cols);
                } else {
                    if is_fence_close(rest, fence.fence_char, fence.fence_len) {
                        self.open_fence = None;
                    }
                    return LineAction::Markdown;
                }
            } else {
                if is_fence_close(line, fence.fence_char, fence.fence_len) {
                    self.open_fence = None;
                }
                return LineAction::Markdown;
            }
        }

        // 2. Blank line outside a fence.
        if is_blank_line(line) {
            self.in_paragraph = false;
            // CommonMark §5.2 rule 3: an empty list item can begin with at most one blank line.
            while let Some(top) = self.list_stack.last() {
                if top.blank_start && !top.has_content {
                    self.list_stack.pop();
                } else {
                    break;
                }
            }
            return LineAction::Markdown;
        }

        // 3. Non-blank line: unwind any list items whose content indent exceeds this line's indent.
        let line_cols = leading_indent_cols(line);
        self.pop_lists_for_indent(line_cols);

        // 4. Inside an active list item (not top-level).
        if let Some(top) = self.list_stack.last_mut() {
            top.has_content = true;
            let list_w = top.content_indent;
            let (_, rest) = strip_columns(line, list_w);
            self.step_inside_list(rest, list_w);
            return LineAction::Markdown;
        }

        // 5. Truly at top level.
        if let Some(marker) = parse_cell_marker(line) {
            self.in_paragraph = false;
            return if marker.literal_count == 0 {
                LineAction::TopLevelCellDelimiter(marker)
            } else {
                LineAction::TopLevelEscapedCellMarker(marker)
            };
        }

        if let Some(open) = parse_fence_open(line) {
            self.in_paragraph = false;
            let tag = open.tag(line);
            if let Some(literal_count) = parse_ds_tag(tag) {
                if literal_count == 0 {
                    if enter_top_level_ds_fence {
                        self.open_fence = Some(OpenFence {
                            fence_char: open.fence_char,
                            fence_len: open.fence_len,
                            list_indent: None,
                        });
                    }
                    return LineAction::TopLevelDsFence(open);
                }
                self.open_fence = Some(OpenFence {
                    fence_char: open.fence_char,
                    fence_len: open.fence_len,
                    list_indent: None,
                });
                return LineAction::TopLevelEscapedDsFence {
                    open,
                    literal_count,
                };
            }
            // Non-DS top-level fence.
            self.open_fence = Some(OpenFence {
                fence_char: open.fence_char,
                fence_len: open.fence_len,
                list_indent: None,
            });
            return LineAction::Markdown;
        }

        // Check for a top-level indented code block, Setext heading underline, thematic break,
        // ATX heading, blockquote, or list item.
        if !self.in_paragraph && line_cols >= 4 {
            return LineAction::Markdown;
        }
        if self.in_paragraph && is_setext_underline(line) {
            self.in_paragraph = false;
            return LineAction::Markdown;
        }
        if is_thematic_break(line) || is_atx_heading(line) || is_blockquote(line) {
            self.in_paragraph = false;
            return LineAction::Markdown;
        }

        if let Some(item) = parse_list_marker(line, 0, self.in_paragraph) {
            self.push_list_item(item);
            return LineAction::Markdown;
        }

        self.in_paragraph = true;
        LineAction::Markdown
    }

    fn pop_lists_for_indent(&mut self, line_cols: usize) {
        while let Some(top) = self.list_stack.last() {
            if line_cols < top.content_indent {
                self.list_stack.pop();
            } else {
                break;
            }
        }
    }

    fn step_inside_list(&mut self, rest: &str, list_w: usize) {
        if !self.in_paragraph && leading_indent_cols(rest) >= 4 {
            return;
        }
        if let Some(open) = parse_fence_open(rest) {
            self.in_paragraph = false;
            self.open_fence = Some(OpenFence {
                fence_char: open.fence_char,
                fence_len: open.fence_len,
                list_indent: Some(list_w),
            });
            return;
        }
        if self.in_paragraph && is_setext_underline(rest) {
            self.in_paragraph = false;
            return;
        }
        if is_thematic_break(rest) || is_atx_heading(rest) || is_blockquote(rest) {
            self.in_paragraph = false;
            return;
        }
        if let Some(item) = parse_list_marker(rest, list_w, self.in_paragraph) {
            self.push_list_item(item);
            return;
        }
        self.in_paragraph = true;
    }

    fn push_list_item(&mut self, item: ParsedListMarker<'_>) {
        self.list_stack.push(ListFrame {
            content_indent: item.content_indent,
            blank_start: item.rest.is_empty(),
            has_content: !item.rest.is_empty(),
        });
        // Check if the remainder on the marker line itself starts a nested list or a fence
        // (e.g., `- ```ds` or `- - item`).
        if item.rest.is_empty() {
            self.in_paragraph = false;
            return;
        }
        self.in_paragraph = false;
        if let Some(open) = parse_fence_open(item.rest) {
            self.open_fence = Some(OpenFence {
                fence_char: open.fence_char,
                fence_len: open.fence_len,
                list_indent: Some(item.content_indent),
            });
            return;
        }
        if is_thematic_break(item.rest) || is_atx_heading(item.rest) || is_blockquote(item.rest) {
            return;
        }
        if let Some(nested) = parse_list_marker(item.rest, item.content_indent, false) {
            self.push_list_item(nested);
            return;
        }
        self.in_paragraph = true;
    }
}

/// Leading indentation width in columns (ASCII space = 1, tab advances to next multiple of 4).
fn leading_indent_cols(line: &str) -> usize {
    let mut cols = 0usize;
    for b in line.bytes() {
        match b {
            b' ' => cols += 1,
            b'\t' => cols += 4 - (cols % 4),
            _ => break,
        }
    }
    cols
}

/// Consumes up to `target_cols` of leading spaces/tabs, returning `(consumed_cols, remainder)`.
fn strip_columns(line: &str, target_cols: usize) -> (usize, &str) {
    let mut cols = 0usize;
    let mut byte_idx = 0usize;
    for (i, b) in line.bytes().enumerate() {
        if cols >= target_cols {
            break;
        }
        match b {
            b' ' => {
                cols += 1;
                byte_idx = i + 1;
            }
            b'\t' => {
                let next_cols = cols + (4 - (cols % 4));
                if next_cols <= target_cols {
                    cols = next_cols;
                    byte_idx = i + 1;
                } else {
                    // Tab straddles `target_cols`; caller gets `cols >= target_cols` because
                    // the tab provides enough indentation. Keep the tab in remainder so its
                    // remaining width isn't mistaken for 0-indent.
                    cols = next_cols;
                    break;
                }
            }
            _ => break,
        }
    }
    (cols, &line[byte_idx..])
}

/// CommonMark §4.1 thematic break: 0–3 spaces followed by 3+ matching `-`, `_`, or `*` with only
/// optional spaces/tabs.
fn is_thematic_break(line: &str) -> bool {
    let indent = count_leading_spaces(line);
    if indent > 3 {
        return false;
    }
    let bytes = &line.as_bytes()[indent..];
    let Some(&ch) = bytes.first() else {
        return false;
    };
    if !matches!(ch, b'-' | b'_' | b'*') {
        return false;
    }
    let mut count = 0usize;
    for &b in bytes {
        if b == ch {
            count += 1;
        } else if !matches!(b, b' ' | b'\t') {
            return false;
        }
    }
    count >= 3
}

/// CommonMark §4.2 ATX heading: 0–3 spaces, 1–6 `#`, then space/tab/EOL.
fn is_atx_heading(line: &str) -> bool {
    let indent = count_leading_spaces(line);
    if indent > 3 {
        return false;
    }
    let bytes = &line.as_bytes()[indent..];
    let hashes = bytes.iter().take_while(|&&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return false;
    }
    matches!(bytes.get(hashes), None | Some(b' ' | b'\t'))
}

/// CommonMark §4.3 Setext heading underline: 0–3 spaces, 1+ `=` or `-`, optional trailing
/// spaces/tabs.
fn is_setext_underline(line: &str) -> bool {
    let indent = count_leading_spaces(line);
    if indent > 3 {
        return false;
    }
    let bytes = &line.as_bytes()[indent..];
    let Some(&ch) = bytes.first() else {
        return false;
    };
    if ch != b'=' && ch != b'-' {
        return false;
    }
    let run = bytes.iter().take_while(|&&b| b == ch).count();
    bytes[run..].iter().all(|&b| b == b' ' || b == b'\t')
}

/// CommonMark §5.1 blockquote marker: 0–3 spaces followed by `>`.
fn is_blockquote(line: &str) -> bool {
    let indent = count_leading_spaces(line);
    indent <= 3 && line.as_bytes().get(indent) == Some(&b'>')
}

struct ParsedListMarker<'a> {
    content_indent: usize,
    rest: &'a str,
}

/// CommonMark §5.2 list marker at `base_col`.
fn parse_list_marker<'a>(
    line: &'a str,
    base_col: usize,
    in_paragraph: bool,
) -> Option<ParsedListMarker<'a>> {
    let indent = count_leading_spaces(line);
    if indent > 3 {
        return None;
    }
    let bytes = line.as_bytes();
    let start = indent;
    let &first = bytes.get(start)?;

    let (marker_end, is_ordered, starts_at_one) = if matches!(first, b'-' | b'+' | b'*') {
        (start + 1, false, false)
    } else if first.is_ascii_digit() {
        let mut i = start;
        while i < bytes.len() && bytes[i].is_ascii_digit() && i - start < 9 {
            i += 1;
        }
        let &delim = bytes.get(i)?;
        if delim != b'.' && delim != b')' {
            return None;
        }
        let digits = &line[start..i];
        let is_one = digits.ends_with('1') && digits[..digits.len() - 1].bytes().all(|b| b == b'0');
        (i + 1, true, is_one)
    } else {
        return None;
    };

    // Must be followed by space, tab, or EOL.
    if let Some(&after) = bytes.get(marker_end)
        && !matches!(after, b' ' | b'\t')
    {
        return None;
    }

    let marker_cols = marker_end - start;
    let col_after_marker = base_col + indent + marker_cols;

    // Measure spaces/tabs after the marker.
    let mut space_cols = 0usize;
    let mut content_byte = marker_end;
    while content_byte < bytes.len() {
        match bytes[content_byte] {
            b' ' => {
                space_cols += 1;
                content_byte += 1;
            }
            b'\t' => {
                let col = col_after_marker + space_cols;
                space_cols += 4 - (col % 4);
                content_byte += 1;
            }
            _ => break,
        }
    }

    let is_empty = content_byte == bytes.len();

    // CommonMark §5.2 paragraph interruption rules:
    // - An empty list item cannot interrupt a paragraph.
    // - An ordered list item can interrupt a paragraph only if its start number is 1.
    if in_paragraph && (is_empty || (is_ordered && !starts_at_one)) {
        return None;
    }

    // CommonMark §5.2: if blank after marker or >= 5 spaces after marker, content_indent is
    // marker + 1 space (and in the >= 5 case the extra 4+ spaces remain as an indented code
    // block in `rest`).
    let (content_indent, rest) = if is_empty {
        (col_after_marker + 1, "")
    } else if space_cols >= 5 {
        // Consume 1 space column after the marker; keep the remaining spaces in `rest`.
        let one_after = if bytes[marker_end] == b' ' {
            &line[marker_end + 1..]
        } else {
            &line[marker_end..]
        };
        (col_after_marker + 1, one_after)
    } else {
        (col_after_marker + space_cols, &line[content_byte..])
    };

    Some(ParsedListMarker {
        content_indent,
        rest,
    })
}

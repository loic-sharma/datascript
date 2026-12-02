//! Shared line-based CommonMark fence, list, HTML block, frontmatter, and cell-marker scanner.
//!
//! Both the `.dsnb` parser and serializer run this same state machine so they always agree on
//! which fences and `<!-- ds:cell -->` lines are top-level.

use std::borrow::Cow;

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

/// Tag name that opened a CommonMark §4.6 type 1 HTML block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Type1HtmlTag {
    Pre,
    Script,
    Style,
    Textarea,
}

/// CommonMark §4.6 HTML block classification (types 1–7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HtmlBlockKind {
    /// Type 1: `<pre>`, `<script>`, `<style>`, `<textarea>` (ends on matching close tag).
    Type1(Type1HtmlTag),
    /// Type 2: `<!--` (ends on `-->`).
    Type2Comment,
    /// Type 3: `<?` (ends on `?>`).
    Type3Processing,
    /// Type 4: `<!` followed by an ASCII letter (ends on `>`).
    Type4Declaration,
    /// Type 5: `<![CDATA[` (ends on `]]>`).
    Type5Cdata,
    /// Type 6: standard block-level HTML tag (ends on blank line).
    Type6BlockTag,
    /// Type 7: standalone complete open/close tag (ends on blank line; cannot interrupt paragraph).
    Type7CompleteTag,
}

impl HtmlBlockKind {
    /// Whether a blank line closes this HTML block (CommonMark §4.6 types 6 and 7).
    pub(crate) fn ends_on_blank_line(self) -> bool {
        matches!(self, Self::Type6BlockTag | Self::Type7CompleteTag)
    }

    /// Whether `line` satisfies the CommonMark §4.6 end condition for types 1–5.
    pub(crate) fn is_end_line(self, line: &str) -> bool {
        match self {
            Self::Type1(_) => contains_type1_end_tag(line),
            Self::Type2Comment => line.contains("-->"),
            Self::Type3Processing => line.contains("?>"),
            Self::Type4Declaration => line.contains('>'),
            Self::Type5Cdata => line.contains("]]>"),
            Self::Type6BlockTag | Self::Type7CompleteTag => false,
        }
    }

    /// Closing line to append when a top-level HTML block of types 1–5 is left open at the end of
    /// a Markdown cell followed by another cell. Returns `None` for types 6–7, which the
    /// separator's blank line already terminates.
    pub(crate) fn closing_line(self) -> Option<&'static str> {
        match self {
            Self::Type1(Type1HtmlTag::Pre) => Some("</pre>"),
            Self::Type1(Type1HtmlTag::Script) => Some("</script>"),
            Self::Type1(Type1HtmlTag::Style) => Some("</style>"),
            Self::Type1(Type1HtmlTag::Textarea) => Some("</textarea>"),
            Self::Type2Comment => Some("-->"),
            Self::Type3Processing => Some("?>"),
            Self::Type4Declaration => Some(">"),
            Self::Type5Cdata => Some("]]>"),
            Self::Type6BlockTag | Self::Type7CompleteTag => None,
        }
    }
}

/// An open HTML block being tracked by [`MarkdownScanner`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct OpenHtmlBlock {
    pub kind: HtmlBlockKind,
    /// When `Some(w)`, this HTML block was opened inside a list item whose content indent is `w`.
    /// A non-blank line with indent `< w` closes the list item and this HTML block with it.
    pub list_indent: Option<usize>,
}

/// An open code fence being tracked by [`MarkdownScanner`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct OpenFence {
    pub fence_char: u8,
    pub fence_len: usize,
    /// When `Some(w)`, this fence was opened inside a list item whose content indent is `w`.
    /// A non-blank line with indent `< w` closes the list item and this fence with it.
    pub list_indent: Option<usize>,
}

/// Marker kind of a CommonMark list, used to tell whether a new marker continues the same list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ListMarkerKind {
    Bullet(u8),
    Ordered(u8),
}

/// An active CommonMark list item on the scanner's stack.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ListFrame {
    /// Column width required for subsequent lines to continue this list item.
    content_indent: usize,
    /// Marker kind (`-`/`+`/`*` or `.`/`)`) for CommonMark sibling-item interruption rules.
    marker_kind: ListMarkerKind,
    /// True if the list item started with nothing on its marker line (`-\n`).
    blank_start: bool,
    /// True once a non-blank content line has appeared inside this list item.
    has_content: bool,
}

/// Maximum nesting depth of recursive blockquote scanners (prevents unbounded recursion on
/// pathological `> > > ...` lines).
const MAX_BLOCKQUOTE_DEPTH: u8 = 32;

/// An open CommonMark §5.1 blockquote container tracked by [`MarkdownScanner`].
#[derive(Debug, Clone)]
struct OpenBlockquote {
    /// When `Some(w)`, this blockquote was opened inside a list item whose content indent is `w`.
    list_indent: Option<usize>,
    /// Inner scanner tracking blocks and paragraph state inside the blockquote.
    inner: Box<MarkdownScanner>,
}

/// Top-level CommonMark block-structure state for Markdown regions.
///
/// Tracks:
/// - top-level non-DS fenced code blocks (so ` ```ds ` or `<!-- ds:cell -->` inside them stay raw);
/// - CommonMark §4.6 HTML blocks (types 1–7, top-level and list-nested);
/// - CommonMark §5.1 blockquotes (including lazy paragraph continuation);
/// - active list items (including CommonMark §5.2 lazy paragraph continuation) and blocks opened
///   inside list items (so `ds` fences inside lists stay Markdown);
/// - paragraph state (for CommonMark's list, HTML type-7, and lazy-continuation rules).
#[derive(Debug, Clone, Default)]
pub(crate) struct MarkdownScanner {
    list_stack: Vec<ListFrame>,
    open_fence: Option<OpenFence>,
    open_html: Option<OpenHtmlBlock>,
    open_blockquote: Option<OpenBlockquote>,
    in_paragraph: bool,
    bq_depth: u8,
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
    /// Ordinary Markdown line (including non-DS fences, HTML blocks, list-nested fences,
    /// blockquote lines, closing fences, and fence body lines).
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

    /// If a **top-level** (not list-nested) HTML block of CommonMark §4.6 types 1–5 (which a blank
    /// line does not terminate) is currently open, returns its kind.
    pub(crate) fn open_top_level_unclosed_html(&self) -> Option<HtmlBlockKind> {
        self.open_html
            .filter(|h| h.list_indent.is_none() && !h.kind.ends_on_blank_line())
            .map(|h| h.kind)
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
        self.open_html = None;
        self.open_blockquote = None;
        self.in_paragraph = false;
    }

    fn with_bq_depth(bq_depth: u8) -> Self {
        Self {
            bq_depth,
            ..Self::default()
        }
    }

    fn ends_in_paragraph(&self) -> bool {
        if let Some(bq) = &self.open_blockquote {
            bq.inner.ends_in_paragraph()
        } else {
            self.in_paragraph
        }
    }

    fn enter_blockquote(&mut self, after_gt: &str, phys_col: usize, list_indent: Option<usize>) {
        self.in_paragraph = false;
        if self.bq_depth >= MAX_BLOCKQUOTE_DEPTH {
            return;
        }
        let mut inner = MarkdownScanner::with_bq_depth(self.bq_depth + 1);
        inner.step_at_col(after_gt, phys_col, true);
        self.open_blockquote = Some(OpenBlockquote {
            list_indent,
            inner: Box::new(inner),
        });
    }

    /// Advances the scanner by one line.
    ///
    /// When `enter_top_level_ds_fence` is `false` (parser mode), a `TopLevelDsFence` does NOT
    /// enter a Markdown fence because the caller switches to reading a DataScript cell.
    /// When `enter_top_level_ds_fence` is `true` (serializer mode, scanning inside a Markdown
    /// cell), a `TopLevelDsFence` WILL be written as `:literal`, so the scanner enters an open
    /// top-level fence to match what the parser will see on reload.
    pub(crate) fn step(&mut self, line: &str, enter_top_level_ds_fence: bool) -> LineAction {
        self.step_at_col(line, 0, enter_top_level_ds_fence)
    }

    fn step_at_col(
        &mut self,
        line: &str,
        phys_col: usize,
        enter_top_level_ds_fence: bool,
    ) -> LineAction {
        // 1. Inside an open code fence.
        if let Some(fence) = self.open_fence {
            if is_blank_line(line) {
                return LineAction::Markdown;
            }
            if let Some(list_w) = fence.list_indent {
                let (indent_cols, rest) = strip_columns(line, list_w, phys_col);
                if indent_cols < list_w {
                    // Non-blank line with indent less than the list item terminates both the list
                    // item and its fence; fall through to re-process this line at the outer level.
                    self.open_fence = None;
                    self.pop_lists_for_indent(indent_cols);
                } else {
                    if is_fence_close(&rest, fence.fence_char, fence.fence_len) {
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

        // 1b. Inside an open HTML block (CommonMark §4.6).
        if let Some(html) = self.open_html {
            if is_blank_line(line) {
                if html.kind.ends_on_blank_line() {
                    self.open_html = None;
                    self.in_paragraph = false;
                    self.pop_empty_blank_lists();
                }
                return LineAction::Markdown;
            }
            if let Some(list_w) = html.list_indent {
                let (indent_cols, rest) = strip_columns(line, list_w, phys_col);
                if indent_cols < list_w {
                    // Non-blank line with indent less than the list item terminates both the list
                    // item and its HTML block; fall through to re-process this line at the outer
                    // level.
                    self.open_html = None;
                    self.pop_lists_for_indent(indent_cols);
                } else {
                    if html.kind.is_end_line(&rest) {
                        self.open_html = None;
                    }
                    return LineAction::Markdown;
                }
            } else {
                if html.kind.is_end_line(line) {
                    self.open_html = None;
                }
                return LineAction::Markdown;
            }
        }

        // 1c. Inside an open blockquote (CommonMark §5.1).
        if let Some(mut bq) = self.open_blockquote.take() {
            if is_blank_line(line) {
                self.in_paragraph = false;
                self.pop_empty_blank_lists();
                return LineAction::Markdown;
            }
            if let Some(list_w) = bq.list_indent {
                let line_cols = leading_indent_cols_at(line, phys_col);
                if line_cols >= list_w {
                    let (_, rest) = strip_columns(line, list_w, phys_col);
                    let rest_phys_col = phys_col + list_w;
                    if let Some((after_gt, next_phys_col)) =
                        strip_blockquote_marker(&rest, rest_phys_col)
                    {
                        bq.inner.step_at_col(&after_gt, next_phys_col, true);
                        self.open_blockquote = Some(bq);
                        return LineAction::Markdown;
                    }
                    if bq.inner.ends_in_paragraph()
                        && !can_interrupt_paragraph(&rest, list_w, rest_phys_col, false, None)
                    {
                        // Lazy continuation of the blockquote's paragraph inside the list item.
                        self.open_blockquote = Some(bq);
                        return LineAction::Markdown;
                    }
                    // Blockquote closed; list item stays open; fall through to process `rest`.
                    self.in_paragraph = false;
                } else {
                    let matched_depth = self
                        .list_stack
                        .iter()
                        .take_while(|f| line_cols >= f.content_indent)
                        .count();
                    if bq.inner.ends_in_paragraph() {
                        let (base_col, rest_phys_col, rest) = if matched_depth == 0 {
                            (0, phys_col, Cow::Borrowed(line))
                        } else {
                            let outer_w = self.list_stack[matched_depth - 1].content_indent;
                            let (_, r) = strip_columns(line, outer_w, phys_col);
                            (outer_w, phys_col + outer_w, r)
                        };
                        let popped_marker = self.list_stack[matched_depth].marker_kind;
                        if !can_interrupt_paragraph(
                            &rest,
                            base_col,
                            rest_phys_col,
                            matched_depth == 0,
                            Some(popped_marker),
                        ) {
                            // Lazy continuation keeps both the enclosing list items and blockquote.
                            self.open_blockquote = Some(bq);
                            return LineAction::Markdown;
                        }
                    }
                    // Blockquote and unmatched list items close; fall through to re-process.
                    self.list_stack.truncate(matched_depth);
                    self.in_paragraph = false;
                }
            } else if let Some((after_gt, next_phys_col)) = strip_blockquote_marker(line, phys_col)
            {
                bq.inner.step_at_col(&after_gt, next_phys_col, true);
                self.open_blockquote = Some(bq);
                return LineAction::Markdown;
            } else if bq.inner.ends_in_paragraph()
                && !can_interrupt_paragraph(line, 0, phys_col, true, None)
            {
                // Lazy continuation of the top-level blockquote's paragraph.
                self.open_blockquote = Some(bq);
                return LineAction::Markdown;
            } else {
                // Top-level blockquote closed; fall through to process `line`.
                self.in_paragraph = false;
            }
        }

        // 2. Blank line outside a fence, HTML block, or blockquote.
        if is_blank_line(line) {
            self.in_paragraph = false;
            self.pop_empty_blank_lists();
            return LineAction::Markdown;
        }

        // 3. Non-blank line: match active list items, honoring CommonMark §5.2 lazy continuation.
        let line_cols = leading_indent_cols_at(line, phys_col);
        let matched_depth = self
            .list_stack
            .iter()
            .take_while(|f| line_cols >= f.content_indent)
            .count();

        if matched_depth < self.list_stack.len() {
            if self.in_paragraph {
                let popped_marker = self.list_stack[matched_depth].marker_kind;
                let (base_col, rest_phys_col, rest) = if matched_depth == 0 {
                    (0, phys_col, Cow::Borrowed(line))
                } else {
                    let outer_w = self.list_stack[matched_depth - 1].content_indent;
                    let (_, r) = strip_columns(line, outer_w, phys_col);
                    (outer_w, phys_col + outer_w, r)
                };
                if !can_interrupt_paragraph(
                    &rest,
                    base_col,
                    rest_phys_col,
                    matched_depth == 0,
                    Some(popped_marker),
                ) {
                    // Lazy continuation line: keep all open list items and paragraph state active.
                    return LineAction::Markdown;
                }
            }
            // The popped list item (and any paragraph inside it) is now closed.
            self.list_stack.truncate(matched_depth);
            self.in_paragraph = false;
        }

        // 4. Inside an active list item (not top-level).
        if let Some(top) = self.list_stack.last_mut() {
            top.has_content = true;
            let list_w = top.content_indent;
            let (_, rest) = strip_columns(line, list_w, phys_col);
            self.step_inside_list(&rest, list_w, phys_col + list_w);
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

        // Check for a top-level HTML block (CommonMark §4.6, types 1–7).
        if let Some(html_kind) = parse_html_block_start(line, self.in_paragraph) {
            self.in_paragraph = false;
            if !html_kind.is_end_line(line) {
                self.open_html = Some(OpenHtmlBlock {
                    kind: html_kind,
                    list_indent: None,
                });
            }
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
        if is_thematic_break(line) || is_atx_heading(line) {
            self.in_paragraph = false;
            return LineAction::Markdown;
        }
        if let Some((after_gt, next_phys_col)) = strip_blockquote_marker(line, phys_col) {
            self.enter_blockquote(&after_gt, next_phys_col, None);
            return LineAction::Markdown;
        }

        if let Some(item) = parse_list_marker(line, 0, phys_col, self.in_paragraph, None) {
            self.push_list_item(item);
            return LineAction::Markdown;
        }

        self.in_paragraph = true;
        LineAction::Markdown
    }

    fn pop_empty_blank_lists(&mut self) {
        // CommonMark §5.2 rule 3: an empty list item can begin with at most one blank line.
        while let Some(top) = self.list_stack.last() {
            if top.blank_start && !top.has_content {
                self.list_stack.pop();
            } else {
                break;
            }
        }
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

    fn step_inside_list(&mut self, rest: &str, list_w: usize, rest_phys_col: usize) {
        if !self.in_paragraph && leading_indent_cols_at(rest, rest_phys_col) >= 4 {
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
        if let Some(html_kind) = parse_html_block_start(rest, self.in_paragraph) {
            self.in_paragraph = false;
            if !html_kind.is_end_line(rest) {
                self.open_html = Some(OpenHtmlBlock {
                    kind: html_kind,
                    list_indent: Some(list_w),
                });
            }
            return;
        }
        if self.in_paragraph && is_setext_underline(rest) {
            self.in_paragraph = false;
            return;
        }
        if is_thematic_break(rest) || is_atx_heading(rest) {
            self.in_paragraph = false;
            return;
        }
        if let Some((after_gt, next_phys_col)) = strip_blockquote_marker(rest, rest_phys_col) {
            self.enter_blockquote(&after_gt, next_phys_col, Some(list_w));
            return;
        }
        if let Some(item) = parse_list_marker(rest, list_w, rest_phys_col, self.in_paragraph, None)
        {
            self.push_list_item(item);
            return;
        }
        self.in_paragraph = true;
    }

    fn push_list_item(&mut self, mut item: ParsedListMarker<'_>) {
        loop {
            self.list_stack.push(ListFrame {
                content_indent: item.content_indent,
                marker_kind: item.marker_kind,
                blank_start: item.rest.is_empty(),
                has_content: !item.rest.is_empty(),
            });
            // Check if the remainder on the marker line itself starts a nested list, fence,
            // blockquote, or HTML block (e.g., `- ```ds`, `- <!--`, `- > quote`, or `- - item`).
            if item.rest.is_empty() {
                self.in_paragraph = false;
                return;
            }
            self.in_paragraph = false;
            if leading_indent_cols_at(&item.rest, item.rest_phys_col) >= 4 {
                return;
            }
            if let Some(open) = parse_fence_open(&item.rest) {
                self.open_fence = Some(OpenFence {
                    fence_char: open.fence_char,
                    fence_len: open.fence_len,
                    list_indent: Some(item.content_indent),
                });
                return;
            }
            if let Some(html_kind) = parse_html_block_start(&item.rest, false) {
                if !html_kind.is_end_line(&item.rest) {
                    self.open_html = Some(OpenHtmlBlock {
                        kind: html_kind,
                        list_indent: Some(item.content_indent),
                    });
                }
                return;
            }
            if is_thematic_break(&item.rest) || is_atx_heading(&item.rest) {
                return;
            }
            if let Some((after_gt, next_phys_col)) =
                strip_blockquote_marker(&item.rest, item.rest_phys_col)
            {
                self.enter_blockquote(&after_gt, next_phys_col, Some(item.content_indent));
                return;
            }
            let nested = match &item.rest {
                Cow::Borrowed(s) => {
                    parse_list_marker(s, item.content_indent, item.rest_phys_col, false, None)
                }
                Cow::Owned(s) => {
                    parse_list_marker(s, item.content_indent, item.rest_phys_col, false, None)
                        .map(ParsedListMarker::into_owned)
                }
            };
            if let Some(next_item) = nested {
                item = next_item;
                continue;
            }
            self.in_paragraph = true;
            return;
        }
    }
}

/// Whether `rest` (at `base_col` / physical column `phys_col`) starts a CommonMark block construct
/// that can interrupt an open paragraph (preventing it from acting as a lazy list or blockquote
/// continuation line per CommonMark §5.1–5.2).
///
/// Note: indented code blocks, Setext heading underlines (§4.3), and HTML type 7 blocks (§4.6)
/// cannot interrupt a paragraph or act as lazy continuation blockers.
fn can_interrupt_paragraph(
    rest: &str,
    base_col: usize,
    phys_col: usize,
    at_top_level: bool,
    sibling_marker: Option<ListMarkerKind>,
) -> bool {
    (at_top_level && parse_cell_marker(rest).is_some())
        || parse_fence_open(rest).is_some()
        || parse_html_block_start(rest, true).is_some()
        || is_thematic_break(rest)
        || is_atx_heading(rest)
        || is_blockquote(rest)
        || parse_list_marker(rest, base_col, phys_col, true, sibling_marker).is_some()
}

/// Leading indentation width in columns starting from physical column `phys_col` (ASCII space = 1,
/// tab advances to next multiple of 4 per CommonMark §2.2).
fn leading_indent_cols_at(line: &str, phys_col: usize) -> usize {
    let mut col = phys_col;
    for b in line.bytes() {
        match b {
            b' ' => col += 1,
            b'\t' => col += 4 - (col % 4),
            _ => break,
        }
    }
    col - phys_col
}

/// Expands leading spaces/tabs in `s` relative to physical column `start_col` into ASCII spaces,
/// returning `Cow::Borrowed(s)` without allocating when no leading `\t` is present.
fn expand_leading_tabs(s: &str, start_col: usize) -> Cow<'_, str> {
    let mut col = start_col;
    let mut end_ws = 0usize;
    let mut has_tab = false;
    for (i, b) in s.bytes().enumerate() {
        match b {
            b' ' => {
                col += 1;
                end_ws = i + 1;
            }
            b'\t' => {
                has_tab = true;
                col += 4 - (col % 4);
                end_ws = i + 1;
            }
            _ => break,
        }
    }
    if !has_tab {
        return Cow::Borrowed(s);
    }
    let spaces = col - start_col;
    let tail = &s[end_ws..];
    let mut out = String::with_capacity(spaces + tail.len());
    for _ in 0..spaces {
        out.push(' ');
    }
    out.push_str(tail);
    Cow::Owned(out)
}

/// Consumes up to `target_cols` of leading spaces/tabs starting at physical column `phys_col`,
/// returning `(consumed_cols, remainder)`.
///
/// Per CommonMark §2.2, any straddling or remaining leading tabs in `remainder` are expanded to
/// ASCII spaces aligned to 4-column tab stops of the original line.
fn strip_columns(line: &str, target_cols: usize, phys_col: usize) -> (usize, Cow<'_, str>) {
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
                let abs_col = phys_col + cols;
                let tab_w = 4 - (abs_col % 4);
                let next_cols = cols + tab_w;
                if next_cols <= target_cols {
                    cols = next_cols;
                    byte_idx = i + 1;
                } else {
                    let extra_spaces = next_cols - target_cols;
                    let tail = expand_leading_tabs(&line[i + 1..], phys_col + next_cols);
                    let mut expanded = String::with_capacity(extra_spaces + tail.len());
                    for _ in 0..extra_spaces {
                        expanded.push(' ');
                    }
                    expanded.push_str(&tail);
                    return (target_cols, Cow::Owned(expanded));
                }
            }
            _ => break,
        }
    }
    let rest = if cols >= target_cols {
        expand_leading_tabs(&line[byte_idx..], phys_col + cols)
    } else {
        Cow::Borrowed(&line[byte_idx..])
    };
    (cols, rest)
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

/// Strips a CommonMark §5.1 blockquote marker (`0..=3` spaces, `>`, optional single space or
/// 1 column of a following tab) starting at physical column `phys_col`.
///
/// Returns `(remainder, next_phys_col)` with leading tabs in `remainder` expanded relative to
/// `next_phys_col` per CommonMark §2.2.
fn strip_blockquote_marker(line: &str, phys_col: usize) -> Option<(Cow<'_, str>, usize)> {
    let indent = count_leading_spaces(line);
    if indent > 3 || line.as_bytes().get(indent) != Some(&b'>') {
        return None;
    }
    let after_gt = indent + 1;
    let col_after_gt = phys_col + after_gt;
    match line.as_bytes().get(after_gt) {
        Some(b' ') => {
            let next_phys = col_after_gt + 1;
            let rest = expand_leading_tabs(&line[after_gt + 1..], next_phys);
            Some((rest, next_phys))
        }
        Some(b'\t') => {
            let tab_cols = 4 - (col_after_gt % 4);
            let remaining = tab_cols - 1;
            let next_phys = col_after_gt + 1;
            let tail = expand_leading_tabs(&line[after_gt + 1..], col_after_gt + tab_cols);
            if remaining == 0 {
                Some((tail, next_phys))
            } else {
                let mut expanded = String::with_capacity(remaining + tail.len());
                for _ in 0..remaining {
                    expanded.push(' ');
                }
                expanded.push_str(&tail);
                Some((Cow::Owned(expanded), next_phys))
            }
        }
        _ => Some((Cow::Borrowed(&line[after_gt..]), col_after_gt)),
    }
}

struct ParsedListMarker<'a> {
    content_indent: usize,
    rest_phys_col: usize,
    marker_kind: ListMarkerKind,
    rest: Cow<'a, str>,
}

impl ParsedListMarker<'_> {
    fn into_owned(self) -> ParsedListMarker<'static> {
        ParsedListMarker {
            content_indent: self.content_indent,
            rest_phys_col: self.rest_phys_col,
            marker_kind: self.marker_kind,
            rest: Cow::Owned(self.rest.into_owned()),
        }
    }
}

/// CommonMark §5.2 list marker at relative column `base_col` and physical column `phys_col`.
///
/// When `sibling_marker` matches this marker's [`ListMarkerKind`], the item continues an already
/// open list at this level rather than starting a new list interrupting a paragraph, so empty items
/// and ordered items not starting at 1 are permitted per CommonMark §5.2–5.3.
fn parse_list_marker<'a>(
    line: &'a str,
    base_col: usize,
    phys_col: usize,
    in_paragraph: bool,
    sibling_marker: Option<ListMarkerKind>,
) -> Option<ParsedListMarker<'a>> {
    let indent = count_leading_spaces(line);
    if indent > 3 {
        return None;
    }
    let bytes = line.as_bytes();
    let start = indent;
    let &first = bytes.get(start)?;

    let (marker_end, marker_kind, is_ordered, starts_at_one) =
        if matches!(first, b'-' | b'+' | b'*') {
            (start + 1, ListMarkerKind::Bullet(first), false, false)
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
            let is_one =
                digits.ends_with('1') && digits[..digits.len() - 1].bytes().all(|b| b == b'0');
            (i + 1, ListMarkerKind::Ordered(delim), true, is_one)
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
    let phys_after_marker = phys_col + indent + marker_cols;

    // Measure spaces/tabs after the marker relative to physical column stops.
    let mut space_cols = 0usize;
    let mut content_byte = marker_end;
    while content_byte < bytes.len() {
        match bytes[content_byte] {
            b' ' => {
                space_cols += 1;
                content_byte += 1;
            }
            b'\t' => {
                let col = phys_after_marker + space_cols;
                space_cols += 4 - (col % 4);
                content_byte += 1;
            }
            _ => break,
        }
    }

    let is_empty = content_byte == bytes.len();

    // CommonMark §5.2 paragraph interruption rules (for the first item in a new list):
    // - An empty list item cannot interrupt a paragraph.
    // - An ordered list item can interrupt a paragraph only if its start number is 1.
    let same_list = sibling_marker == Some(marker_kind);
    if in_paragraph && !same_list && (is_empty || (is_ordered && !starts_at_one)) {
        return None;
    }

    // CommonMark §5.2: if blank after marker or >= 5 spaces after marker, content_indent is
    // marker + 1 space (and in the >= 5 case the extra 4+ spaces remain as an indented code
    // block in `rest`).
    let (content_indent, rest_phys_col, rest) = if is_empty {
        (
            col_after_marker + 1,
            phys_after_marker + 1,
            Cow::Borrowed(""),
        )
    } else if space_cols >= 5 {
        // Consume 1 space column after the marker; keep the remaining spaces in `rest`.
        let remaining_spaces = space_cols - 1;
        let tail = &line[content_byte..];
        let mut expanded = String::with_capacity(remaining_spaces + tail.len());
        for _ in 0..remaining_spaces {
            expanded.push(' ');
        }
        expanded.push_str(tail);
        (
            col_after_marker + 1,
            phys_after_marker + 1,
            Cow::Owned(expanded),
        )
    } else {
        (
            col_after_marker + space_cols,
            phys_after_marker + space_cols,
            Cow::Borrowed(&line[content_byte..]),
        )
    };

    Some(ParsedListMarker {
        content_indent,
        rest_phys_col,
        marker_kind,
        rest,
    })
}

/// Sorted list of CommonMark 0.31.2 §4.6 type 6 HTML block tag names (all ASCII lowercase).
const TYPE6_HTML_TAGS: &[&str] = &[
    "address",
    "article",
    "aside",
    "base",
    "basefont",
    "blockquote",
    "body",
    "caption",
    "center",
    "col",
    "colgroup",
    "dd",
    "details",
    "dialog",
    "dir",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "frame",
    "frameset",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "head",
    "header",
    "hr",
    "html",
    "iframe",
    "legend",
    "li",
    "link",
    "main",
    "menu",
    "menuitem",
    "nav",
    "noframes",
    "ol",
    "optgroup",
    "option",
    "p",
    "param",
    "search",
    "section",
    "source",
    "summary",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "title",
    "tr",
    "track",
    "ul",
];

/// Parses a CommonMark 0.31.2 §4.6 HTML block start condition (types 1–7) at 0–3 leading spaces.
fn parse_html_block_start(line: &str, in_paragraph: bool) -> Option<HtmlBlockKind> {
    let indent = count_leading_spaces(line);
    if indent > 3 {
        return None;
    }
    let s = &line[indent..];
    if !s.starts_with('<') {
        return None;
    }

    // Type 1: `<pre`, `<script`, `<style`, `<textarea` (case-insensitive) followed by space, tab,
    // `>`, or EOL.
    if let Some(tag) = parse_type1_start(s) {
        return Some(HtmlBlockKind::Type1(tag));
    }

    // Type 2: `<!--`
    if s.starts_with("<!--") {
        return Some(HtmlBlockKind::Type2Comment);
    }

    // Type 3: `<?`
    if s.starts_with("<?") {
        return Some(HtmlBlockKind::Type3Processing);
    }

    // Type 5: `<![CDATA[`
    if s.starts_with("<![CDATA[") {
        return Some(HtmlBlockKind::Type5Cdata);
    }

    // Type 4: `<!` followed by an ASCII letter (CommonMark 0.31.2).
    if s.starts_with("<!") && s.as_bytes().get(2).is_some_and(u8::is_ascii_alphabetic) {
        return Some(HtmlBlockKind::Type4Declaration);
    }

    // Type 6: `<` or `</` followed by a standard block tag name (case-insensitive), followed by
    // space, tab, EOL, `>`, or `/>`.
    if is_type6_start(s) {
        return Some(HtmlBlockKind::Type6BlockTag);
    }

    // Type 7: complete open tag (excluding pre/script/style/textarea) or complete closing tag,
    // followed only by optional spaces/tabs to EOL. Cannot interrupt a paragraph.
    if !in_paragraph && is_type7_start(s) {
        return Some(HtmlBlockKind::Type7CompleteTag);
    }

    None
}

fn parse_type1_start(s: &str) -> Option<Type1HtmlTag> {
    let rest = s.strip_prefix('<')?;
    let candidates: &[(&str, Type1HtmlTag)] = &[
        ("pre", Type1HtmlTag::Pre),
        ("script", Type1HtmlTag::Script),
        ("style", Type1HtmlTag::Style),
        ("textarea", Type1HtmlTag::Textarea),
    ];
    for &(name, tag) in candidates {
        if rest.len() >= name.len()
            && rest.as_bytes()[..name.len()].eq_ignore_ascii_case(name.as_bytes())
        {
            let next = rest.as_bytes().get(name.len()).copied();
            if matches!(next, None | Some(b' ' | b'\t' | b'>')) {
                return Some(tag);
            }
        }
    }
    None
}

/// CommonMark §4.6 type 1 end condition: line contains `</pre>`, `</script>`, `</style>`, or
/// `</textarea>` (case-insensitive).
fn contains_type1_end_tag(line: &str) -> bool {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i + 2 < bytes.len() {
        if bytes[i] == b'<' && bytes[i + 1] == b'/' {
            let tail = &bytes[i + 2..];
            if starts_with_ignore_ascii_case(tail, b"pre>")
                || starts_with_ignore_ascii_case(tail, b"script>")
                || starts_with_ignore_ascii_case(tail, b"style>")
                || starts_with_ignore_ascii_case(tail, b"textarea>")
            {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn starts_with_ignore_ascii_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.len() >= needle.len() && haystack[..needle.len()].eq_ignore_ascii_case(needle)
}

fn is_type6_start(s: &str) -> bool {
    let rest = s
        .strip_prefix("</")
        .or_else(|| s.strip_prefix('<'))
        .unwrap_or("");
    let tag_len = rest
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric())
        .count();
    if tag_len == 0 || tag_len > 10 {
        return false;
    }
    let after = &rest.as_bytes()[tag_len..];
    let valid_delim =
        after.is_empty() || matches!(after[0], b' ' | b'\t' | b'>') || after.starts_with(b"/>");
    if !valid_delim {
        return false;
    }
    let mut buf = [0u8; 10];
    for (dst, &src) in buf[..tag_len].iter_mut().zip(&rest.as_bytes()[..tag_len]) {
        *dst = src.to_ascii_lowercase();
    }
    let lower = std::str::from_utf8(&buf[..tag_len]).unwrap_or("");
    TYPE6_HTML_TAGS.binary_search(&lower).is_ok()
}

/// CommonMark §4.6 type 7 start condition: a complete open tag (not `pre`/`script`/`style`/
/// `textarea`) or a complete closing tag, followed only by optional spaces/tabs to EOL.
fn is_type7_start(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.starts_with(b"</") {
        // Closing tag: `</` + tag_name + `[ \t]*` + `>` + `[ \t]*` + EOL.
        let mut i = 2;
        if !bytes.get(i).is_some_and(u8::is_ascii_alphabetic) {
            return false;
        }
        i += 1;
        while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-') {
            i += 1;
        }
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
            i += 1;
        }
        if bytes.get(i) != Some(&b'>') {
            return false;
        }
        i += 1;
        return bytes[i..].iter().all(|&b| b == b' ' || b == b'\t');
    }

    if !bytes.starts_with(b"<") {
        return false;
    }

    // Open tag: `<` + tag_name (not pre/script/style/textarea) + attributes + `[ \t]*` + `/?` +
    // `>` + `[ \t]*` + EOL.
    let mut i = 1;
    if !bytes.get(i).is_some_and(u8::is_ascii_alphabetic) {
        return false;
    }
    let tag_start = i;
    i += 1;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-') {
        i += 1;
    }
    let tag_name = &bytes[tag_start..i];
    if tag_name.eq_ignore_ascii_case(b"pre")
        || tag_name.eq_ignore_ascii_case(b"script")
        || tag_name.eq_ignore_ascii_case(b"style")
        || tag_name.eq_ignore_ascii_case(b"textarea")
    {
        return false;
    }

    loop {
        let ws_start = i;
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
            i += 1;
        }
        let had_ws = i > ws_start;
        let Some(&ch) = bytes.get(i) else {
            return false;
        };
        if ch == b'>' {
            i += 1;
            break;
        }
        if ch == b'/' {
            i += 1;
            if bytes.get(i) == Some(&b'>') {
                i += 1;
                break;
            }
            return false;
        }
        if !had_ws || !is_html_attr_name_start(ch) {
            return false;
        }
        i += 1;
        while i < bytes.len() && is_html_attr_name_cont(bytes[i]) {
            i += 1;
        }
        let after_name = i;
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
            i += 1;
        }
        if bytes.get(i) == Some(&b'=') {
            i += 1;
            while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
                i += 1;
            }
            let Some(&first_val) = bytes.get(i) else {
                return false;
            };
            if first_val == b'"' || first_val == b'\'' {
                i += 1;
                while i < bytes.len() && bytes[i] != first_val {
                    i += 1;
                }
                if bytes.get(i) != Some(&first_val) {
                    return false;
                }
                i += 1;
            } else {
                let val_start = i;
                while i < bytes.len()
                    && !matches!(
                        bytes[i],
                        b' ' | b'\t' | b'"' | b'\'' | b'=' | b'<' | b'>' | b'`'
                    )
                {
                    i += 1;
                }
                if i == val_start {
                    return false;
                }
            }
        } else {
            // Rewind whitespace after a boolean attribute so the next iteration sees `had_ws`.
            i = after_name;
        }
    }

    bytes[i..].iter().all(|&b| b == b' ' || b == b'\t')
}

fn is_html_attr_name_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b':'
}

fn is_html_attr_name_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-')
}

//! Editor features: the compiler's answers (`datascript_compiler::ide`) converted to LSP types,
//! quick fixes from diagnostic suggestions, and listing files for path completion.

use std::collections::HashMap;
use std::path::Path;

use datascript_compiler::ide::{
    self, CompletionKind, Completions, DocumentSymbol, FileCompletion, RenameEdit, RenameTarget,
    SemanticToken, SemanticTokenKind, SemanticTokenModifiers, SymbolKind,
};
use datascript_compiler::source::format_of_path;
use datascript_diagnostics::{Applicability, Diagnostic, SourceFile};
use tower_lsp_server::ls_types::{
    self as lsp, CodeAction, CodeActionKind, CodeActionOrCommand, Command, CompletionItem,
    CompletionItemKind, CompletionTextEdit, Documentation, InsertTextFormat, MarkupContent,
    MarkupKind, ParameterInformation, ParameterLabel, PrepareRenameResponse, SemanticTokenModifier,
    SemanticTokenType, SemanticTokens, SemanticTokensLegend, SignatureInformation, TextEdit, Uri,
    WorkspaceEdit,
};

use crate::convert::{self, range_of};
use crate::document::PreparedDoc;

/// The most file names one completion lists.
const MAX_FILES: usize = 500;

fn markdown(value: String) -> MarkupContent {
    MarkupContent {
        kind: MarkupKind::Markdown,
        value,
    }
}

fn kind_of(kind: CompletionKind) -> CompletionItemKind {
    match kind {
        CompletionKind::Column => CompletionItemKind::FIELD,
        CompletionKind::Property => CompletionItemKind::PROPERTY,
        CompletionKind::Value => CompletionItemKind::ENUM_MEMBER,
        CompletionKind::Table => CompletionItemKind::STRUCT,
        CompletionKind::Variable => CompletionItemKind::VARIABLE,
        CompletionKind::Function => CompletionItemKind::FUNCTION,
        CompletionKind::Operator | CompletionKind::Keyword => CompletionItemKind::KEYWORD,
    }
}

/// The completion items: the compiler's, then the files in `base_dir` when it asks for them.
/// `base_dir` is `None` when the server must not read the disk (syntax-only).
pub(crate) fn completion_items(
    doc: &PreparedDoc,
    completions: Completions,
    snippets: bool,
    base_dir: Option<&Path>,
) -> Vec<CompletionItem> {
    let range = doc.map_range_to_lsp(completions.start, completions.end);
    let mut items: Vec<CompletionItem> = completions
        .items
        .into_iter()
        .enumerate()
        .map(|(i, c)| {
            let snippet = c.snippet && snippets;
            let new_text = if c.snippet && !snippets {
                c.label.clone()
            } else {
                c.insert
            };
            CompletionItem {
                kind: Some(kind_of(c.kind)),
                detail: c.detail,
                documentation: c
                    .documentation
                    .map(|d| Documentation::MarkupContent(markdown(d))),
                // Keep the compiler's order: columns first, in table order.
                sort_text: Some(format!("{i:05}")),
                filter_text: Some(c.label.clone()),
                text_edit: Some(CompletionTextEdit::Edit(TextEdit { range, new_text })),
                insert_text_format: Some(if snippet {
                    InsertTextFormat::SNIPPET
                } else {
                    InsertTextFormat::PLAIN_TEXT
                }),
                label: c.label,
                ..CompletionItem::default()
            }
        })
        .collect();
    if let (Some(files), Some(base_dir)) = (&completions.files, base_dir) {
        let first = items.len();
        items.extend(file_items(files, &base_dir.join(&files.dir), range, first));
    }
    items
}

/// The data files and directories in `dir`, as items that replace `range`.
fn file_items(
    files: &FileCompletion,
    dir: &Path,
    range: lsp::Range,
    first: usize,
) -> Vec<CompletionItem> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<(bool, String)> = entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_owned();
            if name.starts_with('.') {
                return None;
            }
            let is_dir = e.file_type().ok()?.is_dir();
            (is_dir || format_of_path(&name).is_some()).then_some((is_dir, name))
        })
        .collect();
    // Directories first, then files, each by name.
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    found.truncate(MAX_FILES);
    found
        .into_iter()
        .enumerate()
        .map(|(i, (is_dir, name))| {
            let label = if is_dir { format!("{name}/") } else { name };
            // Outside a string the name becomes one; a directory leaves it open to go on.
            let new_text = match (files.quote, is_dir) {
                (Some(_), _) => label.clone(),
                (None, true) => format!("'{}{label}", files.dir),
                (None, false) => format!("'{}{label}'", files.dir),
            };
            CompletionItem {
                kind: Some(if is_dir {
                    CompletionItemKind::FOLDER
                } else {
                    CompletionItemKind::FILE
                }),
                sort_text: Some(format!("{:05}", first + i)),
                filter_text: Some(new_text.clone()),
                text_edit: Some(CompletionTextEdit::Edit(TextEdit { range, new_text })),
                // Choosing a directory lists what is in it.
                command: is_dir.then(|| Command {
                    title: "list files".into(),
                    command: "editor.action.triggerSuggest".into(),
                    arguments: None,
                }),
                label,
                ..CompletionItem::default()
            }
        })
        .collect()
}

/// The compiler's hover as an LSP hover.
pub(crate) fn hover(doc: &PreparedDoc, hover: ide::Hover) -> lsp::Hover {
    lsp::Hover {
        contents: lsp::HoverContents::Markup(markdown(hover.markdown)),
        range: Some(doc.map_range_to_lsp(hover.start, hover.end)),
    }
}

/// The compiler's signature help as LSP signature help, with UTF-16 parameter offsets.
pub(crate) fn signature_help(help: ide::SignatureHelp) -> lsp::SignatureHelp {
    let active = help
        .signatures
        .get(help.active_signature)
        .and_then(|s| s.active_parameter);
    lsp::SignatureHelp {
        signatures: help
            .signatures
            .into_iter()
            .map(|s| SignatureInformation {
                documentation: Some(Documentation::MarkupContent(markdown(s.documentation))),
                parameters: Some(
                    s.parameters
                        .iter()
                        .map(|&(start, end)| ParameterInformation {
                            label: ParameterLabel::LabelOffsets([
                                utf16_len(&s.label[..start]),
                                utf16_len(&s.label[..end]),
                            ]),
                            documentation: None,
                        })
                        .collect(),
                ),
                // `None` would mean "use the top-level one"; past the last parameter means
                // "no parameter is active".
                active_parameter: Some(
                    s.active_parameter
                        .map_or(s.parameters.len() as u32, |p| p as u32),
                ),
                label: s.label,
            })
            .collect(),
        active_signature: Some(help.active_signature as u32),
        active_parameter: active.map(|p| p as u32),
    }
}

fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

/// Quick-fix code actions for every diagnostic overlapping `range` that carries a
/// `MachineApplicable` or `MaybeIncorrect` suggestion.
pub(crate) fn code_actions(
    src: &SourceFile,
    uri: &Uri,
    diagnostics: &[Diagnostic],
    range: lsp::Range,
) -> Vec<CodeActionOrCommand> {
    let mut actions = Vec::new();
    for diag in diagnostics {
        let diag_range = diag
            .primary
            .as_ref()
            .map_or_else(lsp::Range::default, |label| range_of(src, label.span));
        if !ranges_overlap(diag_range, range) {
            continue;
        }
        let lsp_diag = convert::to_lsp(diag, src, uri);
        for help in &diag.help {
            let Some(suggestion) = &help.suggestion else {
                continue;
            };
            let is_preferred = match suggestion.applicability {
                Applicability::MachineApplicable => true,
                Applicability::MaybeIncorrect => false,
                Applicability::HasPlaceholders => continue,
            };
            if suggestion.edits.is_empty() {
                continue;
            }
            let edits: Vec<TextEdit> = suggestion
                .edits
                .iter()
                .map(|edit| TextEdit {
                    range: range_of(src, edit.span),
                    new_text: edit.replacement.clone(),
                })
                .collect();
            let mut changes = HashMap::new();
            changes.insert(uri.clone(), edits);
            actions.push(CodeActionOrCommand::CodeAction(CodeAction {
                title: help.message.clone(),
                kind: Some(CodeActionKind::QUICKFIX),
                diagnostics: Some(vec![lsp_diag.clone()]),
                edit: Some(WorkspaceEdit {
                    changes: Some(changes),
                    ..WorkspaceEdit::default()
                }),
                is_preferred: Some(is_preferred),
                ..CodeAction::default()
            }));
        }
    }
    actions
}

/// Whether two LSP ranges overlap, including touching at a point cursor.
fn ranges_overlap(a: lsp::Range, b: lsp::Range) -> bool {
    a.start <= b.end && b.start <= a.end
}

/// Whether a `codeAction` request's `context.only` filter allows quick fixes.
pub(crate) fn allows_quickfix(only: Option<&[CodeActionKind]>) -> bool {
    let Some(kinds) = only else {
        return true;
    };
    let quickfix_kind = CodeActionKind::QUICKFIX;
    let quickfix = quickfix_kind.as_str();
    kinds.iter().any(|k| {
        let s = k.as_str();
        s.is_empty() || s == quickfix || quickfix.starts_with(&format!("{s}."))
    })
}

/// Converts a compiler [`RenameTarget`] into an LSP prepare-rename response.
pub(crate) fn prepare_rename(doc: &PreparedDoc, target: RenameTarget) -> PrepareRenameResponse {
    PrepareRenameResponse::RangeWithPlaceholder {
        range: doc.map_range_to_lsp(target.start, target.end),
        placeholder: target.placeholder,
    }
}

/// Converts compiler [`RenameEdit`]s into an LSP [`WorkspaceEdit`] for `uri`.
pub(crate) fn workspace_edit(
    doc: &PreparedDoc,
    uri: &Uri,
    edits: Vec<RenameEdit>,
) -> WorkspaceEdit {
    let lsp_edits: Vec<TextEdit> = edits
        .into_iter()
        .map(|e| TextEdit {
            range: doc.map_range_to_lsp(e.start, e.end),
            new_text: e.replacement,
        })
        .collect();
    let mut changes = HashMap::new();
    changes.insert(uri.clone(), lsp_edits);
    WorkspaceEdit {
        changes: Some(changes),
        ..WorkspaceEdit::default()
    }
}

/// Converts compiler [`DocumentSymbol`]s into LSP [`lsp::DocumentSymbol`]s.
pub(crate) fn document_symbols(
    doc: &PreparedDoc,
    symbols: Vec<DocumentSymbol>,
) -> Vec<lsp::DocumentSymbol> {
    symbols
        .into_iter()
        .map(|s| {
            let kind = match s.kind {
                SymbolKind::Variable => lsp::SymbolKind::VARIABLE,
                SymbolKind::Table => lsp::SymbolKind::STRUCT,
                SymbolKind::Query => lsp::SymbolKind::OBJECT,
            };
            let mut range = doc.map_range_to_lsp(s.start, s.end);
            let selection_range = doc.map_range_to_lsp(s.selection_start, s.selection_end);
            // If a broken statement's stitched span crossed a cell boundary and collapsed at
            // `s.start`, widen `range` so the LSP invariant `selectionRange ⊆ range` still holds.
            if range.start > selection_range.start {
                range.start = selection_range.start;
            }
            if range.end < selection_range.end {
                range.end = selection_range.end;
            }
            #[allow(deprecated)] // `deprecated` field on `ls_types::DocumentSymbol`
            lsp::DocumentSymbol {
                name: s.name,
                detail: s.detail,
                kind,
                tags: None,
                deprecated: None,
                range,
                selection_range,
                children: None,
            }
        })
        .collect()
}

/// The token types advertised in [`semantic_tokens_legend`], in index order.
pub const SEMANTIC_TOKEN_TYPES: &[SemanticTokenType] = &[
    SemanticTokenType::COMMENT,
    SemanticTokenType::KEYWORD,
    SemanticTokenType::OPERATOR,
    SemanticTokenType::ENUM_MEMBER,
    SemanticTokenType::FUNCTION,
    SemanticTokenType::TYPE,
    SemanticTokenType::VARIABLE,
    SemanticTokenType::PROPERTY,
    SemanticTokenType::NUMBER,
    SemanticTokenType::STRING,
];

/// The token modifiers advertised in [`semantic_tokens_legend`], in bit order matching
/// [`SemanticTokenModifiers`].
pub const SEMANTIC_TOKEN_MODIFIERS: &[SemanticTokenModifier] = &[
    SemanticTokenModifier::DECLARATION,
    SemanticTokenModifier::READONLY,
    SemanticTokenModifier::DEFAULT_LIBRARY,
];

/// The server's semantic-tokens legend.
pub(crate) fn semantic_tokens_legend() -> SemanticTokensLegend {
    SemanticTokensLegend {
        token_types: SEMANTIC_TOKEN_TYPES.to_vec(),
        token_modifiers: SEMANTIC_TOKEN_MODIFIERS.to_vec(),
    }
}

fn token_type_index(kind: SemanticTokenKind) -> u32 {
    match kind {
        SemanticTokenKind::Comment => 0,
        SemanticTokenKind::Keyword => 1,
        SemanticTokenKind::Operator => 2,
        SemanticTokenKind::EnumMember => 3,
        SemanticTokenKind::Function => 4,
        SemanticTokenKind::Type => 5,
        SemanticTokenKind::Variable => 6,
        SemanticTokenKind::Property => 7,
        SemanticTokenKind::Number => 8,
        SemanticTokenKind::String => 9,
    }
}

fn modifier_bits(modifiers: SemanticTokenModifiers) -> u32 {
    let mut bits = 0u32;
    if modifiers.contains(SemanticTokenModifiers::DECLARATION) {
        bits |= 1 << 0;
    }
    if modifiers.contains(SemanticTokenModifiers::READONLY) {
        bits |= 1 << 1;
    }
    if modifiers.contains(SemanticTokenModifiers::DEFAULT_LIBRARY) {
        bits |= 1 << 2;
    }
    bits
}

/// Encodes compiler [`SemanticToken`]s into LSP delta-encoded [`SemanticTokens`], splitting any
/// multi-line token (such as a block comment) into one token per line.
pub(crate) fn semantic_tokens(doc: &PreparedDoc, tokens: Vec<SemanticToken>) -> SemanticTokens {
    let src = doc.raw();
    let text = src.text();
    let mut data = Vec::with_capacity(tokens.len());
    let mut prev_line = 0u32;
    let mut prev_start = 0u32;

    for token in tokens {
        let Some(mapped) = doc.map_byte_range(token.start, token.end) else {
            continue;
        };
        let token_type = token_type_index(token.kind);
        let token_modifiers_bitset = modifier_bits(token.modifiers);
        for (seg_start, seg_end) in split_lines(text, mapped.start, mapped.end) {
            let length = utf16_len(&text[seg_start..seg_end]);
            if length == 0 {
                continue;
            }
            let pos = src.utf16_line_col(seg_start as u32);
            let line = pos.line - 1;
            let start = pos.column - 1;
            let delta_line = line.saturating_sub(prev_line);
            let delta_start = if delta_line == 0 {
                start.saturating_sub(prev_start)
            } else {
                start
            };
            data.push(lsp::SemanticToken {
                delta_line,
                delta_start,
                length,
                token_type,
                token_modifiers_bitset,
            });
            prev_line = line;
            prev_start = start;
        }
    }

    SemanticTokens {
        result_id: None,
        data,
    }
}

/// Splits `start..end` into non-empty single-line byte ranges (ending at `\n`, `\r\n` or `\r`).
fn split_lines(text: &str, start: usize, end: usize) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = start;
    while i < end {
        let mut line_end = i;
        while line_end < end && bytes[line_end] != b'\n' && bytes[line_end] != b'\r' {
            line_end += 1;
        }
        if line_end > i {
            out.push((i, line_end));
        }
        if line_end >= end {
            break;
        }
        i = if bytes[line_end] == b'\r' && line_end + 1 < end && bytes[line_end + 1] == b'\n' {
            line_end + 2
        } else {
            line_end + 1
        };
    }
    out
}

#[cfg(test)]
mod tests {
    use datascript_compiler::{Capabilities, NoSchemas, check};

    use super::*;

    #[test]
    fn clients_without_snippets_get_plain_names() {
        let text = "from t | where str";
        let doc = PreparedDoc::whole("q.ds".into(), text.into(), false);
        let (src, file) = doc.program_source();
        let analysis = check(src, file, &NoSchemas, &Capabilities::full());
        let completions = ide::complete(src, &analysis, text.len());
        let items = completion_items(&doc, completions, false, None);
        let strlen = items.iter().find(|i| i.label == "strlen").unwrap();
        assert_eq!(
            strlen.insert_text_format,
            Some(InsertTextFormat::PLAIN_TEXT)
        );
        let Some(CompletionTextEdit::Edit(edit)) = &strlen.text_edit else {
            panic!("a text edit");
        };
        assert_eq!(edit.new_text, "strlen");
    }

    #[test]
    fn code_actions_skip_placeholders_and_narrow_only_filter() {
        use datascript_diagnostics::{FileId, Span, Suggestion, codes};

        let src = SourceFile::new("q.ds", "from t");
        let uri: Uri = "file:///w/q.ds".parse().unwrap();
        let diag = Diagnostic::error(codes::DS0101, "placeholder test")
            .primary(Span::new(FileId(0), 0, 4), "")
            .help_with(
                "fill in placeholder",
                Suggestion::new(
                    vec![datascript_diagnostics::TextEdit::new(
                        Span::new(FileId(0), 0, 4),
                        "from <expr>",
                    )],
                    Applicability::HasPlaceholders,
                ),
            );
        assert!(code_actions(&src, &uri, &[diag], lsp::Range::default()).is_empty());

        assert!(allows_quickfix(None));
        assert!(allows_quickfix(Some(&[CodeActionKind::QUICKFIX])));
        assert!(allows_quickfix(Some(&[CodeActionKind::EMPTY])));
        assert!(!allows_quickfix(Some(&[CodeActionKind::new(
            "quickfix.other"
        )])));
        assert!(!allows_quickfix(Some(&[CodeActionKind::REFACTOR])));
    }

    #[test]
    fn code_actions_skip_empty_suggestion_edits() {
        use datascript_diagnostics::{FileId, Span, Suggestion, codes};

        let src = SourceFile::new("q.ds", "from t");
        let uri: Uri = "file:///w/q.ds".parse().unwrap();
        let diag = Diagnostic::error(codes::DS0101, "empty edits test")
            .primary(Span::new(FileId(0), 0, 4), "")
            .help_with(
                "no-op fix",
                Suggestion::new(Vec::new(), Applicability::MachineApplicable),
            );
        assert!(code_actions(&src, &uri, &[diag], lsp::Range::default()).is_empty());
    }

    #[test]
    fn split_lines_handles_crlf_and_lone_cr() {
        let crlf = "ab\r\n\r\ncd\r\n";
        let slices: Vec<&str> = split_lines(crlf, 0, crlf.len())
            .into_iter()
            .map(|(s, e)| &crlf[s..e])
            .collect();
        assert_eq!(slices, ["ab", "cd"]);

        let lone_cr = "one\rtwo\r\rthree";
        let slices: Vec<&str> = split_lines(lone_cr, 0, lone_cr.len())
            .into_iter()
            .map(|(s, e)| &lone_cr[s..e])
            .collect();
        assert_eq!(slices, ["one", "two", "three"]);

        // Sub-range ending right on `\r` of `\r\n` stops at `end` without reading past it.
        let sub = "xx\r\nyy";
        assert_eq!(split_lines(sub, 0, 3), vec![(0, 2)]);
        assert_eq!(split_lines(sub, 2, 4), Vec::<(usize, usize)>::new());
    }

    #[test]
    fn semantic_tokens_split_multiline_block_comments_in_notebooks() {
        let nb = "# Title\n\n```ds\n/* first 😀\n   second\n   third */\nlet x = 1;\n```\n";
        let doc = PreparedDoc::whole("nb.dsnb".into(), nb.into(), true);
        let (program_src, _) = doc.program_source();
        let tokens = ide::semantic_tokens(program_src, None);
        let encoded = semantic_tokens(&doc, tokens);

        // Decode delta-encoded tokens back into `(line, start, length, token_type)`.
        let mut decoded = Vec::new();
        let mut line = 0u32;
        let mut start = 0u32;
        for t in encoded.data {
            line += t.delta_line;
            start = if t.delta_line == 0 {
                start + t.delta_start
            } else {
                t.delta_start
            };
            decoded.push((line, start, t.length, t.token_type));
        }

        // The 3-line block comment occupies lines 3, 4, 5 (0-based) of the raw `.dsnb` buffer:
        // - line 3: `/* first 😀` -> col 0, UTF-16 length 11 (`/* first ` = 9, `😀` = 2)
        // - line 4: `   second`  -> col 0, UTF-16 length 9
        // - line 5: `   third */` -> col 0, UTF-16 length 11
        let comments: Vec<_> = decoded
            .iter()
            .copied()
            .filter(|&(_, _, _, ty)| ty == 0)
            .collect();
        assert_eq!(comments, vec![(3, 0, 11, 0), (4, 0, 9, 0), (5, 0, 11, 0)]);
    }
}

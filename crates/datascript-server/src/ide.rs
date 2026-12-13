//! IDE HTTP endpoints for `datascript-server` (WEB_UI.md §6, M4-33):
//!
//! - `POST /api/complete` — context-aware completion backed by
//!   `datascript_compiler::ide::complete_with_host_tables` plus sandboxed file listings (D-016).
//! - `POST /api/hover` — Markdown hover documentation backed by `datascript_compiler::ide::hover`.
//! - `POST /api/signature-help` — function call signatures and active parameter highlighting backed
//!   by `datascript_compiler::ide::signature_help`.
//!
//! Every endpoint compiles the target cell over M4-08's [`StitchedProgram::for_cell`]
//! (`CellMode::Cell`), so every upstream `let` (including ones the target cell does not reference
//! yet) is in scope (WEB_UI.md §3). All offsets and spans on the wire are UTF-16 code units (D-025).

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use datascript_compiler::ide::{self, CompletionKind, FileCompletion, HostTable};
use datascript_compiler::source::format_of_path;
use datascript_compiler::{Analysis, Cell, CellMode, CellUtf16Span, StitchedProgram};
use datascript_diagnostics::{SourceFile, SourceMap, Span};
use datascript_engine::catch_panic;
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::api::{ApiError, DocumentJson};
use crate::path_guard::{
    PathError, ResolvedPath, is_symlink_or_reparse, resolve_notebook_base_dir, verify_existing_dir,
};

/// Maximum number of file/directory entries returned for path completion (matches `datascript-lsp`).
const MAX_FILES: usize = 500;

/// Request body shared by `POST /api/complete`, `POST /api/hover`, and `POST /api/signature-help`
/// (WEB_UI.md §6).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeRequest {
    /// Optional workspace-relative path of the notebook/script (e.g. `"notebooks/sales.dsnb"` or
    /// `"query.ds"`). Relative source paths and file completions resolve against this file's parent
    /// directory, or against the workspace root when omitted (Scratchpad).
    #[serde(default)]
    pub path: Option<String>,
    /// Notebook cells in document order (Markdown and DataScript). For a plain `.ds` script, pass
    /// a single DataScript cell at `targetCellIndex: 0`.
    pub cells: Vec<Cell>,
    /// 0-based index of the target DataScript cell in `cells` (Markdown included).
    pub target_cell_index: usize,
    /// Cursor position inside the target cell, counted in UTF-16 code units (D-025).
    pub offset: u32,
}

/// Kind of a [`CompletionItem`] returned by `POST /api/complete`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CompletionItemKind {
    /// A column of the table at the cursor.
    Column,
    /// A render property or reader option name.
    Property,
    /// A value from a fixed list (chart kinds, join kinds, render/reader option words).
    Value,
    /// A tabular `let` or registered host table.
    Table,
    /// A scalar `let`.
    Variable,
    /// A catalog or reader function.
    Function,
    /// A pipeline operator.
    Operator,
    /// A language keyword.
    Keyword,
    /// A data file inside the workspace sandbox.
    File,
    /// A directory inside the workspace sandbox.
    Folder,
}

impl From<CompletionKind> for CompletionItemKind {
    fn from(kind: CompletionKind) -> Self {
        match kind {
            CompletionKind::Column => CompletionItemKind::Column,
            CompletionKind::Property => CompletionItemKind::Property,
            CompletionKind::Value => CompletionItemKind::Value,
            CompletionKind::Table => CompletionItemKind::Table,
            CompletionKind::Variable => CompletionItemKind::Variable,
            CompletionKind::Function => CompletionItemKind::Function,
            CompletionKind::Operator => CompletionItemKind::Operator,
            CompletionKind::Keyword => CompletionItemKind::Keyword,
        }
    }
}

/// One completion item returned by `POST /api/complete`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionItem {
    /// Text shown and matched in the completion popup.
    pub label: String,
    /// Item kind (column, function, operator, table, file, folder, …).
    pub kind: CompletionItemKind,
    /// Short type, signature, or summary shown beside the label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Longer Markdown documentation shown in the info panel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documentation: Option<String>,
    /// Replacement text (or LSP-style snippet when `snippet` is `true`). Omitted when identical to
    /// `label` and not a snippet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insert_text: Option<String>,
    /// Whether `insertText` contains snippet placeholders (`$0`, `${1:name}`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub snippet: bool,
    /// Whether accepting this completion should immediately re-trigger completion (e.g. folders).
    #[serde(default, skip_serializing_if = "is_false")]
    pub retrigger: bool,
}

/// Response body for `POST /api/complete`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionResponse {
    /// Start of the replacement range inside the target cell (UTF-16 code units).
    pub from: u32,
    /// End of the replacement range inside the target cell (UTF-16 code units).
    pub to: u32,
    /// Completion items in priority order (columns in table order, then compiler order, then files).
    pub items: Vec<CompletionItem>,
}

/// Response body for `POST /api/hover` when hover information is available.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverResponse {
    /// Markdown hover documentation.
    pub contents: String,
    /// Target cell span of the hovered symbol in UTF-16 code units.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span: Option<CellUtf16Span>,
}

/// One parameter in a [`SignatureInfo`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureParameter {
    /// Parameter text as it appears in [`SignatureInfo::label`] (e.g. `"start: integer"`).
    pub label: String,
    /// Start offset in UTF-16 code units within [`SignatureInfo::label`].
    pub start: u32,
    /// End offset (exclusive) in UTF-16 code units within [`SignatureInfo::label`].
    pub end: u32,
}

/// One overload signature in a [`SignatureHelpResponse`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureInfo {
    /// Full signature label, e.g. `"substring(source: string, start: integer[, length: integer]) -> string"`.
    pub label: String,
    /// Function documentation in Markdown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documentation: Option<String>,
    /// Parameters in display order with their UTF-16 spans inside `label`.
    pub parameters: Vec<SignatureParameter>,
    /// Index into `parameters` that the cursor's argument binds to for this overload, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_parameter: Option<usize>,
}

/// Response body for `POST /api/signature-help` when the cursor is inside a known function call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureHelpResponse {
    /// Candidate overload signatures for the active call.
    pub signatures: Vec<SignatureInfo>,
    /// 0-based index of the signature that best fits the arguments written so far.
    pub active_signature: usize,
    /// 0-based index of the active parameter in `signatures[activeSignature]`, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_parameter: Option<usize>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// Prepared stitched program, checked [`Analysis`], and cursor coordinates for one IDE request.
struct PreparedIde {
    base_dir: PathBuf,
    target_cell_index: usize,
    cell_src: SourceFile,
    target_start: usize,
    target_len: usize,
    stitched_src: SourceFile,
    stitched_offset: usize,
    cursor_utf16: u32,
    analysis: Analysis,
}

async fn prepare_ide(state: &AppState, req: IdeRequest) -> Result<PreparedIde, Response> {
    let root_for_path = state.root.clone();
    let path_for_check = req.path.clone();
    let base_dir = tokio::task::spawn_blocking(move || {
        resolve_notebook_base_dir(&root_for_path, path_for_check.as_deref())
    })
    .await
    .map_err(|err| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ApiError::new(format!("internal path check failed: {err}"))),
        )
            .into_response()
    })?
    .map_err(PathError::into_response)?;

    let stitched = StitchedProgram::for_cell(&req.cells, req.target_cell_index, CellMode::Cell)
        .map_err(|err| {
            (
                StatusCode::BAD_REQUEST,
                Json(ApiError::new(err.to_string())),
            )
                .into_response()
        })?;

    let target_cell = &req.cells[req.target_cell_index];
    let cell_src = SourceFile::new(
        format!("cell {}", req.target_cell_index + 1),
        target_cell.text.as_str(),
    );
    let local_byte = clamp_utf16_to_byte(&cell_src, req.offset);
    let cursor_utf16 = cell_src.utf16_offset(local_byte as u32);
    let target_file = StitchedProgram::cell_file_id(req.target_cell_index);
    let target_start = stitched
        .stitched_offset(target_file, 0)
        .expect("target cell is included in CellMode::Cell") as usize;
    let stitched_offset = target_start + local_byte;

    let display_name = req
        .path
        .as_deref()
        .filter(|p| !p.is_empty())
        .unwrap_or("<scratchpad>");
    let stitched_src = stitched.source(display_name);

    let mut ctx = state.session.exec_context(&base_dir);
    ctx.sandbox = Some(state.root.clone());
    let analysis = state
        .session
        .check(&stitched_src, StitchedProgram::FILE_ID, &ctx)
        .await;

    Ok(PreparedIde {
        base_dir,
        target_cell_index: req.target_cell_index,
        cell_src,
        target_start,
        target_len: target_cell.text.len(),
        stitched_src,
        stitched_offset,
        cursor_utf16,
        analysis,
    })
}

/// `POST /api/complete`
pub(crate) async fn post_complete(
    State(state): State<Arc<AppState>>,
    DocumentJson(req): DocumentJson<IdeRequest>,
) -> Result<Json<CompletionResponse>, Response> {
    let prepared = prepare_ide(&state, req).await?;
    let host_tables: Vec<HostTable> = state.host_tables.iter().map(HostTable::new).collect();

    let Ok(completions) = catch_panic(Some(StitchedProgram::FILE_ID), "completing", || {
        ide::complete_with_host_tables(
            &prepared.stitched_src,
            &prepared.analysis,
            prepared.stitched_offset,
            &host_tables,
        )
    }) else {
        return Ok(Json(CompletionResponse {
            from: prepared.cursor_utf16,
            to: prepared.cursor_utf16,
            items: Vec::new(),
        }));
    };

    let local_start = completions
        .start
        .saturating_sub(prepared.target_start)
        .min(prepared.target_len);
    let local_end = completions
        .end
        .saturating_sub(prepared.target_start)
        .clamp(local_start, prepared.target_len);
    let from = prepared.cell_src.utf16_offset(local_start as u32);
    let to = prepared.cell_src.utf16_offset(local_end as u32);

    let mut items: Vec<CompletionItem> = completions
        .items
        .into_iter()
        .map(|c| {
            let insert_text = if c.snippet || c.insert != c.label {
                Some(c.insert)
            } else {
                None
            };
            CompletionItem {
                label: c.label,
                kind: CompletionItemKind::from(c.kind),
                detail: c.detail,
                documentation: c.documentation,
                insert_text,
                snippet: c.snippet,
                retrigger: false,
            }
        })
        .collect();

    if let Some(files) = completions.files {
        let root = state.root.clone();
        let base_dir = prepared.base_dir;
        if let Ok(file_items) =
            tokio::task::spawn_blocking(move || list_sandboxed_files(&root, &base_dir, &files))
                .await
        {
            items.extend(file_items);
        }
    }

    Ok(Json(CompletionResponse { from, to, items }))
}

/// `POST /api/hover`
pub(crate) async fn post_hover(
    State(state): State<Arc<AppState>>,
    DocumentJson(req): DocumentJson<IdeRequest>,
) -> Result<Json<Option<HoverResponse>>, Response> {
    let prepared = prepare_ide(&state, req).await?;

    let Ok(Some(hover)) = catch_panic(Some(StitchedProgram::FILE_ID), "computing hover", || {
        ide::hover(
            &prepared.stitched_src,
            &prepared.analysis,
            prepared.stitched_offset,
        )
    }) else {
        return Ok(Json(None));
    };

    let target_end = prepared.target_start + prepared.target_len;
    if hover.start < prepared.target_start || hover.end > target_end {
        return Ok(Json(None));
    }

    let local_start = (hover.start - prepared.target_start) as u32;
    let local_end = (hover.end - prepared.target_start) as u32;
    let mut sources = SourceMap::new();
    let file_id = sources.add(prepared.cell_src.name(), prepared.cell_src.text());
    let span = CellUtf16Span::from_span(Span::new(file_id, local_start, local_end), &sources).map(
        |mut s| {
            s.cell_index = prepared.target_cell_index;
            s
        },
    );

    Ok(Json(Some(HoverResponse {
        contents: hover.markdown,
        span,
    })))
}

/// `POST /api/signature-help`
pub(crate) async fn post_signature_help(
    State(state): State<Arc<AppState>>,
    DocumentJson(req): DocumentJson<IdeRequest>,
) -> Result<Json<Option<SignatureHelpResponse>>, Response> {
    let prepared = prepare_ide(&state, req).await?;

    let Ok(Some(help)) = catch_panic(
        Some(StitchedProgram::FILE_ID),
        "computing signature help",
        || {
            ide::signature_help(
                &prepared.stitched_src,
                &prepared.analysis,
                prepared.stitched_offset,
            )
        },
    ) else {
        return Ok(Json(None));
    };

    let active_parameter = help
        .signatures
        .get(help.active_signature)
        .and_then(|s| s.active_parameter);

    let signatures = help
        .signatures
        .into_iter()
        .map(|s| {
            let parameters = s
                .parameters
                .iter()
                .map(|&(start, end)| SignatureParameter {
                    label: s.label[start..end].to_owned(),
                    start: utf16_len(&s.label[..start]),
                    end: utf16_len(&s.label[..end]),
                })
                .collect();
            let documentation = (!s.documentation.is_empty()).then_some(s.documentation);
            SignatureInfo {
                label: s.label,
                documentation,
                parameters,
                active_parameter: s.active_parameter,
            }
        })
        .collect();

    Ok(Json(Some(SignatureHelpResponse {
        signatures,
        active_signature: help.active_signature,
        active_parameter,
    })))
}

/// Lists data files and subdirectories inside `base_dir / files.dir`, strictly confined to `root`
/// and refusing symlinks or directory escapes (D-016).
fn list_sandboxed_files(
    root: &Path,
    base_dir: &Path,
    files: &FileCompletion,
) -> Vec<CompletionItem> {
    let Some(resolved) = resolve_completion_dir(root, base_dir, &files.dir) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&resolved.full_path) else {
        return Vec::new();
    };

    let mut found: Vec<(bool, String)> = entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_owned();
            if name.starts_with('.') {
                return None;
            }
            let meta = std::fs::symlink_metadata(e.path()).ok()?;
            if is_symlink_or_reparse(&meta) {
                return None;
            }
            let is_dir = meta.is_dir();
            if !is_dir && !meta.is_file() {
                return None;
            }
            (is_dir || format_of_path(&name).is_some()).then_some((is_dir, name))
        })
        .collect();

    // Directories first, then files, each alphabetically (matches `datascript-lsp/src/ide.rs`).
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    found.truncate(MAX_FILES);

    found
        .into_iter()
        .map(|(is_dir, name)| {
            let label = if is_dir { format!("{name}/") } else { name };
            let insert_text = match (files.quote, is_dir) {
                (Some(_), _) => None,
                (None, true) => Some(format!("'{}{label}", files.dir)),
                (None, false) => Some(format!("'{}{label}'", files.dir)),
            };
            CompletionItem {
                label,
                kind: if is_dir {
                    CompletionItemKind::Folder
                } else {
                    CompletionItemKind::File
                },
                detail: None,
                documentation: None,
                insert_text,
                snippet: false,
                retrigger: is_dir,
            }
        })
        .collect()
}

/// Resolves `base_dir / typed_dir` lexically inside canonical `root` and verifies the target
/// directory exists without traversing any symlinks (D-016).
fn resolve_completion_dir(root: &Path, base_dir: &Path, typed_dir: &str) -> Option<ResolvedPath> {
    if typed_dir.contains('\0')
        || typed_dir.starts_with('/')
        || typed_dir.starts_with('\\')
        || Path::new(typed_dir)
            .components()
            .any(|c| matches!(c, Component::Prefix(_) | Component::RootDir))
    {
        return None;
    }

    let base_rel = base_dir.strip_prefix(root).ok()?;
    let mut segments: Vec<String> = Vec::new();
    for comp in base_rel.components() {
        match comp {
            Component::Normal(part) => segments.push(part.to_str()?.to_owned()),
            Component::CurDir => {}
            _ => return None,
        }
    }

    for part in typed_dir.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                segments.pop()?;
            }
            normal => {
                #[cfg(windows)]
                if normal.contains(':') {
                    return None;
                }
                segments.push(normal.to_owned());
            }
        }
    }

    let rel_posix = segments.join("/");
    let rel_path: PathBuf = segments.iter().collect();
    let full_path = root.join(&rel_path);
    let resolved = ResolvedPath {
        rel_posix,
        rel_path,
        full_path,
    };

    verify_existing_dir(root, &resolved).ok()?;
    Some(resolved)
}

/// Converts a UTF-16 code-unit offset into a clamped UTF-8 byte offset in `src`.
///
/// Offsets past EOF clamp to `src.text().len()`; offsets landing inside a surrogate pair move back
/// to the start of that character (matching `datascript-lsp`'s `offset_at`).
fn clamp_utf16_to_byte(src: &SourceFile, utf16_offset: u32) -> usize {
    if let Some(b) = src.byte_offset_from_utf16(utf16_offset) {
        return b as usize;
    }
    if utf16_offset > 0
        && let Some(b) = src.byte_offset_from_utf16(utf16_offset - 1)
    {
        return b as usize;
    }
    src.text().len()
}

fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamp_utf16_handles_ascii_surrogates_and_eof() {
        let src = SourceFile::new("c", "a😀b");
        assert_eq!(clamp_utf16_to_byte(&src, 0), 0);
        assert_eq!(clamp_utf16_to_byte(&src, 1), 1);
        assert_eq!(clamp_utf16_to_byte(&src, 2), 1); // mid-surrogate clamps back to 😀 start
        assert_eq!(clamp_utf16_to_byte(&src, 3), 5);
        assert_eq!(clamp_utf16_to_byte(&src, 4), 6);
        assert_eq!(clamp_utf16_to_byte(&src, 99), 6);
    }

    #[test]
    fn resolve_completion_dir_allows_in_root_parent_and_blocks_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());
        std::fs::create_dir_all(root.join("notebooks")).unwrap();
        std::fs::create_dir_all(root.join("data/sub")).unwrap();

        let nb_dir = root.join("notebooks");
        let resolved = resolve_completion_dir(&root, &nb_dir, "../data/").unwrap();
        assert_eq!(resolved.rel_posix, "data");
        assert_eq!(resolved.full_path, root.join("data"));

        let resolved_sub = resolve_completion_dir(&root, &nb_dir, "../data/sub/").unwrap();
        assert_eq!(resolved_sub.rel_posix, "data/sub");

        assert!(resolve_completion_dir(&root, &nb_dir, "../../").is_none());
        assert!(resolve_completion_dir(&root, &root, "../").is_none());
        assert!(resolve_completion_dir(&root, &root, r"..\").is_none());
        assert!(resolve_completion_dir(&root, &root, "/etc/").is_none());
        assert!(resolve_completion_dir(&root, &root, r"\\server\share\").is_none());
        assert!(resolve_completion_dir(&root, &root, "C:/Windows/").is_none());
        assert!(resolve_completion_dir(&root, &root, "nonexistent/").is_none());
    }

    #[test]
    fn list_sandboxed_files_truncates_at_max_files_and_formats_unquoted_inserts() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());
        let data = root.join("data");
        std::fs::create_dir_all(data.join("sub")).unwrap();
        std::fs::write(data.join("orders.csv"), "id\n1\n").unwrap();

        // 1. `quote: None` wraps files in single quotes and opens a quote for folders (retrigger=true).
        let unquoted = list_sandboxed_files(
            &root,
            &root,
            &FileCompletion {
                dir: "data/".into(),
                quote: None,
            },
        );
        assert_eq!(unquoted.len(), 2);
        assert_eq!(unquoted[0].label, "sub/");
        assert_eq!(unquoted[0].kind, CompletionItemKind::Folder);
        assert_eq!(unquoted[0].insert_text.as_deref(), Some("'data/sub/"));
        assert!(unquoted[0].retrigger);
        assert_eq!(unquoted[1].label, "orders.csv");
        assert_eq!(unquoted[1].kind, CompletionItemKind::File);
        assert_eq!(
            unquoted[1].insert_text.as_deref(),
            Some("'data/orders.csv'")
        );
        assert!(!unquoted[1].retrigger);

        // `quote: Some('\'')` omits `insert_text` (editor replaces inside existing quotes).
        let quoted = list_sandboxed_files(
            &root,
            &root,
            &FileCompletion {
                dir: "data/".into(),
                quote: Some('\''),
            },
        );
        assert_eq!(quoted.len(), 2);
        assert_eq!(quoted[0].insert_text, None);
        assert_eq!(quoted[1].insert_text, None);

        // 2. More than `MAX_FILES` (500) supported data files are deterministically truncated to 500.
        let many = root.join("many");
        std::fs::create_dir(&many).unwrap();
        for i in 0..(MAX_FILES + 12) {
            std::fs::write(many.join(format!("f_{i:04}.csv")), "a\n1\n").unwrap();
        }
        let items = list_sandboxed_files(
            &root,
            &root,
            &FileCompletion {
                dir: "many/".into(),
                quote: Some('\''),
            },
        );
        assert_eq!(items.len(), MAX_FILES);
        assert_eq!(items.first().unwrap().label, "f_0000.csv");
        assert_eq!(
            items.last().unwrap().label,
            format!("f_{:04}.csv", MAX_FILES - 1)
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_resolve_completion_dir_rejects_ads_and_ntfs_junction() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(&workspace).unwrap());
        std::fs::write(outside.join("secret.csv"), "a\n1\n").unwrap();

        let junc = root.join("junc_dir");
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(crate::strip_verbatim(&junc))
            .arg(crate::strip_verbatim(&outside))
            .output()
            .expect("invoke cmd /C mklink /J");
        assert!(output.status.success());

        // ADS `:` inside typed directory is rejected.
        assert!(resolve_completion_dir(&root, &root, "dir:stream/").is_none());
        assert!(resolve_completion_dir(&root, &root, "data/orders.csv:stream/").is_none());
        // NTFS junction directory is rejected.
        assert!(resolve_completion_dir(&root, &root, "junc_dir/").is_none());
        // Root listing skips junctions.
        let listed = list_sandboxed_files(
            &root,
            &root,
            &FileCompletion {
                dir: String::new(),
                quote: Some('\''),
            },
        );
        assert!(!listed.iter().any(|i| i.label == "junc_dir/"));

        let _ = std::fs::remove_dir(&junc);
    }
}

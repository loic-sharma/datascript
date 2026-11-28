//! HTTP JSON API handlers for `datascript-server` (WEB_UI.md §6, M4-01).
//!
//! - `GET /api/info` — workspace metadata, capabilities, preferences, and host tables.
//! - `PATCH /api/prefs` — update and persist per-root UI preferences.
//! - `POST /api/check` — check a `.ds` script or whole `.dsnb` notebook via [`StitchedProgram`].
//! - `GET /api/schema?source=` — inspect the schema of a file or host table via [`Session`].

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use datascript_compiler::source::{format_of_path, is_glob};
use datascript_compiler::{Cell, CellDiagnostic, LetSummary, StitchedProgram};
use datascript_diagnostics::codes::{DS1002, DS3001, DS3004, DS3007};
use datascript_diagnostics::json::JSON_VERSION;
use datascript_diagnostics::{JsonReport, SourceMap};
use serde::{Deserialize, Serialize};

use crate::prefs::{PrefsError, PrefsPatch, WorkspacePrefs};
use crate::{AppState, ServerCapabilities, WorkspaceInfo};

/// Plain JSON error envelope for HTTP-level errors (400/401/403/404/500) that have no
/// DataScript program span. Program/source errors return [`JsonReport`] diagnostics instead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiError {
    /// Human-readable one-line explanation.
    pub error: String,
}

impl ApiError {
    pub(crate) fn new(error: impl Into<String>) -> Self {
        ApiError {
            error: error.into(),
        }
    }
}

/// Why a workspace-relative notebook/script `path` was rejected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PathError {
    /// Malformed request path (`400 Bad Request`): NUL byte, trailing slash, or non-directory parent.
    Invalid(String),
    /// Sandbox escape attempt (`403 Forbidden`): absolute path, `..`, or symlink traversal.
    OutsideSandbox(String),
}

impl PathError {
    pub(crate) fn into_response(self) -> Response {
        match self {
            PathError::Invalid(msg) => {
                (StatusCode::BAD_REQUEST, Json(ApiError::new(msg))).into_response()
            }
            PathError::OutsideSandbox(msg) => {
                (StatusCode::FORBIDDEN, Json(ApiError::new(msg))).into_response()
            }
        }
    }
}

/// Request body for `POST /api/check` (WEB_UI.md §6).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRequest {
    /// Optional workspace-relative path of the notebook/script (e.g. `"notebooks/sales.dsnb"` or
    /// `"query.ds"`). Relative source paths inside the program resolve against this file's parent
    /// directory, or against the workspace root when omitted (Scratchpad).
    #[serde(default)]
    pub path: Option<String>,
    /// Notebook cells in document order (Markdown and DataScript). Provide either `cells` or
    /// `text`, not both.
    #[serde(default)]
    pub cells: Option<Vec<Cell>>,
    /// Convenience form for checking a plain `.ds` script as a single DataScript cell at index 0.
    #[serde(default)]
    pub text: Option<String>,
}

/// Per-cell diagnostics and in-scope `let` summaries in [`CheckResponse`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellCheckResult {
    /// 0-based index of this cell in the input list (Markdown cells included).
    pub cell_index: usize,
    /// Diagnostics belonging to this cell, with UTF-16 spans (D-025).
    pub diagnostics: Vec<CellDiagnostic>,
    /// `let` bindings visible to this cell, in document order.
    pub in_scope_lets: Vec<LetSummary>,
}

/// Response body for `POST /api/check`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResponse {
    /// Diagnostics JSON format version ([`JSON_VERSION`]).
    pub version: u32,
    /// Results for every input cell in document order (Markdown included).
    pub cells: Vec<CellCheckResult>,
    /// Any diagnostic that has no cell location.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unattached_diagnostics: Vec<CellDiagnostic>,
}

/// Whether `GET /api/schema` inspected a workspace file/glob or a registered host table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SchemaKind {
    /// A file or glob inside the workspace root.
    File,
    /// A host table registered via `--table`.
    Table,
}

/// One column in a [`SchemaResponse`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaColumn {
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

/// Response body for `GET /api/schema?source=` on success.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaResponse {
    /// The source parameter as requested.
    pub source: String,
    /// Whether this source is a workspace file or a host table.
    pub kind: SchemaKind,
    /// Detected file format (`"csv"`, `"tsv"`, `"parquet"`, `"json"`, `"ndjson"`), when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    /// File size in bytes for a single local file; omitted for globs and host tables.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    /// Columns in schema order.
    pub columns: Vec<SchemaColumn>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct SchemaQuery {
    #[serde(default)]
    source: String,
}

/// `GET /api/info`
pub(crate) async fn get_info(State(state): State<Arc<AppState>>) -> Json<WorkspaceInfo> {
    let prefs = state.prefs.load();
    Json(WorkspaceInfo {
        root_name: state.root_name.clone(),
        capabilities: ServerCapabilities {
            workspace_files: false,
            streaming_export: false,
            export_formats: Vec::new(),
            host_tables: true,
        },
        prefs,
        host_tables: state.host_tables.clone(),
    })
}

/// `PATCH /api/prefs`
pub(crate) async fn patch_prefs(
    State(state): State<Arc<AppState>>,
    Json(patch): Json<PrefsPatch>,
) -> Result<Json<WorkspacePrefs>, Response> {
    match state.prefs.update(patch) {
        Ok(updated) => Ok(Json(updated)),
        Err(PrefsError::Invalid(msg)) => {
            Err((StatusCode::BAD_REQUEST, Json(ApiError::new(msg))).into_response())
        }
        Err(PrefsError::Io(err)) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ApiError::new(format!("failed to save preferences: {err}"))),
        )
            .into_response()),
    }
}

/// `POST /api/check`
pub(crate) async fn post_check(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CheckRequest>,
) -> Result<Json<CheckResponse>, Response> {
    let cells = match (req.cells, req.text) {
        (Some(cells), None) => cells,
        (None, Some(text)) => vec![Cell::datascript(text)],
        (Some(_), Some(_)) => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ApiError::new("provide either `cells` or `text`, not both")),
            )
                .into_response());
        }
        (None, None) => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(ApiError::new("request must include `cells` or `text`")),
            )
                .into_response());
        }
    };

    let base_dir = resolve_notebook_base_dir(&state.root, req.path.as_deref())
        .map_err(PathError::into_response)?;

    let display_name = req
        .path
        .as_deref()
        .filter(|p| !p.is_empty())
        .unwrap_or("<scratchpad>");

    let stitched = StitchedProgram::whole_notebook(&cells);
    let src = stitched.source(display_name);
    let mut ctx = state.session.exec_context(&base_dir);
    ctx.sandbox = Some(state.root.clone());

    let analysis = state
        .session
        .check(&src, StitchedProgram::FILE_ID, &ctx)
        .await;

    let scopes = stitched.in_scope_lets(&analysis, &cells);
    let mapped = stitched.map_diagnostics_utf16(analysis.diagnostics, &cells);

    let mut per_cell: Vec<CellCheckResult> = scopes
        .into_iter()
        .enumerate()
        .map(|(cell_index, in_scope_lets)| CellCheckResult {
            cell_index,
            diagnostics: Vec::new(),
            in_scope_lets,
        })
        .collect();
    let mut unattached_diagnostics = Vec::new();

    for diag in mapped {
        if let Some(idx) = diag.cell_index
            && let Some(slot) = per_cell.get_mut(idx)
        {
            slot.diagnostics.push(diag);
        } else {
            unattached_diagnostics.push(diag);
        }
    }

    Ok(Json(CheckResponse {
        version: JSON_VERSION,
        cells: per_cell,
        unattached_diagnostics,
    }))
}

/// `GET /api/schema?source=`
pub(crate) async fn get_schema(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SchemaQuery>,
) -> Response {
    if query.source.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(ApiError::new("missing `source` query parameter")),
        )
            .into_response();
    }

    let is_host_table = state.host_tables.binary_search(&query.source).is_ok();
    let (kind, program_text) = if is_host_table {
        (
            SchemaKind::Table,
            format!("from {}", datascript_syntax::display_name(&query.source)),
        )
    } else {
        (
            SchemaKind::File,
            format!("from {}", datascript_string_literal(&query.source)),
        )
    };

    let mut sources = SourceMap::new();
    let file = sources.add("<schema>", program_text);
    let src = sources.get(file).expect("just added to SourceMap");

    let mut ctx = state.session.exec_context(&state.root);
    ctx.sandbox = Some(state.root.clone());

    let analysis = state.session.check(src, file, &ctx).await;

    if analysis.has_errors() {
        let status = if analysis.diagnostics.iter().any(|d| d.code == DS3007) {
            StatusCode::FORBIDDEN
        } else if analysis
            .diagnostics
            .iter()
            .any(|d| matches!(d.code, DS3001 | DS3004 | DS1002))
        {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_REQUEST
        };
        let report = JsonReport::new(&analysis.diagnostics, &sources);
        return (status, Json(report)).into_response();
    }

    let columns = analysis
        .hir
        .queries()
        .next()
        .and_then(|q| q.pipeline.columns.as_ref())
        .map(|cols| {
            cols.iter()
                .map(|c| match &c.arrow_only {
                    Some(arrow) => SchemaColumn {
                        name: c.name.clone(),
                        ty: arrow.to_string(),
                        arrow_type: Some(arrow.to_string()),
                    },
                    None => SchemaColumn {
                        name: c.name.clone(),
                        ty: c.ty.name().to_owned(),
                        arrow_type: None,
                    },
                })
                .collect()
        })
        .unwrap_or_default();

    let format = match kind {
        SchemaKind::File => format_of_path(&query.source).map(|f| f.name().to_string()),
        SchemaKind::Table => None,
    };

    // Verify the resolved target still stays inside `state.root` before reading metadata, even
    // when `Session::check` was served from the schema cache (D-016, D-043).
    let size_bytes = match kind {
        SchemaKind::File if !is_glob(&query.source) => {
            let candidate = state.root.join(&query.source);
            std::fs::canonicalize(&candidate)
                .ok()
                .map(|p| crate::strip_verbatim(&p))
                .filter(|canonical| canonical.starts_with(&state.root))
                .and_then(|canonical| std::fs::metadata(&canonical).ok())
                .filter(|m| m.is_file())
                .map(|m| m.len())
        }
        _ => None,
    };

    (
        StatusCode::OK,
        Json(SchemaResponse {
            source: query.source,
            kind,
            format,
            size_bytes,
            columns,
        }),
    )
        .into_response()
}

/// Fallback for unknown `/api/*` paths so they return JSON `404` instead of SPA HTML.
pub(crate) async fn api_not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(ApiError::new("unknown API endpoint")),
    )
        .into_response()
}

/// Resolves the base directory for a workspace-relative notebook/script `path` inside canonical
/// `root`. Rejects malformed paths (trailing directory separators, NUL bytes, non-directory
/// parents) with [`PathError::Invalid`] (`400`) and absolute paths, `..` traversal, or any
/// symlink component (including dangling symlinks) under `root` with [`PathError::OutsideSandbox`]
/// (`403`, D-016).
pub(crate) fn resolve_notebook_base_dir(
    root: &Path,
    path: Option<&str>,
) -> Result<PathBuf, PathError> {
    let Some(raw) = path.filter(|p| !p.is_empty()) else {
        return Ok(root.to_path_buf());
    };
    if raw.contains('\0') {
        return Err(PathError::Invalid(
            "workspace path must not contain NUL bytes".into(),
        ));
    }
    if raw.ends_with('/') || raw.ends_with('\\') {
        return Err(PathError::Invalid(
            "workspace path must name a file, not a directory".into(),
        ));
    }
    let rel = Path::new(raw);
    let mut normalized = PathBuf::new();
    for component in rel.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => normalized.push(part),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(PathError::OutsideSandbox(
                    "workspace path must be relative and stay inside the workspace root".into(),
                ));
            }
        }
    }

    let parent_rel = normalized.parent().unwrap_or(Path::new(""));
    let mut cur = root.to_path_buf();
    for component in parent_rel.components() {
        let Component::Normal(part) = component else {
            return Err(PathError::OutsideSandbox(
                "workspace path must be relative and stay inside the workspace root".into(),
            ));
        };
        cur.push(part);
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(PathError::OutsideSandbox(
                    "workspace path must not traverse symlinks".into(),
                ));
            }
            Ok(meta) if !meta.is_dir() => {
                return Err(PathError::Invalid(
                    "workspace path parent is not a directory".into(),
                ));
            }
            Ok(_) => {
                let canonical =
                    crate::strip_verbatim(&std::fs::canonicalize(&cur).map_err(|_| {
                        PathError::OutsideSandbox(
                            "workspace path could not be resolved inside the root".to_string(),
                        )
                    })?);
                if !canonical.starts_with(root) {
                    return Err(PathError::OutsideSandbox(
                        "workspace path resolves outside the workspace root".into(),
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Remaining parent directories do not exist yet (e.g. an unsaved notebook); append
                // the rest without touching disk and stop checking.
                return Ok(root.join(parent_rel));
            }
            Err(_) => {
                return Err(PathError::OutsideSandbox(
                    "workspace path could not be verified inside the root".into(),
                ));
            }
        }
    }

    Ok(cur)
}

/// Encodes `s` as a single-quoted DataScript string literal using the escapes supported by
/// `datascript_syntax::literal::string`.
fn datascript_string_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str(r"\\"),
            '\'' => out.push_str(r"\'"),
            '\n' => out.push_str(r"\n"),
            '\r' => out.push_str(r"\r"),
            '\t' => out.push_str(r"\t"),
            '\0' => out.push_str(r"\0"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use datascript_diagnostics::{FileId, Span};

    #[test]
    fn datascript_string_literal_round_trips_special_chars() {
        let cases = [
            "orders.csv",
            "../x.csv",
            "/etc/passwd",
            r"C:\data\orders.csv",
            "it's a file.csv",
            "line1\nline2\t\r\0.csv",
            "café 🚀.csv",
        ];
        for raw in cases {
            let encoded = datascript_string_literal(raw);
            let span = Span::new(FileId(0), 0, encoded.len() as u32);
            let decoded = datascript_syntax::literal::string(&encoded, span)
                .unwrap_or_else(|e| panic!("failed to decode {encoded}: {e:?}"));
            assert_eq!(decoded, raw);
        }
    }
}

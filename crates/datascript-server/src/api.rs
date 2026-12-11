//! HTTP JSON API handlers for `datascript-server` (WEB_UI.md §6, M4-01).
//!
//! - `GET /api/info` — workspace metadata, capabilities, preferences, and host tables.
//! - `PATCH /api/prefs` — update and persist per-root UI preferences.
//! - `POST /api/check` — check a `.ds` script or whole `.dsnb` notebook via [`StitchedProgram`].
//! - `GET /api/schema?source=` — inspect the schema of a file or host table via [`Session`].

use std::sync::Arc;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{FromRequest, Query, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use datascript_compiler::source::{format_of_path, is_glob};
use datascript_compiler::{Cell, CellDiagnostic, LetSummary, StitchedProgram};
use datascript_diagnostics::codes::{DS1002, DS3001, DS3004, DS3007};
use datascript_diagnostics::json::JSON_VERSION;
use datascript_diagnostics::{JsonReport, SourceMap};
use serde::{Deserialize, Serialize};

use crate::path_guard::{PathError, resolve_notebook_base_dir};
use crate::prefs::{PrefsError, PrefsPatch, WorkspacePrefs};
use crate::{AppState, ServerCapabilities, WorkspaceInfo};

/// Default JSON request body size limit for small-payload endpoints such as `PATCH /api/prefs`
/// (2 MiB, matching axum's built-in default).
pub(crate) const DEFAULT_JSON_BODY_BYTES: usize = 2 * 1024 * 1024;

/// Maximum JSON request body size accepted on editable-document endpoints (`/api/file` and
/// `/api/check`): 33 MiB (`2 * MAX_EDITABLE_FILE_BYTES + 1 MiB`), covering
/// [`crate::MAX_EDITABLE_FILE_BYTES`] (16 MiB) plus 2× JSON escaping for `"`, `\`, and whitespace
/// escapes (`\n`, `\r`, `\t`) along with JSON envelope overhead. Files densely packed with other
/// ASCII control characters (which expand 6× as `\u00xx`) may still exceed this cap.
/// Small-payload endpoints such as `PATCH /api/prefs` keep the 2 MiB limit.
pub const MAX_DOCUMENT_JSON_BODY_BYTES: usize =
    2 * (crate::files::MAX_EDITABLE_FILE_BYTES as usize) + 1024 * 1024;

const _: () = assert!(
    MAX_DOCUMENT_JSON_BODY_BYTES
        >= 2 * (crate::files::MAX_EDITABLE_FILE_BYTES as usize) + 1024 * 1024,
    "document JSON body limit must cover 2x MAX_EDITABLE_FILE_BYTES plus envelope overhead",
);

/// Plain JSON error envelope for HTTP-level errors
/// (`400`/`401`/`403`/`404`/`409`/`413`/`415`/`422`/`428`/`500`) that have no DataScript program
/// span. Program/source errors return [`JsonReport`] diagnostics instead.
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

/// JSON request extractor for small-payload endpoints (2 MiB limit) that turns axum
/// [`JsonRejection`]s (including `413 Payload Too Large` from
/// [`axum::extract::DefaultBodyLimit`]) into JSON [`ApiError`] responses instead of plain text.
pub(crate) struct ApiJson<T>(pub(crate) T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    Json<T>: FromRequest<S, Rejection = JsonRejection>,
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        extract_json(req, state, || {
            format!(
                "request body exceeds the {} MiB limit",
                DEFAULT_JSON_BODY_BYTES / (1024 * 1024)
            )
        })
        .await
        .map(ApiJson)
    }
}

/// JSON request extractor for editable-document endpoints (`/api/file`, `/api/check`; 33 MiB
/// limit) that turns axum [`JsonRejection`]s into JSON [`ApiError`] responses and names both the
/// HTTP body cap and [`crate::MAX_EDITABLE_FILE_BYTES`] on `413 Payload Too Large`.
pub(crate) struct DocumentJson<T>(pub(crate) T);

impl<S, T> FromRequest<S> for DocumentJson<T>
where
    Json<T>: FromRequest<S, Rejection = JsonRejection>,
    S: Send + Sync,
{
    type Rejection = Response;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        extract_json(req, state, || {
            format!(
                "request body exceeds the {} MiB limit; editable files are limited to {} MiB",
                MAX_DOCUMENT_JSON_BODY_BYTES / (1024 * 1024),
                crate::files::MAX_EDITABLE_FILE_BYTES / (1024 * 1024),
            )
        })
        .await
        .map(DocumentJson)
    }
}

async fn extract_json<S, T>(
    req: Request,
    state: &S,
    too_large_message: impl FnOnce() -> String,
) -> Result<T, Response>
where
    Json<T>: FromRequest<S, Rejection = JsonRejection>,
    S: Send + Sync,
{
    match Json::<T>::from_request(req, state).await {
        Ok(Json(value)) => Ok(value),
        Err(rejection) => Err(json_rejection_response(rejection, too_large_message)),
    }
}

fn json_rejection_response(
    rejection: JsonRejection,
    too_large_message: impl FnOnce() -> String,
) -> Response {
    let status = rejection.status();
    let message = if status == StatusCode::PAYLOAD_TOO_LARGE {
        too_large_message()
    } else {
        rejection.body_text()
    };
    (status, Json(ApiError::new(message))).into_response()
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
            workspace_files: true,
            streaming_export: true,
            export_formats: crate::export::supported_export_formats(),
            host_tables: true,
            output_cache: state.output_cache.is_available(),
        },
        prefs,
        host_tables: state.host_tables.clone(),
    })
}

/// `PATCH /api/prefs`
pub(crate) async fn patch_prefs(
    State(state): State<Arc<AppState>>,
    ApiJson(patch): ApiJson<PrefsPatch>,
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
    DocumentJson(req): DocumentJson<CheckRequest>,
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

//! Two-step zero-buffering streaming export (`POST /api/export` → `GET /api/export/{ticket}`)
//! (WEB_UI.md §3, §6; D-066; M4-14).
//!
//! 1. `POST /api/export` (cookie + `Origin`) validates the format, stitches the run-time cell
//!    snapshot like a `mode: "statement"` run, branches on `StitchedProgram::into_run_plan`
//!    (`CheckOnly` vs `Execute`), checks, plans, and starts the uncapped `QueryStream`, and mints
//!    a single-use download ticket (`/api/export/<ticket>`) that expires after 60 s (dropping the
//!    started stream on expiry).
//! 2. `GET /api/export/{ticket}` requires the matching session cookie, checks `Sec-Fetch-Site:
//!    same-origin` when present, consumes the ticket atomically, and streams rows through
//!    `datascript_engine::writers` with `Content-Disposition: attachment`. On a mid-stream
//!    runtime or I/O error after `200` headers are sent, the stream yields an `io::Error` so
//!    hyper aborts the connection (never a clean EOF) and broadcasts an `exportFailed` event over
//!    `WS /api/ws`.

use std::collections::HashMap;
use std::fmt;
use std::io;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Path as AxumPath, State};
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use datascript_compiler::{Cell, CellDiagnostic, CellMode, CellRunPlan, StitchedProgram};
use datascript_diagnostics::Diagnostic;
use datascript_diagnostics::codes::{DS1002, DS3001, DS3004, DS3007, DS4002};
use datascript_diagnostics::json::JSON_VERSION;
use datascript_engine::QueryStream;
use futures::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::AppState;
use crate::api::{ApiError, DocumentJson};
use crate::auth::{constant_time_eq, generate_secret};
use crate::path_guard::{PathError, resolve_notebook_base_dir};

/// Default lifetime of an unconsumed export download ticket (WEB_UI.md §6, M4-14).
pub const DEFAULT_EXPORT_TICKET_TTL: Duration = Duration::from_secs(60);

/// Export formats supported by this server in v1 (the streaming row writers in
/// `datascript_engine::writers`: CSV and NDJSON). Additional formats (`json`, `parquet`, `xlsx`)
/// are added as their streaming writers land in M2-26…M2-28 and M2-47.
pub const EXPORT_FORMATS: &[&str] = &["csv", "ndjson"];

/// Maximum unconsumed export tickets held in memory simultaneously.
const MAX_PENDING_EXPORT_TICKETS: usize = 32;

/// Broadcast channel capacity for mid-stream `exportFailed` WebSocket events.
const EXPORT_EVENT_CHANNEL_CAPACITY: usize = 64;

/// Maximum sanitized filename stem length in bytes for `Content-Disposition`.
const MAX_FILENAME_STEM_LEN: usize = 120;

/// Internal broadcast envelope carrying the owning session ID so `WS /api/ws` only delivers
/// `exportFailed` events to sockets belonging to the session that initiated the export.
#[derive(Debug, Clone)]
pub(crate) struct RoutedExportFailed {
    pub(crate) session_id: String,
    pub(crate) event: ExportFailedEvent,
}

/// Returns the list of export format identifiers supported by this server (surfaced in
/// `GET /api/info` as `capabilities.exportFormats`).
pub(crate) fn supported_export_formats() -> Vec<String> {
    EXPORT_FORMATS.iter().map(|&s| s.to_owned()).collect()
}

/// Creates the broadcast channel for session-scoped mid-stream `exportFailed` WebSocket events.
pub(crate) fn event_channel() -> broadcast::Sender<RoutedExportFailed> {
    let (tx, _) = broadcast::channel(EXPORT_EVENT_CHANNEL_CAPACITY);
    tx
}

/// Supported streaming export formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExportFormat {
    Csv,
    Ndjson,
}

impl ExportFormat {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "csv" => Some(Self::Csv),
            "ndjson" => Some(Self::Ndjson),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Csv => "csv",
            Self::Ndjson => "ndjson",
        }
    }

    fn extension(self) -> &'static str {
        self.as_str()
    }

    fn content_type(self) -> &'static str {
        match self {
            Self::Csv => "text/csv; charset=utf-8",
            Self::Ndjson => "application/x-ndjson; charset=utf-8",
        }
    }
}

/// Request body for `POST /api/export` (WEB_UI.md §6, WEB_UI_WIRE.md §2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    /// Optional workspace-relative POSIX path of the notebook/script at run time. Relative source
    /// paths resolve against its parent directory, or the workspace root when omitted (Scratchpad).
    #[serde(default)]
    pub path: Option<String>,
    /// Immutable run-time cell snapshot in document order (Markdown cells included).
    pub cells: Vec<Cell>,
    /// 0-based index of the target DataScript cell in `cells` (Markdown cells included).
    pub target_cell_index: usize,
    /// 0-based index among the target cell's own query statements (ignoring `let` statements).
    pub statement_index: usize,
    /// Optional `now()` clock captured at run time in microseconds since Unix epoch UTC (D-015).
    #[serde(default)]
    pub now_micros: Option<i64>,
    /// Export format identifier from `GET /api/info` `capabilities.exportFormats` (e.g. `"csv"`,
    /// `"ndjson"`).
    pub format: String,
}

/// Success response body for `POST /api/export`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTicketResponse {
    /// Server-minted export identifier used to correlate a mid-stream `exportFailed` WS event
    /// back to the originating export action without echoing the single-use ticket.
    pub export_id: String,
    /// Single-use same-origin download path (`/api/export/<ticket>`).
    pub url: String,
    /// Resolved export format (`"csv"`, `"ndjson"`, …).
    pub format: String,
    /// Suggested attachment filename sent in `Content-Disposition`.
    pub filename: String,
}

/// Diagnostics response body returned by `POST /api/export` when checking, planning, or starting
/// the target query fails (with no ticket minted).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDiagnosticsResponse {
    /// Diagnostics JSON format version ([`JSON_VERSION`], D-025).
    pub version: u32,
    /// Cell-mapped UTF-16 diagnostics (`DS1085`, `DS3001`, `DS3007`, check/runtime-start errors).
    pub diagnostics: Vec<CellDiagnostic>,
}

/// WebSocket event broadcast on `WS /api/ws` when `GET /api/export/<ticket>` fails mid-stream
/// after `200` headers were already sent (WEB_UI.md §6, WEB_UI_WIRE.md §3.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFailedEvent {
    /// Export identifier returned by `POST /api/export`.
    pub export_id: String,
    /// Workspace-relative notebook/script path from the export snapshot, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// 0-based target cell index from the export snapshot.
    pub cell_index: usize,
    /// 0-based cell-relative query statement index.
    pub statement_index: usize,
    /// Export format (`"csv"`, `"ndjson"`, …).
    pub format: String,
    /// Cell-mapped UTF-16 diagnostic explaining the mid-stream failure.
    pub diagnostic: CellDiagnostic,
}

struct ExportTicketEntry {
    export_id: String,
    session_id: String,
    format: ExportFormat,
    filename: String,
    path: Option<String>,
    cell_index: usize,
    statement_index: usize,
    stitched: StitchedProgram,
    cells: Vec<Cell>,
    query_stream: QueryStream,
    expires_at: Instant,
    expiry_abort: tokio::task::AbortHandle,
}

impl Drop for ExportTicketEntry {
    fn drop(&mut self) {
        self.expiry_abort.abort();
    }
}

/// In-memory store of single-use export download tickets holding started [`QueryStream`]s.
pub(crate) struct ExportStore {
    tickets: Arc<Mutex<HashMap<String, ExportTicketEntry>>>,
    ttl: Duration,
}

impl fmt::Debug for ExportStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let pending = self
            .tickets
            .lock()
            .map(|guard| guard.len())
            .unwrap_or_default();
        f.debug_struct("ExportStore")
            .field("pending", &pending)
            .field("ttl", &self.ttl)
            .finish()
    }
}

impl ExportStore {
    pub(crate) fn new(ttl: Duration) -> Self {
        ExportStore {
            tickets: Arc::new(Mutex::new(HashMap::new())),
            ttl,
        }
    }

    fn prune_expired_locked(
        guard: &mut HashMap<String, ExportTicketEntry>,
        now: Instant,
    ) -> Vec<ExportTicketEntry> {
        let expired_keys: Vec<String> = guard
            .iter()
            .filter(|(_, v)| now >= v.expires_at)
            .map(|(k, _)| k.clone())
            .collect();
        expired_keys
            .into_iter()
            .filter_map(|k| guard.remove(&k))
            .collect()
    }

    fn too_many_pending_response() -> Response {
        (
            StatusCode::TOO_MANY_REQUESTS,
            Json(ApiError::new(
                "too many pending export downloads; wait for one to start or expire",
            )),
        )
            .into_response()
    }

    /// Fast pre-check (pruning expired tickets) so `POST /api/export` can fail fast with `429`
    /// before compiling and starting a query when already at capacity. `insert` still enforces the
    /// authoritative cap atomically under the same mutex.
    fn check_capacity(&self) -> Result<(), Response> {
        let now = Instant::now();
        let (expired_entries, at_capacity) = {
            let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
            let expired = Self::prune_expired_locked(&mut guard, now);
            let full = guard.len() >= MAX_PENDING_EXPORT_TICKETS;
            (expired, full)
        };
        drop(expired_entries);
        if at_capacity {
            Err(Self::too_many_pending_response())
        } else {
            Ok(())
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn insert(
        &self,
        ticket: String,
        export_id: String,
        session_id: String,
        format: ExportFormat,
        filename: String,
        path: Option<String>,
        cell_index: usize,
        statement_index: usize,
        stitched: StitchedProgram,
        cells: Vec<Cell>,
        query_stream: QueryStream,
    ) -> Result<(), Response> {
        let now = Instant::now();
        let expires_at = now + self.ttl;

        let expired_entries: Vec<ExportTicketEntry>;
        {
            let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
            expired_entries = Self::prune_expired_locked(&mut guard, now);

            if guard.len() >= MAX_PENDING_EXPORT_TICKETS {
                drop(guard);
                drop(expired_entries);
                return Err(Self::too_many_pending_response());
            }

            let tickets_for_timer = Arc::clone(&self.tickets);
            let ticket_for_timer = ticket.clone();
            let ttl = self.ttl;
            let expiry_handle = tokio::spawn(async move {
                tokio::time::sleep(ttl).await;
                let removed = {
                    let mut guard = tickets_for_timer.lock().unwrap_or_else(|e| e.into_inner());
                    guard.remove(&ticket_for_timer)
                };
                // Drop the expired `QueryStream` outside the mutex.
                drop(removed);
            });

            guard.insert(
                ticket,
                ExportTicketEntry {
                    export_id,
                    session_id,
                    format,
                    filename,
                    path,
                    cell_index,
                    statement_index,
                    stitched,
                    cells,
                    query_stream,
                    expires_at,
                    expiry_abort: expiry_handle.abort_handle(),
                },
            );
        }
        // Drop pruned expired streams outside the mutex.
        drop(expired_entries);
        Ok(())
    }

    /// Atomically removes and returns the ticket entry if it exists, has not expired, and belongs
    /// to `session_id`. Does not burn a ticket belonging to a different session.
    fn take(&self, ticket: &str, session_id: &str) -> Option<ExportTicketEntry> {
        let now = Instant::now();
        let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(ticket)?;
        if now >= entry.expires_at {
            let expired = guard.remove(ticket);
            drop(guard);
            drop(expired);
            return None;
        }
        if !constant_time_eq(entry.session_id.as_bytes(), session_id.as_bytes()) {
            return None;
        }
        let entry = guard.remove(ticket)?;
        // Cancel the 60 s expiry timer immediately upon redemption rather than keeping it idle
        // until the download finishes.
        entry.expiry_abort.abort();
        Some(entry)
    }
}

impl Drop for ExportStore {
    fn drop(&mut self) {
        let drained: Vec<ExportTicketEntry> = {
            let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, v)| v).collect()
        };
        drop(drained);
    }
}

/// `POST /api/export` — validates, checks, plans, and starts an uncapped export query from the
/// run-time cell snapshot, minting a single-use download ticket (`/api/export/<ticket>`).
pub(crate) async fn post_export(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    DocumentJson(req): DocumentJson<ExportRequest>,
) -> Response {
    let Some(session_id) = state.auth.active_cookie_session(&headers) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(ApiError::new(
                "authentication required; open the launch URL printed by `ds ui`",
            )),
        )
            .into_response();
    };

    let Some(format) = ExportFormat::parse(&req.format) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(ApiError::new(format!(
                "unsupported export format `{}`; supported formats: {}",
                req.format,
                EXPORT_FORMATS.join(", ")
            ))),
        )
            .into_response();
    };

    if let Err(err_resp) = state.exports.check_capacity() {
        return err_resp;
    }

    let root_for_path = state.root.clone();
    let path_for_check = req.path.clone();
    let base_dir = match tokio::task::spawn_blocking(move || {
        resolve_notebook_base_dir(&root_for_path, path_for_check.as_deref())
    })
    .await
    {
        Ok(Ok(dir)) => dir,
        Ok(Err(path_err)) => return PathError::into_response(path_err),
        Err(join_err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ApiError::new(format!(
                    "internal path check failed: {join_err}"
                ))),
            )
                .into_response();
        }
    };

    let stitched = match StitchedProgram::for_cell(
        &req.cells,
        req.target_cell_index,
        CellMode::Statement {
            statement_index: req.statement_index,
        },
    ) {
        Ok(stitched) => stitched,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ApiError::new(err.to_string())),
            )
                .into_response();
        }
    };

    let display_name = req
        .path
        .as_deref()
        .filter(|p| !p.is_empty())
        .unwrap_or("<scratchpad>");

    let mut ctx = state.session.exec_context(&base_dir);
    if let Some(now_micros) = req.now_micros {
        ctx.now_micros = now_micros;
    }
    ctx.sandbox = Some(state.root.clone());
    // Full export is strictly uncapped (D-066).
    ctx.row_limit = None;

    // Branch on `CellRunPlan` (D-067, D-076, M4-08/M4-11 carry-over): never execute `CheckOnly`.
    let (stitched, query_stream) = match stitched.into_run_plan() {
        CellRunPlan::CheckOnly(stitched) => {
            let src = stitched.source(display_name);
            let analysis = state
                .session
                .check(&src, StitchedProgram::FILE_ID, &ctx)
                .await;
            let diags = stitched.map_cell_diagnostics(&analysis);
            let sources = StitchedProgram::cell_source_map(&req.cells);
            let mapped = diags
                .iter()
                .map(|d| CellDiagnostic::from_diagnostic(d, &sources))
                .collect();
            return diagnostics_error_response(&diags, mapped);
        }
        CellRunPlan::Execute(stitched) => {
            let mut run_stream = state
                .session
                .start_cell(&stitched, display_name, &ctx)
                .await;
            let check_diags = std::mem::take(&mut run_stream.diagnostics);
            if check_diags.iter().any(Diagnostic::is_error) {
                let sources = StitchedProgram::cell_source_map(&req.cells);
                let mapped = check_diags
                    .iter()
                    .map(|d| CellDiagnostic::from_diagnostic(d, &sources))
                    .collect();
                return diagnostics_error_response(&check_diags, mapped);
            }

            match run_stream.next_query().await {
                Some(Ok(stream)) => (stitched, stream),
                Some(Err(diag)) => {
                    // Use `map_diagnostics_utf16` so runtime errors whose span points into an
                    // inlined upstream `let` keep their real code/message instead of `DS1085`.
                    let mapped = stitched.map_diagnostics_utf16(vec![diag.clone()], &req.cells);
                    return diagnostics_error_response(&[diag], mapped);
                }
                None => {
                    if !check_diags.is_empty() {
                        let sources = StitchedProgram::cell_source_map(&req.cells);
                        let mapped = check_diags
                            .iter()
                            .map(|d| CellDiagnostic::from_diagnostic(d, &sources))
                            .collect();
                        return diagnostics_error_response(&check_diags, mapped);
                    }
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(ApiError::new("no query statement to export")),
                    )
                        .into_response();
                }
            }
        }
    };

    let ticket = match generate_secret() {
        Ok(secret) => secret,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ApiError::new("failed to generate an export ticket")),
            )
                .into_response();
        }
    };
    let export_id = match generate_secret() {
        Ok(secret) => secret,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ApiError::new("failed to generate an export id")),
            )
                .into_response();
        }
    };

    let filename = build_export_filename(req.path.as_deref(), req.statement_index, format);
    let url = format!("/api/export/{ticket}");

    if let Err(err_resp) = state.exports.insert(
        ticket,
        export_id.clone(),
        session_id,
        format,
        filename.clone(),
        req.path,
        req.target_cell_index,
        req.statement_index,
        stitched,
        req.cells,
        query_stream,
    ) {
        return err_resp;
    }

    (
        StatusCode::OK,
        Json(ExportTicketResponse {
            export_id,
            url,
            format: format.as_str().to_owned(),
            filename,
        }),
    )
        .into_response()
}

/// `GET /api/export/{ticket}` — verifies `Sec-Fetch-Site: same-origin` when present, consumes the
/// single-use ticket atomically, and streams the uncapped result through
/// `datascript_engine::writers` as `Content-Disposition: attachment`.
pub(crate) async fn get_export(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(ticket): AxumPath<String>,
) -> Response {
    // Check `Sec-Fetch-Site` before consuming the ticket so a cross-site probe cannot burn it.
    if !verify_sec_fetch_site(&headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(ApiError::new("cross-site export download blocked")),
        )
            .into_response();
    }

    let Some(session_id) = state.auth.active_cookie_session(&headers) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(ApiError::new(
                "authentication required; open the launch URL printed by `ds ui`",
            )),
        )
            .into_response();
    };

    let Some(entry) = state.exports.take(&ticket, &session_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(ApiError::new(
                "export ticket is invalid, expired, or already used",
            )),
        )
            .into_response();
    };

    let content_type = HeaderValue::from_static(entry.format.content_type());
    let disposition =
        HeaderValue::from_str(&format!("attachment; filename=\"{}\"", entry.filename))
            .unwrap_or_else(|_| HeaderValue::from_static("attachment"));

    let header_pending = entry.format == ExportFormat::Csv;
    let stream_state = ExportStreamState {
        entry,
        header_pending,
        export_events: state.export_events.clone(),
        finished: false,
    };

    let body_stream = stream::unfold(stream_state, |mut st| async move {
        if st.finished {
            return None;
        }

        if st.header_pending {
            st.header_pending = false;
            let mut buf = Vec::new();
            if let Err(err) = datascript_engine::writers::write_csv_header(
                &mut buf,
                &st.entry.query_stream.schema,
            ) {
                st.emit_io_failure(&err);
                st.finished = true;
                return Some((Err(err), st));
            }
            return Some((Ok(Bytes::from(buf)), st));
        }

        loop {
            match st.entry.query_stream.batches.next().await {
                None => return None,
                Some(Ok(batch)) => {
                    if batch.num_rows() == 0 {
                        continue;
                    }
                    let mut buf = Vec::new();
                    let write_res = match st.entry.format {
                        ExportFormat::Csv => datascript_engine::writers::write_csv_rows(
                            &mut buf,
                            &st.entry.query_stream.schema,
                            std::slice::from_ref(&batch),
                        ),
                        ExportFormat::Ndjson => datascript_engine::writers::write_ndjson(
                            &mut buf,
                            &st.entry.query_stream.schema,
                            std::slice::from_ref(&batch),
                        ),
                    };
                    match write_res {
                        Ok(()) => return Some((Ok(Bytes::from(buf)), st)),
                        Err(err) => {
                            st.emit_io_failure(&err);
                            st.finished = true;
                            return Some((Err(err), st));
                        }
                    }
                }
                Some(Err(diag)) => {
                    st.emit_diagnostic_failure(diag);
                    st.finished = true;
                    // Returning `Err` from the axum body stream aborts the HTTP connection without
                    // a terminating chunk so browsers mark the download failed rather than complete.
                    return Some((Err(io::Error::other("export query failed mid-stream")), st));
                }
            }
        }
    });

    let mut resp = Response::new(Body::from_stream(body_stream));
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut().insert(CONTENT_TYPE, content_type);
    resp.headers_mut().insert(CONTENT_DISPOSITION, disposition);
    resp
}

struct ExportStreamState {
    entry: ExportTicketEntry,
    header_pending: bool,
    export_events: broadcast::Sender<RoutedExportFailed>,
    finished: bool,
}

impl ExportStreamState {
    fn emit_diagnostic_failure(&self, diag: Diagnostic) {
        let mut mapped = self
            .entry
            .stitched
            .map_diagnostics_utf16(vec![diag.clone()], &self.entry.cells);
        let diagnostic = if let Some(first) = mapped.pop() {
            first
        } else {
            let sources = StitchedProgram::cell_source_map(&self.entry.cells);
            CellDiagnostic::from_diagnostic(&diag, &sources)
        };
        self.broadcast_failure(diagnostic);
    }

    fn emit_io_failure(&self, err: &io::Error) {
        let diag = Diagnostic::error(DS4002, format!("export failed while writing rows: {err}"))
            .in_file(StitchedProgram::cell_file_id(self.entry.cell_index));
        let sources = StitchedProgram::cell_source_map(&self.entry.cells);
        let cell_diag = CellDiagnostic::from_diagnostic(&diag, &sources);
        self.broadcast_failure(cell_diag);
    }

    fn broadcast_failure(&self, diagnostic: CellDiagnostic) {
        let _ = self.export_events.send(RoutedExportFailed {
            session_id: self.entry.session_id.clone(),
            event: ExportFailedEvent {
                export_id: self.entry.export_id.clone(),
                path: self.entry.path.clone(),
                cell_index: self.entry.cell_index,
                statement_index: self.entry.statement_index,
                format: self.entry.format.as_str().to_owned(),
                diagnostic,
            },
        });
    }
}

fn verify_sec_fetch_site(headers: &HeaderMap) -> bool {
    let mut iter = headers.get_all("sec-fetch-site").iter();
    let Some(first) = iter.next() else {
        return true;
    };
    if iter.next().is_some() {
        return false;
    }
    first
        .to_str()
        .is_ok_and(|value| value.trim().eq_ignore_ascii_case("same-origin"))
}

fn diagnostics_error_response(raw: &[Diagnostic], diagnostics: Vec<CellDiagnostic>) -> Response {
    let status = if raw.iter().any(|d| d.code == DS3007) {
        StatusCode::FORBIDDEN
    } else if raw
        .iter()
        .any(|d| matches!(d.code, DS3001 | DS3004 | DS1002))
    {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::UNPROCESSABLE_ENTITY
    };
    (
        status,
        Json(ExportDiagnosticsResponse {
            version: JSON_VERSION,
            diagnostics,
        }),
    )
        .into_response()
}

/// Derives a safe ASCII attachment filename for `Content-Disposition` from the notebook/script
/// path, 0-based `statement_index`, and export format.
fn build_export_filename(
    path: Option<&str>,
    statement_index: usize,
    format: ExportFormat,
) -> String {
    let raw_stem = path
        .and_then(|p| p.rsplit('/').next())
        .and_then(|name| {
            name.strip_suffix(".dsnb")
                .or_else(|| name.strip_suffix(".ds"))
                .or_else(|| name.rsplit_once('.').map(|(stem, _)| stem))
                .or(Some(name))
        })
        .unwrap_or("result");

    let mut clean = String::with_capacity(raw_stem.len());
    let mut last_underscore = false;
    for ch in raw_stem.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' {
            clean.push(ch);
            last_underscore = false;
        } else if !last_underscore && !clean.is_empty() {
            clean.push('_');
            last_underscore = true;
        }
    }
    let stem = clean.trim_matches(['_', '-']);
    // `stem` is strictly ASCII, so byte indexing at `MAX_FILENAME_STEM_LEN` is always valid.
    let stem = if stem.len() > MAX_FILENAME_STEM_LEN {
        stem[..MAX_FILENAME_STEM_LEN].trim_end_matches(['_', '-'])
    } else {
        stem
    };
    let stem = if stem.is_empty() { "result" } else { stem };

    if statement_index == 0 {
        format!("{stem}.{}", format.extension())
    } else {
        format!("{stem}-{}.{}", statement_index + 1, format.extension())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_export_filename_sanitizes_and_numbers_statements() {
        assert_eq!(
            build_export_filename(Some("notebooks/sales.dsnb"), 0, ExportFormat::Csv),
            "sales.csv"
        );
        assert_eq!(
            build_export_filename(Some("notebooks/sales.dsnb"), 2, ExportFormat::Ndjson),
            "sales-3.ndjson"
        );
        assert_eq!(
            build_export_filename(None, 0, ExportFormat::Csv),
            "result.csv"
        );
        assert_eq!(
            build_export_filename(Some("Q1 \"rev\" / odd.ds"), 0, ExportFormat::Csv),
            "odd.csv"
        );
        assert_eq!(
            build_export_filename(Some("dir/my report (final).dsnb"), 1, ExportFormat::Ndjson),
            "my_report_final-2.ndjson"
        );
        assert_eq!(
            build_export_filename(Some("..."), 0, ExportFormat::Csv),
            "result.csv"
        );
        let long_name = format!("{}.dsnb", "a".repeat(200));
        assert_eq!(
            build_export_filename(Some(&long_name), 0, ExportFormat::Csv),
            format!("{}.csv", "a".repeat(MAX_FILENAME_STEM_LEN))
        );
    }

    #[test]
    fn verify_sec_fetch_site_allows_absent_and_same_origin_only() {
        let empty = HeaderMap::new();
        assert!(verify_sec_fetch_site(&empty));

        let mut same = HeaderMap::new();
        same.insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
        assert!(verify_sec_fetch_site(&same));

        let mut same_caps = HeaderMap::new();
        same_caps.insert("sec-fetch-site", HeaderValue::from_static("Same-Origin"));
        assert!(verify_sec_fetch_site(&same_caps));

        let mut cross = HeaderMap::new();
        cross.insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
        assert!(!verify_sec_fetch_site(&cross));

        let mut dup = HeaderMap::new();
        dup.append("sec-fetch-site", HeaderValue::from_static("same-origin"));
        dup.append("sec-fetch-site", HeaderValue::from_static("same-origin"));
        assert!(!verify_sec_fetch_site(&dup));
    }
}

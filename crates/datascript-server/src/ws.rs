//! Multiplexed WebSocket endpoint (`WS /api/ws`) for streaming query execution, immediate
//! cancellation, and live workspace file-change notifications (WEB_UI.md §3, §6; M4-10).
//!
//! Wire contract is documented in `docs/WEB_UI_WIRE.md`.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use arrow_array::RecordBatch;
use arrow_ipc::writer::StreamWriter;
use arrow_schema::SchemaRef;
use axum::Json;
use axum::extract::rejection::QueryRejection;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use datascript_compiler::ir::RenderSpec;
use datascript_compiler::{Cell, CellDiagnostic, CellMode, CellRunPlan, StitchedProgram};
use datascript_diagnostics::Severity;
use datascript_diagnostics::codes::DS0004;
use datascript_diagnostics::json::JSON_VERSION;
use datascript_syntax::ast::Stmt;
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;

use crate::AppState;
use crate::api::{ApiError, SchemaColumn};
use crate::auth::constant_time_eq;
use crate::export::ExportFailedEvent;
use crate::path_guard::{PathError, resolve_notebook_base_dir};
use crate::watcher::{WorkspaceChangedEvent, normalize_client_id};

/// Capacity of the per-connection outbound WebSocket message channel. Bounds memory under slow
/// consumers while still allowing `cancel` messages to abort active query tasks immediately.
const OUTBOUND_CHANNEL_CAPACITY: usize = 64;

/// Maximum concurrent active runs allowed on one WebSocket connection.
pub const MAX_CONCURRENT_RUNS: usize = 8;

/// Which part of the target cell a `run` request executes (WEB_UI.md §3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunMode {
    /// Run every statement in the target cell (`let`-only cells validate bindings with `DS0004`
    /// suppressed).
    Cell,
    /// Run only the single query statement at `statementIndex` (0-based among the target cell's
    /// own query statements), omitting other queries and trailing `let`s in the target cell
    /// (D-067).
    Statement,
    /// Validate only the target cell's `let` bindings (`DS0004` suppressed; queries ignored).
    Bindings,
}

/// Payload for a client `run` request over `WS /api/ws`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsRunRequest {
    /// Client-chosen identifier correlating all events and `cancel` requests for this run.
    pub run_id: String,
    /// Optional workspace-relative POSIX path of the notebook/script. Relative source paths
    /// resolve against its parent directory, or the workspace root when omitted (Scratchpad).
    #[serde(default)]
    pub path: Option<String>,
    /// Notebook cells in document order (Markdown cells included).
    pub cells: Vec<Cell>,
    /// 0-based index of the target DataScript cell in `cells` (Markdown cells included).
    pub target_cell_index: usize,
    /// Execution mode (`"cell"`, `"statement"`, or `"bindings"`).
    pub mode: RunMode,
    /// Required when `mode` is `"statement"`: 0-based index among the target cell's own query
    /// statements (ignoring `let` statements).
    #[serde(default)]
    pub statement_index: Option<usize>,
    /// Optional shared `now()` clock in microseconds since Unix epoch UTC (D-015, for Run all).
    #[serde(default)]
    pub now_micros: Option<i64>,
    /// Optional per-run row cap override (must be at least 1; defaults to workspace `rowLimit`,
    /// D-066).
    #[serde(default)]
    pub row_limit: Option<usize>,
}

/// Client-to-server text JSON message over `WS /api/ws`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WsClientMessage {
    /// Start executing a cell, single statement, or bindings validation.
    Run(WsRunRequest),
    /// Cancel an active run immediately (drops its `RunStream`, D-055).
    #[serde(rename_all = "camelCase")]
    Cancel {
        /// Identifier of the run to cancel.
        run_id: String,
    },
}

/// Server-to-client text JSON message over `WS /api/ws`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WsServerMessage {
    /// Emitted once a valid `run` begins, reporting the effective clock and row limit.
    #[serde(rename_all = "camelCase")]
    Started {
        run_id: String,
        /// Effective `now()` clock for this run in microseconds since Unix epoch UTC (D-015).
        now_micros: i64,
        /// Effective row limit enforced on every result of this run (D-066).
        row_limit: usize,
    },
    /// Emitted when one query statement begins streaming results.
    #[serde(rename_all = "camelCase")]
    ResultStarted {
        run_id: String,
        /// 0-based index of this query among the target cell's own query statements.
        statement_index: usize,
        /// Number of distinct `SourceRef`s scanned by this query's logical plan (WEB_UI.md §3).
        source_count: usize,
        /// Output columns in schema order (present even for 0-row results).
        columns: Vec<SchemaColumn>,
        /// Resolved `RenderSpec`, present when the query ends with `| render`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        render: Option<RenderSpec>,
    },
    /// Emitted when one query statement finishes streaming batches.
    #[serde(rename_all = "camelCase")]
    ResultDone {
        run_id: String,
        /// 0-based index of this query among the target cell's own query statements.
        statement_index: usize,
        /// Total rows streamed for this result (at most `rowLimit`).
        rows: usize,
        /// Whether more rows were available past `rowLimit` (D-066).
        truncated: bool,
        /// Wall-clock execution duration for this statement in milliseconds.
        duration_ms: u64,
        /// Per-result diagnostics (`DS4060` when truncated, or a mid-stream runtime error).
        diagnostics: Vec<CellDiagnostic>,
    },
    /// Emitted once at the end of every non-cancelled run.
    #[serde(rename_all = "camelCase")]
    Done {
        run_id: String,
        /// `true` when checking and execution completed without error-severity diagnostics.
        ok: bool,
        /// Total wall-clock run duration in milliseconds.
        duration_ms: u64,
        /// Number of query results emitted (`0` for `bindings` / `let`-only / failed-check runs).
        result_count: usize,
        /// Number of `let` statements parsed in the target cell.
        bindings_count: usize,
        /// Diagnostics JSON schema version (`JSON_VERSION`, D-025).
        version: u32,
        /// Check-phase diagnostics (compile errors, `DS1085`, warnings, infos; `DS0004`
        /// suppressed for `bindings` and `let`-only cells) plus any query-start runtime error.
        diagnostics: Vec<CellDiagnostic>,
    },
    /// Emitted after `cancel` aborts an active run and drops its `RunStream`.
    #[serde(rename_all = "camelCase")]
    Cancelled { run_id: String },
    /// Broadcast when workspace files change externally or via another window's server mutation
    /// (suppressed for the originating client when `?clientId=` matches `X-DataScript-Client-Id`).
    WorkspaceChanged(WorkspaceChangedEvent),
    /// Broadcast when a `GET /api/export/<ticket>` download fails mid-stream after `200` headers
    /// were already sent (WEB_UI.md §6, M4-14).
    ExportFailed(ExportFailedEvent),
    /// Protocol-level or request-validation error (malformed JSON, out-of-bounds cell/statement,
    /// invalid `rowLimit`, sandbox-violating notebook `path`).
    #[serde(rename_all = "camelCase")]
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        error: String,
    },
}

/// JSON metadata header prefixed to every binary Arrow IPC `batch` WebSocket frame.
///
/// Binary frame layout:
/// `[header_len: u32 big-endian][header: UTF-8 JSON (header_len bytes)][Arrow IPC Stream bytes]`
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsBatchHeader {
    /// Always `"batch"`.
    #[serde(rename = "type")]
    pub msg_type: String,
    /// Run identifier correlating this batch to its `started` / `resultStarted` events.
    pub run_id: String,
    /// 0-based index of this query among the target cell's own query statements.
    pub statement_index: usize,
    /// 0-based batch sequence index within this result.
    pub batch_index: usize,
    /// Number of rows in this batch (always > 0).
    pub rows: usize,
}

/// Encodes one Arrow `RecordBatch` into a self-contained multiplexed WebSocket binary frame:
/// `[4-byte BE header_len][UTF-8 JSON WsBatchHeader][Arrow IPC Stream bytes]`.
pub fn encode_batch_frame(
    header: &WsBatchHeader,
    schema: &SchemaRef,
    batch: &RecordBatch,
) -> Result<Vec<u8>, arrow_schema::ArrowError> {
    let header_json = serde_json::to_vec(header)
        .map_err(|e| arrow_schema::ArrowError::ExternalError(Box::new(e)))?;
    let header_len = u32::try_from(header_json.len()).map_err(|_| {
        arrow_schema::ArrowError::InvalidArgumentError("batch header too large".into())
    })?;

    let mut frame = Vec::with_capacity(4 + header_json.len() + 256);
    frame.extend_from_slice(&header_len.to_be_bytes());
    frame.extend_from_slice(&header_json);

    let mut writer = StreamWriter::try_new(&mut frame, schema)?;
    writer.write(batch)?;
    writer.finish()?;
    Ok(frame)
}

/// Decodes a binary WebSocket `batch` frame produced by `encode_batch_frame` into its
/// [`WsBatchHeader`] and raw Arrow IPC Stream payload slice.
pub fn decode_batch_frame(frame: &[u8]) -> Result<(WsBatchHeader, &[u8]), String> {
    if frame.len() < 4 {
        return Err("binary batch frame shorter than 4-byte header length".into());
    }
    let header_len = u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
    let header_end = 4usize
        .checked_add(header_len)
        .ok_or_else(|| "binary batch header length overflow".to_string())?;
    if frame.len() < header_end {
        return Err(format!(
            "binary batch frame truncated: expected at least {header_end} bytes, got {}",
            frame.len()
        ));
    }
    let header: WsBatchHeader = serde_json::from_slice(&frame[4..header_end])
        .map_err(|e| format!("invalid batch header JSON: {e}"))?;
    Ok((header, &frame[header_end..]))
}

/// Tracks an in-flight run task and guarantees strictly one terminal frame (`Done`, `Error`, or
/// `Cancelled`) is ever emitted per `runId`.
struct ActiveRun {
    handle: JoinHandle<()>,
    terminal_sent: Arc<AtomicBool>,
}

/// Optional query parameters on `GET /api/ws`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WsConnectQuery {
    /// Per-window client identifier matched against `X-DataScript-Client-Id` on mutating HTTP
    /// requests so this socket does not echo its own mutations while other windows receive them.
    #[serde(default)]
    client_id: Option<String>,
}

/// `GET /api/ws` — upgrades an authenticated, same-origin request to a multiplexed WebSocket.
pub(crate) async fn ws_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Result<Query<WsConnectQuery>, QueryRejection>,
    ws: WebSocketUpgrade,
) -> Response {
    // Defense in depth: `require_api_auth` already checks cookie + Origin on `/ws`; re-verify
    // Origin here so `/api/ws` can never upgrade without a matching Origin.
    if !state.auth.verify_origin(&headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(ApiError::new("invalid or missing Origin header")),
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
    let client_id = query
        .ok()
        .and_then(|Query(q)| q.client_id)
        .and_then(|raw| normalize_client_id(&raw));
    ws.on_upgrade(move |socket| handle_socket(socket, state, session_id, client_id))
}

async fn handle_socket(
    socket: WebSocket,
    state: Arc<AppState>,
    session_id: String,
    client_id: Option<String>,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(OUTBOUND_CHANNEL_CAPACITY);

    // Forward workspace change and mid-stream export failure broadcasts directly inside
    // `writer_task` so full outbound backpressure from a fast query can never stall the inbound
    // `ws_rx` / `cancel` loop.
    let mut workspace_rx = state.workspace_events.subscribe();
    let mut export_rx = state.export_events.subscribe();
    let writer_task = tokio::spawn(async move {
        let mut workspace_open = true;
        let mut export_open = true;
        loop {
            tokio::select! {
                out = out_rx.recv() => {
                    let Some(msg) = out else {
                        break;
                    };
                    if ws_tx.send(msg).await.is_err() {
                        break;
                    }
                }
                watch_ev = workspace_rx.recv(), if workspace_open => {
                    let event = match watch_ev {
                        Ok(broadcast_ev) => match broadcast_ev.for_client(client_id.as_deref()) {
                            Some(event) => event,
                            None => continue,
                        },
                        Err(broadcast::error::RecvError::Lagged(_)) => WorkspaceChangedEvent {
                            changes: Vec::new(),
                            rescan: true,
                        },
                        Err(broadcast::error::RecvError::Closed) => {
                            workspace_open = false;
                            continue;
                        }
                    };
                    let text = serde_json::to_string(&WsServerMessage::WorkspaceChanged(event))
                        .expect("WorkspaceChanged serializes to JSON");
                    if ws_tx.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                export_ev = export_rx.recv(), if export_open => {
                    let routed = match export_ev {
                        Ok(routed) => routed,
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => {
                            export_open = false;
                            continue;
                        }
                    };
                    if !constant_time_eq(routed.session_id.as_bytes(), session_id.as_bytes()) {
                        continue;
                    }
                    let text = serde_json::to_string(&WsServerMessage::ExportFailed(routed.event))
                        .expect("ExportFailed serializes to JSON");
                    if ws_tx.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    let mut active_runs: HashMap<String, ActiveRun> = HashMap::new();

    while let Some(inbound) = ws_rx.next().await {
        match inbound {
            Ok(Message::Text(text)) => {
                handle_client_text(&text, &state, &out_tx, &mut active_runs).await;
            }
            Ok(Message::Close(_)) | Err(_) => break,
            // Tungstenite queues Pong replies automatically on Ping; nothing extra to send.
            Ok(Message::Ping(_) | Message::Pong(_)) => {}
            Ok(Message::Binary(_)) => {
                let _ = send_json(
                    &out_tx,
                    &WsServerMessage::Error {
                        run_id: None,
                        error: "unexpected binary message from client; send JSON text frames"
                            .into(),
                    },
                )
                .await;
            }
        }
    }

    // Client disconnected: abort every in-flight run so all `RunStream`s drop immediately (D-055).
    for (_, active) in active_runs.drain() {
        active.handle.abort();
    }
    drop(out_tx);
    let _ = writer_task.await;
}

async fn handle_client_text(
    text: &str,
    state: &Arc<AppState>,
    out_tx: &mpsc::Sender<Message>,
    active_runs: &mut HashMap<String, ActiveRun>,
) {
    // Prune completed run handles before checking for duplicate `runId`s.
    active_runs.retain(|_, active| !active.handle.is_finished());

    let msg: WsClientMessage = match serde_json::from_str(text) {
        Ok(msg) => msg,
        Err(err) => {
            let _ = send_json(
                out_tx,
                &WsServerMessage::Error {
                    run_id: None,
                    error: format!("invalid WebSocket message: {err}"),
                },
            )
            .await;
            return;
        }
    };

    match msg {
        WsClientMessage::Run(req) => {
            if req.run_id.trim().is_empty() {
                let _ = send_json(
                    out_tx,
                    &WsServerMessage::Error {
                        run_id: None,
                        error: "`runId` must not be empty".into(),
                    },
                )
                .await;
                return;
            }
            if active_runs.contains_key(&req.run_id) {
                let _ = send_json(
                    out_tx,
                    &WsServerMessage::Error {
                        run_id: None,
                        error: format!("a run with `runId` `{}` is already active", req.run_id),
                    },
                )
                .await;
                return;
            }
            if active_runs.len() >= MAX_CONCURRENT_RUNS {
                let _ = send_json(
                    out_tx,
                    &WsServerMessage::Error {
                        run_id: Some(req.run_id),
                        error: format!(
                            "too many concurrent runs on this connection (limit is {MAX_CONCURRENT_RUNS}); wait for a run to finish or cancel one"
                        ),
                    },
                )
                .await;
                return;
            }
            let run_id = req.run_id.clone();
            let state_clone = Arc::clone(state);
            let tx_clone = out_tx.clone();
            let terminal_sent = Arc::new(AtomicBool::new(false));
            let terminal_for_task = Arc::clone(&terminal_sent);
            let handle = tokio::spawn(async move {
                execute_run(state_clone, req, tx_clone, terminal_for_task).await;
            });
            active_runs.insert(
                run_id,
                ActiveRun {
                    handle,
                    terminal_sent,
                },
            );
        }
        WsClientMessage::Cancel { run_id } => {
            if let Some(active) = active_runs.remove(&run_id) {
                active.handle.abort();
                // Wait for the aborted task to unwind and drop its `RunStream` before acknowledging
                // cancellation, so no further frames for `run_id` can trail `cancelled`.
                let _ = active.handle.await;
                // Only emit `cancelled` if the task did not already emit a terminal `done`/`error`.
                send_terminal(
                    out_tx,
                    &active.terminal_sent,
                    &WsServerMessage::Cancelled { run_id },
                )
                .await;
            }
        }
    }
}

async fn execute_run(
    state: Arc<AppState>,
    req: WsRunRequest,
    out_tx: mpsc::Sender<Message>,
    terminal_sent: Arc<AtomicBool>,
) {
    let run_id = req.run_id.clone();

    // 1. Validate request parameters before starting.
    if let Some(0) = req.row_limit {
        send_terminal(
            &out_tx,
            &terminal_sent,
            &WsServerMessage::Error {
                run_id: Some(run_id),
                error: "`rowLimit` must be at least 1".into(),
            },
        )
        .await;
        return;
    }

    let cell_mode = match (req.mode, req.statement_index) {
        (RunMode::Cell, None) => CellMode::Cell,
        (RunMode::Statement, Some(statement_index)) => CellMode::Statement { statement_index },
        (RunMode::Bindings, None) => CellMode::Bindings,
        (RunMode::Statement, None) => {
            send_terminal(
                &out_tx,
                &terminal_sent,
                &WsServerMessage::Error {
                    run_id: Some(run_id),
                    error: "`statementIndex` is required when `mode` is `\"statement\"`".into(),
                },
            )
            .await;
            return;
        }
        (RunMode::Cell | RunMode::Bindings, Some(_)) => {
            send_terminal(
                &out_tx,
                &terminal_sent,
                &WsServerMessage::Error {
                    run_id: Some(run_id),
                    error: "`statementIndex` is only valid when `mode` is `\"statement\"`".into(),
                },
            )
            .await;
            return;
        }
    };

    let state_for_blocking = Arc::clone(&state);
    let path_for_check = req.path.clone();
    let explicit_row_limit = req.row_limit;
    let (base_dir, row_limit) = match tokio::task::spawn_blocking(move || {
        let base_dir =
            resolve_notebook_base_dir(&state_for_blocking.root, path_for_check.as_deref())?;
        let row_limit =
            explicit_row_limit.unwrap_or_else(|| state_for_blocking.prefs.load().row_limit);
        Ok::<_, PathError>((base_dir, row_limit))
    })
    .await
    {
        Ok(Ok(resolved)) => resolved,
        Ok(Err(path_err)) => {
            send_terminal(
                &out_tx,
                &terminal_sent,
                &WsServerMessage::Error {
                    run_id: Some(run_id),
                    error: path_error_message(path_err),
                },
            )
            .await;
            return;
        }
        Err(join_err) => {
            send_terminal(
                &out_tx,
                &terminal_sent,
                &WsServerMessage::Error {
                    run_id: Some(run_id),
                    error: format!("internal path check failed: {join_err}"),
                },
            )
            .await;
            return;
        }
    };

    let stitched = match StitchedProgram::for_cell(&req.cells, req.target_cell_index, cell_mode) {
        Ok(stitched) => stitched,
        Err(err) => {
            send_terminal(
                &out_tx,
                &terminal_sent,
                &WsServerMessage::Error {
                    run_id: Some(run_id),
                    error: err.to_string(),
                },
            )
            .await;
            return;
        }
    };

    // Count target-cell `let` statements and query statements for `bindingsCount` and `DS0004`
    // suppression on `let`-only cells (WEB_UI.md §3, D-065).
    let target_cell = &req.cells[req.target_cell_index];
    let (bindings_count, target_query_count) = count_cell_statements(&target_cell.text);
    let suppress_ds0004 = req.mode == RunMode::Bindings
        || (req.mode == RunMode::Cell && bindings_count > 0 && target_query_count == 0);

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
    ctx.row_limit = Some(row_limit);
    let now_micros = ctx.now_micros;

    let run_start = Instant::now();
    if send_json(
        &out_tx,
        &WsServerMessage::Started {
            run_id: run_id.clone(),
            now_micros,
            row_limit,
        },
    )
    .await
    .is_err()
    {
        return;
    }

    // 2. Branch on `CellRunPlan` (D-067, M4-08, M4-11): never execute `CheckOnly`.
    match stitched.into_run_plan() {
        CellRunPlan::CheckOnly(stitched) => {
            let src = stitched.source(display_name);
            let analysis = state
                .session
                .check(&src, StitchedProgram::FILE_ID, &ctx)
                .await;
            let mut diags = stitched.map_cell_diagnostics(&analysis);
            if suppress_ds0004 {
                diags.retain(|d| d.code != DS0004);
            }
            let sources = StitchedProgram::cell_source_map(&req.cells);
            let diagnostics = diags
                .iter()
                .map(|d| CellDiagnostic::from_diagnostic(d, &sources))
                .collect();
            send_terminal(
                &out_tx,
                &terminal_sent,
                &WsServerMessage::Done {
                    run_id,
                    ok: false,
                    duration_ms: run_start.elapsed().as_millis() as u64,
                    result_count: 0,
                    bindings_count,
                    version: JSON_VERSION,
                    diagnostics,
                },
            )
            .await;
        }
        CellRunPlan::Execute(stitched) => {
            let mut run_stream = state
                .session
                .start_cell(&stitched, display_name, &ctx)
                .await;
            let had_check_errors = run_stream.has_errors();
            let mut check_diags = std::mem::take(&mut run_stream.diagnostics);
            if suppress_ds0004 {
                check_diags.retain(|d| d.code != DS0004);
            }
            let sources = StitchedProgram::cell_source_map(&req.cells);
            let mut done_diags: Vec<CellDiagnostic> = check_diags
                .iter()
                .map(|d| CellDiagnostic::from_diagnostic(d, &sources))
                .collect();
            if had_check_errors || done_diags.iter().any(|d| d.severity == Severity::Error) {
                send_terminal(
                    &out_tx,
                    &terminal_sent,
                    &WsServerMessage::Done {
                        run_id,
                        ok: false,
                        duration_ms: run_start.elapsed().as_millis() as u64,
                        result_count: 0,
                        bindings_count,
                        version: JSON_VERSION,
                        diagnostics: done_diags,
                    },
                )
                .await;
                return;
            }

            let mut result_count = 0usize;
            let mut query_ordinal = 0usize;
            let mut ok = true;

            while let Some(next_query) = run_stream.next_query().await {
                let stmt_index = match req.mode {
                    RunMode::Statement => req.statement_index.expect("validated above"),
                    RunMode::Cell | RunMode::Bindings => query_ordinal,
                };
                query_ordinal += 1;

                let query_stream = match next_query {
                    Ok(stream) => stream,
                    Err(diag) => {
                        // Use `map_diagnostics_utf16` (not `map_cell_diagnostics_utf16`) so
                        // runtime errors whose span points into an inlined upstream `let` keep
                        // their real diagnostic code/message instead of becoming `DS1085`.
                        done_diags.extend(stitched.map_diagnostics_utf16(vec![diag], &req.cells));
                        ok = false;
                        break;
                    }
                };

                let stmt_start = Instant::now();
                let mut limited = query_stream.limit(Some(row_limit));
                let columns = columns_from_arrow_schema(&limited.schema);
                if send_json(
                    &out_tx,
                    &WsServerMessage::ResultStarted {
                        run_id: run_id.clone(),
                        statement_index: stmt_index,
                        source_count: limited.source_count,
                        columns,
                        render: limited.render.clone(),
                    },
                )
                .await
                .is_err()
                {
                    return;
                }

                let mut batch_index = 0usize;
                let mut stmt_diags = Vec::new();
                let mut stmt_failed = false;

                while let Some(batch_res) = limited.next_batch().await {
                    match batch_res {
                        Ok(batch) => {
                            if batch.num_rows() == 0 {
                                continue;
                            }
                            let header = WsBatchHeader {
                                msg_type: "batch".to_owned(),
                                run_id: run_id.clone(),
                                statement_index: stmt_index,
                                batch_index,
                                rows: batch.num_rows(),
                            };
                            let frame = match encode_batch_frame(&header, &limited.schema, &batch) {
                                Ok(frame) => frame,
                                Err(err) => {
                                    send_terminal(
                                        &out_tx,
                                        &terminal_sent,
                                        &WsServerMessage::Error {
                                            run_id: Some(run_id.clone()),
                                            error: format!(
                                                "failed to encode Arrow IPC batch: {err}"
                                            ),
                                        },
                                    )
                                    .await;
                                    return;
                                }
                            };
                            if out_tx.send(Message::Binary(frame.into())).await.is_err() {
                                return;
                            }
                            batch_index += 1;
                        }
                        Err(diag) => {
                            // Preserve real runtime diagnostics (`DS4003`, `DS3008`, `DS4002`, ...)
                            // even when their span points into an inlined upstream `let`.
                            stmt_diags
                                .extend(stitched.map_diagnostics_utf16(vec![diag], &req.cells));
                            stmt_failed = true;
                            ok = false;
                            break;
                        }
                    }
                }

                if !stmt_failed && let Some(trunc_diag) = limited.truncation_diagnostic() {
                    stmt_diags.extend(stitched.map_diagnostics_utf16(vec![trunc_diag], &req.cells));
                }

                if send_json(
                    &out_tx,
                    &WsServerMessage::ResultDone {
                        run_id: run_id.clone(),
                        statement_index: stmt_index,
                        rows: limited.rows(),
                        truncated: limited.is_truncated(),
                        duration_ms: stmt_start.elapsed().as_millis() as u64,
                        diagnostics: stmt_diags,
                    },
                )
                .await
                .is_err()
                {
                    return;
                }

                result_count += 1;
                if stmt_failed {
                    break;
                }
            }

            send_terminal(
                &out_tx,
                &terminal_sent,
                &WsServerMessage::Done {
                    run_id,
                    ok,
                    duration_ms: run_start.elapsed().as_millis() as u64,
                    result_count,
                    bindings_count,
                    version: JSON_VERSION,
                    diagnostics: done_diags,
                },
            )
            .await;
        }
    }
}

fn count_cell_statements(text: &str) -> (usize, usize) {
    let parsed = datascript_syntax::parse(text, datascript_diagnostics::FileId(0));
    let mut lets = 0usize;
    let mut queries = 0usize;
    for stmt in parsed.program().statements() {
        match stmt {
            Stmt::Let(_) => lets += 1,
            Stmt::Query(_) => queries += 1,
        }
    }
    (lets, queries)
}

fn columns_from_arrow_schema(schema: &SchemaRef) -> Vec<SchemaColumn> {
    schema
        .fields()
        .iter()
        .map(
            |field| match datascript_compiler::arrow::from_arrow(field) {
                Ok(ty) => SchemaColumn {
                    name: field.name().clone(),
                    ty: ty.name().to_owned(),
                    arrow_type: None,
                },
                Err(_) => SchemaColumn {
                    name: field.name().clone(),
                    ty: field.data_type().to_string(),
                    arrow_type: Some(field.data_type().to_string()),
                },
            },
        )
        .collect()
}

fn path_error_message(err: PathError) -> String {
    match err {
        PathError::Invalid(msg)
        | PathError::Forbidden(msg)
        | PathError::NotFound(msg)
        | PathError::AlreadyExists(msg)
        | PathError::Unsupported(msg) => msg,
        PathError::Io(io_err) => format!("filesystem error: {io_err}"),
    }
}

async fn send_json(
    out_tx: &mpsc::Sender<Message>,
    msg: &WsServerMessage,
) -> Result<(), mpsc::error::SendError<Message>> {
    let text = serde_json::to_string(msg).expect("WsServerMessage serializes to JSON");
    out_tx.send(Message::Text(text.into())).await
}

/// Reserves channel capacity first, then atomically claims the one-shot `terminal_sent` slot and
/// enqueues `msg` synchronously without any intervening `.await`, guaranteeing `Done`/`Error` and
/// `Cancelled` are strictly mutually exclusive even under concurrent task aborts.
async fn send_terminal(
    out_tx: &mpsc::Sender<Message>,
    terminal_sent: &AtomicBool,
    msg: &WsServerMessage,
) {
    let text = serde_json::to_string(msg).expect("WsServerMessage serializes to JSON");
    if let Ok(permit) = out_tx.reserve().await
        && !terminal_sent.swap(true, Ordering::AcqRel)
    {
        permit.send(Message::Text(text.into()));
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::sync::Arc;

    use arrow_array::{Float64Array, StringArray};
    use arrow_ipc::reader::StreamReader;
    use arrow_schema::{DataType, Field, Schema};

    use super::*;
    use crate::watcher::{FileChangeKind, WorkspaceFileChange};

    #[test]
    fn batch_frame_round_trips_header_and_arrow_ipc_stream() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("customer_id", DataType::Utf8, true),
            Field::new("amount", DataType::Float64, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["c-1", "c-2"])),
                Arc::new(Float64Array::from(vec![10.5, 20.0])),
            ],
        )
        .unwrap();

        let header = WsBatchHeader {
            msg_type: "batch".into(),
            run_id: "r-42".into(),
            statement_index: 1,
            batch_index: 0,
            rows: 2,
        };
        let frame = encode_batch_frame(&header, &schema, &batch).unwrap();
        let (decoded_header, ipc_bytes) = decode_batch_frame(&frame).unwrap();
        assert_eq!(decoded_header, header);

        let reader = StreamReader::try_new(Cursor::new(ipc_bytes), None).unwrap();
        assert_eq!(reader.schema(), schema);
        let batches: Vec<RecordBatch> = reader.map(|r| r.unwrap()).collect();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0], batch);
    }

    #[test]
    fn decode_batch_frame_rejects_short_truncated_invalid_json_and_overflow() {
        // 1. Shorter than 4-byte header length prefix.
        for short in [&b""[..], &b"\x00"[..], &b"\x00\x00\x01"[..]] {
            let err = decode_batch_frame(short).unwrap_err();
            assert!(err.contains("shorter than 4-byte"), "{err}");
        }

        // 2. Declared header length exceeds available bytes (truncated header).
        let mut truncated = Vec::new();
        truncated.extend_from_slice(&50u32.to_be_bytes());
        truncated.extend_from_slice(b"{\"type\":\"batch\"");
        let err = decode_batch_frame(&truncated).unwrap_err();
        assert!(err.contains("truncated"), "{err}");

        // 3. Invalid JSON inside header slice.
        let bad_json = b"{not valid json";
        let mut invalid_json = Vec::new();
        invalid_json.extend_from_slice(&(bad_json.len() as u32).to_be_bytes());
        invalid_json.extend_from_slice(bad_json);
        let err = decode_batch_frame(&invalid_json).unwrap_err();
        assert!(err.contains("invalid batch header JSON"), "{err}");

        // 4. Length overflow / `u32::MAX` header length.
        let mut overflow = Vec::new();
        overflow.extend_from_slice(&u32::MAX.to_be_bytes());
        overflow.extend_from_slice(b"{}");
        let err = decode_batch_frame(&overflow).unwrap_err();
        assert!(
            err.contains("overflow") || err.contains("truncated"),
            "{err}"
        );
    }

    #[test]
    fn workspace_changed_message_serializes_as_tagged_camel_case_json() {
        let msg = WsServerMessage::WorkspaceChanged(WorkspaceChangedEvent {
            changes: vec![
                WorkspaceFileChange {
                    path: "notebooks/revenue.dsnb".into(),
                    kind: FileChangeKind::Created,
                    version: Some("v1:1.0:def".into()),
                    renamed_from: Some("notebooks/draft.dsnb".into()),
                },
                WorkspaceFileChange {
                    path: "notebooks/sales.dsnb".into(),
                    kind: FileChangeKind::Modified,
                    version: Some("v1:1.0:abc".into()),
                    renamed_from: None,
                },
            ],
            rescan: false,
        });
        let value = serde_json::to_value(&msg).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "type": "workspaceChanged",
                "changes": [
                    {
                        "path": "notebooks/revenue.dsnb",
                        "kind": "created",
                        "version": "v1:1.0:def",
                        "renamedFrom": "notebooks/draft.dsnb"
                    },
                    {
                        "path": "notebooks/sales.dsnb",
                        "kind": "modified",
                        "version": "v1:1.0:abc"
                    }
                ]
            })
        );
        let round_tripped: WsServerMessage = serde_json::from_value(value).unwrap();
        assert_eq!(round_tripped, msg);
    }
}

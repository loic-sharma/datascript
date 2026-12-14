//! Integration tests for `WS /api/ws` streaming execution and workspace file watching
//! (M4-10 acceptance criteria).

use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use arrow_array::{Float64Array, Int64Array, RecordBatch, StringArray};
use arrow_ipc::reader::StreamReader;
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use datascript_compiler::ir::{ChartKind, QueryPlan};
use datascript_compiler::{Capabilities, Cell, SourceError, SourceRef};
use datascript_datafusion::DataFusionEngine;
use datascript_diagnostics::{Diagnostic, Severity};
use datascript_engine::{Engine, ExecContext, ResultStream, Session, SystemClock};
use datascript_server::{
    BoundServer, CLIENT_ID_HEADER, DEFAULT_ROW_LIMIT, FileChangeKind, FileDocument,
    MAX_CONCURRENT_RUNS, RunMode, ServerConfig, WorkspaceChangedEvent, WriteResult, WsBatchHeader,
    WsClientMessage, WsRunRequest, WsServerMessage, decode_batch_frame,
};
use futures::{SinkExt, StreamExt};
use reqwest::header::{COOKIE, ORIGIN, SET_COOKIE};
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use serde_json::json;
use tokio::net::TcpStream;
use tokio::sync::{Notify, oneshot};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message as WsMsg};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

type WsConn = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct TestServer {
    port: u16,
    launch_token: String,
    launch_url: String,
    cookie_name: String,
    shutdown: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<std::io::Result<()>>>,
}

impl TestServer {
    async fn start_with_engine(engine: Arc<dyn Engine>, config: ServerConfig) -> Self {
        let session = Arc::new(Session::new(engine, Arc::new(SystemClock)));
        let bound = BoundServer::bind(session, config)
            .await
            .expect("bind test server");
        let port = bound.port();
        let launch_token = bound.launch_token().to_string();
        let launch_url = bound.launch_url();
        let cookie_name = bound.cookie_name().to_string();
        let (tx, rx) = oneshot::channel();
        let task = tokio::spawn(async move {
            bound
                .serve_with_shutdown(async move {
                    let _ = rx.await;
                })
                .await
        });
        TestServer {
            port,
            launch_token,
            launch_url,
            cookie_name,
            shutdown: Some(tx),
            task: Some(task),
        }
    }

    async fn start(root: &PathBuf, config_dir: PathBuf) -> Self {
        let mut cfg = ServerConfig::new(root);
        cfg.config_dir = Some(config_dir);
        Self::start_with_engine(Arc::new(DataFusionEngine::default()), cfg).await
    }

    fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    fn ws_url(&self) -> String {
        format!("ws://127.0.0.1:{}/api/ws", self.port)
    }

    /// Signs in via `GET /?token=...` and returns `(cookie_header, cookie_jar_client)`.
    async fn sign_in(&self) -> (String, Client) {
        let no_redir = Client::builder().redirect(Policy::none()).build().unwrap();
        let resp = no_redir.get(&self.launch_url).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::FOUND);
        let raw = resp
            .headers()
            .get(SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let cookie_pair = raw.split(';').next().unwrap().to_string();

        let jar_client = Client::builder().cookie_store(true).build().unwrap();
        let ok = jar_client.get(&self.launch_url).send().await.unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        (cookie_pair, jar_client)
    }

    async fn connect_ws(
        &self,
        cookie: Option<&str>,
        origin: Option<&str>,
    ) -> Result<WsConn, WsError> {
        self.connect_ws_with_client_id(cookie, origin, None).await
    }

    async fn connect_ws_with_client_id(
        &self,
        cookie: Option<&str>,
        origin: Option<&str>,
        client_id: Option<&str>,
    ) -> Result<WsConn, WsError> {
        let url = match client_id {
            Some(id) => format!("{}?clientId={id}", self.ws_url()),
            None => self.ws_url(),
        };
        let mut req = url.into_client_request().unwrap();
        if let Some(c) = cookie {
            req.headers_mut()
                .insert("cookie", HeaderValue::from_str(c).unwrap());
        }
        if let Some(o) = origin {
            req.headers_mut()
                .insert("origin", HeaderValue::from_str(o).unwrap());
        }
        let (ws, _) = connect_async(req).await?;
        Ok(ws)
    }

    async fn stop(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

fn setup_workspace() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    std::fs::create_dir_all(root.join("data")).unwrap();
    std::fs::create_dir_all(root.join("notebooks")).unwrap();
    std::fs::write(
        root.join("data/orders.csv"),
        "order_id,customer_id,amount\n\
         o-1,c-1,120.5\n\
         o-2,c-2,45.0\n\
         o-3,c-1,80.0\n\
         o-4,c-3,15.0\n\
         o-5,c-2,200.0\n\
         o-6,c-1,10.0\n",
    )
    .unwrap();
    std::fs::write(
        root.join("data/customers.csv"),
        "customer_id,name\nc-1,Ada\nc-2,Grace\nc-3,Linus\n",
    )
    .unwrap();
    std::fs::write(dir.path().join("outside.csv"), "secret\n1\n").unwrap();
    (dir, root)
}

#[derive(Debug)]
enum Frame {
    Json(WsServerMessage),
    Batch {
        header: WsBatchHeader,
        batches: Vec<RecordBatch>,
    },
}

async fn send_client(ws: &mut WsConn, msg: &WsClientMessage) {
    let text = serde_json::to_string(msg).unwrap();
    ws.send(WsMsg::Text(text.into())).await.unwrap();
}

async fn recv_frame(ws: &mut WsConn, wait: Duration) -> Frame {
    let msg = tokio::time::timeout(wait, ws.next())
        .await
        .expect("timed out waiting for WS frame")
        .expect("WS closed unexpectedly")
        .expect("WS receive error");
    match msg {
        WsMsg::Text(text) => {
            let parsed: WsServerMessage = serde_json::from_str(&text)
                .unwrap_or_else(|e| panic!("invalid server JSON `{text}`: {e}"));
            Frame::Json(parsed)
        }
        WsMsg::Binary(bytes) => {
            let (header, ipc) = decode_batch_frame(&bytes).expect("valid binary batch frame");
            let reader = StreamReader::try_new(Cursor::new(ipc), None).expect("valid Arrow IPC");
            let batches: Vec<RecordBatch> = reader.map(|r| r.unwrap()).collect();
            Frame::Batch { header, batches }
        }
        other => panic!("unexpected WS frame: {other:?}"),
    }
}

/// Receives the next non-`WorkspaceChanged` frame within `wait`, skipping asynchronous OS watcher
/// notifications (e.g., macOS FSEvents replays of workspace setup files).
async fn recv_non_watcher_frame(ws: &mut WsConn, wait: Duration) -> Frame {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for non-watcher WS frame"
        );
        match recv_frame(ws, remaining).await {
            Frame::Json(WsServerMessage::WorkspaceChanged(_)) => continue,
            other => return other,
        }
    }
}

/// Synchronizes with the OS file watcher on startup by writing and removing a probe file in `root`,
/// waiting until every connected WebSocket observes both its creation and removal. Proves the
/// watcher is live and drains pre-watch setup events without arbitrary startup sleeps.
async fn wait_for_watcher_ready(root: &Path, sockets: &mut [&mut WsConn]) {
    const PROBE_NAME: &str = "_ds_watcher_ready_probe.txt";
    let probe = root.join(PROBE_NAME);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut attempt = 0u32;

    loop {
        attempt += 1;
        std::fs::write(&probe, format!("probe-{attempt}\n")).unwrap();
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for OS watcher readiness probe"
        );
        let step_deadline = tokio::time::Instant::now() + remaining.min(Duration::from_millis(250));
        let mut saw_probe = false;
        loop {
            let rem = step_deadline.saturating_duration_since(tokio::time::Instant::now());
            if rem.is_zero() {
                break;
            }
            match tokio::time::timeout(rem, sockets[0].next()).await {
                Ok(Some(Ok(WsMsg::Text(txt)))) => {
                    if let Ok(WsServerMessage::WorkspaceChanged(ev)) =
                        serde_json::from_str::<WsServerMessage>(&txt)
                        && ev.changes.iter().any(|c| c.path == PROBE_NAME)
                    {
                        saw_probe = true;
                        break;
                    }
                }
                Ok(Some(Ok(_))) => continue,
                Ok(other) => panic!("unexpected WS state during watcher probe: {other:?}"),
                Err(_) => break,
            }
        }
        if saw_probe {
            break;
        }
    }

    for ws in sockets.iter_mut().skip(1) {
        recv_workspace_change_matching(ws, Duration::from_secs(5), |ev| {
            ev.changes.iter().any(|c| c.path == PROBE_NAME)
        })
        .await;
    }

    std::fs::remove_file(&probe).unwrap();
    for ws in sockets.iter_mut() {
        recv_workspace_change_matching(ws, Duration::from_secs(5), |ev| {
            ev.changes
                .iter()
                .any(|c| c.path == PROBE_NAME && c.kind == FileChangeKind::Removed)
        })
        .await;
    }
}

/// Collects every frame for `run_id` until `Done`, `Cancelled`, or `Error`, ignoring unrelated
/// `WorkspaceChanged` frames.
async fn collect_run(ws: &mut WsConn, run_id: &str) -> Vec<Frame> {
    let mut frames = Vec::new();
    loop {
        let frame = recv_frame(ws, Duration::from_secs(10)).await;
        match &frame {
            Frame::Json(WsServerMessage::WorkspaceChanged(_)) => continue,
            Frame::Json(
                WsServerMessage::Done { run_id: id, .. }
                | WsServerMessage::Cancelled { run_id: id }
                | WsServerMessage::Error {
                    run_id: Some(id), ..
                },
            ) if id == run_id => {
                frames.push(frame);
                return frames;
            }
            Frame::Json(WsServerMessage::Error { run_id: None, .. }) => {
                frames.push(frame);
                return frames;
            }
            _ => frames.push(frame),
        }
    }
}

#[tokio::test]
async fn ws_requires_valid_session_cookie_and_matching_origin() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, _) = server.sign_in().await;

    // 1. No cookie -> 401 Unauthorized.
    let err = server
        .connect_ws(None, Some(&server.origin()))
        .await
        .unwrap_err();
    let WsError::Http(resp) = err else {
        panic!("expected HTTP rejection, got {err:?}");
    };
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

    // 2. Launch token presented as cookie -> 401 Unauthorized.
    let bad_cookie = format!("{}={}", server.cookie_name, server.launch_token);
    let err = server
        .connect_ws(Some(&bad_cookie), Some(&server.origin()))
        .await
        .unwrap_err();
    let WsError::Http(resp) = err else {
        panic!("expected HTTP rejection, got {err:?}");
    };
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

    // 3. Valid cookie, missing Origin -> 403 Forbidden.
    let err = server.connect_ws(Some(&cookie), None).await.unwrap_err();
    let WsError::Http(resp) = err else {
        panic!("expected HTTP rejection, got {err:?}");
    };
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 4. Valid cookie, evil Origin -> 403 Forbidden.
    let err = server
        .connect_ws(Some(&cookie), Some("http://evil.example"))
        .await
        .unwrap_err();
    let WsError::Http(resp) = err else {
        panic!("expected HTTP rejection, got {err:?}");
    };
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 5. Valid cookie, wrong port Origin -> 403 Forbidden.
    let wrong_port = format!("http://127.0.0.1:{}", server.port ^ 1);
    let err = server
        .connect_ws(Some(&cookie), Some(&wrong_port))
        .await
        .unwrap_err();
    let WsError::Http(resp) = err else {
        panic!("expected HTTP rejection, got {err:?}");
    };
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 6. Valid cookie, duplicate Origin headers -> 403 Forbidden.
    let mut dup_req = server.ws_url().into_client_request().unwrap();
    dup_req
        .headers_mut()
        .insert("cookie", HeaderValue::from_str(&cookie).unwrap());
    dup_req
        .headers_mut()
        .append("origin", HeaderValue::from_str(&server.origin()).unwrap());
    dup_req
        .headers_mut()
        .append("origin", HeaderValue::from_str(&server.origin()).unwrap());
    let WsError::Http(resp) = connect_async(dup_req).await.unwrap_err() else {
        panic!("expected HTTP rejection for duplicate Origin");
    };
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 7. Plain HTTP GET to /api/ws with valid cookie but no Upgrade and no Origin -> 403.
    let raw = Client::new();
    let plain = raw
        .get(server.url("/api/ws"))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(plain.status(), StatusCode::FORBIDDEN);

    // 8. Valid cookie + matching Origin -> WebSocket upgrade succeeds.
    let mut ws = server
        .connect_ws(Some(&cookie), Some(&server.origin()))
        .await
        .expect("WS upgrade with valid cookie and Origin");
    let _ = ws.close(None).await;

    server.stop().await;
}

#[tokio::test]
async fn streaming_batches_render_spec_shared_now_micros_and_per_result_source_count() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, _) = server.sign_in().await;
    let mut ws = server
        .connect_ws(Some(&cookie), Some(&server.origin()))
        .await
        .unwrap();

    // Multi-statement cell in `notebooks/sales.dsnb` with Markdown at cell 0 and `let` at cell 1:
    // - statement 0: 1 source (`orders`), with `render barchart` and `now()` checking shared clock
    // - statement 1: 2 distinct sources (`orders` joined with `customers`)
    // - statement 2: 0 sources (`getschema`, lowered to `PlanNode::Values`)
    let fixed_now: i64 = 1_706_659_200_000_000; // 2024-01-31T00:00:00Z
    let cells = vec![
        Cell::markdown("# Revenue"),
        Cell::datascript("let orders = from '../data/orders.csv';"),
        Cell::datascript(
            "from orders | summarize total = sum(amount) by customer_id | sort by customer_id asc | extend ran_at = now() | render barchart with (title = \"By Customer\", xcolumn = customer_id, ycolumns = total);\n\
             from orders | join kind=inner '../data/customers.csv' on customer_id | project order_id, name, amount | sort by order_id asc | take 2;\n\
             from orders | getschema",
        ),
    ];

    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-multi".into(),
            path: Some("notebooks/sales.dsnb".into()),
            cells,
            target_cell_index: 2,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: Some(fixed_now),
            row_limit: None,
        }),
    )
    .await;

    let frames = collect_run(&mut ws, "r-multi").await;

    // First frame: `started` with shared `nowMicros` and default `rowLimit`.
    match &frames[0] {
        Frame::Json(WsServerMessage::Started {
            run_id,
            now_micros,
            row_limit,
        }) => {
            assert_eq!(run_id, "r-multi");
            assert_eq!(*now_micros, fixed_now);
            assert_eq!(*row_limit, DEFAULT_ROW_LIMIT);
        }
        other => panic!("expected Started, got {other:?}"),
    }

    // Collect `resultStarted`, batches, `resultDone`, and `done`.
    let mut started_results = Vec::new();
    let mut batch_rows_by_stmt: std::collections::BTreeMap<usize, Vec<RecordBatch>> =
        Default::default();
    let mut done_results = Vec::new();
    let mut final_done = None;

    for frame in frames.into_iter().skip(1) {
        match frame {
            Frame::Json(WsServerMessage::ResultStarted {
                statement_index,
                source_count,
                columns,
                render,
                ..
            }) => {
                started_results.push((statement_index, source_count, columns, render));
            }
            Frame::Batch { header, batches } => {
                assert_eq!(header.msg_type, "batch");
                assert_eq!(header.run_id, "r-multi");
                let total: usize = batches.iter().map(RecordBatch::num_rows).sum();
                assert_eq!(total, header.rows);
                batch_rows_by_stmt
                    .entry(header.statement_index)
                    .or_default()
                    .extend(batches);
            }
            Frame::Json(WsServerMessage::ResultDone {
                statement_index,
                rows,
                truncated,
                diagnostics,
                ..
            }) => {
                done_results.push((statement_index, rows, truncated, diagnostics));
            }
            Frame::Json(WsServerMessage::Done {
                ok,
                result_count,
                bindings_count,
                version,
                diagnostics,
                ..
            }) => {
                final_done = Some((ok, result_count, bindings_count, version, diagnostics));
            }
            other => panic!("unexpected frame: {other:?}"),
        }
    }

    // Per-result `statementIndex` and `sourceCount` (1, 2, 0 — not a union across the cell).
    assert_eq!(started_results.len(), 3);
    assert_eq!(started_results[0].0, 0);
    assert_eq!(started_results[0].1, 1);
    assert_eq!(
        started_results[0].3.as_ref().map(|r| r.kind),
        Some(ChartKind::Barchart)
    );
    assert_eq!(
        started_results[0]
            .3
            .as_ref()
            .and_then(|r| r.title.as_deref()),
        Some("By Customer")
    );

    assert_eq!(started_results[1].0, 1);
    assert_eq!(started_results[1].1, 2);
    assert!(started_results[1].3.is_none());

    assert_eq!(started_results[2].0, 2);
    assert_eq!(started_results[2].1, 0);

    // Check decoded Arrow IPC data for statement 0 (3 customers, shared `now()` clock).
    let stmt0_batches = &batch_rows_by_stmt[&0];
    let stmt0_rows: usize = stmt0_batches.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(stmt0_rows, 3);
    let ts_col = stmt0_batches[0]
        .column_by_name("ran_at")
        .unwrap()
        .as_any()
        .downcast_ref::<arrow_array::TimestampMicrosecondArray>()
        .unwrap();
    assert_eq!(ts_col.value(0), fixed_now);

    // Statement 1: 2 rows joined with customer names.
    let stmt1_batches = &batch_rows_by_stmt[&1];
    let names = stmt1_batches[0]
        .column_by_name("name")
        .unwrap()
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    assert_eq!(names.value(0), "Ada");
    assert_eq!(names.value(1), "Grace");

    assert_eq!(done_results.len(), 3);
    assert_eq!(
        (done_results[0].0, done_results[0].1, done_results[0].2),
        (0, 3, false)
    );
    assert_eq!(
        (done_results[1].0, done_results[1].1, done_results[1].2),
        (1, 2, false)
    );
    assert_eq!(
        (done_results[2].0, done_results[2].1, done_results[2].2),
        (2, 3, false)
    );
    assert!(done_results.iter().all(|r| r.3.is_empty()));

    let (ok, result_count, bindings_count, version, diagnostics) = final_done.unwrap();
    assert!(ok);
    assert_eq!(result_count, 3);
    assert_eq!(bindings_count, 0);
    assert_eq!(version, 1);
    assert!(diagnostics.is_empty());

    server.stop().await;
}

#[tokio::test]
async fn ds4060_truncation_with_default_and_custom_row_limits() {
    let (tmp, root) = setup_workspace();
    // Write a 10,050-row CSV to exercise the default 10,000-row cap end-to-end on DataFusion.
    let mut big_csv = String::with_capacity(10_050 * 8);
    big_csv.push_str("id\n");
    for i in 1..=10_050 {
        big_csv.push_str(&format!("{i}\n"));
    }
    std::fs::write(root.join("data/big.csv"), big_csv).unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, jar_client) = server.sign_in().await;
    let mut ws = server
        .connect_ws(Some(&cookie), Some(&server.origin()))
        .await
        .unwrap();

    // 1. Default row_limit (10,000) -> truncated with DS4060 ("first 10,000 rows").
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-default-cap".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/big.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-default-cap").await;
    assert!(matches!(
        &frames[0],
        Frame::Json(WsServerMessage::Started {
            row_limit: DEFAULT_ROW_LIMIT,
            ..
        })
    ));
    let mut streamed_rows = 0usize;
    let mut got_result_done = false;
    for frame in &frames {
        match frame {
            Frame::Batch { header, .. } => streamed_rows += header.rows,
            Frame::Json(WsServerMessage::ResultDone {
                rows,
                truncated,
                diagnostics,
                ..
            }) => {
                got_result_done = true;
                assert_eq!(*rows, DEFAULT_ROW_LIMIT);
                assert!(*truncated);
                assert_eq!(diagnostics.len(), 1);
                let d = &diagnostics[0];
                assert_eq!(d.code, "DS4060");
                assert_eq!(d.severity, Severity::Info);
                assert_eq!(d.message, "result truncated to the first 10,000 rows");
                assert_eq!(d.cell_index, Some(0));
                assert!(d.primary.is_some());
                assert_eq!(
                    d.help[0].message,
                    "export the full result, or add `| take` or `| summarize` to the query"
                );
            }
            Frame::Json(WsServerMessage::Done { ok, .. }) => assert!(*ok),
            _ => {}
        }
    }
    assert!(got_result_done);
    assert_eq!(streamed_rows, DEFAULT_ROW_LIMIT);

    // 2. Custom workspace row_limit via PATCH /api/prefs (`rowLimit: 4`) on 6-row `orders.csv`.
    let patch_resp = jar_client
        .patch(server.url("/api/prefs"))
        .header(ORIGIN, server.origin())
        .json(&json!({ "rowLimit": 4 }))
        .send()
        .await
        .unwrap();
    assert_eq!(patch_resp.status(), StatusCode::OK);

    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-pref-cap".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-pref-cap").await;
    assert!(matches!(
        &frames[0],
        Frame::Json(WsServerMessage::Started { row_limit: 4, .. })
    ));
    let rd = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::ResultDone {
                rows,
                truncated,
                diagnostics,
                ..
            }) => Some((*rows, *truncated, diagnostics)),
            _ => None,
        })
        .expect("ResultDone");
    assert_eq!(rd.0, 4);
    assert!(rd.1);
    assert_eq!(rd.2.len(), 1);
    assert_eq!(rd.2[0].code, "DS4060");
    assert_eq!(rd.2[0].message, "result truncated to the first 4 rows");

    // 3. Per-run rowLimit override (`rowLimit: 6` = exact row count of `orders.csv`) -> NOT truncated.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-exact-cap".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: Some(6),
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-exact-cap").await;
    let rd = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::ResultDone {
                rows,
                truncated,
                diagnostics,
                ..
            }) => Some((*rows, *truncated, diagnostics)),
            _ => None,
        })
        .expect("ResultDone");
    assert_eq!(rd.0, 6);
    assert!(!rd.1);
    assert!(rd.2.is_empty());

    // 4. Invalid per-run `rowLimit: 0` -> WS `error`.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-zero-cap".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: Some(0),
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-zero-cap").await;
    assert!(matches!(
        &frames[0],
        Frame::Json(WsServerMessage::Error {
            run_id: Some(id),
            ..
        }) if id == "r-zero-cap"
    ));

    server.stop().await;
}

#[tokio::test]
async fn ds1085_propagation_statement_vs_cell_mode_bindings_and_ds0004_suppression() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, _) = server.sign_in().await;
    let mut ws = server
        .connect_ws(Some(&cookie), Some(&server.origin()))
        .await
        .unwrap();

    // 1. Broken upstream `let` emits ONE `DS1085` when the target cell uses it (directly,
    //    indirectly, as a table, or as a `take n` constant), and omits upstream errors themselves;
    //    when the target cell does NOT use it (or a column shadows it), the target cell executes
    //    cleanly and streams rows (M4-11, D-076).
    let cells_broken_let = vec![
        Cell::markdown("# Setup"),
        Cell::datascript(
            "let bad = 1 + 'oops';\n\
             let also_bad = 2 + 'nope';\n\
             let bad_tbl = from 'data/orders.csv' | where amount > 'nope';\n\
             let amount = 1 + 'shadowed';",
        ),
        Cell::datascript("let indirect = bad + 1;"),
        Cell::datascript("from 'data/orders.csv' | extend x = bad | take 1"),
        Cell::datascript("from 'data/orders.csv' | where amount > indirect | take 1"),
        Cell::datascript("from bad_tbl | take 1"),
        Cell::datascript("from 'data/orders.csv' | take amount"),
        Cell::datascript("from 'data/orders.csv' | where amount > 0 | take 1"),
    ];

    // Blocking targets: direct scalar, indirect chain, tabular, and `take` constant.
    for (run_id, target, expected_msg, expected_primary_cell_text) in [
        ("r-uses-bad", 3usize, "`bad` (cell 2)", "bad"),
        (
            "r-uses-indirect",
            4usize,
            "`bad` (cell 2) has errors (used via `indirect`)",
            "indirect",
        ),
        ("r-uses-bad-tbl", 5usize, "`bad_tbl` (cell 2)", "bad_tbl"),
        ("r-uses-take-const", 6usize, "`amount` (cell 2)", "amount"),
    ] {
        send_client(
            &mut ws,
            &WsClientMessage::Run(WsRunRequest {
                run_id: run_id.into(),
                path: None,
                cells: cells_broken_let.clone(),
                target_cell_index: target,
                mode: RunMode::Cell,
                statement_index: None,
                now_micros: None,
                row_limit: None,
            }),
        )
        .await;
        let frames = collect_run(&mut ws, run_id).await;
        let done = frames
            .iter()
            .find_map(|f| match f {
                Frame::Json(WsServerMessage::Done {
                    ok,
                    result_count,
                    diagnostics,
                    ..
                }) => Some((*ok, *result_count, diagnostics)),
                _ => None,
            })
            .expect("Done");
        assert!(!done.0, "{run_id}");
        assert_eq!(done.1, 0, "{run_id}");
        let ds1085s: Vec<_> = done.2.iter().filter(|d| d.code == "DS1085").collect();
        assert_eq!(ds1085s.len(), 1, "{run_id}: {:?}", done.2);
        assert_eq!(ds1085s[0].cell_index, Some(target));
        assert!(
            ds1085s[0].message.contains(expected_msg),
            "{run_id}: expected `{expected_msg}` in `{}`",
            ds1085s[0].message
        );
        let p = &ds1085s[0].primary.as_ref().expect("primary").span;
        assert_eq!(
            &cells_broken_let[target].text[p.start as usize..p.end as usize],
            expected_primary_cell_text,
            "{run_id}"
        );
        // Secondary label points back to upstream cell 1.
        assert_eq!(ds1085s[0].secondary.len(), 1);
        assert_eq!(ds1085s[0].secondary[0].span.cell_index, 1);
        // No upstream DS2003 leaked into the target run.
        assert!(
            done.2.iter().all(|d| d.cell_index == Some(target)),
            "upstream diagnostic leaked: {:?}",
            done.2
        );
    }

    // Non-blocking target (cell 7): ignores `bad`/`also_bad`/`bad_tbl` and resolves `amount` to
    // the column rather than broken `let amount` -> executes cleanly and streams 1 row!
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-ignores-bad".into(),
            path: None,
            cells: cells_broken_let,
            target_cell_index: 7,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-ignores-bad").await;
    let done = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::Done {
                ok,
                result_count,
                diagnostics,
                ..
            }) => Some((*ok, *result_count, diagnostics)),
            _ => None,
        })
        .expect("Done");
    assert!(
        done.0,
        "unused broken upstream lets must not block: {:?}",
        done.2
    );
    assert_eq!(done.1, 1);
    assert!(done.2.is_empty(), "{:?}", done.2);

    // 1b. Duplicate upstream `let` (`DS1003`) blocks when used and succeeds when unused, and
    //     boundary `DS0106` blocks when the broken `let` is used and succeeds when unused.
    let cells_dup = vec![
        Cell::datascript("let dup = 10;"),
        Cell::datascript("let dup = 20;"),
        Cell::datascript("from 'data/orders.csv' | where amount > dup | take 1"),
        Cell::datascript("from 'data/orders.csv' | take 1"),
    ];
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-dup-used".into(),
            path: None,
            cells: cells_dup.clone(),
            target_cell_index: 2,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-dup-used").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: false,
            result_count: 0,
            diagnostics,
            ..
        }) if diagnostics.len() == 1
            && diagnostics[0].code == "DS1085"
            && diagnostics[0].message.contains("`dup` (cell 2)")
    )));

    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-dup-unused".into(),
            path: None,
            cells: cells_dup,
            target_cell_index: 3,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-dup-unused").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: true,
            result_count: 1,
            diagnostics,
            ..
        }) if diagnostics.is_empty()
    )));

    let cells_boundary = vec![
        Cell::datascript("let a = 1\nlet b = 2"),
        Cell::datascript("from 'data/orders.csv' | where amount > a | take 1"),
        Cell::datascript("from 'data/orders.csv' | where amount > b | take 1"),
    ];
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-boundary-used".into(),
            path: None,
            cells: cells_boundary.clone(),
            target_cell_index: 1,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-boundary-used").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: false,
            result_count: 0,
            diagnostics,
            ..
        }) if diagnostics.len() == 1
            && diagnostics[0].code == "DS1085"
            && diagnostics[0].message.contains("`a` (cell 1)")
    )));

    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-boundary-unused".into(),
            path: None,
            cells: cells_boundary,
            target_cell_index: 2,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-boundary-unused").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: true,
            result_count: 1,
            diagnostics,
            ..
        }) if diagnostics.is_empty()
    )));

    // 2. Upstream query error (not a `let`) and upstream `let` warning NEVER block target cell.
    let cells_upstream_query_err = vec![
        Cell::datascript(
            "let sorted_orders = from 'data/orders.csv' | sort by amount;\n\
             from 'data/missing_file.csv' | project nope",
        ),
        Cell::datascript("from sorted_orders | take 2"),
    ];
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-upstream-q-err".into(),
            path: None,
            cells: cells_upstream_query_err,
            target_cell_index: 1,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-upstream-q-err").await;
    let done = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::Done {
                ok,
                result_count,
                diagnostics,
                ..
            }) => Some((*ok, *result_count, diagnostics)),
            _ => None,
        })
        .expect("Done");
    assert!(
        done.0,
        "upstream query error should not block: {:?}",
        done.2
    );
    assert_eq!(done.1, 1);
    // Upstream DS2103 warning is suppressed from target run diagnostics.
    assert!(
        done.2.is_empty(),
        "expected no diagnostics, got {:?}",
        done.2
    );

    // 3. Statement mode succeeds while another query statement in the same cell has an error;
    //    whole-cell mode on that same cell is blocked by the broken statement.
    let cells_mixed_stmts = vec![Cell::datascript(
        "let min_amt = 100.0;\n\
         from 'data/orders.csv' | project nonexistent_col;\n\
         from 'data/orders.csv' | where amount > min_amt | project order_id | sort by order_id asc",
    )];
    // 3a. `mode: "statement", statementIndex: 1` succeeds and emits `statementIndex: 1`.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-stmt-1".into(),
            path: None,
            cells: cells_mixed_stmts.clone(),
            target_cell_index: 0,
            mode: RunMode::Statement,
            statement_index: Some(1),
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-stmt-1").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::ResultStarted {
            statement_index: 1,
            source_count: 1,
            ..
        })
    )));
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::ResultDone {
            statement_index: 1,
            rows: 2,
            truncated: false,
            ..
        })
    )));
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: true,
            result_count: 1,
            diagnostics,
            ..
        }) if diagnostics.is_empty()
    )));

    // 3b. `mode: "cell"` on the same cell is blocked by statement 0's DS1001 (0 results).
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-whole-blocked".into(),
            path: None,
            cells: cells_mixed_stmts,
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-whole-blocked").await;
    let done = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::Done {
                ok,
                result_count,
                diagnostics,
                ..
            }) => Some((*ok, *result_count, diagnostics)),
            _ => None,
        })
        .expect("Done");
    assert!(!done.0);
    assert_eq!(done.1, 0);
    assert!(done.2.iter().any(|d| d.code == "DS1001"), "{:?}", done.2);

    // 4. `mode: "bindings"` validates a cell's `let`s while ignoring a half-typed query in the
    //    same cell, and suppresses `DS0004`.
    let cells_bindings = vec![Cell::datascript(
        "let orders = from 'data/orders.csv';\n\
         let cutoff = 50.0;\n\
         from orders | where ",
    )];
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-bindings".into(),
            path: None,
            cells: cells_bindings,
            target_cell_index: 0,
            mode: RunMode::Bindings,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-bindings").await;
    let done = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::Done {
                ok,
                result_count,
                bindings_count,
                diagnostics,
                ..
            }) => Some((*ok, *result_count, *bindings_count, diagnostics)),
            _ => None,
        })
        .expect("Done");
    assert!(done.0, "{:?}", done.3);
    assert_eq!(done.1, 0);
    assert_eq!(done.2, 2);
    assert!(done.3.is_empty(), "DS0004 must be suppressed: {:?}", done.3);

    // 5. `DS0004` is also suppressed when running a `let`-only cell in `mode: "cell"`.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-let-only-cell".into(),
            path: None,
            cells: vec![Cell::datascript(
                "let a = 1;\nlet orders = from 'data/orders.csv';",
            )],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-let-only-cell").await;
    let done = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::Done {
                ok,
                result_count,
                bindings_count,
                diagnostics,
                ..
            }) => Some((*ok, *result_count, *bindings_count, diagnostics)),
            _ => None,
        })
        .expect("Done");
    assert!(done.0, "{:?}", done.3);
    assert_eq!(done.1, 0);
    assert_eq!(done.2, 2);
    assert!(done.3.is_empty(), "DS0004 must be suppressed: {:?}", done.3);

    // 6. Sandbox enforcement over WS: reading `../outside.csv` returns `DS3007`.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-sandbox".into(),
            path: None,
            cells: vec![Cell::datascript("from '../outside.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-sandbox").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: false,
            result_count: 0,
            diagnostics,
            ..
        }) if diagnostics.iter().any(|d| d.code == "DS3007")
    )));

    server.stop().await;
}

struct DropNotifier {
    dropped: Arc<AtomicBool>,
    notify: Arc<Notify>,
}
impl Drop for DropNotifier {
    fn drop(&mut self) {
        self.dropped.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }
}

/// Clean channel-backed slow stream engine for cancellation & `CheckOnly` verification.
struct SlowStreamEngine {
    caps: Capabilities,
    executions: AtomicUsize,
    first_batch_sent: Arc<Notify>,
    stream_dropped: Arc<AtomicBool>,
    stream_dropped_notify: Arc<Notify>,
}

impl SlowStreamEngine {
    fn new() -> Self {
        SlowStreamEngine {
            caps: Capabilities::full(),
            executions: AtomicUsize::new(0),
            first_batch_sent: Arc::new(Notify::new()),
            stream_dropped: Arc::new(AtomicBool::new(false)),
            stream_dropped_notify: Arc::new(Notify::new()),
        }
    }

    async fn wait_for_stream_drop(&self, timeout: Duration, msg: &str) {
        tokio::time::timeout(timeout, async {
            loop {
                let notified = self.stream_dropped_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.stream_dropped.load(Ordering::SeqCst) {
                    return;
                }
                notified.await;
            }
        })
        .await
        .expect(msg);
    }

    fn schema() -> SchemaRef {
        Arc::new(Schema::new(vec![
            Field::new("n", DataType::Int64, false),
            Field::new("amount", DataType::Float64, false),
        ]))
    }
}

#[async_trait::async_trait]
impl Engine for SlowStreamEngine {
    fn name(&self) -> &str {
        "slow"
    }

    fn capabilities(&self) -> &Capabilities {
        &self.caps
    }

    async fn schema_of(
        &self,
        _source: &SourceRef,
        _ctx: &ExecContext,
    ) -> Result<SchemaRef, SourceError> {
        Ok(Self::schema())
    }

    async fn execute(
        &self,
        plan: &QueryPlan,
        _ctx: &ExecContext,
    ) -> Result<ResultStream, Diagnostic> {
        self.executions.fetch_add(1, Ordering::SeqCst);
        self.stream_dropped.store(false, Ordering::SeqCst);

        let schema = plan.output_schema.clone();
        let batch = RecordBatch::try_new(
            schema.clone(),
            schema
                .fields()
                .iter()
                .map(|f| -> arrow_array::ArrayRef {
                    match f.data_type() {
                        DataType::Int64 => Arc::new(Int64Array::from(vec![1, 2])),
                        _ => Arc::new(Float64Array::from(vec![10.0, 20.0])),
                    }
                })
                .collect(),
        )
        .unwrap();

        let sent = self.first_batch_sent.clone();
        let drop_guard = DropNotifier {
            dropped: self.stream_dropped.clone(),
            notify: self.stream_dropped_notify.clone(),
        };
        let stream = futures::stream::unfold(
            (0usize, drop_guard, batch, sent),
            |(idx, guard, batch, sent)| async move {
                if idx == 0 {
                    sent.notify_one();
                    Some((Ok(batch.clone()), (1, guard, batch, sent)))
                } else {
                    // Park forever until dropped (cancelled).
                    std::future::pending::<()>().await;
                    unreachable!()
                }
            },
        );
        Ok(ResultStream {
            schema,
            batches: Box::pin(stream),
        })
    }
}

#[tokio::test]
async fn cancel_and_disconnect_drop_run_stream_immediately_and_check_only_never_executes() {
    let (tmp, root) = setup_workspace();
    let engine = Arc::new(SlowStreamEngine::new());
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("cfg"));
    let server = TestServer::start_with_engine(engine.clone(), cfg).await;
    let (cookie, _) = server.sign_in().await;
    let mut ws = server
        .connect_ws(Some(&cookie), Some(&server.origin()))
        .await
        .unwrap();

    // 1. `CellRunPlan::CheckOnly` (D-067, M4-08): upstream cell cannot be split (`)))`) — must
    //    emit `DS1085` WITHOUT calling `Engine::execute`!
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-check-only".into(),
            path: None,
            cells: vec![
                Cell::datascript(")))"),
                Cell::datascript("from 'data/orders.csv'"),
            ],
            target_cell_index: 1,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-check-only").await;
    assert_eq!(
        engine.executions.load(Ordering::SeqCst),
        0,
        "CheckOnly must never execute the target cell"
    );
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: false,
            result_count: 0,
            diagnostics,
            ..
        }) if diagnostics.iter().any(|d| d.code == "DS1085")
    )));

    // 1b. `CellRunPlan::CheckOnly` on a `bindings`-mode and `let`-only cell emits `DS1085` and
    //     never emits `DS0004`.
    for (run_id, mode) in [
        ("r-check-only-bindings", RunMode::Bindings),
        ("r-check-only-let-cell", RunMode::Cell),
    ] {
        send_client(
            &mut ws,
            &WsClientMessage::Run(WsRunRequest {
                run_id: run_id.into(),
                path: None,
                cells: vec![Cell::datascript(")))"), Cell::datascript("let x = 1;")],
                target_cell_index: 1,
                mode,
                statement_index: None,
                now_micros: None,
                row_limit: None,
            }),
        )
        .await;
        let frames = collect_run(&mut ws, run_id).await;
        assert!(frames.iter().any(|f| matches!(
            f,
            Frame::Json(WsServerMessage::Done {
                ok: false,
                result_count: 0,
                diagnostics,
                ..
            }) if diagnostics.iter().any(|d| d.code == "DS1085")
                && !diagnostics.iter().any(|d| d.code == "DS0004")
        )));
    }
    assert_eq!(engine.executions.load(Ordering::SeqCst), 0);

    // 2. Explicit `cancel` message drops `RunStream` immediately and sends `cancelled`.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-cancel".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;

    // Wait for Started, ResultStarted, and the first Batch frame.
    let mut saw_batch = false;
    while !saw_batch {
        match recv_frame(&mut ws, Duration::from_secs(5)).await {
            Frame::Batch { header, .. } if header.run_id == "r-cancel" => saw_batch = true,
            Frame::Json(
                WsServerMessage::Started { .. } | WsServerMessage::ResultStarted { .. },
            ) => {}
            Frame::Json(WsServerMessage::WorkspaceChanged(_)) => {}
            other => panic!("unexpected frame before first batch: {other:?}"),
        }
    }
    assert!(!engine.stream_dropped.load(Ordering::SeqCst));

    send_client(
        &mut ws,
        &WsClientMessage::Cancel {
            run_id: "r-cancel".into(),
        },
    )
    .await;
    let cancelled = recv_non_watcher_frame(&mut ws, Duration::from_secs(5)).await;
    assert!(
        matches!(
            cancelled,
            Frame::Json(WsServerMessage::Cancelled { ref run_id }) if run_id == "r-cancel"
        ),
        "expected Cancelled, got {cancelled:?}"
    );
    assert!(
        engine.stream_dropped.load(Ordering::SeqCst),
        "RunStream must be dropped before `cancelled` is emitted"
    );

    // 3. Dropping/closing the WebSocket connection drops in-flight `RunStream` immediately.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-drop".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    loop {
        match recv_frame(&mut ws, Duration::from_secs(5)).await {
            Frame::Batch { header, .. } if header.run_id == "r-drop" => break,
            Frame::Json(
                WsServerMessage::Started { .. }
                | WsServerMessage::ResultStarted { .. }
                | WsServerMessage::WorkspaceChanged(_),
            ) => {}
            other => panic!("unexpected frame: {other:?}"),
        }
    }
    assert!(!engine.stream_dropped.load(Ordering::SeqCst));
    drop(ws);

    // Wait for the server socket loop to observe disconnect and abort the run task.
    engine
        .wait_for_stream_drop(
            Duration::from_secs(3),
            "stream was not dropped after WS disconnect",
        )
        .await;

    server.stop().await;
}

async fn recv_workspace_change_matching(
    ws: &mut WsConn,
    timeout: Duration,
    mut pred: impl FnMut(&WorkspaceChangedEvent) -> bool,
) -> Vec<WorkspaceChangedEvent> {
    let mut seen = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for matching workspaceChanged; seen so far: {seen:?}"
        );
        if let Frame::Json(WsServerMessage::WorkspaceChanged(ev)) = recv_frame(ws, remaining).await
        {
            let matched = pred(&ev);
            seen.push(ev);
            if matched {
                return seen;
            }
        }
    }
}

#[tokio::test]
async fn file_watcher_invalidates_schema_cache_and_suppresses_server_own_saves() {
    let (tmp, root) = setup_workspace();
    // Seed an existing notebook before starting the server.
    std::fs::write(
        root.join("notebooks/auto.dsnb"),
        "```ds\nfrom '../data/orders.csv' | take 1\n```\n",
    )
    .unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, client) = server.sign_in().await;
    let client_id = "win-own-saves";
    let mut ws = server
        .connect_ws_with_client_id(Some(&cookie), Some(&server.origin()), Some(client_id))
        .await
        .unwrap();

    // Prove the OS watcher is live and drain any pre-watch setup events before assertions.
    wait_for_watcher_ready(&root, &mut [&mut ws]).await;

    // 1. Schema cache invalidation: query a missing file first so `DS3001` is cached.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-before-create".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/later.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-before-create").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: false,
            diagnostics,
            ..
        }) if diagnostics.iter().any(|d| d.code == "DS3001")
    )));

    // Externally create `data/later.csv` on disk -> watcher broadcasts change & invalidates cache.
    std::fs::write(root.join("data/later.csv"), "a\n10\n20\n").unwrap();
    let events = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "data/later.csv")
    })
    .await;
    let created = events
        .iter()
        .flat_map(|e| &e.changes)
        .find(|c| c.path == "data/later.csv")
        .unwrap();
    assert!(matches!(
        created.kind,
        FileChangeKind::Created | FileChangeKind::Modified
    ));

    // Running `from 'data/later.csv'` now succeeds because the cached `DS3001` was invalidated!
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-after-create".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/later.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-after-create").await;
    assert!(
        frames
            .iter()
            .any(|f| matches!(f, Frame::Json(WsServerMessage::ResultDone { rows: 2, .. })))
    );
    assert!(
        frames
            .iter()
            .any(|f| matches!(f, Frame::Json(WsServerMessage::Done { ok: true, .. })))
    );

    // 2. Server's own `PUT /api/file` must NOT emit any `workspaceChanged` notification!
    let doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/auto.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let put_resp = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .header(CLIENT_ID_HEADER, client_id)
        .json(&json!({
            "path": "notebooks/auto.dsnb",
            "expectedVersion": doc.version,
            "cells": [Cell::datascript("from '../data/orders.csv' | take 2")],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status(), StatusCode::OK);
    let write_res: WriteResult = put_resp.json().await.unwrap();
    assert_ne!(write_res.version, doc.version);

    // Wait past the debounce window, then write an unrelated external sentinel file so we know
    // the watcher has flushed all pending OS events from the PUT above.
    tokio::time::sleep(Duration::from_millis(250)).await;
    std::fs::write(root.join("sentinel.txt"), "ping\n").unwrap();
    let seen = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "sentinel.txt")
    })
    .await;
    let leaked_put_events: Vec<_> = seen
        .iter()
        .flat_map(|e| &e.changes)
        .filter(|c| c.path == "notebooks/auto.dsnb" || c.path.contains(".ds-tmp-"))
        .collect();
    assert!(
        leaked_put_events.is_empty(),
        "server's own PUT must not broadcast workspaceChanged, saw: {leaked_put_events:?}"
    );

    // 3. A subsequent EXTERNAL edit to `notebooks/auto.dsnb` MUST broadcast `workspaceChanged`
    //    with the new file version matching `GET /api/file`.
    std::fs::write(
        root.join("notebooks/auto.dsnb"),
        "```ds\nfrom '../data/orders.csv' | take 5\n```\n",
    )
    .unwrap();
    let ext_events = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "notebooks/auto.dsnb")
    })
    .await;
    let ext_change = ext_events
        .iter()
        .flat_map(|e| &e.changes)
        .find(|c| c.path == "notebooks/auto.dsnb")
        .unwrap();
    assert_eq!(ext_change.kind, FileChangeKind::Modified);

    let reloaded: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/auto.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        ext_change.version.as_deref(),
        Some(reloaded.version.as_str())
    );

    // 4. External deletion of `data/later.csv` broadcasts `Removed` and invalidates schema cache.
    std::fs::remove_file(root.join("data/later.csv")).unwrap();
    let rm_events = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes
            .iter()
            .any(|c| c.path == "data/later.csv" && c.kind == FileChangeKind::Removed)
    })
    .await;
    assert!(
        rm_events
            .iter()
            .flat_map(|e| &e.changes)
            .any(|c| c.path == "data/later.csv" && c.kind == FileChangeKind::Removed)
    );

    // 5. Server's own `POST /api/file` must NOT emit a `workspaceChanged` notification either.
    let post_resp = client
        .post(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .header(CLIENT_ID_HEADER, client_id)
        .json(&json!({
            "path": "notebooks/created.dsnb",
            "cells": [Cell::datascript("let x = 1;")],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_resp.status(), StatusCode::CREATED);
    tokio::time::sleep(Duration::from_millis(250)).await;
    std::fs::write(root.join("sentinel2.txt"), "ping2\n").unwrap();
    let seen_post = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "sentinel2.txt")
    })
    .await;
    assert!(
        !seen_post
            .iter()
            .flat_map(|e| &e.changes)
            .any(|c| c.path == "notebooks/created.dsnb"),
        "server's own POST must not broadcast workspaceChanged: {seen_post:?}"
    );

    // 6. External directory moved into workspace broadcasts `workspaceChanged` AND invalidates
    //    cached `DS3001` for files inside it (even though OS does not emit child events).
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-before-dir-move".into(),
            path: None,
            cells: vec![Cell::datascript("from 'moved/fresh.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-before-dir-move").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: false,
            diagnostics,
            ..
        }) if diagnostics.iter().any(|d| d.code == "DS3001")
    )));

    let staging_dir = tmp.path().join("staging_moved");
    std::fs::create_dir_all(&staging_dir).unwrap();
    std::fs::write(staging_dir.join("fresh.csv"), "v\n42\n").unwrap();
    std::fs::rename(&staging_dir, root.join("moved")).unwrap();

    let dir_events = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.rescan
            || ev
                .changes
                .iter()
                .any(|c| c.path == "moved" || c.path == "moved/fresh.csv")
    })
    .await;
    assert!(!dir_events.is_empty());

    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-after-dir-move".into(),
            path: None,
            cells: vec![Cell::datascript("from 'moved/fresh.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-after-dir-move").await;
    assert!(
        frames
            .iter()
            .any(|f| matches!(f, Frame::Json(WsServerMessage::ResultDone { rows: 1, .. })))
    );
    assert!(
        frames
            .iter()
            .any(|f| matches!(f, Frame::Json(WsServerMessage::Done { ok: true, .. })))
    );

    // 7. Server's own `PUT /api/file` on a plain text file (`sentinel.txt`) is also suppressed,
    //    and a subsequent external edit broadcasts `Modified` with the matching version (M4-25).
    let txt_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "sentinel.txt")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let txt_put = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .header(CLIENT_ID_HEADER, client_id)
        .json(&json!({
            "path": "sentinel.txt",
            "expectedVersion": txt_doc.version,
            "text": "updated via api\n",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(txt_put.status(), StatusCode::OK);

    tokio::time::sleep(Duration::from_millis(250)).await;
    std::fs::write(root.join("sentinel2.txt"), "flush\n").unwrap();
    let seen_txt = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "sentinel2.txt")
    })
    .await;
    let leaked_txt_events: Vec<_> = seen_txt
        .iter()
        .flat_map(|e| &e.changes)
        .filter(|c| c.path == "sentinel.txt" || c.path.contains(".ds-tmp-"))
        .collect();
    assert!(
        leaked_txt_events.is_empty(),
        "server's own text PUT must not broadcast workspaceChanged, saw: {leaked_txt_events:?}"
    );

    std::fs::write(root.join("sentinel.txt"), "external text edit\n").unwrap();
    let ext_txt_events = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "sentinel.txt")
    })
    .await;
    let ext_txt_change = ext_txt_events
        .iter()
        .flat_map(|e| &e.changes)
        .find(|c| c.path == "sentinel.txt")
        .unwrap();
    assert_eq!(ext_txt_change.kind, FileChangeKind::Modified);
    let reloaded_txt: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "sentinel.txt")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        ext_txt_change.version.as_deref(),
        Some(reloaded_txt.version.as_str())
    );

    server.stop().await;
}

#[tokio::test]
async fn workspace_watcher_filters_venv_and_skips_hashing_readonly_text_files() {
    let (tmp, root) = setup_workspace();

    // Set up populated Python virtualenvs (`.venv` and `venv` with `pyvenv.cfg`, > MAX_BATCH_PATHS
    // files each so an unfiltered `rm -rf` would trip `rescan: true`), a nested control folder
    // `.venv2/` without `pyvenv.cfg` at the same depth, a hidden folder, an executable script (on
    // Unix), and a writable Markdown file before starting the watcher.
    std::fs::create_dir_all(root.join(".venv/lib/site-packages")).unwrap();
    std::fs::write(root.join(".venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    std::fs::create_dir_all(root.join("venv/lib/site-packages")).unwrap();
    std::fs::write(root.join("venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    for i in 0..300 {
        std::fs::write(
            root.join(format!(".venv/lib/site-packages/mod_{i:03}.py")),
            "x = 1\n",
        )
        .unwrap();
        std::fs::write(
            root.join(format!("venv/lib/site-packages/mod_{i:03}.py")),
            "x = 1\n",
        )
        .unwrap();
    }
    std::fs::create_dir_all(root.join(".venv2/lib/site-packages")).unwrap();
    std::fs::create_dir_all(root.join(".hidden")).unwrap();
    std::fs::write(root.join(".hidden/notes.txt"), "initial hidden\n").unwrap();
    std::fs::write(root.join("README.md"), "# Initial\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            root.join("README.md"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        let exec_path = root.join("deploy.sh");
        std::fs::write(&exec_path, "#!/bin/sh\necho v1\n").unwrap();
        std::fs::set_permissions(&exec_path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, client) = server.sign_in().await;
    let client_id = "win-venv-test";
    let mut ws = server
        .connect_ws_with_client_id(Some(&cookie), Some(&server.origin()), Some(client_id))
        .await
        .unwrap();

    // Prove the OS watcher is live and drain any pre-watch setup events before assertions.
    wait_for_watcher_ready(&root, &mut [&mut ws]).await;

    // 1. Writing into `.venv/` and `venv/` (with `pyvenv.cfg`) must be filtered out while a
    //    control write at the same nesting depth (`.venv2/lib/site-packages/pkg.py`) IS broadcast.
    std::fs::write(
        root.join(".venv/lib/site-packages/pkg.py"),
        "print('installed')\n",
    )
    .unwrap();
    std::fs::write(
        root.join("venv/lib/site-packages/pkg.py"),
        "print('installed')\n",
    )
    .unwrap();
    std::fs::write(
        root.join(".venv2/lib/site-packages/pkg.py"),
        "print('control')\n",
    )
    .unwrap();
    let control_events = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes
            .iter()
            .any(|c| c.path == ".venv2/lib/site-packages/pkg.py")
    })
    .await;
    assert!(
        !control_events.iter().any(|e| e.rescan),
        "control write must not trigger rescan, saw: {control_events:?}"
    );
    let leaked_venv: Vec<_> = control_events
        .iter()
        .flat_map(|e| &e.changes)
        .filter(|c| {
            c.path == ".venv"
                || c.path.starts_with(".venv/")
                || c.path == "venv"
                || c.path.starts_with("venv/")
        })
        .collect();
    assert!(
        leaked_venv.is_empty(),
        "changes inside `.venv` or `venv` must be ignored, saw: {leaked_venv:?}"
    );

    // 1b. Removing populated `.venv/` and `venv/` (deleting `pyvenv.cfg` first, as `rm -rf` often
    //     does before child removals are handled) must NOT leak `.venv/...`/`venv/...` changes or
    //     trip `MAX_BATCH_PATHS` into `rescan: true`.
    std::fs::remove_file(root.join(".venv/pyvenv.cfg")).unwrap();
    std::fs::remove_dir_all(root.join(".venv")).unwrap();
    std::fs::remove_file(root.join("venv/pyvenv.cfg")).unwrap();
    std::fs::remove_dir_all(root.join("venv")).unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;
    std::fs::write(root.join("after_venv_rm.txt"), "sentinel\n").unwrap();
    let rm_events = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "after_venv_rm.txt")
    })
    .await;
    assert!(
        !rm_events.iter().any(|e| e.rescan),
        "removing `.venv`/`venv` must not trigger rescan, saw: {rm_events:?}"
    );
    let leaked_rm: Vec<_> = rm_events
        .iter()
        .flat_map(|e| &e.changes)
        .filter(|c| {
            c.path == ".venv"
                || c.path.starts_with(".venv/")
                || c.path == "venv"
                || c.path.starts_with("venv/")
        })
        .collect();
    assert!(
        leaked_rm.is_empty(),
        "removing `.venv`/`venv` must not leak events after `pyvenv.cfg` is unlinked, saw: {leaked_rm:?}"
    );

    // 2. External edits to a hidden text file emit `workspaceChanged` with `version: None`
    //    (skipping full-file hashing because `PUT /api/file` refuses hidden text files).
    std::fs::write(root.join(".hidden/notes.txt"), "updated hidden\n").unwrap();
    let hidden_events = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == ".hidden/notes.txt")
    })
    .await;
    let hidden_change = hidden_events
        .iter()
        .flat_map(|e| &e.changes)
        .find(|c| c.path == ".hidden/notes.txt")
        .unwrap();
    assert_eq!(hidden_change.version, None);

    // 3. On Unix, external edits to an executable text file also emit `version: None`.
    #[cfg(unix)]
    {
        std::fs::write(root.join("deploy.sh"), "#!/bin/sh\necho v2\n").unwrap();
        let exec_events = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
            ev.changes.iter().any(|c| c.path == "deploy.sh")
        })
        .await;
        let exec_change = exec_events
            .iter()
            .flat_map(|e| &e.changes)
            .find(|c| c.path == "deploy.sh")
            .unwrap();
        assert_eq!(exec_change.version, None);
    }

    // 4. Writable Markdown file still suppresses server `PUT /api/file` saves and emits `version`
    //    matching `GET /api/file` on external edits.
    let md_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "README.md")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let put_resp = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .header(CLIENT_ID_HEADER, client_id)
        .json(&json!({
            "path": "README.md",
            "expectedVersion": md_doc.version,
            "text": "# Saved via API\n",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status(), StatusCode::OK);

    tokio::time::sleep(Duration::from_millis(250)).await;
    std::fs::write(root.join("md_flush.txt"), "flush\n").unwrap();
    let md_flush = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "md_flush.txt")
    })
    .await;
    let leaked_md: Vec<_> = md_flush
        .iter()
        .flat_map(|e| &e.changes)
        .filter(|c| c.path == "README.md")
        .collect();
    assert!(
        leaked_md.is_empty(),
        "server PUT on README.md must be suppressed, saw: {leaked_md:?}"
    );

    std::fs::write(root.join("README.md"), "# External edit\n").unwrap();
    let ext_md = recv_workspace_change_matching(&mut ws, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "README.md")
    })
    .await;
    let ext_md_change = ext_md
        .iter()
        .flat_map(|e| &e.changes)
        .find(|c| c.path == "README.md")
        .unwrap();
    let reloaded_md: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "README.md")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        ext_md_change.version.as_deref(),
        Some(reloaded_md.version.as_str())
    );

    server.stop().await;
}

#[tokio::test]
async fn runtime_error_and_protocol_validation_errors_are_reported_cleanly() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, _) = server.sign_in().await;
    let mut ws = server
        .connect_ws(Some(&cookie), Some(&server.origin()))
        .await
        .unwrap();

    // 1. Mid-stream runtime error (`DS4003` integer division by zero): reported in
    //    `resultDone.diagnostics` with `done.ok == false` and NOT duplicated in `done.diagnostics`.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-div0".into(),
            path: None,
            cells: vec![Cell::datascript(
                "from 'data/orders.csv' | extend bad = 1 / 0",
            )],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-div0").await;
    let result_done_diags = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::ResultDone { diagnostics, .. }) => Some(diagnostics),
            _ => None,
        })
        .expect("ResultDone");
    assert!(
        result_done_diags.iter().any(|d| d.code == "DS4003"),
        "expected DS4003 in ResultDone, got {result_done_diags:?}"
    );
    let done = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::Done {
                ok, diagnostics, ..
            }) => Some((*ok, diagnostics)),
            _ => None,
        })
        .expect("Done");
    assert!(!done.0);
    assert!(
        done.1.is_empty(),
        "mid-stream error should not be duplicated in Done: {:?}",
        done.1
    );

    // 2. Malformed JSON -> Error with runId: None.
    ws.send(WsMsg::Text("{not json".into())).await.unwrap();
    let err_frame = recv_non_watcher_frame(&mut ws, Duration::from_secs(5)).await;
    assert!(matches!(
        err_frame,
        Frame::Json(WsServerMessage::Error { run_id: None, .. })
    ));

    // 3. Unexpected client binary frame -> Error with runId: None.
    ws.send(WsMsg::Binary(vec![1, 2, 3].into())).await.unwrap();
    let err_frame = recv_non_watcher_frame(&mut ws, Duration::from_secs(5)).await;
    assert!(matches!(
        err_frame,
        Frame::Json(WsServerMessage::Error { run_id: None, .. })
    ));

    // 4. Request-level validation errors return `Error` carrying `runId`.
    let bad_requests = vec![
        // Missing statementIndex for mode: "statement"
        WsRunRequest {
            run_id: "e-missing-stmt".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Statement,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        },
        // Unexpected statementIndex for mode: "cell"
        WsRunRequest {
            run_id: "e-extra-stmt".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: Some(0),
            now_micros: None,
            row_limit: None,
        },
        // Out-of-bounds targetCellIndex
        WsRunRequest {
            run_id: "e-oob-cell".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 5,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        },
        // Non-DataScript (Markdown) target cell
        WsRunRequest {
            run_id: "e-md-cell".into(),
            path: None,
            cells: vec![Cell::markdown("# Title")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        },
        // Out-of-bounds statementIndex
        WsRunRequest {
            run_id: "e-oob-stmt".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Statement,
            statement_index: Some(3),
            now_micros: None,
            row_limit: None,
        },
        // Sandbox-escaping notebook path
        WsRunRequest {
            run_id: "e-bad-path".into(),
            path: Some("../../etc/passwd".into()),
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        },
    ];

    for req in bad_requests {
        let expected_id = req.run_id.clone();
        send_client(&mut ws, &WsClientMessage::Run(req)).await;
        let frames = collect_run(&mut ws, &expected_id).await;
        assert!(
            matches!(
                &frames[0],
                Frame::Json(WsServerMessage::Error { run_id: Some(id), .. }) if id == &expected_id
            ),
            "expected Error for {expected_id}, got {frames:?}"
        );
    }

    // 5. Runtime error originating in an upstream `let` keeps its real diagnostic (`DS4003`, NOT
    //    `DS1085`), maps its span to cell 0, and stops before executing statement 1.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-upstream-rt-err".into(),
            path: None,
            cells: vec![
                Cell::datascript("let bad = from 'data/orders.csv' | extend boom = 1 / 0;"),
                Cell::datascript("from bad;\nfrom 'data/orders.csv' | take 1"),
            ],
            target_cell_index: 1,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-upstream-rt-err").await;
    let rd = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::ResultDone {
                statement_index,
                diagnostics,
                ..
            }) => Some((*statement_index, diagnostics)),
            _ => None,
        })
        .expect("ResultDone for failing statement 0");
    assert_eq!(rd.0, 0);
    assert!(
        rd.1.iter()
            .any(|d| d.code == "DS4003" && d.cell_index == Some(0)),
        "expected DS4003 mapped to upstream cell 0, got {:?}",
        rd.1
    );
    assert!(
        !rd.1.iter().any(|d| d.code == "DS1085"),
        "runtime error must not be rewritten as DS1085: {:?}",
        rd.1
    );
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: false,
            result_count: 1,
            diagnostics,
            ..
        }) if diagnostics.is_empty()
    )));

    // 6. Empty cell (`""`) in `mode: "cell"` still emits `DS0004` (suppression is only for
    //    `let`-only cells and `mode: "bindings"`).
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-empty-cell".into(),
            path: None,
            cells: vec![Cell::datascript("")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-empty-cell").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: true,
            result_count: 0,
            bindings_count: 0,
            diagnostics,
            ..
        }) if diagnostics.iter().any(|d| d.code == "DS0004")
    )));

    // 7. Cancelling an unknown or already-finished `runId` is a silent no-op.
    send_client(
        &mut ws,
        &WsClientMessage::Cancel {
            run_id: "never-existed".into(),
        },
    )
    .await;
    send_client(
        &mut ws,
        &WsClientMessage::Cancel {
            run_id: "r-empty-cell".into(),
        },
    )
    .await;
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-after-noop-cancel".into(),
            path: None,
            cells: vec![Cell::datascript("let x = 1;")],
            target_cell_index: 0,
            mode: RunMode::Bindings,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-after-noop-cancel").await;
    assert!(
        !frames
            .iter()
            .any(|f| matches!(f, Frame::Json(WsServerMessage::Cancelled { .. }))),
        "unknown/finished cancel must not emit Cancelled: {frames:?}"
    );

    // 8. In-root symlink notebook `path` is rejected with WS `error`.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            root.join("data/orders.csv"),
            root.join("notebooks/link.dsnb"),
        )
        .unwrap();
        send_client(
            &mut ws,
            &WsClientMessage::Run(WsRunRequest {
                run_id: "r-symlink-path".into(),
                path: Some("notebooks/link.dsnb".into()),
                cells: vec![Cell::datascript("let x = 1;")],
                target_cell_index: 0,
                mode: RunMode::Bindings,
                statement_index: None,
                now_micros: None,
                row_limit: None,
            }),
        )
        .await;
        let frames = collect_run(&mut ws, "r-symlink-path").await;
        assert!(matches!(
            &frames[0],
            Frame::Json(WsServerMessage::Error {
                run_id: Some(id),
                ..
            }) if id == "r-symlink-path"
        ));
    }

    server.stop().await;
}

/// Engine that fails inside `Engine::execute` (before yielding a `ResultStream`).
struct FailingStartEngine {
    caps: Capabilities,
}

#[async_trait::async_trait]
impl Engine for FailingStartEngine {
    fn name(&self) -> &str {
        "failing-start"
    }

    fn capabilities(&self) -> &Capabilities {
        &self.caps
    }

    async fn schema_of(
        &self,
        _source: &SourceRef,
        _ctx: &ExecContext,
    ) -> Result<SchemaRef, SourceError> {
        Ok(SlowStreamEngine::schema())
    }

    async fn execute(
        &self,
        _plan: &QueryPlan,
        _ctx: &ExecContext,
    ) -> Result<ResultStream, Diagnostic> {
        Err(Diagnostic::error(
            datascript_diagnostics::codes::DS4002,
            "engine failed to start query",
        ))
    }
}

#[tokio::test]
async fn multiplexed_runs_duplicate_run_id_and_query_start_error() {
    // 1. Concurrent multiplexed runs + duplicate active `runId` rejection.
    let (tmp, root) = setup_workspace();
    let slow = Arc::new(SlowStreamEngine::new());
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("cfg"));
    let server = TestServer::start_with_engine(slow, cfg).await;
    let (cookie, _) = server.sign_in().await;
    let mut ws = server
        .connect_ws(Some(&cookie), Some(&server.origin()))
        .await
        .unwrap();

    for id in ["mux-1", "mux-2"] {
        send_client(
            &mut ws,
            &WsClientMessage::Run(WsRunRequest {
                run_id: id.into(),
                path: None,
                cells: vec![Cell::datascript("from 'data/orders.csv'")],
                target_cell_index: 0,
                mode: RunMode::Cell,
                statement_index: None,
                now_micros: None,
                row_limit: None,
            }),
        )
        .await;
    }

    let mut saw_mux1 = false;
    let mut saw_mux2 = false;
    while !(saw_mux1 && saw_mux2) {
        if let Frame::Batch { header, .. } = recv_frame(&mut ws, Duration::from_secs(5)).await {
            if header.run_id == "mux-1" {
                saw_mux1 = true;
            } else if header.run_id == "mux-2" {
                saw_mux2 = true;
            }
        }
    }

    // Sending a duplicate active `runId` returns `Error` with `runId: None` (naming the colliding
    // id in the message) so a client routing by `runId` never terminates the healthy active run.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "mux-1".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let dup_err = recv_non_watcher_frame(&mut ws, Duration::from_secs(5)).await;
    assert!(
        matches!(
            dup_err,
            Frame::Json(WsServerMessage::Error {
                run_id: None,
                ref error,
            }) if error.contains("mux-1")
        ),
        "expected unattached Error naming `mux-1`, got {dup_err:?}"
    );

    // Fill up to `MAX_CONCURRENT_RUNS` active runs (2 are already running: `mux-1` and `mux-2`),
    // then verify the next run is rejected with `Error { runId: Some(...) }`.
    let mut extra_ids = Vec::new();
    for i in 3..=MAX_CONCURRENT_RUNS {
        let id = format!("mux-{i}");
        send_client(
            &mut ws,
            &WsClientMessage::Run(WsRunRequest {
                run_id: id.clone(),
                path: None,
                cells: vec![Cell::datascript("from 'data/orders.csv'")],
                target_cell_index: 0,
                mode: RunMode::Cell,
                statement_index: None,
                now_micros: None,
                row_limit: None,
            }),
        )
        .await;
        extra_ids.push(id);
    }
    let mut seen_extra = std::collections::HashSet::new();
    while seen_extra.len() < extra_ids.len() {
        if let Frame::Batch { header, .. } = recv_frame(&mut ws, Duration::from_secs(5)).await
            && extra_ids.contains(&header.run_id)
        {
            seen_extra.insert(header.run_id);
        }
    }

    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "mux-overflow".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let overflow_frames = collect_run(&mut ws, "mux-overflow").await;
    assert!(
        matches!(
            &overflow_frames[0],
            Frame::Json(WsServerMessage::Error {
                run_id: Some(id),
                error,
            }) if id == "mux-overflow" && error.contains("too many concurrent runs")
        ),
        "expected concurrency-cap Error, got {overflow_frames:?}"
    );

    // Cancel all active runs cleanly.
    let mut all_ids = vec!["mux-1".to_owned(), "mux-2".to_owned()];
    all_ids.extend(extra_ids);
    for id in all_ids {
        send_client(&mut ws, &WsClientMessage::Cancel { run_id: id.clone() }).await;
        let frame = recv_non_watcher_frame(&mut ws, Duration::from_secs(5)).await;
        assert!(matches!(
            frame,
            Frame::Json(WsServerMessage::Cancelled { ref run_id }) if run_id == &id
        ));
    }
    server.stop().await;

    // 2. Query-start error (`Engine::execute` returns `Err`) reports in `done.diagnostics` with
    //    `resultCount: 0` and `ok: false`.
    let (tmp2, root2) = setup_workspace();
    let fail_engine = Arc::new(FailingStartEngine {
        caps: Capabilities::full(),
    });
    let mut cfg2 = ServerConfig::new(&root2);
    cfg2.config_dir = Some(tmp2.path().join("cfg"));
    let server2 = TestServer::start_with_engine(fail_engine, cfg2).await;
    let (cookie2, _) = server2.sign_in().await;
    let mut ws2 = server2
        .connect_ws(Some(&cookie2), Some(&server2.origin()))
        .await
        .unwrap();

    send_client(
        &mut ws2,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-start-fail".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws2, "r-start-fail").await;
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: false,
            result_count: 0,
            diagnostics,
            ..
        }) if diagnostics.iter().any(|d| d.code == "DS4002")
    )));

    server2.stop().await;
}

#[tokio::test]
async fn m4_16_watcher_suppresses_server_dir_rename_and_delete_but_reports_external_changes() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, client) = server.sign_in().await;
    let origin = server.origin();
    let client_id = "win-m4-16";
    let mut ws = server
        .connect_ws_with_client_id(Some(&cookie), Some(&origin), Some(client_id))
        .await
        .expect("connect ws");

    // Prove the OS recursive watcher is live and drain any pre-watch setup events.
    wait_for_watcher_ready(&root, &mut [&mut ws]).await;

    // 1. Server creates a folder, creates a notebook inside it, renames the file, renames the
    //    folder, and deletes the folder — none of these own mutations should be broadcast.
    let mk = client
        .post(server.url("/api/dir"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, client_id)
        .json(&json!({ "path": "own_dir" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mk.status(), StatusCode::CREATED);

    let mk_file = client
        .post(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, client_id)
        .json(&json!({
            "path": "own_dir/draft.dsnb",
            "cells": [{ "kind": "datascript", "text": "let a = 1;" }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mk_file.status(), StatusCode::CREATED);

    let mv_file = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, client_id)
        .json(&json!({ "from": "own_dir/draft.dsnb", "to": "own_dir/final.dsnb" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mv_file.status(), StatusCode::OK);

    let mv_dir = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, client_id)
        .json(&json!({ "from": "own_dir", "to": "own_dir_renamed" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mv_dir.status(), StatusCode::OK);

    let rm_dir = client
        .delete(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, client_id)
        .query(&[("path", "own_dir_renamed")])
        .send()
        .await
        .unwrap();
    assert_eq!(rm_dir.status(), StatusCode::OK);

    // Wait past the watcher's coalesce window, then write an external marker file.
    tokio::time::sleep(Duration::from_millis(300)).await;
    std::fs::write(root.join("external_marker.ds"), "let ext = 1;\n").unwrap();

    let mut seen_paths = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !rem.is_zero(),
            "timed out waiting for external_marker.ds; seen={seen_paths:?}"
        );
        let frame = recv_frame(&mut ws, rem).await;
        if let Frame::Json(WsServerMessage::WorkspaceChanged(ev)) = frame {
            for change in ev.changes {
                seen_paths.push(change.path);
            }
            if seen_paths.iter().any(|p| p == "external_marker.ds") {
                break;
            }
        }
    }

    for own in [
        "own_dir",
        "own_dir/draft.dsnb",
        "own_dir/final.dsnb",
        "own_dir_renamed",
        "own_dir_renamed/final.dsnb",
    ] {
        assert!(
            !seen_paths.iter().any(|p| p == own),
            "server-initiated path `{own}` must not be broadcast as external; seen={seen_paths:?}"
        );
    }

    server.stop().await;
}

#[tokio::test]
async fn m4_35_multi_window_broadcasts_mutations_to_other_clients_only() {
    // Start with an empty workspace so macOS FSEvents cannot replay pre-watch setup files
    // (`data/`, `notebooks/`, etc.) onto freshly connected WebSockets ahead of the server events.
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspace");
    std::fs::create_dir_all(&root).unwrap();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, client) = server.sign_in().await;
    let origin = server.origin();

    let mut ws_a = server
        .connect_ws_with_client_id(Some(&cookie), Some(&origin), Some("win-a"))
        .await
        .expect("connect ws_a");
    let mut ws_b = server
        .connect_ws_with_client_id(Some(&cookie), Some(&origin), Some("win-b"))
        .await
        .expect("connect ws_b");

    // Prove the OS recursive watcher is live on both sockets before mutations.
    wait_for_watcher_ready(&root, &mut [&mut ws_a, &mut ws_b]).await;

    // 1. Window A creates a folder -> Window B receives `created` for `shared_dir`.
    let mk_dir = client
        .post(server.url("/api/dir"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "win-a")
        .json(&json!({ "path": "shared_dir" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mk_dir.status(), StatusCode::CREATED);

    let ev_dir = recv_workspace_change_matching(&mut ws_b, Duration::from_secs(3), |ev| {
        ev.changes.iter().any(|c| c.path == "shared_dir")
    })
    .await
    .pop()
    .unwrap();
    assert_eq!(ev_dir.changes.len(), 1);
    assert_eq!(ev_dir.changes[0].path, "shared_dir");
    assert_eq!(ev_dir.changes[0].kind, FileChangeKind::Created);

    // 2. Window A creates a notebook inside `shared_dir` -> Window B receives `created` with version.
    let mk_file = client
        .post(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "win-a")
        .json(&json!({
            "path": "shared_dir/draft.dsnb",
            "cells": [{ "kind": "datascript", "text": "let a = 1;" }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mk_file.status(), StatusCode::CREATED);
    let created_entry: serde_json::Value = mk_file.json().await.unwrap();
    let v1 = created_entry["version"].as_str().unwrap().to_owned();

    let ev_create = recv_workspace_change_matching(&mut ws_b, Duration::from_secs(3), |ev| {
        ev.changes.iter().any(|c| c.path == "shared_dir/draft.dsnb")
    })
    .await
    .pop()
    .unwrap();
    assert_eq!(ev_create.changes.len(), 1);
    assert_eq!(ev_create.changes[0].path, "shared_dir/draft.dsnb");
    assert_eq!(ev_create.changes[0].kind, FileChangeKind::Created);
    assert_eq!(ev_create.changes[0].version.as_deref(), Some(v1.as_str()));

    // 3. Window A saves the notebook -> Window B receives `modified` with the new version.
    let put_file = client
        .put(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "win-a")
        .json(&json!({
            "path": "shared_dir/draft.dsnb",
            "expectedVersion": v1,
            "cells": [{ "kind": "datascript", "text": "let a = 2;" }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_file.status(), StatusCode::OK);
    let write_res: WriteResult = put_file.json().await.unwrap();

    let ev_put = recv_workspace_change_matching(&mut ws_b, Duration::from_secs(3), |ev| {
        ev.changes.iter().any(|c| c.path == "shared_dir/draft.dsnb")
    })
    .await
    .pop()
    .unwrap();
    assert_eq!(ev_put.changes.len(), 1);
    assert_eq!(ev_put.changes[0].path, "shared_dir/draft.dsnb");
    assert_eq!(ev_put.changes[0].kind, FileChangeKind::Modified);
    assert_eq!(
        ev_put.changes[0].version.as_deref(),
        Some(write_res.version.as_str())
    );

    // 4. Window A renames the file -> Window B receives `removed` old path + `created` new path.
    let mv_file = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "win-a")
        .json(&json!({ "from": "shared_dir/draft.dsnb", "to": "shared_dir/final.dsnb" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mv_file.status(), StatusCode::OK);

    let ev_mv_file = recv_workspace_change_matching(&mut ws_b, Duration::from_secs(3), |ev| {
        ev.changes.iter().any(|c| c.path == "shared_dir/final.dsnb")
    })
    .await
    .pop()
    .unwrap();
    let mv_summary: Vec<(&str, FileChangeKind, Option<&str>)> = ev_mv_file
        .changes
        .iter()
        .map(|c| (c.path.as_str(), c.kind, c.renamed_from.as_deref()))
        .collect();
    assert_eq!(
        mv_summary,
        vec![
            ("shared_dir/draft.dsnb", FileChangeKind::Removed, None),
            (
                "shared_dir/final.dsnb",
                FileChangeKind::Created,
                Some("shared_dir/draft.dsnb")
            ),
        ]
    );

    // 5. Window A renames the folder -> Window B receives old folder + nested file removed and
    //    new folder + nested file created with `renamedFrom` provenance.
    let mv_dir = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "win-a")
        .json(&json!({ "from": "shared_dir", "to": "moved_dir" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mv_dir.status(), StatusCode::OK);

    let ev_mv_dir = recv_workspace_change_matching(&mut ws_b, Duration::from_secs(3), |ev| {
        ev.changes.iter().any(|c| c.path == "moved_dir")
    })
    .await
    .pop()
    .unwrap();
    let dir_mv_summary: Vec<(&str, FileChangeKind, Option<&str>)> = ev_mv_dir
        .changes
        .iter()
        .map(|c| (c.path.as_str(), c.kind, c.renamed_from.as_deref()))
        .collect();
    assert_eq!(
        dir_mv_summary,
        vec![
            ("moved_dir", FileChangeKind::Created, Some("shared_dir")),
            (
                "moved_dir/final.dsnb",
                FileChangeKind::Created,
                Some("shared_dir/final.dsnb")
            ),
            ("shared_dir", FileChangeKind::Removed, None),
            ("shared_dir/final.dsnb", FileChangeKind::Removed, None),
        ]
    );

    // 6. Window A deletes the folder -> Window B receives `removed` for both file and folder.
    let rm_dir = client
        .delete(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "win-a")
        .query(&[("path", "moved_dir")])
        .send()
        .await
        .unwrap();
    assert_eq!(rm_dir.status(), StatusCode::OK);

    let ev_rm_dir = recv_workspace_change_matching(&mut ws_b, Duration::from_secs(3), |ev| {
        ev.changes
            .iter()
            .any(|c| c.path == "moved_dir" && c.kind == FileChangeKind::Removed)
    })
    .await
    .pop()
    .unwrap();
    let rm_summary: Vec<(&str, FileChangeKind)> = ev_rm_dir
        .changes
        .iter()
        .map(|c| (c.path.as_str(), c.kind))
        .collect();
    assert_eq!(
        rm_summary,
        vec![
            ("moved_dir", FileChangeKind::Removed),
            ("moved_dir/final.dsnb", FileChangeKind::Removed),
        ]
    );

    // 7. Wait past the OS watcher's coalesce window, then write an external marker file on disk.
    //    Both Window A and Window B must receive `external_sync.ds`, while Window A must have
    //    received NONE of its own server mutations.
    tokio::time::sleep(Duration::from_millis(300)).await;
    std::fs::write(root.join("external_sync.ds"), "let ext = 1;\n").unwrap();

    let mut seen_a = Vec::new();
    let deadline_a = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let rem = deadline_a.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !rem.is_zero(),
            "timed out waiting for external_sync.ds on ws_a; seen={seen_a:?}"
        );
        if let Frame::Json(WsServerMessage::WorkspaceChanged(ev)) = recv_frame(&mut ws_a, rem).await
        {
            for c in ev.changes {
                seen_a.push(c.path);
            }
            if seen_a.iter().any(|p| p == "external_sync.ds") {
                break;
            }
        }
    }
    for own in [
        "shared_dir",
        "shared_dir/draft.dsnb",
        "shared_dir/final.dsnb",
        "moved_dir",
        "moved_dir/final.dsnb",
    ] {
        assert!(
            !seen_a.iter().any(|p| p == own),
            "originating client ws_a must not receive its own mutation `{own}`; seen={seen_a:?}"
        );
    }

    let mut seen_b = Vec::new();
    let deadline_b = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let rem = deadline_b.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !rem.is_zero(),
            "timed out waiting for external_sync.ds on ws_b; seen={seen_b:?}"
        );
        if let Frame::Json(WsServerMessage::WorkspaceChanged(ev)) = recv_frame(&mut ws_b, rem).await
        {
            for c in ev.changes {
                seen_b.push(c.path);
            }
            if seen_b.iter().any(|p| p == "external_sync.ds") {
                break;
            }
        }
    }

    server.stop().await;
}

#[tokio::test]
async fn m4_35_headerless_mutation_broadcasts_to_unnamed_ws_client() {
    // Use an empty workspace and create the target file via the server API before connecting the
    // WebSocket so macOS FSEvents cannot replay pre-watch disk writes ahead of the DELETE event.
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspace");
    std::fs::create_dir_all(&root).unwrap();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, client) = server.sign_in().await;
    let origin = server.origin();

    let create = client
        .post(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({
            "path": "script_target.dsnb",
            "cells": [{ "kind": "datascript", "text": "print 1" }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create.status(), StatusCode::CREATED);

    // Connect a WebSocket without `?clientId=`.
    let mut ws = server
        .connect_ws(Some(&cookie), Some(&origin))
        .await
        .expect("connect unnamed ws");

    // Send a DELETE without `X-DataScript-Client-Id` (e.g. an external script/curl caller).
    let rm = client
        .delete(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .query(&[("path", "script_target.dsnb")])
        .send()
        .await
        .unwrap();
    assert_eq!(rm.status(), StatusCode::OK);

    // The unnamed socket must still receive the `removed` event (None != None for suppression).
    let ev = recv_workspace_change_matching(&mut ws, Duration::from_secs(3), |ev| {
        ev.changes
            .iter()
            .any(|c| c.path == "script_target.dsnb" && c.kind == FileChangeKind::Removed)
    })
    .await
    .pop()
    .unwrap();
    assert_eq!(ev.changes.len(), 1);
    assert_eq!(ev.changes[0].path, "script_target.dsnb");
    assert_eq!(ev.changes[0].kind, FileChangeKind::Removed);
    assert_eq!(ev.changes[0].renamed_from, None);

    server.stop().await;
}

#[tokio::test]
async fn m4_37_patch_file_emits_rename_provenance_for_nested_and_large_folder_renames() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspace");
    std::fs::create_dir_all(root.join("reports/q4")).unwrap();
    std::fs::write(root.join("reports/q4/sales.dsnb"), "```ds\nprint 1\n```\n").unwrap();

    // Populate a large folder (> 128 editable files -> > 256 total removed+created paths) so
    // renaming it exercises the `rescan: true` top-level folder provenance fallback.
    std::fs::create_dir_all(root.join("big_dir")).unwrap();
    for i in 0..135 {
        std::fs::write(
            root.join(format!("big_dir/nb_{i:03}.dsnb")),
            "```ds\nprint 1\n```\n",
        )
        .unwrap();
    }

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, client) = server.sign_in().await;
    let origin = server.origin();

    let mut ws_a = server
        .connect_ws_with_client_id(Some(&cookie), Some(&origin), Some("win-a"))
        .await
        .expect("connect ws_a");
    let mut ws_b = server
        .connect_ws_with_client_id(Some(&cookie), Some(&origin), Some("win-b"))
        .await
        .expect("connect ws_b");

    // Prove the OS watcher is live and drain any pre-watch setup events (including `big_dir`).
    wait_for_watcher_ready(&root, &mut [&mut ws_a, &mut ws_b]).await;

    // 1. Nested folder rename emits `renamedFrom` on the folder, nested subfolder, and editable file.
    let mv_nested = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "win-a")
        .json(&json!({ "from": "reports", "to": "archive_reports" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mv_nested.status(), StatusCode::OK);

    let ev_nested = recv_workspace_change_matching(&mut ws_b, Duration::from_secs(3), |ev| {
        ev.changes.iter().any(|c| c.path == "archive_reports")
    })
    .await
    .pop()
    .unwrap();
    assert!(!ev_nested.rescan);
    let nested_summary: Vec<(&str, FileChangeKind, Option<&str>, bool)> = ev_nested
        .changes
        .iter()
        .map(|c| {
            (
                c.path.as_str(),
                c.kind,
                c.renamed_from.as_deref(),
                c.version.is_some(),
            )
        })
        .collect();
    assert_eq!(
        nested_summary,
        vec![
            (
                "archive_reports",
                FileChangeKind::Created,
                Some("reports"),
                false
            ),
            (
                "archive_reports/q4",
                FileChangeKind::Created,
                Some("reports/q4"),
                false
            ),
            (
                "archive_reports/q4/sales.dsnb",
                FileChangeKind::Created,
                Some("reports/q4/sales.dsnb"),
                true
            ),
            ("reports", FileChangeKind::Removed, None, false),
            ("reports/q4", FileChangeKind::Removed, None, false),
            (
                "reports/q4/sales.dsnb",
                FileChangeKind::Removed,
                None,
                false
            ),
        ]
    );

    // 2. Large folder rename (> 256 paths) sets `rescan: true` while preserving top-level folder
    //    provenance so other windows can remap open tabs before rescanning.
    let mv_big = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "win-a")
        .json(&json!({ "from": "big_dir", "to": "renamed_big_dir" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mv_big.status(), StatusCode::OK);

    let ev_big = recv_workspace_change_matching(&mut ws_b, Duration::from_secs(3), |ev| {
        ev.rescan && ev.changes.iter().any(|c| c.path == "renamed_big_dir")
    })
    .await
    .pop()
    .unwrap();
    assert!(ev_big.rescan);
    let big_summary: Vec<(&str, FileChangeKind, Option<&str>)> = ev_big
        .changes
        .iter()
        .map(|c| (c.path.as_str(), c.kind, c.renamed_from.as_deref()))
        .collect();
    assert_eq!(
        big_summary,
        vec![
            ("big_dir", FileChangeKind::Removed, None),
            ("renamed_big_dir", FileChangeKind::Created, Some("big_dir")),
        ]
    );

    // Verify originating client `ws_a` stays suppressed for its own folder renames by writing an
    // external sentinel file in `root` and inspecting every `workspaceChanged` delivered up to it.
    std::fs::write(root.join("m4_37_sentinel.txt"), "fence\n").unwrap();
    let seen_a = recv_workspace_change_matching(&mut ws_a, Duration::from_secs(5), |ev| {
        ev.changes.iter().any(|c| c.path == "m4_37_sentinel.txt")
    })
    .await;
    let leaked_own: Vec<_> = seen_a
        .iter()
        .flat_map(|e| &e.changes)
        .filter(|c| {
            c.path == "archive_reports"
                || c.path.starts_with("archive_reports/")
                || c.path == "renamed_big_dir"
                || c.path.starts_with("renamed_big_dir/")
                || c.path == "big_dir"
                || c.path.starts_with("big_dir/")
        })
        .collect();
    assert!(
        leaked_own.is_empty(),
        "originating client ws_a must not receive its own folder renames; saw: {leaked_own:?}"
    );

    server.stop().await;
}

#[tokio::test]
async fn ws_zero_row_query_validation_malformed_client_id_ping_pong_and_arrow_type() {
    let (tmp, root) = setup_workspace();
    // Copy the shared `types.parquet` fixture (which includes a projection-only `Binary` column
    // `bin`) into the workspace to verify `arrowType: Some("Binary")` on WS `ResultStarted`.
    let types_parquet =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/data/types.parquet");
    std::fs::copy(&types_parquet, root.join("data/types.parquet")).unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, client) = server.sign_in().await;
    let origin = server.origin();

    // Connect with a malformed `?clientId=bad/id` (slash is invalid -> normalized to `None`).
    let mut ws = server
        .connect_ws_with_client_id(Some(&cookie), Some(&origin), Some("bad/id"))
        .await
        .expect("malformed clientId should still connect as unnamed client");

    // 1. Ping/Pong control frames work and keep the connection healthy.
    ws.send(WsMsg::Ping(b"ds-ping".to_vec().into()))
        .await
        .unwrap();
    let pong_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let rem = pong_deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!rem.is_zero(), "timed out waiting for WS Pong");
        match tokio::time::timeout(rem, ws.next())
            .await
            .expect("pong timeout")
            .expect("ws closed")
            .expect("ws err")
        {
            WsMsg::Pong(payload) => {
                assert_eq!(payload.as_ref(), b"ds-ping");
                break;
            }
            WsMsg::Text(_) => continue, // ignore any stray workspaceChanged
            other => panic!("unexpected frame while awaiting Pong: {other:?}"),
        }
    }
    // Unsolicited client Pong is silently accepted.
    ws.send(WsMsg::Pong(b"unsolicited".to_vec().into()))
        .await
        .unwrap();

    // 2. Malformed `?clientId=bad/id` normalized to `None`: a server mutation sent with
    //    `X-DataScript-Client-Id: bad/id` (also normalized to `None`) IS still delivered.
    let mk = client
        .post(server.url("/api/dir"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "bad/id")
        .json(&json!({ "path": "malformed_cid_dir" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mk.status(), StatusCode::CREATED);
    let ev = recv_workspace_change_matching(&mut ws, Duration::from_secs(3), |ev| {
        ev.changes.iter().any(|c| c.path == "malformed_cid_dir")
    })
    .await
    .pop()
    .unwrap();
    let created = ev
        .changes
        .iter()
        .find(|c| c.path == "malformed_cid_dir")
        .unwrap();
    assert_eq!(created.kind, FileChangeKind::Created);

    // 3. 0-row query (`where false`) -> `ResultStarted` with columns, 0 binary batch frames,
    //    `ResultDone { rows: 0, truncated: false, diagnostics: [] }`, `Done { ok: true }`.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-zero-rows".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv' | where false")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-zero-rows").await;
    let batch_count = frames
        .iter()
        .filter(|f| matches!(f, Frame::Batch { .. }))
        .count();
    assert_eq!(
        batch_count, 0,
        "0-row query must emit 0 binary batch frames"
    );
    let started_cols = frames
        .iter()
        .find_map(|f| match f {
            Frame::Json(WsServerMessage::ResultStarted { columns, .. }) => Some(columns),
            _ => None,
        })
        .expect("ResultStarted");
    let col_names: Vec<&str> = started_cols.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(col_names, ["order_id", "customer_id", "amount"]);
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::ResultDone {
            rows: 0,
            truncated: false,
            diagnostics,
            ..
        }) if diagnostics.is_empty()
    )));
    assert!(frames.iter().any(|f| matches!(
        f,
        Frame::Json(WsServerMessage::Done {
            ok: true,
            result_count: 1,
            ..
        })
    )));

    // 4. Empty and whitespace-only `runId` -> `Error { run_id: None, ... }`.
    for bad_run_id in ["", "   "] {
        send_client(
            &mut ws,
            &WsClientMessage::Run(WsRunRequest {
                run_id: bad_run_id.into(),
                path: None,
                cells: vec![Cell::datascript("from 'data/orders.csv' | take 1")],
                target_cell_index: 0,
                mode: RunMode::Cell,
                statement_index: None,
                now_micros: None,
                row_limit: None,
            }),
        )
        .await;
        let frames = collect_run(&mut ws, bad_run_id).await;
        assert!(
            matches!(
                &frames[0],
                Frame::Json(WsServerMessage::Error {
                    run_id: None,
                    error,
                }) if error.contains("runId")
            ),
            "expected runId Error for `{bad_run_id}`, got {frames:?}"
        );
    }

    // 5. `RunMode::Bindings` with `statementIndex: Some(0)` -> `Error { run_id: Some(...), ... }`.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-bindings-stmt-idx".into(),
            path: None,
            cells: vec![Cell::datascript("let x = 1;")],
            target_cell_index: 0,
            mode: RunMode::Bindings,
            statement_index: Some(0),
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let frames = collect_run(&mut ws, "r-bindings-stmt-idx").await;
    assert!(
        matches!(
            &frames[0],
            Frame::Json(WsServerMessage::Error {
                run_id: Some(id),
                error,
            }) if id == "r-bindings-stmt-idx" && error.contains("statementIndex")
        ),
        "expected statementIndex Error, got {frames:?}"
    );

    // 6. Projection-only Arrow column (`Binary` in `types.parquet`) serializes `"arrowType"` on
    //    `ResultStarted` while mapped DataScript columns omit `"arrowType"`.
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-arrow-type".into(),
            path: None,
            cells: vec![Cell::datascript(
                "from 'data/types.parquet' | project id, bin | take 1",
            )],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: None,
        }),
    )
    .await;
    let mut saw_result_started_json = false;
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("timeout")
            .expect("ws closed")
            .expect("ws err");
        if let WsMsg::Text(text) = msg {
            let val: serde_json::Value = serde_json::from_str(&text).unwrap();
            match val["type"].as_str() {
                Some("resultStarted") if val["runId"] == "r-arrow-type" => {
                    let cols = val["columns"].as_array().unwrap();
                    let id_col = cols.iter().find(|c| c["name"] == "id").unwrap();
                    assert_eq!(id_col["type"], "long");
                    assert!(id_col.get("arrowType").is_none(), "{id_col}");
                    let bin_col = cols.iter().find(|c| c["name"] == "bin").unwrap();
                    assert_eq!(bin_col["type"], "Binary");
                    assert_eq!(bin_col["arrowType"], "Binary");
                    saw_result_started_json = true;
                }
                Some("done") if val["runId"] == "r-arrow-type" => {
                    assert_eq!(val["ok"], true);
                    break;
                }
                _ => {}
            }
        }
    }
    assert!(saw_result_started_json);

    server.stop().await;
}

/// Engine that floods a WebSocket's outbound buffer with large batches until `stop` is signalled,
/// deterministically backpressuring `writer_task` so `workspace_events` lags past capacity 64.
struct BackpressureFloodEngine {
    caps: Capabilities,
    batches_emitted: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
}

#[async_trait::async_trait]
impl Engine for BackpressureFloodEngine {
    fn name(&self) -> &str {
        "backpressure-flood"
    }

    fn capabilities(&self) -> &Capabilities {
        &self.caps
    }

    async fn schema_of(
        &self,
        _source: &SourceRef,
        _ctx: &ExecContext,
    ) -> Result<SchemaRef, SourceError> {
        Ok(Arc::new(Schema::new(vec![Field::new(
            "payload",
            DataType::Utf8,
            false,
        )])))
    }

    async fn execute(
        &self,
        plan: &QueryPlan,
        _ctx: &ExecContext,
    ) -> Result<ResultStream, Diagnostic> {
        let schema = plan.output_schema.clone();
        // ~256 KiB per single-row batch so TCP send/recv buffers + 64-slot mpsc channel fill fast.
        let big = "x".repeat(256 * 1024);
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![big.as_str()]))],
        )
        .unwrap();
        let emitted = Arc::clone(&self.batches_emitted);
        let stop = Arc::clone(&self.stop);
        let stream = futures::stream::unfold(
            (batch, emitted, stop),
            |(batch, emitted, stop)| async move {
                if stop.load(Ordering::SeqCst) {
                    return None;
                }
                emitted.fetch_add(1, Ordering::SeqCst);
                Some((Ok(batch.clone()), (batch, emitted, stop)))
            },
        );
        Ok(ResultStream {
            schema,
            batches: Box::pin(stream),
        })
    }
}

#[tokio::test]
async fn ws_slow_subscriber_lagging_past_workspace_events_capacity_receives_rescan() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspace");
    std::fs::create_dir_all(&root).unwrap();

    let batches_emitted = Arc::new(AtomicUsize::new(0));
    let stop_flood = Arc::new(AtomicBool::new(false));
    let engine = Arc::new(BackpressureFloodEngine {
        caps: Capabilities::full(),
        batches_emitted: Arc::clone(&batches_emitted),
        stop: Arc::clone(&stop_flood),
    });
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("cfg"));
    let server = TestServer::start_with_engine(engine, cfg).await;
    let (cookie, client) = server.sign_in().await;
    let origin = server.origin();

    let mut ws = server
        .connect_ws_with_client_id(Some(&cookie), Some(&origin), Some("slow-client"))
        .await
        .expect("connect slow ws");

    // Start flooding `ws` WITHOUT reading from `ws`, until `writer_task` blocks inside
    // `ws_tx.send().await` (detected when `batches_emitted` stops advancing).
    send_client(
        &mut ws,
        &WsClientMessage::Run(WsRunRequest {
            run_id: "r-flood".into(),
            path: None,
            cells: vec![Cell::datascript("from 'data/orders.csv'")],
            target_cell_index: 0,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: None,
            row_limit: Some(100_000),
        }),
    )
    .await;

    // Wait until the flood has started emitting and then stalled on TCP/mpsc backpressure.
    let stall_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut last_count = 0usize;
    let mut stable_ticks = 0usize;
    loop {
        assert!(
            tokio::time::Instant::now() < stall_deadline,
            "timed out waiting for writer_task backpressure (batches_emitted={last_count})"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
        let cur = batches_emitted.load(Ordering::SeqCst);
        if cur > 64 && cur == last_count {
            stable_ticks += 1;
            if stable_ticks >= 5 {
                break;
            }
        } else {
            stable_ticks = 0;
            last_count = cur;
        }
    }

    // While `writer_task` is blocked in `ws_tx.send`, publish > WORKSPACE_EVENTS_CAPACITY (64)
    // workspace events via another client's `POST /api/dir` requests -> guaranteed `RecvError::Lagged`.
    for i in 0..96 {
        let resp = client
            .post(server.url("/api/dir"))
            .header(ORIGIN, &origin)
            .header(CLIENT_ID_HEADER, "other-client")
            .json(&json!({ "path": format!("lag_dir_{i:03}") }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
    }

    // End the flood and drain `ws` until we observe the lagged `WorkspaceChanged { changes: [], rescan: true }`.
    stop_flood.store(true, Ordering::SeqCst);

    let mut saw_lag_rescan = false;
    let drain_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !saw_lag_rescan {
        let rem = drain_deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !rem.is_zero(),
            "timed out waiting for lagged WorkspaceChanged {{ changes: [], rescan: true }}"
        );
        let msg = tokio::time::timeout(rem, ws.next())
            .await
            .expect("drain timeout")
            .expect("ws closed")
            .expect("ws err");
        if let WsMsg::Text(text) = msg
            && let Ok(WsServerMessage::WorkspaceChanged(ev)) = serde_json::from_str(&text)
            && ev.rescan
            && ev.changes.is_empty()
        {
            saw_lag_rescan = true;
        }
    }
    assert!(saw_lag_rescan);

    server.stop().await;
}

#[tokio::test]
async fn partial_folder_delete_returns_409_envelope_and_broadcasts_partial_removed_events() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("workspace");
    std::fs::create_dir_all(root.join("partial_target/sub_a")).unwrap();
    std::fs::create_dir_all(root.join("partial_target/sub_b")).unwrap();
    std::fs::write(
        root.join("partial_target/sub_a/a.dsnb"),
        "```ds\nlet a = 1;\n```\n",
    )
    .unwrap();
    let blocked_file = root.join("partial_target/sub_b/b.dsnb");
    std::fs::write(&blocked_file, "```ds\nlet b = 2;\n```\n").unwrap();

    // Prevent unlinking `partial_target/sub_b/b.dsnb` during phase 2 while allowing phase 1
    // (`verify_safe_folder_tree`) to inspect the folder and allowing `partial_target/sub_a` to
    // be deleted first:
    // - Unix: remove write bit on `sub_b` (`0o555`, readable & searchable, not unlinked).
    // - Windows: hold an open file handle on `sub_b/b.dsnb` without `FILE_SHARE_DELETE`.
    #[cfg(unix)]
    struct RestoreDirMode(PathBuf);
    #[cfg(unix)]
    impl Drop for RestoreDirMode {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
        }
    }
    #[cfg(unix)]
    let _restore_sub_b = {
        use std::os::unix::fs::PermissionsExt;
        let sub_b_dir = root.join("partial_target/sub_b");
        std::fs::set_permissions(&sub_b_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let guard = RestoreDirMode(sub_b_dir.clone());
        // Skip cleanly if running as root where mode 0o555 still permits unlink.
        let probe = sub_b_dir.join(".root_probe");
        if std::fs::write(&probe, b"").is_ok() {
            let _ = std::fs::remove_file(&probe);
            return;
        }
        guard
    };
    #[cfg(windows)]
    let lock_handle = {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&blocked_file)
            .unwrap()
    };

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let (cookie, client) = server.sign_in().await;
    let origin = server.origin();

    let mut ws_other = server
        .connect_ws_with_client_id(Some(&cookie), Some(&origin), Some("win-other"))
        .await
        .expect("connect ws_other");

    let resp = client
        .delete(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .header(CLIENT_ID_HEADER, "win-origin")
        .query(&[("path", "partial_target")])
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(body["partial"], json!(true), "{body}");
    assert!(
        body["error"]
            .as_str()
            .is_some_and(|s| s.contains("partially deleted")),
        "{body}"
    );
    let deleted: Vec<&str> = body["deleted"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(
        deleted,
        ["partial_target/sub_a/a.dsnb", "partial_target/sub_a"]
    );
    let remaining: Vec<&str> = body["remaining"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(remaining.contains(&"partial_target"), "{remaining:?}");
    assert!(remaining.contains(&"partial_target/sub_b"), "{remaining:?}");
    assert!(
        remaining.contains(&"partial_target/sub_b/b.dsnb"),
        "{remaining:?}"
    );

    // Other connected window receives `Removed` events for the already-deleted entries.
    let ev = recv_workspace_change_matching(&mut ws_other, Duration::from_secs(3), |ev| {
        ev.changes
            .iter()
            .any(|c| c.path == "partial_target/sub_a/a.dsnb" && c.kind == FileChangeKind::Removed)
    })
    .await
    .pop()
    .unwrap();
    let ws_paths: Vec<(&str, FileChangeKind)> = ev
        .changes
        .iter()
        .map(|c| (c.path.as_str(), c.kind))
        .collect();
    assert_eq!(
        ws_paths,
        vec![
            ("partial_target/sub_a", FileChangeKind::Removed),
            ("partial_target/sub_a/a.dsnb", FileChangeKind::Removed),
        ]
    );

    server.stop().await;

    #[cfg(unix)]
    drop(_restore_sub_b);
    #[cfg(windows)]
    drop(lock_handle);
}

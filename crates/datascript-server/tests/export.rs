//! Integration tests for two-step zero-buffering streaming export (`POST /api/export` →
//! `GET /api/export/{ticket}`) and `exportFailed` WebSocket events (M4-14 acceptance criteria).

use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use datascript_compiler::ir::QueryPlan;
use datascript_compiler::{Capabilities, Cell, SourceError, SourceRef, StitchedProgram};
use datascript_datafusion::DataFusionEngine;
use datascript_diagnostics::codes::{DS4002, DS4003};
use datascript_diagnostics::{Diagnostic, Severity, Span};
use datascript_engine::{Engine, ExecContext, ResultStream, Session, SystemClock};
use datascript_server::{
    ApiError, BoundServer, DEFAULT_ROW_LIMIT, EXPORT_FORMATS, ExportDiagnosticsResponse,
    ExportTicketResponse, MAX_DOCUMENT_JSON_BODY_BYTES, ServerConfig, WorkspaceInfo,
    WsServerMessage,
};
use futures::Stream;
use futures::StreamExt;
use reqwest::header::{
    CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE, COOKIE, ORIGIN, SET_COOKIE,
};
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

type WsConn = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct TestServer {
    port: u16,
    launch_url: String,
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
        let launch_url = bound.launch_url();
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
            launch_url,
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

    /// Signs in once via `GET /?token=...` and returns `(cookie_header, no_redirect_client)`.
    async fn sign_in_cookie(&self) -> String {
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
        raw.split(';').next().unwrap().to_string()
    }

    async fn connect_ws(&self, cookie: &str) -> WsConn {
        let mut req = self.ws_url().into_client_request().unwrap();
        req.headers_mut()
            .insert("cookie", HeaderValue::from_str(cookie).unwrap());
        req.headers_mut()
            .insert("origin", HeaderValue::from_str(&self.origin()).unwrap());
        let (ws, _) = connect_async(req).await.expect("connect ws");
        ws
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
        "order_id,customer_id,amount,timestamp\n\
         o-1,c-1,120.5,2024-01-01T00:00:00Z\n\
         o-2,c-2,45.0,2024-01-10T00:00:00Z\n\
         o-3,c-1,300.0,2024-01-20T00:00:00Z\n",
    )
    .unwrap();
    std::fs::write(dir.path().join("outside.csv"), "secret\n42\n").unwrap();
    (dir, root)
}

#[tokio::test]
async fn info_reports_streaming_export_and_v1_formats() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("config")).await;
    let cookie = server.sign_in_cookie().await;
    let client = Client::new();

    let resp = client
        .get(server.url("/api/info"))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let info: WorkspaceInfo = resp.json().await.unwrap();
    assert!(info.capabilities.streaming_export);
    assert_eq!(
        info.capabilities.export_formats,
        EXPORT_FORMATS
            .iter()
            .map(|s| (*s).to_owned())
            .collect::<Vec<_>>()
    );
    assert_eq!(info.capabilities.export_formats, vec!["csv", "ndjson"]);

    server.stop().await;
}

#[tokio::test]
async fn export_reuses_snapshot_now_micros_and_statement_index_ignoring_broken_neighbour() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("config")).await;
    let cookie = server.sign_in_cookie().await;
    let client = Client::new();

    // Fixed `nowMicros`: 2024-01-15T00:00:00Z = 1_705_276_800_000_000 us.
    // `ago(10d)` is 2024-01-05T00:00:00Z, so o-2 (Jan 10) and o-3 (Jan 20) match, o-1 (Jan 1) does not.
    let fixed_now_micros: i64 = 1_705_276_800_000_000;

    // Cell 1 defines an upstream `let` (used) and an unused broken upstream `let` (must NOT block).
    // Cell 2 has:
    //   - local `let min_amt = 10;`
    //   - query 0: broken neighbouring query (`unknown_col`)
    //   - query 1: valid query using `orders`, `min_amt`, `now()`, `ago(10d)`
    //   - query 2: another broken neighbouring query (`missing.csv`)
    let cells = vec![
        Cell::markdown("# Revenue"),
        Cell::datascript(
            "let orders = from '../data/orders.csv';\nlet unused_broken = from '../data/nope.csv';",
        ),
        Cell::datascript(
            "let min_amt = 10.0;\n\
             from orders | where unknown_col > 0;\n\
             from orders | where timestamp >= ago(10d) and amount >= min_amt | extend snapshot_now = now() | project order_id, amount, snapshot_now | sort by order_id asc;\n\
             from '../data/missing.csv'",
        ),
    ];

    let post_resp = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/sales.dsnb",
            "cells": cells,
            "targetCellIndex": 2,
            "statementIndex": 1,
            "nowMicros": fixed_now_micros,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_resp.status(), StatusCode::OK);
    let ticket_resp: ExportTicketResponse = post_resp.json().await.unwrap();
    assert!(ticket_resp.url.starts_with("/api/export/"));
    assert_eq!(ticket_resp.format, "csv");
    assert_eq!(ticket_resp.filename, "sales-2.csv");
    assert!(!ticket_resp.export_id.is_empty());

    let dl_resp = client
        .get(server.url(&ticket_resp.url))
        .header(COOKIE, &cookie)
        .header("sec-fetch-site", "same-origin")
        .send()
        .await
        .unwrap();
    assert_eq!(dl_resp.status(), StatusCode::OK);
    assert_eq!(
        dl_resp
            .headers()
            .get(CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap(),
        "text/csv; charset=utf-8"
    );
    assert_eq!(
        dl_resp
            .headers()
            .get(CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap(),
        "attachment; filename=\"sales-2.csv\""
    );
    assert!(
        dl_resp.headers().get(CONTENT_LENGTH).is_none(),
        "streaming export must not buffer to compute Content-Length"
    );
    let body = dl_resp.text().await.unwrap();
    assert_eq!(
        body,
        "order_id,amount,snapshot_now\n\
         o-2,45.0,2024-01-15T00:00:00Z\n\
         o-3,300.0,2024-01-15T00:00:00Z\n"
    );

    // Ticket is one-shot: replaying returns 404.
    let replay = client
        .get(server.url(&ticket_resp.url))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn export_auth_origin_sec_fetch_site_session_binding_and_replay() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("config")).await;
    let cookie_a = server.sign_in_cookie().await;
    let cookie_b = server.sign_in_cookie().await;
    assert_ne!(cookie_a, cookie_b);
    let client = Client::new();

    let payload = json!({
        "cells": [Cell::datascript("from 'data/orders.csv' | sort by order_id asc")],
        "targetCellIndex": 0,
        "statementIndex": 0,
        "format": "ndjson",
    });

    // POST without cookie -> 401.
    let no_cookie = client
        .post(server.url("/api/export"))
        .header(ORIGIN, server.origin())
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(no_cookie.status(), StatusCode::UNAUTHORIZED);

    // POST without Origin -> 403.
    let no_origin = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie_a)
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(no_origin.status(), StatusCode::FORBIDDEN);

    // POST with wrong Origin -> 403.
    let bad_origin = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie_a)
        .header(ORIGIN, "http://evil.example")
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status(), StatusCode::FORBIDDEN);

    // Mint valid ticket under session A.
    let minted: ExportTicketResponse = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie_a)
        .header(ORIGIN, server.origin())
        .json(&payload)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // GET without cookie -> 401 (does NOT consume ticket).
    let dl_no_cookie = client.get(server.url(&minted.url)).send().await.unwrap();
    assert_eq!(dl_no_cookie.status(), StatusCode::UNAUTHORIZED);

    // GET with cross-site Sec-Fetch-Site -> 403 (does NOT consume ticket).
    let dl_cross_site = client
        .get(server.url(&minted.url))
        .header(COOKIE, &cookie_a)
        .header("sec-fetch-site", "cross-site")
        .send()
        .await
        .unwrap();
    assert_eq!(dl_cross_site.status(), StatusCode::FORBIDDEN);

    // GET under a different session cookie -> 404 (does NOT consume session A's ticket).
    let dl_other_session = client
        .get(server.url(&minted.url))
        .header(COOKIE, &cookie_b)
        .send()
        .await
        .unwrap();
    assert_eq!(dl_other_session.status(), StatusCode::NOT_FOUND);

    // Session A with absent Sec-Fetch-Site still succeeds!
    let dl_ok = client
        .get(server.url(&minted.url))
        .header(COOKIE, &cookie_a)
        .send()
        .await
        .unwrap();
    assert_eq!(dl_ok.status(), StatusCode::OK);
    let body = dl_ok.text().await.unwrap();
    assert_eq!(body.lines().count(), 3);

    // Second GET returns 404.
    let dl_replay = client
        .get(server.url(&minted.url))
        .header(COOKIE, &cookie_a)
        .send()
        .await
        .unwrap();
    assert_eq!(dl_replay.status(), StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn export_check_missing_source_sandbox_and_upstream_errors_return_diagnostics_with_no_ticket()
{
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("config")).await;
    let cookie = server.sign_in_cookie().await;
    let client = Client::new();

    // 1. Check error (unknown column -> DS1001, 422).
    let resp = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": [Cell::datascript("from 'data/orders.csv' | project bogus_col")],
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let raw: serde_json::Value = resp.json().await.unwrap();
    assert!(raw.get("url").is_none());
    let report: ExportDiagnosticsResponse = serde_json::from_value(raw).unwrap();
    assert_eq!(report.version, 1);
    assert!(report.diagnostics.iter().any(|d| d.code == "DS1001"));

    // 2. Missing source (DS3001 -> 404).
    let resp = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": [Cell::datascript("from 'data/does_not_exist.csv'")],
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    let report: ExportDiagnosticsResponse = resp.json().await.unwrap();
    assert!(report.diagnostics.iter().any(|d| d.code == "DS3001"));

    // 3. Sandbox escape (DS3007 -> 403).
    let resp = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": [Cell::datascript("from '../outside.csv'")],
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    let report: ExportDiagnosticsResponse = resp.json().await.unwrap();
    assert!(report.diagnostics.iter().any(|d| d.code == "DS3007"));

    // 4. Used broken upstream `let` (DS1085 -> 422, Execute branch via `start_cell`).
    let resp = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": [
                Cell::datascript("let bad = from 'data/orders.csv' | where nope > 0;"),
                Cell::datascript("from bad | take 5"),
            ],
            "targetCellIndex": 1,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let report: ExportDiagnosticsResponse = resp.json().await.unwrap();
    assert!(report.diagnostics.iter().any(|d| d.code == "DS1085"));

    // 5. Unsplit upstream cell syntax error (`CellRunPlan::CheckOnly` branch -> DS1085, 422).
    let resp = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": [
                Cell::datascript("/* unclosed block comment"),
                Cell::datascript("from 'data/orders.csv'"),
            ],
            "targetCellIndex": 1,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let report: ExportDiagnosticsResponse = resp.json().await.unwrap();
    assert!(report.diagnostics.iter().any(|d| d.code == "DS1085"));

    // 6. Unsupported format -> 400 ApiError.
    let resp = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": [Cell::datascript("from 'data/orders.csv'")],
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "parquet",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    server.stop().await;
}

#[tokio::test]
async fn export_streams_multi_batch_uncapped_csv_and_ndjson_past_row_limit_row_for_row() {
    let (tmp, root) = setup_workspace();

    // Generate 10,250 rows (> default 10,000 row_limit and > 1 default 8,192-row DataFusion batch),
    // including quotes, commas, nulls, and decimals to verify exact writer output.
    let total_rows = DEFAULT_ROW_LIMIT + 250;
    let mut csv_in = String::from("id,label,amount\n");
    for i in 1..=total_rows {
        let label = match i % 4 {
            0 => String::new(),
            1 => format!("\"a, \"\"b\"\" {i}\""),
            _ => format!("row-{i}"),
        };
        let amount = if i % 5 == 0 {
            String::new()
        } else {
            format!("{}.25", i % 997)
        };
        csv_in.push_str(&format!("{i},{label},{amount}\n"));
    }
    std::fs::write(root.join("data/big.csv"), &csv_in).unwrap();

    let server = TestServer::start(&root, tmp.path().join("config")).await;
    let cookie = server.sign_in_cookie().await;
    let client = Client::new();

    let cells = vec![Cell::datascript("from 'data/big.csv' | sort by id asc")];

    // 1. Export CSV and compare row-for-row against all `total_rows` rows.
    let csv_ticket: ExportTicketResponse = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": cells,
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let csv_body = client
        .get(server.url(&csv_ticket.url))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(csv_body, csv_in);

    // 2. Export NDJSON and compare every row object field-by-field.
    let ndjson_ticket: ExportTicketResponse = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": cells,
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "ndjson",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let ndjson_resp = client
        .get(server.url(&ndjson_ticket.url))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(ndjson_resp.status(), StatusCode::OK);
    assert_eq!(
        ndjson_resp
            .headers()
            .get(CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap(),
        "application/x-ndjson; charset=utf-8"
    );
    let ndjson_body = ndjson_resp.text().await.unwrap();
    let lines: Vec<&str> = ndjson_body.lines().collect();
    assert_eq!(lines.len(), total_rows);

    for (idx, line) in lines.iter().enumerate() {
        let i = idx + 1;
        let obj: serde_json::Value =
            serde_json::from_str(line).unwrap_or_else(|e| panic!("line {i} invalid JSON: {e}"));
        assert_eq!(obj["id"], json!(i as i64));
        let expected_label = match i % 4 {
            0 => serde_json::Value::Null,
            1 => json!(format!("a, \"b\" {i}")),
            _ => json!(format!("row-{i}")),
        };
        assert_eq!(obj["label"], expected_label, "mismatch on row {i}");
        let expected_amount = if i % 5 == 0 {
            serde_json::Value::Null
        } else {
            json!((i % 997) as f64 + 0.25)
        };
        assert_eq!(obj["amount"], expected_amount, "amount mismatch on row {i}");
    }

    // 3. Empty (0-row) result: CSV writes header only, NDJSON writes empty body.
    let empty_cells = vec![Cell::datascript("from 'data/orders.csv' | where false")];
    let empty_csv_ticket: ExportTicketResponse = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": empty_cells,
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let empty_csv = client
        .get(server.url(&empty_csv_ticket.url))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(empty_csv, "order_id,customer_id,amount,timestamp\n");

    let empty_ndjson_ticket: ExportTicketResponse = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": empty_cells,
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "ndjson",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let empty_ndjson = client
        .get(server.url(&empty_ndjson_ticket.url))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(empty_ndjson, "");

    server.stop().await;
}

/// Tracks `MockBatchStream` lifecycle timestamps and notifies waiters immediately on drop.
#[derive(Default)]
struct DropTracker {
    count: AtomicUsize,
    created_at: Mutex<Option<Instant>>,
    dropped_at: Mutex<Option<Instant>>,
    notify: tokio::sync::Notify,
}

impl DropTracker {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn record_created(&self) {
        *self.created_at.lock().unwrap() = Some(Instant::now());
    }

    fn record_dropped(&self) {
        *self.dropped_at.lock().unwrap() = Some(Instant::now());
        self.count.fetch_add(1, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn is_dropped(&self) -> bool {
        self.count.load(Ordering::SeqCst) > 0
    }

    async fn wait_for_drops(&self, expected: usize, timeout: Duration, msg: &str) {
        tokio::time::timeout(timeout, async {
            loop {
                let notified = self.notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.count.load(Ordering::SeqCst) >= expected {
                    return;
                }
                notified.await;
            }
        })
        .await
        .expect(msg);
    }

    fn lifetime(&self) -> Duration {
        let created = self.created_at.lock().unwrap().expect("stream created");
        let dropped = self.dropped_at.lock().unwrap().expect("stream dropped");
        dropped.saturating_duration_since(created)
    }
}

/// Custom engine whose batch stream tracks drops (to verify ticket-expiry cancellation) and can
/// optionally emit a runtime `Diagnostic` error after yielding one valid batch (to test mid-stream
/// connection abort + `exportFailed` WS broadcast).
struct MockExportEngine {
    caps: Capabilities,
    schema: SchemaRef,
    fail_gate: Option<Arc<tokio::sync::Notify>>,
    drops: Arc<DropTracker>,
}

impl MockExportEngine {
    fn new(fail_gate: Option<Arc<tokio::sync::Notify>>, drops: Arc<DropTracker>) -> Self {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("name", DataType::Utf8, false),
        ]));
        MockExportEngine {
            caps: Capabilities::full(),
            schema,
            fail_gate,
            drops,
        }
    }
}

struct MockBatchStream {
    schema: SchemaRef,
    step: usize,
    fail_gate: Option<Arc<tokio::sync::Notify>>,
    gate_fut: Option<Pin<Box<dyn std::future::Future<Output = ()> + Send>>>,
    statement_span: datascript_diagnostics::Span,
    drops: Arc<DropTracker>,
}

impl Drop for MockBatchStream {
    fn drop(&mut self) {
        self.drops.record_dropped();
    }
}

impl Stream for MockBatchStream {
    type Item = Result<RecordBatch, Diagnostic>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.step {
            0 => {
                self.step = 1;
                let batch = RecordBatch::try_new(
                    self.schema.clone(),
                    vec![
                        Arc::new(Int64Array::from(vec![1, 2])),
                        Arc::new(StringArray::from(vec!["alpha", "beta"])),
                    ],
                )
                .unwrap();
                Poll::Ready(Some(Ok(batch)))
            }
            1 => {
                if let Some(gate) = self.fail_gate.clone() {
                    let fut = self
                        .gate_fut
                        .get_or_insert_with(|| Box::pin(async move { gate.notified().await }));
                    if fut.as_mut().poll(cx).is_pending() {
                        return Poll::Pending;
                    }
                    self.gate_fut = None;
                    self.step = 2;
                    let diag = Diagnostic::error(DS4003, "integer division by zero")
                        .primary(self.statement_span, "divisor is zero");
                    Poll::Ready(Some(Err(diag)))
                } else {
                    self.step = 2;
                    Poll::Ready(None)
                }
            }
            _ => Poll::Ready(None),
        }
    }
}

#[async_trait::async_trait]
impl Engine for MockExportEngine {
    fn name(&self) -> &str {
        "mock-export"
    }

    fn capabilities(&self) -> &Capabilities {
        &self.caps
    }

    async fn schema_of(
        &self,
        _source: &SourceRef,
        _ctx: &ExecContext,
    ) -> Result<SchemaRef, SourceError> {
        Ok(self.schema.clone())
    }

    async fn execute(
        &self,
        plan: &QueryPlan,
        _ctx: &ExecContext,
    ) -> Result<ResultStream, Diagnostic> {
        self.drops.record_created();
        let stream = MockBatchStream {
            schema: self.schema.clone(),
            step: 0,
            fail_gate: self.fail_gate.clone(),
            gate_fut: None,
            statement_span: plan.span,
            drops: Arc::clone(&self.drops),
        };
        Ok(ResultStream {
            schema: self.schema.clone(),
            batches: Box::pin(stream),
        })
    }
}

#[tokio::test]
async fn export_ticket_expiry_drops_started_stream_and_returns_404() {
    let (tmp, root) = setup_workspace();
    let drops = DropTracker::new();
    let engine = Arc::new(MockExportEngine::new(None, Arc::clone(&drops)));
    let ttl = Duration::from_millis(120);
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("config"));
    cfg.export_ticket_ttl = Some(ttl);

    let server = TestServer::start_with_engine(engine, cfg).await;
    let cookie = server.sign_in_cookie().await;
    let client = Client::new();

    let minted: ExportTicketResponse = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": [Cell::datascript("from 'data/orders.csv'")],
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Wait deterministically for the expiry timer to drop the unconsumed `QueryStream`, then verify
    // it stayed alive for the full TTL (immune to client scheduling pauses during `POST`).
    drops
        .wait_for_drops(
            1,
            Duration::from_secs(5),
            "expected expired export ticket to drop its QueryStream",
        )
        .await;
    let lifetime = drops.lifetime();
    assert!(
        lifetime >= ttl.saturating_sub(Duration::from_millis(5)),
        "QueryStream dropped too early ({lifetime:?} < {ttl:?})"
    );

    // Redeeming the expired ticket returns 404.
    let resp = client
        .get(server.url(&minted.url))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn export_mid_stream_error_aborts_connection_and_emits_ws_export_failed() {
    let (tmp, root) = setup_workspace();
    let drops = DropTracker::new();
    let fail_gate = Arc::new(tokio::sync::Notify::new());
    let engine = Arc::new(MockExportEngine::new(
        Some(Arc::clone(&fail_gate)),
        Arc::clone(&drops),
    ));
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("config"));

    let server = TestServer::start_with_engine(engine, cfg).await;
    let cookie = server.sign_in_cookie().await;
    let other_cookie = server.sign_in_cookie().await;
    let client = Client::new();
    let mut ws = server.connect_ws(&cookie).await;
    let mut ws_other = server.connect_ws(&other_cookie).await;

    for format in ["csv", "ndjson"] {
        let minted: ExportTicketResponse = client
            .post(server.url("/api/export"))
            .header(COOKIE, &cookie)
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "notebooks/analysis.dsnb",
                "cells": [
                    Cell::markdown("# Mid-stream error"),
                    Cell::datascript("from 'data/orders.csv'"),
                ],
                "targetCellIndex": 1,
                "statementIndex": 0,
                "format": format,
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let mut dl_resp = client
            .get(server.url(&minted.url))
            .header(COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(dl_resp.status(), StatusCode::OK);

        // Read the first flushed chunk(s) to prove `200 OK` headers and initial rows were sent
        // before the failure triggers.
        let mut received = Vec::new();
        let first_chunk = dl_resp
            .chunk()
            .await
            .expect("first chunk should stream cleanly")
            .expect("expected initial bytes before mid-stream error");
        received.extend_from_slice(&first_chunk);
        assert!(!received.is_empty());

        // Trigger the mid-stream runtime error on the next batch.
        fail_gate.notify_one();

        // Drain remaining chunks: the stream MUST fail with a transport/decode error (aborted
        // connection without a terminating chunk), NEVER end cleanly with `Ok(None)`.
        let mut stream_err = None;
        loop {
            match dl_resp.chunk().await {
                Ok(Some(more)) => received.extend_from_slice(&more),
                Ok(None) => break,
                Err(err) => {
                    stream_err = Some(err);
                    break;
                }
            }
        }
        assert!(
            stream_err.is_some(),
            "expected aborted HTTP body on mid-stream error for {format}, but stream ended cleanly with {} bytes",
            received.len()
        );

        // WS receives the matching `exportFailed` event carrying the `DS4003` diagnostic.
        // Skip any asynchronous macOS FSEvents `workspaceChanged` replay from `setup_workspace()`.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        let ev = loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for exportFailed WS event"
            );
            let ws_msg = tokio::time::timeout(remaining, ws.next())
                .await
                .expect("timed out waiting for exportFailed WS event")
                .expect("ws stream ended")
                .expect("ws frame error");
            match ws_msg {
                WsMsg::Ping(_) | WsMsg::Pong(_) => continue,
                WsMsg::Text(text) => {
                    match serde_json::from_str::<WsServerMessage>(&text).unwrap() {
                        WsServerMessage::WorkspaceChanged(_) => continue,
                        WsServerMessage::ExportFailed(ev) => break ev,
                        other => panic!("expected ExportFailed event, got {other:?}"),
                    }
                }
                other => panic!("expected text WS frame, got {other:?}"),
            }
        };
        assert_eq!(ev.export_id, minted.export_id);
        assert_eq!(ev.path.as_deref(), Some("notebooks/analysis.dsnb"));
        assert_eq!(ev.cell_index, 1);
        assert_eq!(ev.statement_index, 0);
        assert_eq!(ev.format, format);
        assert_eq!(ev.diagnostic.code, "DS4003");
        assert_eq!(ev.diagnostic.severity, Severity::Error);
        assert_eq!(ev.diagnostic.cell_index, Some(1));
        assert!(ev.diagnostic.message.contains("division by zero"));

        // Another session's WebSocket must NOT receive this session's `exportFailed` event.
        // Drain any unrelated `workspaceChanged` watcher notifications during the quiet window.
        let quiet_deadline = tokio::time::Instant::now() + Duration::from_millis(150);
        loop {
            let remaining = quiet_deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            match tokio::time::timeout(remaining, ws_other.next()).await {
                Err(_) => break,
                Ok(Some(Ok(WsMsg::Ping(_) | WsMsg::Pong(_)))) => continue,
                Ok(Some(Ok(WsMsg::Text(text)))) => {
                    match serde_json::from_str::<WsServerMessage>(&text).unwrap() {
                        WsServerMessage::WorkspaceChanged(_) => continue,
                        other => panic!(
                            "other session unexpectedly received non-watcher WS frame: {other:?}"
                        ),
                    }
                }
                Ok(other) => {
                    panic!("other session unexpectedly received WS frame: {other:?}");
                }
            }
        }
    }

    server.stop().await;
}

#[tokio::test]
async fn export_ticket_cap_returns_429_and_recovers_on_redeem_and_expiry() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("config")).await;
    let cookie = server.sign_in_cookie().await;
    let client = Client::new();

    let payload = json!({
        "cells": [Cell::datascript("from 'data/orders.csv' | take 1")],
        "targetCellIndex": 0,
        "statementIndex": 0,
        "format": "csv",
    });

    // 1. Mint `MAX_PENDING_EXPORT_TICKETS` (32) pending tickets; 33rd returns 429 JSON ApiError.
    let mut tickets = Vec::with_capacity(32);
    for i in 0..32 {
        let resp = client
            .post(server.url("/api/export"))
            .header(COOKIE, &cookie)
            .header(ORIGIN, server.origin())
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "ticket #{i}");
        let minted: ExportTicketResponse = resp.json().await.unwrap();
        tickets.push(minted);
    }

    let overflow = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(overflow.status(), StatusCode::TOO_MANY_REQUESTS);
    let err: ApiError = overflow.json().await.unwrap();
    assert!(
        err.error.contains("too many pending export"),
        "unexpected 429 message: {}",
        err.error
    );

    // Redeem one ticket and confirm the next POST /api/export succeeds.
    let dl = client
        .get(server.url(&tickets[0].url))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::OK);
    let _ = dl.text().await.unwrap();

    let recovered = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(recovered.status(), StatusCode::OK);
    server.stop().await;

    // 2. Expiring pending tickets frees capacity so the next POST /api/export succeeds.
    //    Use `MockExportEngine` and mint all 32 tickets concurrently so sequential HTTP latency
    //    cannot eat into the TTL on loaded debug CI runners.
    let drops = DropTracker::new();
    let mock_engine = Arc::new(MockExportEngine::new(None, Arc::clone(&drops)));
    let mut short_cfg = ServerConfig::new(&root);
    short_cfg.config_dir = Some(tmp.path().join("config-short"));
    short_cfg.export_ticket_ttl = Some(Duration::from_millis(1500));
    let short_server = TestServer::start_with_engine(mock_engine, short_cfg).await;
    let short_cookie = short_server.sign_in_cookie().await;

    let mint_futs = (0..32).map(|i| {
        let client = client.clone();
        let url = short_server.url("/api/export");
        let cookie = short_cookie.clone();
        let origin = short_server.origin();
        let payload = payload.clone();
        async move {
            let resp = client
                .post(url)
                .header(COOKIE, &cookie)
                .header(ORIGIN, origin)
                .json(&payload)
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "short ttl ticket #{i}");
        }
    });
    futures::future::join_all(mint_futs).await;

    let overflow2 = client
        .post(short_server.url("/api/export"))
        .header(COOKIE, &short_cookie)
        .header(ORIGIN, short_server.origin())
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(overflow2.status(), StatusCode::TOO_MANY_REQUESTS);

    // Wait deterministically for the first expiry task to evict and drop a pending ticket; once
    // `Drop` runs, the slot is already removed from `ExportStore`, so the next POST succeeds.
    drops
        .wait_for_drops(
            1,
            Duration::from_secs(5),
            "expected pending export tickets to expire and free capacity",
        )
        .await;
    let after_expiry = client
        .post(short_server.url("/api/export"))
        .header(COOKIE, &short_cookie)
        .header(ORIGIN, short_server.origin())
        .json(&payload)
        .send()
        .await
        .unwrap();
    assert_eq!(after_expiry.status(), StatusCode::OK);
    short_server.stop().await;
}

#[tokio::test]
async fn export_validation_errors_path_guard_and_body_cap() {
    let (tmp, root) = setup_workspace();

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(root.parent().unwrap(), root.join("escape_dir")).unwrap();
        symlink(
            root.join("data/orders.csv"),
            root.join("notebooks/link.dsnb"),
        )
        .unwrap();
    }
    #[cfg(windows)]
    {
        let outside_junc = tmp.path().join("outside_export_junc");
        std::fs::create_dir_all(&outside_junc).unwrap();
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(root.join("escape_dir"))
            .arg(&outside_junc)
            .output()
            .expect("invoke cmd /C mklink /J");
        assert!(output.status.success());
    }

    let server = TestServer::start(&root, tmp.path().join("config")).await;
    let cookie = server.sign_in_cookie().await;
    let client = Client::new();

    // 1. 400 validation errors: OOB targetCellIndex, Markdown target cell, OOB statementIndex,
    //    and `let`-only cell ("0 query statements").
    let bad_cases = [
        (
            "oob targetCellIndex",
            json!({
                "cells": [Cell::datascript("from 'data/orders.csv'")],
                "targetCellIndex": 5,
                "statementIndex": 0,
                "format": "csv",
            }),
            "out of bounds",
        ),
        (
            "markdown target cell",
            json!({
                "cells": [Cell::markdown("# Title")],
                "targetCellIndex": 0,
                "statementIndex": 0,
                "format": "csv",
            }),
            "not a DataScript cell",
        ),
        (
            "oob statementIndex",
            json!({
                "cells": [Cell::datascript("from 'data/orders.csv'")],
                "targetCellIndex": 0,
                "statementIndex": 2,
                "format": "csv",
            }),
            "out of bounds",
        ),
        (
            "let-only cell",
            json!({
                "cells": [Cell::datascript("let x = 1;")],
                "targetCellIndex": 0,
                "statementIndex": 0,
                "format": "csv",
            }),
            "0 query statements",
        ),
    ];

    for (label, body, expected_substr) in bad_cases {
        let resp = client
            .post(server.url("/api/export"))
            .header(COOKIE, &cookie)
            .header(ORIGIN, server.origin())
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{label}");
        let err: ApiError = resp.json().await.unwrap();
        assert!(
            err.error.contains(expected_substr),
            "{label}: expected `{expected_substr}` in `{}`",
            err.error
        );
    }

    // 2. 403 for traversal and symlink `path`.
    let mut forbidden_paths = vec!["../../etc/passwd", "/tmp/x.dsnb"];
    #[cfg(unix)]
    {
        forbidden_paths.push("escape_dir/nb.dsnb");
        forbidden_paths.push("notebooks/link.dsnb");
    }
    #[cfg(windows)]
    {
        forbidden_paths.push("escape_dir/nb.dsnb");
    }
    for bad_path in forbidden_paths {
        let resp = client
            .post(server.url("/api/export"))
            .header(COOKIE, &cookie)
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": bad_path,
                "cells": [Cell::datascript("from 'data/orders.csv'")],
                "targetCellIndex": 0,
                "statementIndex": 0,
                "format": "csv",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "path `{bad_path}`");
        let err: ApiError = resp.json().await.unwrap();
        assert!(!err.error.is_empty());
    }

    // 3. 413 above `MAX_DOCUMENT_JSON_BODY_BYTES` returns JSON `ApiError`.
    let over_cap = MAX_DOCUMENT_JSON_BODY_BYTES + 1;
    let stream = TcpStream::connect(("127.0.0.1", server.port))
        .await
        .unwrap();
    let (mut reader, mut writer) = stream.into_split();
    let head = format!(
        "POST /api/export HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {over_cap}\r\nCookie: {cookie}\r\nOrigin: {}\r\nConnection: close\r\n\r\n",
        server.port,
        server.origin()
    );
    let write_task = tokio::spawn(async move {
        if writer.write_all(head.as_bytes()).await.is_err() {
            return writer;
        }
        let chunk = vec![b'x'; 64 * 1024];
        let mut remaining = over_cap;
        while remaining > 0 {
            let n = remaining.min(chunk.len());
            if writer.write_all(&chunk[..n]).await.is_err() {
                break;
            }
            remaining -= n;
        }
        let _ = writer.flush().await;
        writer
    });
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        let n = reader
            .read(&mut buf)
            .await
            .unwrap_or_else(|e| panic!("POST /api/export 413: failed reading headers: {e}"));
        assert!(
            n > 0,
            "POST /api/export 413: unexpected EOF before headers: {:?}",
            String::from_utf8_lossy(&raw)
        );
        raw.extend_from_slice(&buf[..n]);
    };
    let resp_head = std::str::from_utf8(&raw[..header_end])
        .expect("UTF-8 HTTP response headers")
        .to_owned();
    let status: u16 = resp_head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let mut content_type = "";
    let mut content_length: Option<usize> = None;
    for line in resp_head.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-type") {
                content_type = v.trim();
            } else if k.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().ok();
            }
        }
    }
    assert!(
        content_type.starts_with("application/json"),
        "POST /api/export 413: expected application/json Content-Type, got `{content_type}`"
    );
    let body_start = header_end + 4;
    if let Some(len) = content_length {
        while raw.len() < body_start + len {
            let n = reader
                .read(&mut buf)
                .await
                .unwrap_or_else(|e| panic!("POST /api/export 413: failed reading body: {e}"));
            assert!(
                n > 0,
                "POST /api/export 413: unexpected EOF reading {len}-byte body"
            );
            raw.extend_from_slice(&buf[..n]);
        }
    } else {
        reader.read_to_end(&mut raw).await.unwrap();
    }
    write_task.abort();
    let _ = write_task.await;

    let body_end = body_start + content_length.unwrap_or(raw.len() - body_start);
    let resp_body = std::str::from_utf8(&raw[body_start..body_end]).expect("UTF-8 JSON error body");
    assert_eq!(status, 413, "expected 413, got:\n{resp_head}\n{resp_body}");
    let err: ApiError = serde_json::from_str(resp_body).unwrap();
    assert!(err.error.contains("limit"), "{}", err.error);

    server.stop().await;
    #[cfg(windows)]
    let _ = std::fs::remove_dir(root.join("escape_dir"));
}

/// Engine whose `execute()` returns `Err(Diagnostic)` pointing at a caller-chosen span (including
/// spans inside an inlined upstream `let`).
struct FailingStartExportEngine {
    caps: Capabilities,
    schema: SchemaRef,
    span_in_upstream: bool,
}

#[async_trait::async_trait]
impl Engine for FailingStartExportEngine {
    fn name(&self) -> &str {
        "failing-start-export"
    }

    fn capabilities(&self) -> &Capabilities {
        &self.caps
    }

    async fn schema_of(
        &self,
        _source: &SourceRef,
        _ctx: &ExecContext,
    ) -> Result<SchemaRef, SourceError> {
        Ok(self.schema.clone())
    }

    async fn execute(
        &self,
        plan: &QueryPlan,
        _ctx: &ExecContext,
    ) -> Result<ResultStream, Diagnostic> {
        let span = if self.span_in_upstream {
            // Byte offset 0..3 of the stitched program lies inside cell 0's inlined upstream `let`.
            Span::new(StitchedProgram::FILE_ID, 0, 3)
        } else {
            plan.span
        };
        Err(Diagnostic::error(DS4002, "simulated query start failure")
            .primary(span, "failed to start"))
    }
}

#[tokio::test]
async fn export_query_start_error_and_mid_stream_upstream_let_error_preserve_real_diagnostics() {
    let (tmp, root) = setup_workspace();

    // 1. Query-start runtime error (`Engine::execute` returning `Err`) returns 422
    //    `ExportDiagnosticsResponse` with the real diagnostic (NOT `DS1085`), even when its span
    //    points into an inlined upstream `let`.
    let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));
    for span_in_upstream in [false, true] {
        let engine = Arc::new(FailingStartExportEngine {
            caps: Capabilities::full(),
            schema: schema.clone(),
            span_in_upstream,
        });
        let mut cfg = ServerConfig::new(&root);
        cfg.config_dir = Some(tmp.path().join(format!("cfg-start-{span_in_upstream}")));
        let server = TestServer::start_with_engine(engine, cfg).await;
        let cookie = server.sign_in_cookie().await;
        let client = Client::new();

        let resp = client
            .post(server.url("/api/export"))
            .header(COOKIE, &cookie)
            .header(ORIGIN, server.origin())
            .json(&json!({
                "cells": [
                    Cell::datascript("let src = from 'data/orders.csv';"),
                    Cell::datascript("from src"),
                ],
                "targetCellIndex": 1,
                "statementIndex": 0,
                "format": "csv",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let raw: serde_json::Value = resp.json().await.unwrap();
        assert!(raw.get("url").is_none());
        let report: ExportDiagnosticsResponse = serde_json::from_value(raw).unwrap();
        assert_eq!(report.diagnostics.len(), 1);
        assert_eq!(report.diagnostics[0].code, "DS4002");
        assert!(
            report.diagnostics[0]
                .message
                .contains("simulated query start failure")
        );
        if span_in_upstream {
            assert_eq!(report.diagnostics[0].cell_index, Some(0));
        } else {
            assert_eq!(report.diagnostics[0].cell_index, Some(1));
        }
        server.stop().await;
    }

    // 2. Mid-stream runtime error inside an inlined upstream `let` using real `DataFusionEngine`:
    //    First batch (8,192 rows with `d = 1`) streams cleanly under `200 OK`; second batch hits
    //    `d = 0` inside cell 0's `let`, aborting the HTTP stream and broadcasting `exportFailed`
    //    with `DS4003` pointing at cell 0 (NOT `DS1085`).
    let mut div_csv = String::with_capacity(8_300 * 4);
    div_csv.push_str("d\n");
    for _ in 0..8_192 {
        div_csv.push_str("1\n");
    }
    div_csv.push_str("0\n");
    std::fs::write(root.join("data/div.csv"), div_csv).unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg-div")).await;
    let cookie = server.sign_in_cookie().await;
    let client = Client::new();
    let mut ws = server.connect_ws(&cookie).await;

    let minted: ExportTicketResponse = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": [
                Cell::datascript("let ratios = from 'data/div.csv' | extend q = 100 / d;"),
                Cell::datascript("from ratios"),
            ],
            "targetCellIndex": 1,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let mut dl_resp = client
        .get(server.url(&minted.url))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(dl_resp.status(), StatusCode::OK);

    let mut saw_err = false;
    while let Some(res) = match dl_resp.chunk().await {
        Ok(Some(bytes)) => Some(Ok(bytes)),
        Ok(None) => None,
        Err(e) => Some(Err(e)),
    } {
        if res.is_err() {
            saw_err = true;
            break;
        }
    }
    assert!(saw_err, "expected aborted HTTP body on mid-stream DS4003");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let ev = loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for exportFailed WS event"
        );
        let ws_msg = tokio::time::timeout(remaining, ws.next())
            .await
            .expect("timed out waiting for exportFailed")
            .expect("ws stream ended")
            .expect("ws frame error");
        match ws_msg {
            WsMsg::Ping(_) | WsMsg::Pong(_) => continue,
            WsMsg::Text(text) => match serde_json::from_str::<WsServerMessage>(&text).unwrap() {
                WsServerMessage::WorkspaceChanged(_) => continue,
                WsServerMessage::ExportFailed(ev) => break ev,
                other => panic!("expected ExportFailed, got {other:?}"),
            },
            other => panic!("expected text WS frame, got {other:?}"),
        }
    };
    assert_eq!(ev.export_id, minted.export_id);
    assert_eq!(ev.diagnostic.code, "DS4003");
    assert_ne!(ev.diagnostic.code, "DS1085");
    assert_eq!(
        ev.diagnostic.cell_index,
        Some(0),
        "mid-stream error inside upstream `let` should keep its cell 0 span"
    );

    server.stop().await;
}

#[tokio::test]
async fn export_client_disconnect_and_server_shutdown_drop_query_streams() {
    let (tmp, root) = setup_workspace();

    // 1. Client disconnecting mid-download on `GET /api/export/{ticket}` drops `QueryStream`.
    let drops_abort = DropTracker::new();
    // Never notify `park_gate` so the stream waits on batch 2 until dropped by client disconnect.
    let park_gate = Arc::new(tokio::sync::Notify::new());
    let engine = Arc::new(MockExportEngine::new(
        Some(park_gate),
        Arc::clone(&drops_abort),
    ));
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("cfg-abort"));
    let server = TestServer::start_with_engine(engine, cfg).await;
    let cookie = server.sign_in_cookie().await;
    let client = Client::builder().pool_max_idle_per_host(0).build().unwrap();

    let minted: ExportTicketResponse = client
        .post(server.url("/api/export"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({
            "cells": [Cell::datascript("from 'data/orders.csv'")],
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "csv",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let mut dl = client
        .get(server.url(&minted.url))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::OK);
    // Read the first chunk so the stream is actively parked waiting for batch 2.
    let first = dl.chunk().await.unwrap().expect("initial CSV bytes");
    assert!(!first.is_empty());
    assert!(!drops_abort.is_dropped());

    // Drop the HTTP response (closing the TCP connection mid-download).
    drop(dl);
    drop(client);

    drops_abort
        .wait_for_drops(
            1,
            Duration::from_secs(3),
            "expected client disconnect mid-download to drop QueryStream",
        )
        .await;
    server.stop().await;

    // 2. `ExportStore::drop` drops pending unconsumed streams immediately on server shutdown.
    let drops_shutdown = DropTracker::new();
    let engine2 = Arc::new(MockExportEngine::new(None, Arc::clone(&drops_shutdown)));
    let mut cfg2 = ServerConfig::new(&root);
    cfg2.config_dir = Some(tmp.path().join("cfg-shutdown"));
    // Long TTL so only `ExportStore::drop` on shutdown can drop the pending stream.
    cfg2.export_ticket_ttl = Some(Duration::from_secs(60));
    let server2 = TestServer::start_with_engine(engine2, cfg2).await;
    let cookie2 = server2.sign_in_cookie().await;
    let client2 = Client::new();

    let resp = client2
        .post(server2.url("/api/export"))
        .header(COOKIE, &cookie2)
        .header(ORIGIN, server2.origin())
        .json(&json!({
            "cells": [Cell::datascript("from 'data/orders.csv'")],
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "ndjson",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(!drops_shutdown.is_dropped());

    server2.stop().await;
    drops_shutdown
        .wait_for_drops(
            1,
            Duration::from_secs(3),
            "expected ExportStore::drop on shutdown to drop pending QueryStream",
        )
        .await;
}

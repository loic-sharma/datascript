//! Integration tests for `datascript-server` (M4-01 acceptance criteria).

use std::path::PathBuf;
use std::sync::Arc;

use datascript_compiler::{Cell, LetColumn, LetSummary, LetSummaryKind, SourceRef};
use datascript_datafusion::DataFusionEngine;
use datascript_diagnostics::JsonReport;
use datascript_engine::{Session, SystemClock};
use datascript_server::{
    ApiError, BoundServer, CONTENT_SECURITY_POLICY, CheckResponse, DEFAULT_ROW_LIMIT, SchemaColumn,
    SchemaKind, SchemaResponse, ServerConfig, Theme, WorkspaceInfo, WorkspacePrefs,
};
use reqwest::header::{CACHE_CONTROL, COOKIE, LOCATION, ORIGIN, SET_COOKIE, UPGRADE};
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

struct TestServer {
    port: u16,
    launch_token: String,
    launch_url: String,
    cookie_name: String,
    shutdown: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<std::io::Result<()>>>,
}

impl TestServer {
    async fn start(engine: DataFusionEngine, config: ServerConfig) -> Self {
        let session = Arc::new(Session::new(Arc::new(engine), Arc::new(SystemClock)));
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

    fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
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
        "order_id,customer_id,amount\no-1,c-1,120.5\no-2,c-2,45.0\n",
    )
    .unwrap();
    // An outside file next to the workspace root for sandbox escape tests.
    std::fs::write(dir.path().join("x.csv"), "secret\n42\n").unwrap();
    (dir, root)
}

fn no_redirect_client() -> Client {
    Client::builder().redirect(Policy::none()).build().unwrap()
}

fn jar_client() -> Client {
    Client::builder().cookie_store(true).build().unwrap()
}

/// Extracts `<name>=<value>` and the raw header string from a `Set-Cookie` response header.
fn parse_set_cookie(resp: &reqwest::Response) -> (String, String, String) {
    let raw = resp
        .headers()
        .get(SET_COOKIE)
        .expect("expected Set-Cookie header")
        .to_str()
        .unwrap()
        .to_string();
    let first = raw.split(';').next().unwrap();
    let (name, value) = first.split_once('=').unwrap();
    (name.to_string(), value.to_string(), raw)
}

#[tokio::test]
async fn cookie_signin_auth_origin_and_csp() {
    let (_tmp, root) = setup_workspace();
    let config_dir = _tmp.path().join("config");
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(config_dir);
    let server = TestServer::start(DataFusionEngine::default(), cfg).await;

    let raw_client = no_redirect_client();

    // 1. GET / without cookie or token -> static 401 page telling user to open printed URL + CSP.
    let unauth = raw_client.get(server.url("/")).send().await.unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
    assert!(unauth.headers().get(SET_COOKIE).is_none());
    assert_eq!(
        unauth
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap(),
        CONTENT_SECURITY_POLICY
    );
    let body = unauth.text().await.unwrap();
    assert!(body.contains("ds ui"), "expected sign-in hint, got: {body}");

    // 2. GET /?token=wrong -> static 401 page, no redirect, no Set-Cookie.
    let wrong_tok = raw_client
        .get(server.url("/?token=definitely-wrong"))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_tok.status(), StatusCode::UNAUTHORIZED);
    assert!(wrong_tok.headers().get(SET_COOKIE).is_none());

    // 3. API requests without cookie -> 401.
    let no_cookie_info = raw_client
        .get(server.url("/api/info"))
        .send()
        .await
        .unwrap();
    assert_eq!(no_cookie_info.status(), StatusCode::UNAUTHORIZED);

    let no_cookie_check = raw_client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({ "text": "let x = 1;" }))
        .send()
        .await
        .unwrap();
    assert_eq!(no_cookie_check.status(), StatusCode::UNAUTHORIZED);

    // 4. Passing the launch token directly as the cookie value must fail (cookie != launch token).
    let token_as_cookie = raw_client
        .get(server.url("/api/info"))
        .header(
            COOKIE,
            format!("{}={}", server.cookie_name, server.launch_token),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(token_as_cookie.status(), StatusCode::UNAUTHORIZED);

    // 5. GET /?token=<valid> -> 302 to / + Set-Cookie: ds_session_<port>=<sid>; HttpOnly; SameSite=Strict; Path=/
    let signin = raw_client.get(&server.launch_url).send().await.unwrap();
    assert_eq!(signin.status(), StatusCode::FOUND);
    assert_eq!(
        signin.headers().get(LOCATION).unwrap().to_str().unwrap(),
        "/"
    );
    let (cookie_name, session_id, set_cookie_raw) = parse_set_cookie(&signin);
    assert_eq!(cookie_name, server.cookie_name);
    assert_eq!(cookie_name, format!("ds_session_{}", server.port));
    assert_ne!(
        session_id, server.launch_token,
        "session cookie value must be a separate random id, not the launch token"
    );
    assert!(
        set_cookie_raw.contains("HttpOnly"),
        "missing HttpOnly: {set_cookie_raw}"
    );
    assert!(
        set_cookie_raw.contains("SameSite=Strict"),
        "missing SameSite=Strict: {set_cookie_raw}"
    );
    assert!(
        set_cookie_raw.contains("Path=/"),
        "missing Path=/: {set_cookie_raw}"
    );

    let cookie_header = format!("{cookie_name}={session_id}");

    // 6. GET / with valid cookie -> 200 SPA HTML with strict CSP header.
    let spa = raw_client
        .get(server.url("/"))
        .header(COOKIE, &cookie_header)
        .send()
        .await
        .unwrap();
    assert_eq!(spa.status(), StatusCode::OK);
    assert_eq!(
        spa.headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap(),
        CONTENT_SECURITY_POLICY
    );
    let spa_html = spa.text().await.unwrap();
    assert!(spa_html.contains("DataScript UI"), "{spa_html}");

    // 7. Subsequent GET with valid cookie (no Origin needed for GET).
    let info_resp = raw_client
        .get(server.url("/api/info"))
        .header(COOKIE, &cookie_header)
        .send()
        .await
        .unwrap();
    assert_eq!(info_resp.status(), StatusCode::OK);
    let info: WorkspaceInfo = info_resp.json().await.unwrap();
    assert_eq!(info.root_name, "workspace");
    assert_eq!(info.prefs.row_limit, DEFAULT_ROW_LIMIT);
    assert_eq!(info.prefs.theme, Theme::Dark);

    // 8. Wrong cookie value -> 401.
    let bad_cookie = raw_client
        .get(server.url("/api/info"))
        .header(COOKIE, format!("{cookie_name}=deadbeef"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_cookie.status(), StatusCode::UNAUTHORIZED);

    // 9. Mutating requests (POST, PATCH) without Origin or with bad Origin -> 403.
    let missing_origin = raw_client
        .post(server.url("/api/check"))
        .header(COOKIE, &cookie_header)
        .json(&json!({ "text": "let x = 1;" }))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_origin.status(), StatusCode::FORBIDDEN);

    let evil_origin = raw_client
        .post(server.url("/api/check"))
        .header(COOKIE, &cookie_header)
        .header(ORIGIN, "http://evil.example")
        .json(&json!({ "text": "let x = 1;" }))
        .send()
        .await
        .unwrap();
    assert_eq!(evil_origin.status(), StatusCode::FORBIDDEN);

    let wrong_port_origin = raw_client
        .patch(server.url("/api/prefs"))
        .header(COOKIE, &cookie_header)
        .header(ORIGIN, format!("http://127.0.0.1:{}", server.port ^ 1))
        .json(&json!({ "theme": "light" }))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_port_origin.status(), StatusCode::FORBIDDEN);

    // 10. Mutating request with valid cookie AND matching Origin -> 200.
    let ok_post = raw_client
        .post(server.url("/api/check"))
        .header(COOKIE, &cookie_header)
        .header(ORIGIN, server.origin())
        .json(&json!({ "text": "let x = 1;" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_post.status(), StatusCode::OK);

    server.stop().await;
}

#[tokio::test]
async fn two_servers_in_one_cookie_jar_both_stay_authenticated() {
    let (_tmp_a, root_a) = setup_workspace();
    let (_tmp_b, root_b) = setup_workspace();

    let mut cfg_a = ServerConfig::new(&root_a);
    cfg_a.config_dir = Some(_tmp_a.path().join("cfg"));
    let mut cfg_b = ServerConfig::new(&root_b);
    cfg_b.config_dir = Some(_tmp_b.path().join("cfg"));

    let server_a = TestServer::start(DataFusionEngine::default(), cfg_a).await;
    let server_b = TestServer::start(DataFusionEngine::default(), cfg_b).await;
    assert_ne!(server_a.port, server_b.port);
    assert_ne!(server_a.cookie_name, server_b.cookie_name);

    // One shared RFC 6265 cookie jar (just like a real browser sharing cookies across 127.0.0.1 ports).
    let client = jar_client();

    // Sign in to server A (follows 302 to / -> 200 SPA).
    let resp_a = client.get(&server_a.launch_url).send().await.unwrap();
    assert_eq!(resp_a.status(), StatusCode::OK);

    // Sign in to server B in the SAME cookie jar.
    let resp_b = client.get(&server_b.launch_url).send().await.unwrap();
    assert_eq!(resp_b.status(), StatusCode::OK);

    // BOTH servers must remain authenticated!
    assert_eq!(
        client
            .get(server_a.url("/api/info"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .get(server_b.url("/api/info"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(server_a.url("/api/check"))
            .header(ORIGIN, server_a.origin())
            .json(&json!({ "text": "let a = 1;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(server_b.url("/api/check"))
            .header(ORIGIN, server_b.origin())
            .json(&json!({ "text": "let b = 2;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    server_a.stop().await;
    server_b.stop().await;
}

#[tokio::test]
async fn preferences_persist_across_server_restarts_and_isolate_roots() {
    let (tmp, root_a) = setup_workspace();
    let root_b = tmp.path().join("other_workspace");
    std::fs::create_dir_all(&root_b).unwrap();
    let shared_config_dir = tmp.path().join("os-config");

    // First launch for root_a.
    let mut cfg1 = ServerConfig::new(&root_a);
    cfg1.config_dir = Some(shared_config_dir.clone());
    let server1 = TestServer::start(DataFusionEngine::default(), cfg1).await;
    let client = jar_client();
    client.get(&server1.launch_url).send().await.unwrap();

    // Update prefs via PATCH /api/prefs (also verify snake_case `row_limit` alias works).
    let patched: WorkspacePrefs = client
        .patch(server1.url("/api/prefs"))
        .header(ORIGIN, server1.origin())
        .json(&json!({ "row_limit": 2500, "theme": "light" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        patched,
        WorkspacePrefs {
            row_limit: 2500,
            theme: Theme::Light,
        }
    );

    // Invalid row_limit (0) -> 400 Bad Request, leaving saved prefs untouched.
    let bad = client
        .patch(server1.url("/api/prefs"))
        .header(ORIGIN, server1.origin())
        .json(&json!({ "rowLimit": 0 }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    let first_port = server1.port;
    server1.stop().await;

    // Start a server for root_b using the SAME config dir: it gets defaults and saves its own prefs.
    let mut cfg_b = ServerConfig::new(&root_b);
    cfg_b.config_dir = Some(shared_config_dir.clone());
    let server_b = TestServer::start(DataFusionEngine::default(), cfg_b).await;
    client.get(&server_b.launch_url).send().await.unwrap();
    let info_b: WorkspaceInfo = client
        .get(server_b.url("/api/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info_b.prefs, WorkspacePrefs::default());
    client
        .patch(server_b.url("/api/prefs"))
        .header(ORIGIN, server_b.origin())
        .json(&json!({ "rowLimit": 500 }))
        .send()
        .await
        .unwrap();
    server_b.stop().await;

    // Restart server for root_a on a fresh random port: its saved prefs survive!
    let mut cfg2 = ServerConfig::new(&root_a);
    cfg2.config_dir = Some(shared_config_dir);
    let server2 = TestServer::start(DataFusionEngine::default(), cfg2).await;
    assert_ne!(server2.port, first_port);
    client.get(&server2.launch_url).send().await.unwrap();
    let info2: WorkspaceInfo = client
        .get(server2.url("/api/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        info2.prefs,
        WorkspacePrefs {
            row_limit: 2500,
            theme: Theme::Light,
        }
    );
    server2.stop().await;
}

#[tokio::test]
async fn whole_notebook_check_cross_cell_lets_utf16_spans_and_scope_summaries() {
    let (tmp, root) = setup_workspace();
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("cfg"));
    let server = TestServer::start(DataFusionEngine::default(), cfg).await;

    let client = jar_client();
    client.get(&server.launch_url).send().await.unwrap();

    // Notebook lives in `notebooks/sales.dsnb`, so `../data/orders.csv` stays inside `root`!
    // Cell 2 includes a non-BMP emoji (`🎉`, 4 UTF-8 bytes, 2 UTF-16 code units) before an unknown
    // column `amout` to verify UTF-16 offsets and columns (D-025).
    // Cell 3 redefines `min_amt` to verify cross-cell DS1003 secondary label pointing to cell 1.
    let cells = vec![
        Cell::markdown("# Sales notebook"),
        Cell::datascript(
            "let min_amt = 50.0;\nlet orders = from '../data/orders.csv' | where amount > min_amt;",
        ),
        Cell::datascript("from orders | extend tag = '🎉' | project amout"),
        Cell::datascript("let min_amt = 10.0;\nfrom orders | take 1"),
    ];

    let resp = client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/sales.dsnb",
            "cells": cells,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let check: CheckResponse = resp.json().await.unwrap();
    assert_eq!(check.version, 1);
    assert!(check.unattached_diagnostics.is_empty());
    assert_eq!(check.cells.len(), 4);

    // Cell 0 (Markdown): no diagnostics, empty scope.
    assert_eq!(check.cells[0].cell_index, 0);
    assert!(check.cells[0].diagnostics.is_empty());
    assert!(check.cells[0].in_scope_lets.is_empty());

    // Cell 1 (DataScript): clean, defines `min_amt` and `orders`.
    assert_eq!(check.cells[1].cell_index, 1);
    assert!(check.cells[1].diagnostics.is_empty());
    assert_eq!(
        check.cells[1].in_scope_lets,
        vec![
            LetSummary {
                name: "min_amt".into(),
                kind: LetSummaryKind::Scalar,
                cell_index: 1,
                ty: Some("real".into()),
                value: Some("50.0".into()),
                columns: None,
            },
            LetSummary {
                name: "orders".into(),
                kind: LetSummaryKind::Table,
                cell_index: 1,
                ty: None,
                value: None,
                columns: Some(vec![
                    LetColumn {
                        name: "order_id".into(),
                        ty: "string".into(),
                        arrow_type: None,
                    },
                    LetColumn {
                        name: "customer_id".into(),
                        ty: "string".into(),
                        arrow_type: None,
                    },
                    LetColumn {
                        name: "amount".into(),
                        ty: "real".into(),
                        arrow_type: None,
                    },
                ]),
            },
        ]
    );

    // Cell 2: DS1001 on `amout` with UTF-16 span accounting for `🎉` (2 UTF-16 code units).
    assert_eq!(check.cells[2].cell_index, 2);
    assert_eq!(check.cells[2].in_scope_lets, check.cells[1].in_scope_lets);
    assert_eq!(check.cells[2].diagnostics.len(), 1);
    let ds1001 = &check.cells[2].diagnostics[0];
    assert_eq!(ds1001.code, "DS1001");
    assert_eq!(ds1001.cell_index, Some(2));
    let cell2_text = "from orders | extend tag = '🎉' | project amout";
    let expected_start_utf16: u32 = cell2_text[..cell2_text.find("amout").unwrap()]
        .encode_utf16()
        .count() as u32;
    let primary = ds1001.primary.as_ref().expect("primary label");
    assert_eq!(primary.span.cell_index, 2);
    assert_eq!(primary.span.start, expected_start_utf16);
    assert_eq!(primary.span.end, expected_start_utf16 + 5);
    assert_eq!(primary.span.line, 1);
    assert_eq!(primary.span.column, expected_start_utf16 + 1);

    // Cell 3: DS1003 duplicate `min_amt`, secondary label pointing back to cell 1.
    assert_eq!(check.cells[3].cell_index, 3);
    assert_eq!(check.cells[3].diagnostics.len(), 1);
    let ds1003 = &check.cells[3].diagnostics[0];
    assert_eq!(ds1003.code, "DS1003");
    assert_eq!(ds1003.cell_index, Some(3));
    assert_eq!(ds1003.secondary.len(), 1);
    assert_eq!(ds1003.secondary[0].span.cell_index, 1);

    // A workspace path escaping the root in `POST /api/check` is rejected with 403.
    let bad_path = client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "../../etc/passwd",
            "text": "let x = 1;",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_path.status(), StatusCode::FORBIDDEN);

    server.stop().await;
}

#[tokio::test]
async fn sandbox_enforces_ds3007_in_check_and_schema_endpoints() {
    let (tmp, root) = setup_workspace();
    let outside_table = strip_verbatim(tmp.path().join("x.csv").canonicalize().unwrap());
    let inside_table = strip_verbatim(root.join("data/orders.csv").canonicalize().unwrap());

    let engine = DataFusionEngine::default()
        .with_table(
            "orders",
            SourceRef::for_path(inside_table.to_string_lossy()),
        )
        .with_table(
            "escaped",
            SourceRef::for_path(outside_table.to_string_lossy()),
        );

    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("cfg"));
    cfg.host_tables = vec!["orders".into(), "escaped".into()];

    let server = TestServer::start(engine, cfg).await;
    let client = jar_client();
    client.get(&server.launch_url).send().await.unwrap();

    // 1. POST /api/check: `from '/etc/passwd' | take 1` -> DS3007.
    for query in ["from '/etc/passwd' | take 1", "from '../x.csv'"] {
        let resp = client
            .post(server.url("/api/check"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "text": query }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{query}");
        let check: CheckResponse = resp.json().await.unwrap();
        assert_eq!(check.cells.len(), 1);
        assert!(
            check.cells[0]
                .diagnostics
                .iter()
                .any(|d| d.code == "DS3007"),
            "expected DS3007 for `{query}`, got: {:?}",
            check.cells[0].diagnostics
        );
    }

    // 2. Subfolder notebook escaping root via `../../x.csv` -> DS3007.
    let sub_escape: CheckResponse = client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/report.dsnb",
            "cells": [Cell::datascript("from '../../x.csv' | take 1")],
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        sub_escape.cells[0]
            .diagnostics
            .iter()
            .any(|d| d.code == "DS3007"),
        "{:?}",
        sub_escape.cells[0].diagnostics
    );

    // 3. GET /api/schema for `/etc/passwd` and `../x.csv` -> 403 + DS3007 JsonReport.
    for source in ["/etc/passwd", "../x.csv"] {
        let resp = client
            .get(server.url("/api/schema"))
            .query(&[("source", source)])
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{source}");
        let report: JsonReport = resp.json().await.unwrap();
        assert_eq!(report.version, 1);
        assert!(
            report.diagnostics.iter().any(|d| d.code == "DS3007"),
            "expected DS3007 for `{source}`, got: {report:?}"
        );
    }

    // 4. GET /api/schema for a valid in-root file -> 200 with columns, format, and sizeBytes.
    let ok_file = client
        .get(server.url("/api/schema"))
        .query(&[("source", "data/orders.csv")])
        .send()
        .await
        .unwrap();
    assert_eq!(ok_file.status(), StatusCode::OK);
    let schema: SchemaResponse = ok_file.json().await.unwrap();
    assert_eq!(schema.source, "data/orders.csv");
    assert_eq!(schema.kind, SchemaKind::File);
    assert_eq!(schema.format.as_deref(), Some("csv"));
    assert!(schema.size_bytes.is_some_and(|n| n > 0));
    assert_eq!(
        schema.columns,
        vec![
            SchemaColumn {
                name: "order_id".into(),
                ty: "string".into(),
                arrow_type: None,
            },
            SchemaColumn {
                name: "customer_id".into(),
                ty: "string".into(),
                arrow_type: None,
            },
            SchemaColumn {
                name: "amount".into(),
                ty: "real".into(),
                arrow_type: None,
            },
        ]
    );

    // 5. GET /api/schema for a missing in-root file -> 404 + DS3001.
    let missing = client
        .get(server.url("/api/schema"))
        .query(&[("source", "data/nope.csv")])
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let report: JsonReport = missing.json().await.unwrap();
    assert!(report.diagnostics.iter().any(|d| d.code == "DS3001"));

    // 6. GET /api/schema for an in-root host table -> 200.
    let ok_table = client
        .get(server.url("/api/schema"))
        .query(&[("source", "orders")])
        .send()
        .await
        .unwrap();
    assert_eq!(ok_table.status(), StatusCode::OK);
    let table_schema: SchemaResponse = ok_table.json().await.unwrap();
    assert_eq!(table_schema.kind, SchemaKind::Table);
    assert_eq!(table_schema.columns.len(), 3);

    // 7. GET /api/schema for a host table pointing outside root -> 403 + DS3007.
    let escaped_table = client
        .get(server.url("/api/schema"))
        .query(&[("source", "escaped")])
        .send()
        .await
        .unwrap();
    assert_eq!(escaped_table.status(), StatusCode::FORBIDDEN);
    let report: JsonReport = escaped_table.json().await.unwrap();
    assert!(report.diagnostics.iter().any(|d| d.code == "DS3007"));

    // 8. GET /api/info lists registered host tables (sorted).
    let info: WorkspaceInfo = client
        .get(server.url("/api/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info.host_tables, vec!["escaped", "orders"]);

    server.stop().await;
}

fn strip_verbatim(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\")
        && rest.as_bytes().get(1) == Some(&b':')
    {
        PathBuf::from(rest)
    } else {
        path
    }
}

#[tokio::test]
async fn edge_cases_assets_fallbacks_duplicate_origin_glob_and_prefs_clamping() {
    let (tmp, root) = setup_workspace();
    // Write an NDJSON file with a nested object column (`dynamic` via `arrow.json`).
    std::fs::write(
        root.join("data/nested.ndjson"),
        "{\"id\":1,\"meta\":{\"k\":\"v\"}}\n",
    )
    .unwrap();
    // Pre-populate a corrupt `rowLimit: 0` in `ui-prefs.json` to verify load-time clamping.
    let cfg_dir = tmp.path().join("cfg");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    let canonical_root = strip_verbatim(root.canonicalize().unwrap());
    std::fs::write(
        cfg_dir.join("ui-prefs.json"),
        serde_json::to_vec(&json!({
            "version": 1,
            "workspaces": {
                canonical_root.to_string_lossy().to_string(): {
                    "rowLimit": 0,
                    "theme": "light"
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(cfg_dir);
    let server = TestServer::start(DataFusionEngine::default(), cfg).await;

    let raw = no_redirect_client();

    // Malformed query string on GET / still returns 401 static page with CSP.
    let malformed = raw.get(server.url("/?%ZZ")).send().await.unwrap();
    assert_eq!(malformed.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        malformed
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap(),
        CONTENT_SECURITY_POLICY
    );

    // Unauthenticated asset and unknown /api paths return 401.
    for path in ["/index.html", "/unknown.js", "/api/nope"] {
        let resp = raw.get(server.url(path)).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "{path}");
    }

    // Sign in and verify authenticated fallbacks, Origin/Upgrade checks, and clamped prefs.
    let signin = raw.get(&server.launch_url).send().await.unwrap();
    let (name, sid, _) = parse_set_cookie(&signin);
    let cookie = format!("{name}={sid}");

    // Clamped `rowLimit: 0` from disk becomes `DEFAULT_ROW_LIMIT`, keeping `theme: light`.
    let info: WorkspaceInfo = raw
        .get(server.url("/api/info"))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info.prefs.row_limit, DEFAULT_ROW_LIMIT);
    assert_eq!(info.prefs.theme, Theme::Light);

    // Unknown asset and unknown /api route -> 404.
    assert_eq!(
        raw.get(server.url("/unknown.js"))
            .header(COOKIE, &cookie)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let unknown_api = raw
        .get(server.url("/api/nope"))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_api.status(), StatusCode::NOT_FOUND);
    let err_json: serde_json::Value = unknown_api.json().await.unwrap();
    assert!(err_json.get("error").is_some(), "{err_json}");

    // Duplicate `Origin` header on a mutating route -> 403.
    let dup_origin = raw
        .post(server.url("/api/check"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .header(ORIGIN, "http://evil.example")
        .json(&json!({ "text": "let x = 1;" }))
        .send()
        .await
        .unwrap();
    assert_eq!(dup_origin.status(), StatusCode::FORBIDDEN);

    // `Upgrade` header on GET without matching `Origin` -> 403 (protects future WS routes).
    let bad_upgrade = raw
        .get(server.url("/api/info"))
        .header(COOKIE, &cookie)
        .header(UPGRADE, "websocket")
        .header(ORIGIN, "http://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_upgrade.status(), StatusCode::FORBIDDEN);

    // POST /api/check validation: both `cells` and `text`, neither, or trailing slash path.
    for body in [json!({ "text": "let a = 1;", "cells": [] }), json!({})] {
        let resp = raw
            .post(server.url("/api/check"))
            .header(COOKIE, &cookie)
            .header(ORIGIN, server.origin())
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{body}");
    }
    // Trailing slash, NUL byte, or file-as-parent path -> 400 Bad Request (malformed, not 403).
    for bad_path in ["notebooks/", "data/orders.csv/nb.dsnb"] {
        let resp = raw
            .post(server.url("/api/check"))
            .header(COOKIE, &cookie)
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": bad_path, "text": "let a = 1;" }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{bad_path}");
    }

    // Revisiting `GET /?token=<valid>` with an existing valid cookie reuses the same session id.
    let re_signin = raw
        .get(&server.launch_url)
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(re_signin.status(), StatusCode::FOUND);
    let (_, reused_sid, _) = parse_set_cookie(&re_signin);
    assert_eq!(reused_sid, sid);

    // GET /api/schema on glob (`size_bytes` omitted) and `dynamic` JSON object column.
    let glob_schema: SchemaResponse = raw
        .get(server.url("/api/schema"))
        .header(COOKIE, &cookie)
        .query(&[("source", "data/*.csv")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(glob_schema.kind, SchemaKind::File);
    assert_eq!(glob_schema.size_bytes, None);
    assert_eq!(glob_schema.columns.len(), 3);

    let nested_schema: SchemaResponse = raw
        .get(server.url("/api/schema"))
        .header(COOKIE, &cookie)
        .query(&[("source", "data/nested.ndjson")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let meta_col = nested_schema
        .columns
        .iter()
        .find(|c| c.name == "meta")
        .expect("meta column");
    assert_eq!(meta_col.ty, "dynamic", "{meta_col:?}");
    assert_eq!(meta_col.arrow_type, None, "{meta_col:?}");

    server.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn symlink_escapes_are_rejected_in_check_and_schema() {
    use std::os::unix::fs::symlink;

    let (tmp, root) = setup_workspace();
    // 1. In-root symlink pointing to a file outside root.
    symlink(tmp.path().join("x.csv"), root.join("data/escape.csv")).unwrap();
    // 2. Dangling symlink directory pointing outside root.
    symlink(
        tmp.path().join("nonexistent-outside-dir"),
        root.join("dangling_dir"),
    )
    .unwrap();

    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("cfg"));
    let server = TestServer::start(DataFusionEngine::default(), cfg).await;

    let client = jar_client();
    client.get(&server.launch_url).send().await.unwrap();

    // Escaping file symlink -> DS3007 in POST /api/check.
    let check: CheckResponse = client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({ "text": "from 'data/escape.csv' | take 1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        check.cells[0]
            .diagnostics
            .iter()
            .any(|d| d.code == "DS3007"),
        "{:?}",
        check.cells[0].diagnostics
    );

    // Escaping file symlink -> 403 + DS3007 in GET /api/schema.
    let schema_resp = client
        .get(server.url("/api/schema"))
        .query(&[("source", "data/escape.csv")])
        .send()
        .await
        .unwrap();
    assert_eq!(schema_resp.status(), StatusCode::FORBIDDEN);
    let report: JsonReport = schema_resp.json().await.unwrap();
    assert!(report.diagnostics.iter().any(|d| d.code == "DS3007"));

    // Dangling symlink directory in POST /api/check `path` -> 403.
    let dangling = client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "dangling_dir/nb.dsnb",
            "text": "let x = 1;",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(dangling.status(), StatusCode::FORBIDDEN);

    server.stop().await;
}

#[cfg(windows)]
#[tokio::test]
async fn windows_ntfs_junction_blocked_in_check_and_schema() {
    let (tmp, root) = setup_workspace();
    let outside_dir = tmp.path().join("outside_junc_api");
    std::fs::create_dir_all(&outside_dir).unwrap();
    std::fs::write(outside_dir.join("x.csv"), "secret\n42\n").unwrap();

    let junc = root.join("junc_dir");
    let output = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&junc)
        .arg(&outside_dir)
        .output()
        .expect("invoke cmd /C mklink /J");
    assert!(
        output.status.success(),
        "mklink /J failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("cfg"));
    let server = TestServer::start(DataFusionEngine::default(), cfg).await;

    let client = jar_client();
    client.get(&server.launch_url).send().await.unwrap();

    // 1. POST /api/check `path` traversing NTFS junction -> 403 Forbidden.
    let check_path = client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "junc_dir/nb.dsnb",
            "text": "let x = 1;",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(check_path.status(), StatusCode::FORBIDDEN);

    // 2. POST /api/check querying through NTFS junction -> DS3007.
    let check_query: CheckResponse = client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({ "text": "from 'junc_dir/x.csv' | take 1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        check_query.cells[0]
            .diagnostics
            .iter()
            .any(|d| d.code == "DS3007"),
        "{:?}",
        check_query.cells[0].diagnostics
    );

    // 3. GET /api/schema through NTFS junction -> 403 + DS3007.
    let schema_resp = client
        .get(server.url("/api/schema"))
        .query(&[("source", "junc_dir/x.csv")])
        .send()
        .await
        .unwrap();
    assert_eq!(schema_resp.status(), StatusCode::FORBIDDEN);
    let report: JsonReport = schema_resp.json().await.unwrap();
    assert!(report.diagnostics.iter().any(|d| d.code == "DS3007"));

    server.stop().await;
    let _ = std::fs::remove_dir(&junc);
}

async fn raw_http_get(port: u16, raw_target: &str, cookie: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let req = format!(
        "GET {raw_target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: {cookie}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, body) = text
        .split_once("\r\n\r\n")
        .unwrap_or_else(|| panic!("malformed HTTP response for `{raw_target}`: {text:?}"));
    let status: u16 = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    (status, head.to_owned(), body.to_owned())
}

#[tokio::test]
async fn asset_handler_blocks_encoded_traversal_malformed_escapes_and_serves_index_variants() {
    let (tmp, root) = setup_workspace();
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(tmp.path().join("cfg"));
    let server = TestServer::start(DataFusionEngine::default(), cfg).await;

    let raw = no_redirect_client();
    let signin = raw.get(&server.launch_url).send().await.unwrap();
    let (name, sid, _) = parse_set_cookie(&signin);
    let cookie = format!("{name}={sid}");

    // Switch theme to `light` so we verify theme injection on both `/index.html` and `/INDEX.HTML`.
    let patch_resp = raw
        .patch(server.url("/api/prefs"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({ "theme": "light" }))
        .send()
        .await
        .unwrap();
    assert_eq!(patch_resp.status(), StatusCode::OK);

    // 1. Raw HTTP percent-encoded traversal and malformed `%` escapes -> 404.
    for bad_target in [
        "/%2e%2e/Cargo.toml",
        "/assets/%5cfoo",
        "/C%3a/win.ini",
        "/bad%ZZ",
        "/bad%FF",
    ] {
        let (status, head, _body) = raw_http_get(server.port, bad_target, &cookie).await;
        assert_eq!(
            status, 404,
            "expected 404 for `{bad_target}`, got status {status}, headers:\n{head}"
        );
    }

    // 2. Authenticated `GET /index.html` and `GET /INDEX.HTML` -> 200 with theme injection + security headers.
    for index_path in ["/index.html", "/INDEX.HTML"] {
        let resp = raw
            .get(server.url(index_path))
            .header(COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{index_path}");
        assert_eq!(
            resp.headers()
                .get("content-security-policy")
                .unwrap()
                .to_str()
                .unwrap(),
            CONTENT_SECURITY_POLICY,
            "{index_path}"
        );
        assert_eq!(
            resp.headers()
                .get("x-content-type-options")
                .unwrap()
                .to_str()
                .unwrap(),
            "nosniff",
            "{index_path}"
        );
        assert_eq!(
            resp.headers()
                .get("referrer-policy")
                .unwrap()
                .to_str()
                .unwrap(),
            "no-referrer",
            "{index_path}"
        );
        assert_eq!(
            resp.headers().get(CACHE_CONTROL).unwrap().to_str().unwrap(),
            "no-store",
            "{index_path}"
        );
        let html = resp.text().await.unwrap();
        assert!(
            html.contains(r#"data-theme="light" data-theme-pref="light""#),
            "expected injected light theme on {index_path}, got: {html}"
        );
    }

    server.stop().await;
}

#[tokio::test]
async fn bound_server_bind_schema_errors_arrow_type_prefs_500_and_security_headers() {
    let (tmp, root) = setup_workspace();

    // Copy `types.parquet` (contains projection-only `Binary` column `bin`) into the workspace.
    let types_parquet =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/data/types.parquet");
    std::fs::copy(&types_parquet, root.join("data/types.parquet")).unwrap();

    // Write a corrupt CSV file (invalid UTF-8 bytes) so DataFusion schema inference fails (`DS3008`).
    std::fs::write(root.join("data/corrupt.csv"), b"\xff\xfe\x00\x80\n").unwrap();

    // 1. `BoundServer::bind` error branches: nonexistent root, file-as-root, and port-in-use.
    let session = Arc::new(Session::new(
        Arc::new(DataFusionEngine::default()),
        Arc::new(SystemClock),
    ));
    let missing_err = BoundServer::bind(
        Arc::clone(&session),
        ServerConfig::new(tmp.path().join("does-not-exist")),
    )
    .await
    .unwrap_err();
    assert_eq!(missing_err.kind(), std::io::ErrorKind::NotFound);

    let file_root_err = BoundServer::bind(
        Arc::clone(&session),
        ServerConfig::new(root.join("data/orders.csv")),
    )
    .await
    .unwrap_err();
    assert_eq!(file_root_err.kind(), std::io::ErrorKind::InvalidInput);

    let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let occupied_port = occupied.local_addr().unwrap().port();
    let mut occupied_cfg = ServerConfig::new(&root);
    occupied_cfg.port = occupied_port;
    let in_use_err = BoundServer::bind(Arc::clone(&session), occupied_cfg)
        .await
        .unwrap_err();
    assert_eq!(in_use_err.kind(), std::io::ErrorKind::AddrInUse);
    drop(occupied);

    // 2. Pre-write a corrupt `ui-prefs.json` so `PATCH /api/prefs` fails with 500 Internal Server Error.
    let corrupt_cfg_dir = tmp.path().join("corrupt-cfg");
    std::fs::create_dir_all(&corrupt_cfg_dir).unwrap();
    let corrupt_prefs_path = corrupt_cfg_dir.join("ui-prefs.json");
    let corrupt_bytes = b"{ \"version\": 1, broken";
    std::fs::write(&corrupt_prefs_path, corrupt_bytes).unwrap();

    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(corrupt_cfg_dir);
    let server = TestServer::start(DataFusionEngine::default(), cfg).await;
    let raw = no_redirect_client();

    // 3. Security headers on `GET /` 401 (`unauthenticated_page`).
    let unauth_root = raw.get(server.url("/")).send().await.unwrap();
    assert_eq!(unauth_root.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        unauth_root.headers().get(CACHE_CONTROL).unwrap(),
        "no-store"
    );
    assert_eq!(
        unauth_root.headers().get("referrer-policy").unwrap(),
        "no-referrer"
    );
    assert_eq!(
        unauth_root.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );

    // 4. Security headers on `GET /?token=` (302 sign-in redirect).
    let signin = raw.get(&server.launch_url).send().await.unwrap();
    assert_eq!(signin.status(), StatusCode::FOUND);
    assert_eq!(signin.headers().get(CACHE_CONTROL).unwrap(), "no-store");
    assert_eq!(
        signin.headers().get("referrer-policy").unwrap(),
        "no-referrer"
    );
    assert_eq!(
        signin.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );
    let (name, sid, _) = parse_set_cookie(&signin);
    let cookie = format!("{name}={sid}");

    // 5. Security headers on `/api/*` 401 and 403.
    let api_401 = raw.get(server.url("/api/info")).send().await.unwrap();
    assert_eq!(api_401.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(api_401.headers().get(CACHE_CONTROL).unwrap(), "no-store");

    let api_403 = raw
        .post(server.url("/api/check"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, "http://evil.example")
        .json(&json!({ "text": "let a = 1;" }))
        .send()
        .await
        .unwrap();
    assert_eq!(api_403.status(), StatusCode::FORBIDDEN);
    assert_eq!(api_403.headers().get(CACHE_CONTROL).unwrap(), "no-store");

    // 6. Security headers on authenticated `/api/*` (200 and 404).
    let api_200 = raw
        .get(server.url("/api/info"))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(api_200.status(), StatusCode::OK);
    assert_eq!(api_200.headers().get(CACHE_CONTROL).unwrap(), "no-store");
    assert_eq!(
        api_200.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );

    let api_404 = raw
        .get(server.url("/api/nope"))
        .header(COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(api_404.status(), StatusCode::NOT_FOUND);
    assert_eq!(api_404.headers().get(CACHE_CONTROL).unwrap(), "no-store");
    assert_eq!(
        api_404.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );

    // 7. `GET /api/schema` with projection-only Arrow column (`Binary` in `types.parquet`)
    //    serializes `"arrowType": "Binary"` on wire JSON while mapped columns omit `"arrowType"`.
    let parquet_resp = raw
        .get(server.url("/api/schema"))
        .header(COOKIE, &cookie)
        .query(&[("source", "data/types.parquet")])
        .send()
        .await
        .unwrap();
    assert_eq!(parquet_resp.status(), StatusCode::OK);
    let raw_schema: serde_json::Value = parquet_resp.json().await.unwrap();
    let raw_cols = raw_schema["columns"].as_array().unwrap();
    let raw_id = raw_cols.iter().find(|c| c["name"] == "id").unwrap();
    assert_eq!(raw_id["type"], "long");
    assert!(raw_id.get("arrowType").is_none(), "{raw_id}");
    let raw_bin = raw_cols.iter().find(|c| c["name"] == "bin").unwrap();
    assert_eq!(raw_bin["type"], "Binary");
    assert_eq!(raw_bin["arrowType"], "Binary");

    let parsed_schema: SchemaResponse = serde_json::from_value(raw_schema).unwrap();
    let bin_col = parsed_schema
        .columns
        .iter()
        .find(|c| c.name == "bin")
        .unwrap();
    assert_eq!(bin_col.ty, "Binary");
    assert_eq!(bin_col.arrow_type.as_deref(), Some("Binary"));

    // 8. `GET /api/schema` error branches: missing/empty `?source=` (400), unmatched glob DS3004
    //    (404), and corrupt CSV (400).
    for url in [server.url("/api/schema"), server.url("/api/schema?source=")] {
        let resp = raw.get(&url).header(COOKIE, &cookie).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{url}");
        let err: ApiError = resp.json().await.unwrap();
        assert!(err.error.contains("source"), "{}", err.error);
    }

    let unmatched_glob = raw
        .get(server.url("/api/schema"))
        .header(COOKIE, &cookie)
        .query(&[("source", "data/no_such_*.csv")])
        .send()
        .await
        .unwrap();
    assert_eq!(unmatched_glob.status(), StatusCode::NOT_FOUND);
    let glob_report: JsonReport = unmatched_glob.json().await.unwrap();
    assert!(
        glob_report.diagnostics.iter().any(|d| d.code == "DS3004"),
        "{glob_report:?}"
    );

    let corrupt_csv = raw
        .get(server.url("/api/schema"))
        .header(COOKIE, &cookie)
        .query(&[("source", "data/corrupt.csv")])
        .send()
        .await
        .unwrap();
    assert_eq!(corrupt_csv.status(), StatusCode::BAD_REQUEST);
    let corrupt_report: JsonReport = corrupt_csv.json().await.unwrap();
    assert!(
        corrupt_report
            .diagnostics
            .iter()
            .any(|d| d.code == "DS3008"),
        "{corrupt_report:?}"
    );

    // 9. `PATCH /api/prefs` returns 500 JSON `ApiError` on a corrupt prefs file without overwriting it.
    let prefs_500 = raw
        .patch(server.url("/api/prefs"))
        .header(COOKIE, &cookie)
        .header(ORIGIN, server.origin())
        .json(&json!({ "theme": "light" }))
        .send()
        .await
        .unwrap();
    assert_eq!(prefs_500.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let prefs_err: ApiError = prefs_500.json().await.unwrap();
    assert!(
        prefs_err.error.contains("failed to save preferences"),
        "{}",
        prefs_err.error
    );
    assert_eq!(std::fs::read(&corrupt_prefs_path).unwrap(), corrupt_bytes);

    server.stop().await;
}

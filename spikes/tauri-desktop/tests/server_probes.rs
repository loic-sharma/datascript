use std::io::Write as _;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use datascript_datafusion::DataFusionEngine;
use datascript_engine::{Session, SystemClock};
use datascript_server::{BoundServer, ServerConfig};
use futures::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

fn data_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/data")
}

/// Writes a multi-megabyte CSV (~12 MB, 250k rows) so a streaming HTTP export cannot fit inside the
/// OS TCP send/receive buffers and stays genuinely in flight when the client pauses reading.
fn write_large_csv(dir: &Path, rows: usize) {
    let file = std::fs::File::create(dir.join("big.csv")).expect("create big.csv");
    let mut w = std::io::BufWriter::new(file);
    writeln!(w, "id,amount,payload").expect("write header");
    for i in 0..rows {
        writeln!(w, "{i},{}.5,abcdefghijklmnopqrstuvwxyz0123456789", i % 1000).expect("write row");
    }
    w.flush().expect("flush big.csv");
}

async fn send_raw_http(port: u16, raw_request: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect");
    stream
        .write_all(raw_request.as_bytes())
        .await
        .expect("write");
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(Duration::from_millis(500), stream.read_to_end(&mut buf)).await;
    String::from_utf8_lossy(&buf).into_owned()
}

/// Probes what a DNS-rebinding attacker (`Host: evil.example:<port>`,
/// `Origin: http://evil.example:<port>`, no launch token, no `ds_session_<port>` cookie) can reach
/// on `BoundServer`.
#[tokio::test]
async fn dns_rebinding_probe() {
    let engine = DataFusionEngine::default();
    let session = Arc::new(Session::new(Arc::new(engine), Arc::new(SystemClock)));
    let server = BoundServer::bind(session, ServerConfig::new(data_dir()))
        .await
        .expect("bind");
    let port = server.port();
    let (tx, rx) = oneshot::channel();
    let srv_handle = tokio::spawn(async move {
        let _ = server
            .serve_with_shutdown(async move {
                let _ = rx.await;
            })
            .await;
    });

    let cases = [
        (
            "GET /",
            format!("GET / HTTP/1.1\r\nHost: evil.example:{port}\r\nConnection: close\r\n\r\n"),
        ),
        (
            "GET /?token=guess",
            format!(
                "GET /?token=deadbeef HTTP/1.1\r\nHost: evil.example:{port}\r\nConnection: close\r\n\r\n"
            ),
        ),
        (
            "GET /theme-init.js",
            format!(
                "GET /theme-init.js HTTP/1.1\r\nHost: evil.example:{port}\r\nConnection: close\r\n\r\n"
            ),
        ),
        (
            "GET /api/info",
            format!(
                "GET /api/info HTTP/1.1\r\nHost: evil.example:{port}\r\nOrigin: http://evil.example:{port}\r\nConnection: close\r\n\r\n"
            ),
        ),
        (
            "POST /api/check",
            format!(
                "POST /api/check HTTP/1.1\r\nHost: evil.example:{port}\r\nOrigin: http://evil.example:{port}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
            ),
        ),
        (
            "GET /api/ws",
            format!(
                "GET /api/ws HTTP/1.1\r\nHost: evil.example:{port}\r\nOrigin: http://evil.example:{port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
            ),
        ),
    ];

    for (name, req) in cases {
        let resp = send_raw_http(port, &req).await;
        let status_line = resp.lines().next().unwrap_or("<empty>");
        eprintln!("[dns-rebinding] {name} -> {status_line}");
        assert!(
            status_line.contains(" 401 "),
            "{name} should return 401 without cookie/token, got: {status_line}"
        );
    }

    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(2), srv_handle).await;
}

/// Probes what happens when `BoundServer::serve_with_shutdown` is signalled while `WS /api/ws` is
/// open **and a query is actively running**:
/// - axum 0.8 detaches upgraded WebSocket connections from `serve_with_shutdown`, so
///   `serve_with_shutdown` returns promptly and closes the listening port;
/// - however, `handle_socket` has no shutdown signal: the in-flight query is NOT aborted (it runs
///   to completion after shutdown returned) AND subsequent queries sent on the same socket still
///   execute.
#[tokio::test]
async fn shutdown_with_open_websocket_probe() {
    let tmp = tempfile::tempdir().expect("tempdir");
    write_large_csv(tmp.path(), 250_000);

    let engine = DataFusionEngine::default();
    let session = Arc::new(Session::new(Arc::new(engine), Arc::new(SystemClock)));
    let server = BoundServer::bind(session, ServerConfig::new(tmp.path()))
        .await
        .expect("bind");
    let port = server.port();
    let launch_url = server.launch_url();
    let cookie_name = server.cookie_name().to_string();

    let (tx, rx) = oneshot::channel();
    let mut srv_handle = tokio::spawn(async move {
        server
            .serve_with_shutdown(async move {
                let _ = rx.await;
            })
            .await
    });

    // Sign in via `?token=` to obtain the session cookie.
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let resp = client.get(&launch_url).send().await.expect("sign-in");
    assert_eq!(resp.status(), 302);
    let set_cookie = resp
        .headers()
        .get("set-cookie")
        .expect("set-cookie")
        .to_str()
        .unwrap()
        .to_string();
    let cookie_pair = set_cookie.split(';').next().unwrap().to_string();
    assert!(cookie_pair.starts_with(&format!("{cookie_name}=")));

    // Open WS /api/ws with valid cookie + Origin.
    let mut ws_req = format!("ws://127.0.0.1:{port}/api/ws")
        .into_client_request()
        .unwrap();
    ws_req
        .headers_mut()
        .insert("Cookie", HeaderValue::from_str(&cookie_pair).unwrap());
    ws_req.headers_mut().insert(
        "Origin",
        HeaderValue::from_str(&format!("http://127.0.0.1:{port}")).unwrap(),
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req)
        .await
        .expect("ws connect");

    // Start a heavier query over the 250k-row CSV and signal shutdown as soon as `started`
    // arrives (before `done`), while the query is actively running.
    ws_stream
        .send(Message::Text(
            serde_json::json!({
                "type": "run",
                "runId": "in-flight-during-shutdown",
                "cells": [{ "kind": "datascript", "text": "from 'big.csv' | sort by amount desc, id desc | take 100" }],
                "targetCellIndex": 0,
                "mode": "cell"
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send run");

    let mut saw_started = false;
    let mut already_done = false;
    while let Ok(Some(Ok(msg))) =
        tokio::time::timeout(Duration::from_secs(10), ws_stream.next()).await
    {
        if let Message::Text(t) = msg {
            if t.contains("\"type\":\"started\"") {
                saw_started = true;
                break;
            }
            if t.contains("\"type\":\"done\"") {
                already_done = true;
                break;
            }
        }
    }
    assert!(
        saw_started && !already_done,
        "query should have started and still be running"
    );

    // Signal shutdown WHILE the query is actively executing on the open WebSocket.
    let _ = tx.send(());

    let res = tokio::time::timeout(Duration::from_secs(2), &mut srv_handle).await;
    eprintln!(
        "[shutdown-probe] serve_with_shutdown returned with WS open & query running: {:?}",
        res.is_ok()
    );
    assert!(
        res.is_ok(),
        "axum 0.8 detached the upgraded WS connection, so serve_with_shutdown returned"
    );

    // Confirm listening port is closed for new TCP connections.
    let port_refused = TcpStream::connect(("127.0.0.1", port)).await.is_err();
    eprintln!("[shutdown-probe] port {port} closed for new connections: {port_refused}");
    assert!(port_refused);

    // Confirm the in-flight query was NOT aborted by shutdown and still finishes.
    let mut in_flight_completed = false;
    while let Ok(Some(Ok(msg))) =
        tokio::time::timeout(Duration::from_secs(15), ws_stream.next()).await
    {
        if let Message::Text(t) = msg
            && t.contains("\"type\":\"done\"")
            && t.contains("\"in-flight-during-shutdown\"")
        {
            in_flight_completed = true;
            break;
        }
    }
    eprintln!(
        "[shutdown-probe] IN-FLIGHT QUERY KEPT RUNNING AND FINISHED AFTER SHUTDOWN: {in_flight_completed}"
    );
    assert!(
        in_flight_completed,
        "confirmed: in-flight WS query was not aborted when serve_with_shutdown returned"
    );

    // Confirm a brand-new query sent AFTER shutdown STILL executes on the zombie socket.
    ws_stream
        .send(Message::Text(
            serde_json::json!({
                "type": "run",
                "runId": "post-shutdown-zombie",
                "cells": [{ "kind": "datascript", "text": "from 'big.csv' | take 1" }],
                "targetCellIndex": 0,
                "mode": "cell"
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send post-shutdown query");

    let mut post_shutdown_succeeded = false;
    while let Ok(Some(Ok(msg))) =
        tokio::time::timeout(Duration::from_secs(10), ws_stream.next()).await
    {
        if let Message::Text(t) = msg
            && t.contains("\"type\":\"done\"")
            && t.contains("\"post-shutdown-zombie\"")
        {
            post_shutdown_succeeded = true;
            break;
        }
    }
    eprintln!(
        "[shutdown-probe] ZOMBIE WS STILL SERVING NEW QUERIES AFTER SHUTDOWN: {post_shutdown_succeeded}"
    );
    assert!(
        post_shutdown_succeeded,
        "confirmed: handle_socket has no shutdown signal and stays alive after serve_with_shutdown returns"
    );
}

/// Probes that an active, genuinely in-flight streaming HTTP export (`GET /api/export/{ticket}`
/// over a ~12 MB CSV that exceeds socket buffers when the client pauses reading) keeps
/// `serve_with_shutdown` blocked until the client disconnects or drains the response.
#[tokio::test]
async fn shutdown_with_in_flight_http_export_probe() {
    let tmp = tempfile::tempdir().expect("tempdir");
    write_large_csv(tmp.path(), 250_000);

    let engine = DataFusionEngine::default();
    let session = Arc::new(Session::new(Arc::new(engine), Arc::new(SystemClock)));
    let server = BoundServer::bind(session, ServerConfig::new(tmp.path()))
        .await
        .expect("bind");
    let port = server.port();
    let launch_url = server.launch_url();
    let cookie_name = server.cookie_name().to_string();

    let (tx, rx) = oneshot::channel();
    let mut srv_handle = tokio::spawn(async move {
        server
            .serve_with_shutdown(async move {
                let _ = rx.await;
            })
            .await
    });

    // Sign in and capture cookie + export ticket.
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let signin = client.get(&launch_url).send().await.expect("sign-in");
    assert_eq!(signin.status(), 302);
    let cookie_pair = signin
        .headers()
        .get("set-cookie")
        .expect("set-cookie")
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    assert!(cookie_pair.starts_with(&format!("{cookie_name}=")));

    let exp = client
        .post(format!("http://127.0.0.1:{port}/api/export"))
        .header("Cookie", &cookie_pair)
        .header("Origin", format!("http://127.0.0.1:{port}"))
        .json(&serde_json::json!({
            "cells": [{ "kind": "datascript", "text": "from 'big.csv'" }],
            "targetCellIndex": 0,
            "statementIndex": 0,
            "format": "csv"
        }))
        .send()
        .await
        .expect("post export");
    assert_eq!(exp.status(), 200);
    let body: serde_json::Value = exp.json().await.unwrap();
    let dl_path = body["url"].as_str().unwrap().to_string();

    // Open GET /api/export/{ticket} over a raw TCP stream, read only the response headers (not the
    // ~12 MB body), and keep the socket open so the server's streaming body stalls on backpressure.
    let mut raw_dl = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect raw download");
    let req = format!(
        "GET {dl_path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: {cookie_pair}\r\nConnection: close\r\n\r\n"
    );
    raw_dl
        .write_all(req.as_bytes())
        .await
        .expect("write raw export GET");
    let mut head_buf = [0u8; 256];
    let n = tokio::time::timeout(Duration::from_secs(5), raw_dl.read(&mut head_buf))
        .await
        .expect("read export headers timeout")
        .expect("read export headers");
    let head = String::from_utf8_lossy(&head_buf[..n]);
    assert!(
        head.starts_with("HTTP/1.1 200 "),
        "expected 200 OK for streaming export, got: {head}"
    );

    // Signal shutdown WHILE the ~12 MB export stream is paused mid-flight.
    let _ = tx.send(());

    let blocked = tokio::time::timeout(Duration::from_millis(800), &mut srv_handle)
        .await
        .is_err();
    eprintln!(
        "[export-shutdown-probe] serve_with_shutdown blocked while 12 MB HTTP export in flight: {blocked}"
    );
    assert!(
        blocked,
        "in-flight streaming HTTP export must hold axum::serve(...).with_graceful_shutdown(...) open"
    );

    // Closing the paused client socket lets the server finish shutting down promptly.
    drop(raw_dl);
    let stopped_after_drop = tokio::time::timeout(Duration::from_secs(3), &mut srv_handle)
        .await
        .is_ok();
    eprintln!(
        "[export-shutdown-probe] serve_with_shutdown exited after export client dropped: {stopped_after_drop}"
    );
    assert!(
        stopped_after_drop,
        "server should finish shutting down once the in-flight export closes"
    );
}

/// Probes that `BoundServer` binds and serves cleanly on `tauri::async_runtime` without a second
/// tokio runtime.
#[test]
fn tauri_async_runtime_probe() {
    let dir = data_dir();
    let res: Result<(), String> = tauri::async_runtime::block_on(async move {
        let engine = DataFusionEngine::default();
        let session = Arc::new(Session::new(Arc::new(engine), Arc::new(SystemClock)));
        let server = BoundServer::bind(session, ServerConfig::new(dir))
            .await
            .map_err(|e| e.to_string())?;
        let launch_url = server.launch_url();
        let (tx, rx) = oneshot::channel();
        let handle = tauri::async_runtime::spawn(async move {
            server
                .serve_with_shutdown(async move {
                    let _ = rx.await;
                })
                .await
        });

        let client = reqwest::Client::builder()
            .cookie_store(true)
            .build()
            .map_err(|e| e.to_string())?;
        let resp = client
            .get(&launch_url)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!(
                "expected 200 after redirect, got {}",
                resp.status()
            ));
        }
        let _ = tx.send(());
        handle
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        Ok(())
    });
    assert!(res.is_ok(), "tauri::async_runtime probe failed: {res:?}");
}

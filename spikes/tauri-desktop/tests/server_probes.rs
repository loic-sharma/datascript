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

/// Probes what happens when `BoundServer::serve_with_shutdown` is signalled while:
/// 1. `WS /api/ws` is still open (upgraded connections are detached from axum's graceful shutdown,
///    so `serve_with_shutdown` returns, freeing the port and dropping the watcher, BUT
///    `handle_socket` stays alive and STILL serves queries on the open socket!).
/// 2. An HTTP export download (`GET /api/export/{ticket}`) is still open (non-upgraded streaming
///    response keeps axum's graceful shutdown waiting until the response finishes or closes!).
#[tokio::test]
async fn shutdown_with_open_websocket_probe() {
    let engine = DataFusionEngine::default();
    let session = Arc::new(Session::new(Arc::new(engine), Arc::new(SystemClock)));
    let server = BoundServer::bind(session, ServerConfig::new(data_dir()))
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

    // Start a real query before shutdown.
    ws_stream
        .send(Message::Text(
            serde_json::json!({
                "type": "run",
                "runId": "pre-shutdown",
                "cells": [{ "kind": "datascript", "text": "from 'orders.csv' | take 5" }],
                "targetCellIndex": 0,
                "mode": "cell"
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send run");

    let mut saw_done = false;
    while let Ok(Some(Ok(msg))) =
        tokio::time::timeout(Duration::from_secs(5), ws_stream.next()).await
    {
        if let Message::Text(t) = msg
            && t.contains("\"type\":\"done\"")
        {
            saw_done = true;
            break;
        }
    }
    assert!(saw_done, "pre-shutdown query should succeed");

    // Signal shutdown WHILE ws_stream is STILL OPEN!
    let _ = tx.send(());

    let res = tokio::time::timeout(Duration::from_secs(2), &mut srv_handle).await;
    eprintln!(
        "[shutdown-probe] serve_with_shutdown returned with WS open: {:?}",
        res.is_ok()
    );
    assert!(
        res.is_ok(),
        "axum 0.8 detached the upgraded WS connection, so serve_with_shutdown returned"
    );

    // Confirm port is now freed (new TCP connect refused)
    let port_refused = TcpStream::connect(("127.0.0.1", port)).await.is_err();
    eprintln!("[shutdown-probe] port {port} closed for new connections: {port_refused}");
    assert!(port_refused);

    // NOW PROBE THE LEAK: send a NEW query over the STILL-OPEN WebSocket AFTER shutdown returned!
    ws_stream
        .send(Message::Text(
            serde_json::json!({
                "type": "run",
                "runId": "post-shutdown-zombie",
                "cells": [{ "kind": "datascript", "text": "from 'orders.csv' | take 1" }],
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
        tokio::time::timeout(Duration::from_secs(3), ws_stream.next()).await
    {
        if let Message::Text(t) = msg
            && t.contains("\"type\":\"done\"")
        {
            post_shutdown_succeeded = true;
            break;
        }
    }
    eprintln!(
        "[shutdown-probe] ZOMBIE WS STILL SERVING QUERIES AFTER serve_with_shutdown RETURNED: {post_shutdown_succeeded}"
    );
    assert!(
        post_shutdown_succeeded,
        "confirmed: handle_socket has no shutdown signal and stays alive after serve_with_shutdown returns"
    );
}

/// Probes that an active HTTP keep-alive or slow-reading streaming export (`GET /api/export/{ticket}`)
/// blocks `serve_with_shutdown` until the response stream finishes or the client disconnects.
#[tokio::test]
async fn shutdown_with_in_flight_http_export_probe() {
    let engine = DataFusionEngine::default();
    let session = Arc::new(Session::new(Arc::new(engine), Arc::new(SystemClock)));
    let server = BoundServer::bind(session, ServerConfig::new(data_dir()))
        .await
        .expect("bind");
    let port = server.port();
    let launch_url = server.launch_url();

    let (tx, rx) = oneshot::channel();
    let mut srv_handle = tokio::spawn(async move {
        server
            .serve_with_shutdown(async move {
                let _ = rx.await;
            })
            .await
    });

    let client = reqwest::Client::builder()
        .cookie_store(true)
        .build()
        .unwrap();
    let r = client.get(&launch_url).send().await.expect("sign-in");
    assert!(r.status().is_success());

    let exp = client
        .post(format!("http://127.0.0.1:{port}/api/export"))
        .header("Origin", format!("http://127.0.0.1:{port}"))
        .json(&serde_json::json!({
            "cells": [{ "kind": "datascript", "text": "from 'orders.csv'" }],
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

    // Start GET /api/export/{ticket} without draining the response body yet.
    let dl_resp = client
        .get(format!("http://127.0.0.1:{port}{dl_path}"))
        .send()
        .await
        .expect("get export");
    assert_eq!(dl_resp.status(), 200);

    // Signal shutdown while response is still held open.
    let _ = tx.send(());

    let blocked = tokio::time::timeout(Duration::from_millis(600), &mut srv_handle)
        .await
        .is_err();
    eprintln!(
        "[export-shutdown-probe] serve_with_shutdown blocked while HTTP export body undrained: {blocked}"
    );
    drop(dl_resp);
    drop(client);
    if blocked {
        let stopped_after_drop = tokio::time::timeout(Duration::from_secs(2), &mut srv_handle)
            .await
            .is_ok();
        eprintln!(
            "[export-shutdown-probe] serve_with_shutdown exited after response dropped: {stopped_after_drop}"
        );
        assert!(stopped_after_drop);
    }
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

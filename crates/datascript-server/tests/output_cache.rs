//! Integration tests for `datascript-server` local output cache endpoints (M4-07).

use std::path::PathBuf;
use std::sync::Arc;

use datascript_compiler::ir::RenderSpec;
use datascript_datafusion::DataFusionEngine;
use datascript_engine::{Session, SystemClock};
use datascript_server::{
    ApiError, BoundServer, CachedCellMeta, CachedResultMeta, MAX_CACHE_REQUEST_BODY_BYTES,
    OUTPUT_CACHE_SCHEMA_VERSION, OutputCacheClearResponse, OutputCacheConfig,
    OutputCacheLookupCell, OutputCacheLookupRequest, OutputCachePutResponse, RunMode, SchemaColumn,
    ServerConfig, WorkspaceInfo, decode_cached_cell_frame, decode_lookup_batch_frame,
    encode_cached_cell_frame,
};
use reqwest::header::{CONTENT_TYPE, ORIGIN, SET_COOKIE};
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

struct TestServer {
    port: u16,
    launch_url: String,
    shutdown: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<std::io::Result<()>>>,
}

impl TestServer {
    async fn start(config: ServerConfig) -> Self {
        let session = Arc::new(Session::new(
            Arc::new(DataFusionEngine::default()),
            Arc::new(SystemClock),
        ));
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

async fn signed_in_client(server: &TestServer) -> Client {
    let client = Client::builder().cookie_store(true).build().unwrap();
    let resp = client.get(&server.launch_url).send().await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    client
}

fn fp(text: &str) -> String {
    let mut h = Sha256::new();
    h.update(text.as_bytes());
    hex::encode(h.finalize())
}

fn sample_meta(path: &str, fingerprint_hash: &str, cell_index: usize) -> CachedCellMeta {
    CachedCellMeta {
        version: OUTPUT_CACHE_SCHEMA_VERSION,
        path: path.to_string(),
        fingerprint_hash: fingerprint_hash.to_string(),
        cell_index,
        active_cell_indices: None,
        cached_at_ms: 1_733_800_000_000,
        mode: RunMode::Cell,
        statement_index: None,
        now_micros: Some(1_733_800_000_000_000),
        row_limit: 10_000,
        duration_ms: Some(18),
        bindings_count: 0,
        diagnostics: Vec::new(),
        results: vec![CachedResultMeta {
            statement_index: 0,
            source_count: 1,
            columns: vec![
                SchemaColumn {
                    name: "customer_id".into(),
                    ty: "string".into(),
                    arrow_type: None,
                },
                SchemaColumn {
                    name: "revenue".into(),
                    ty: "real".into(),
                    arrow_type: None,
                },
            ],
            render: Some(
                serde_json::from_value::<RenderSpec>(serde_json::json!({
                    "kind": "columnchart",
                    "x": "customer_id",
                    "y": ["revenue"],
                    "series": [],
                    "title": "Revenue",
                    "legend": "visible",
                    "stacking": "default"
                }))
                .unwrap(),
            ),
            rows: 2,
            truncated: false,
            duration_ms: Some(17),
            diagnostics: Vec::new(),
            batch_chunk_start: 0,
            batch_chunk_count: 1,
        }],
    }
}

fn setup_dirs() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    let config_dir = dir.path().join("config");
    let cache_dir = dir.path().join("cache");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join("sales.dsnb"),
        "```ds\nfrom 'orders.csv' | take 2\n```\n",
    )
    .unwrap();
    (dir, root, config_dir, cache_dir)
}

#[tokio::test]
async fn output_cache_auth_and_origin_enforcement() {
    let (_tmp, root, config_dir, cache_dir) = setup_dirs();
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(config_dir);
    cfg.cache_dir = Some(cache_dir);
    let server = TestServer::start(cfg).await;

    let anon = Client::new();
    let frame =
        encode_cached_cell_frame(&sample_meta("sales.dsnb", &fp("q"), 0), &[b"ipc"]).unwrap();

    // Missing session cookie → 401.
    let res = anon
        .put(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .body(frame.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    let res = anon
        .post(server.url("/api/output-cache/lookup"))
        .header(ORIGIN, server.origin())
        .json(&OutputCacheLookupRequest {
            path: "sales.dsnb".into(),
            cells: vec![],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    let res = anon
        .delete(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // Valid cookie but wrong Origin → 403.
    let client = signed_in_client(&server).await;
    let res = client
        .put(server.url("/api/output-cache"))
        .header(ORIGIN, "http://evil.example")
        .body(frame)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    let res = client
        .post(server.url("/api/output-cache/lookup"))
        .header(ORIGIN, "http://evil.example")
        .json(&OutputCacheLookupRequest {
            path: "sales.dsnb".into(),
            cells: vec![],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    let res = client
        .delete(server.url("/api/output-cache"))
        .header(ORIGIN, "http://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    server.stop().await;
}

#[tokio::test]
async fn output_cache_survives_restart_on_new_port_without_touching_workspace() {
    let (_tmp, root, config_dir, cache_dir) = setup_dirs();
    let initial_nb = std::fs::read_to_string(root.join("sales.dsnb")).unwrap();

    // Launch #1
    let mut cfg1 = ServerConfig::new(&root);
    cfg1.config_dir = Some(config_dir.clone());
    cfg1.cache_dir = Some(cache_dir.clone());
    let server1 = TestServer::start(cfg1).await;
    let port1 = server1.port;
    let client1 = signed_in_client(&server1).await;

    // GET /api/info advertises outputCache = true.
    let info: WorkspaceInfo = client1
        .get(server1.url("/api/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(info.capabilities.output_cache);

    let hash = fp("\x1dfrom 'orders.csv' | take 2");
    let meta = sample_meta("sales.dsnb", &hash, 0);
    let payload = encode_cached_cell_frame(&meta, &[b"arrow-ipc-bytes-v1"]).unwrap();

    let put_resp = client1
        .put(server1.url("/api/output-cache"))
        .header(ORIGIN, server1.origin())
        .header(CONTENT_TYPE, "application/octet-stream")
        .body(payload)
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status(), StatusCode::OK);
    let put_body: OutputCachePutResponse = put_resp.json().await.unwrap();
    assert!(put_body.stored);
    assert!(put_body.size_bytes > 0);

    server1.stop().await;

    // Verify no extra files were written inside the workspace root and `.dsnb` is untouched.
    let workspace_entries: Vec<String> = std::fs::read_dir(&root)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(workspace_entries, vec!["sales.dsnb".to_string()]);
    assert_eq!(
        std::fs::read_to_string(root.join("sales.dsnb")).unwrap(),
        initial_nb
    );

    // Launch #2 on a fresh random port with the same workspace root + cache dir.
    let mut cfg2 = ServerConfig::new(&root);
    cfg2.config_dir = Some(config_dir);
    cfg2.cache_dir = Some(cache_dir);
    let server2 = TestServer::start(cfg2).await;
    assert_ne!(server2.port, port1);
    let client2 = signed_in_client(&server2).await;

    // Look up the same fingerprint shifted to cellIndex 3 (as if Markdown cells were inserted above).
    let lookup_resp = client2
        .post(server2.url("/api/output-cache/lookup"))
        .header(ORIGIN, server2.origin())
        .json(&OutputCacheLookupRequest {
            path: "sales.dsnb".into(),
            cells: vec![OutputCacheLookupCell {
                cell_index: 3,
                fingerprint_hash: hash.clone(),
            }],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(lookup_resp.status(), StatusCode::OK);
    let batch_bytes = lookup_resp.bytes().await.unwrap();
    let entries = decode_lookup_batch_frame(&batch_bytes).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].0, 3);
    let (decoded_meta, decoded_chunks) = decode_cached_cell_frame(&entries[0].1).unwrap();
    assert_eq!(decoded_meta, meta);
    assert_eq!(decoded_chunks, vec![b"arrow-ipc-bytes-v1".to_vec()]);

    // Clear cache via DELETE /api/output-cache.
    let del_resp = client2
        .delete(server2.url("/api/output-cache"))
        .header(ORIGIN, server2.origin())
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);
    let cleared: OutputCacheClearResponse = del_resp.json().await.unwrap();
    assert_eq!(cleared.cleared_entries, 1);
    assert!(cleared.cleared_bytes > 0);

    // Subsequent lookup returns 0 entries.
    let after_clear = client2
        .post(server2.url("/api/output-cache/lookup"))
        .header(ORIGIN, server2.origin())
        .json(&OutputCacheLookupRequest {
            path: "sales.dsnb".into(),
            cells: vec![OutputCacheLookupCell {
                cell_index: 3,
                fingerprint_hash: hash,
            }],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(after_clear.status(), StatusCode::OK);
    let empty_entries = decode_lookup_batch_frame(&after_clear.bytes().await.unwrap()).unwrap();
    assert!(empty_entries.is_empty());

    server2.stop().await;
}

#[tokio::test]
async fn output_cache_rejects_bad_paths_hashes_and_oversized_entries() {
    let (_tmp, root, config_dir, cache_dir) = setup_dirs();
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(config_dir);
    cfg.cache_dir = Some(cache_dir);
    cfg.output_cache = OutputCacheConfig {
        max_bytes: 1024 * 1024,
        max_entries: 16,
        max_entry_bytes: 1024,
        ..OutputCacheConfig::default()
    };
    let server = TestServer::start(cfg).await;
    let client = signed_in_client(&server).await;

    // Path traversal → 403.
    let bad_path_frame =
        encode_cached_cell_frame(&sample_meta("../escape.dsnb", &fp("q"), 0), &[b"x"]).unwrap();
    let resp = client
        .put(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .body(bad_path_frame)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    let err: ApiError = resp.json().await.unwrap();
    assert!(!err.error.is_empty());

    // Invalid fingerprint hash → 400.
    let resp = client
        .post(server.url("/api/output-cache/lookup"))
        .header(ORIGIN, server.origin())
        .json(&OutputCacheLookupRequest {
            path: "sales.dsnb".into(),
            cells: vec![OutputCacheLookupCell {
                cell_index: 0,
                fingerprint_hash: "not-hex".into(),
            }],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // Oversized entry → 413 JSON ApiError.
    let big = vec![0x42u8; 2048];
    let big_frame =
        encode_cached_cell_frame(&sample_meta("sales.dsnb", &fp("big"), 0), &[&big]).unwrap();
    let resp = client
        .put(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .body(big_frame)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let err: ApiError = resp.json().await.unwrap();
    assert!(err.error.contains("limit"));

    server.stop().await;
}

#[tokio::test]
async fn output_cache_active_cell_indices_pruning_filtered_delete_and_lookup_validation() {
    let (_tmp, root, config_dir, cache_dir) = setup_dirs();
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(config_dir);
    cfg.cache_dir = Some(cache_dir.clone());
    let server = TestServer::start(cfg).await;
    let client = signed_in_client(&server).await;

    // 1. `PUT /api/output-cache` with `activeCellIndices` prunes obsolete shifted-index entries.
    let fp_dup = fp("shared-cell-body");
    let frame_idx0 =
        encode_cached_cell_frame(&sample_meta("sales.dsnb", &fp_dup, 0), &[b"v0"]).unwrap();
    let frame_idx2 =
        encode_cached_cell_frame(&sample_meta("sales.dsnb", &fp_dup, 2), &[b"v2"]).unwrap();

    let r0: OutputCachePutResponse = client
        .put(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .body(frame_idx0)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let r2: OutputCachePutResponse = client
        .put(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .body(frame_idx2)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Now cell 0 shifted to cell 3 while cell 2 stayed live: activeCellIndices = [2, 3] prunes 0.
    let mut meta_idx3 = sample_meta("sales.dsnb", &fp_dup, 3);
    meta_idx3.active_cell_indices = Some(vec![2, 3]);
    let frame_idx3 = encode_cached_cell_frame(&meta_idx3, &[b"v3"]).unwrap();
    let r3: OutputCachePutResponse = client
        .put(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .body(frame_idx3)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let entries_dir = cache_dir
        .join(format!("v{OUTPUT_CACHE_SCHEMA_VERSION}"))
        .join("entries");
    assert!(
        !entries_dir.join(format!("{}.dsout", r0.entry_id)).exists(),
        "obsolete shifted-index entry 0 should be unlinked"
    );
    assert!(entries_dir.join(format!("{}.dsout", r2.entry_id)).exists());
    assert!(entries_dir.join(format!("{}.dsout", r3.entry_id)).exists());

    // 2. Seed additional entries across two files/fingerprints/indices to test filtered DELETE.
    let fp_other = fp("other-cell-body");
    let frame_other_fp =
        encode_cached_cell_frame(&sample_meta("sales.dsnb", &fp_other, 5), &[b"v5"]).unwrap();
    let frame_second_file =
        encode_cached_cell_frame(&sample_meta("other.dsnb", &fp_dup, 0), &[b"other-file"]).unwrap();
    for frame in [frame_other_fp, frame_second_file] {
        let resp = client
            .put(server.url("/api/output-cache"))
            .header(ORIGIN, server.origin())
            .body(frame)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    // 2a. DELETE with `?path=&cellIndex=` removes only cellIndex=2 in sales.dsnb (keeps 3 and 5).
    let del_idx: OutputCacheClearResponse = client
        .delete(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .query(&[("path", "sales.dsnb"), ("cellIndex", "2")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_idx.cleared_entries, 1);

    // 2b. DELETE with `?path=&fingerprintHash=` removes only fp_dup (cellIndex 3) in sales.dsnb,
    //     keeping fp_other (cellIndex 5) in sales.dsnb and fp_dup in other.dsnb.
    let del_fp: OutputCacheClearResponse = client
        .delete(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .query(&[("path", "sales.dsnb"), ("fingerprintHash", fp_dup.as_str())])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_fp.cleared_entries, 1);

    // 2c. DELETE with `?path=sales.dsnb` removes the remaining sales.dsnb entry (cellIndex 5),
    //     leaving `other.dsnb` intact.
    let del_path: OutputCacheClearResponse = client
        .delete(server.url("/api/output-cache"))
        .header(ORIGIN, server.origin())
        .query(&[("path", "sales.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_path.cleared_entries, 1);

    // Confirm `other.dsnb` still hits.
    let other_hit = client
        .post(server.url("/api/output-cache/lookup"))
        .header(ORIGIN, server.origin())
        .json(&OutputCacheLookupRequest {
            path: "other.dsnb".into(),
            cells: vec![OutputCacheLookupCell {
                cell_index: 0,
                fingerprint_hash: fp_dup.clone(),
            }],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(other_hit.status(), StatusCode::OK);
    let other_entries = decode_lookup_batch_frame(&other_hit.bytes().await.unwrap()).unwrap();
    assert_eq!(other_entries.len(), 1);

    // 2d. DELETE validation errors:
    //     - missing `path` with filter (`fingerprintHash` or `cellIndex`) -> 400 ApiError
    //     - traversal `path` -> 403 ApiError
    //     - non-numeric `cellIndex=abc` -> 400 ApiError
    for (params, expected_status) in [
        (
            vec![("fingerprintHash", fp_dup.as_str())],
            StatusCode::BAD_REQUEST,
        ),
        (vec![("cellIndex", "0")], StatusCode::BAD_REQUEST),
        (vec![("path", "../escape.dsnb")], StatusCode::FORBIDDEN),
        (
            vec![("path", "sales.dsnb"), ("cellIndex", "abc")],
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let resp = client
            .delete(server.url("/api/output-cache"))
            .header(ORIGIN, server.origin())
            .query(&params)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), expected_status, "{params:?}");
        let err: ApiError = resp.json().await.unwrap();
        assert!(!err.error.is_empty());
    }

    // 3. `POST /api/output-cache/lookup` validation:
    //    - duplicate `cellIndex` -> 400 ApiError
    //    - traversal `path` -> 403 ApiError
    //    - empty `cells: []` -> 200 OK with empty `DSBATCH1` frame
    let dup_resp = client
        .post(server.url("/api/output-cache/lookup"))
        .header(ORIGIN, server.origin())
        .json(&OutputCacheLookupRequest {
            path: "other.dsnb".into(),
            cells: vec![
                OutputCacheLookupCell {
                    cell_index: 1,
                    fingerprint_hash: fp_dup.clone(),
                },
                OutputCacheLookupCell {
                    cell_index: 1,
                    fingerprint_hash: fp_other.clone(),
                },
            ],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(dup_resp.status(), StatusCode::BAD_REQUEST);
    let dup_err: ApiError = dup_resp.json().await.unwrap();
    assert!(dup_err.error.contains("duplicate"), "{}", dup_err.error);

    let trav_resp = client
        .post(server.url("/api/output-cache/lookup"))
        .header(ORIGIN, server.origin())
        .json(&OutputCacheLookupRequest {
            path: "../escape.dsnb".into(),
            cells: vec![OutputCacheLookupCell {
                cell_index: 0,
                fingerprint_hash: fp_dup,
            }],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(trav_resp.status(), StatusCode::FORBIDDEN);
    let trav_err: ApiError = trav_resp.json().await.unwrap();
    assert!(!trav_err.error.is_empty());

    let empty_resp = client
        .post(server.url("/api/output-cache/lookup"))
        .header(ORIGIN, server.origin())
        .json(&OutputCacheLookupRequest {
            path: "other.dsnb".into(),
            cells: vec![],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(empty_resp.status(), StatusCode::OK);
    let empty_bytes = empty_resp.bytes().await.unwrap();
    assert_eq!(&empty_bytes[..8], b"DSBATCH1");
    let decoded_empty = decode_lookup_batch_frame(&empty_bytes).unwrap();
    assert!(decoded_empty.is_empty());

    server.stop().await;
}

#[tokio::test]
async fn output_cache_body_cap_returns_413_and_unwritable_cache_dir_returns_503() {
    let (_tmp, root, config_dir, cache_dir) = setup_dirs();

    // 1. Raw HTTP PUT exceeding `MAX_CACHE_REQUEST_BODY_BYTES` -> 413 JSON `ApiError` via BytesRejection.
    let mut cfg = ServerConfig::new(&root);
    cfg.config_dir = Some(config_dir.clone());
    cfg.cache_dir = Some(cache_dir);
    let server = TestServer::start(cfg).await;

    let no_redir = Client::builder().redirect(Policy::none()).build().unwrap();
    let signin = no_redir.get(&server.launch_url).send().await.unwrap();
    let cookie = signin
        .headers()
        .get(SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();

    let total = MAX_CACHE_REQUEST_BODY_BYTES + 1;
    let stream = TcpStream::connect(("127.0.0.1", server.port))
        .await
        .unwrap();
    let (mut reader, mut writer) = stream.into_split();
    let head = format!(
        "PUT /api/output-cache HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/octet-stream\r\nContent-Length: {total}\r\nCookie: {cookie}\r\nOrigin: {}\r\nConnection: close\r\n\r\n",
        server.port,
        server.origin()
    );
    let write_task = tokio::spawn(async move {
        if writer.write_all(head.as_bytes()).await.is_err() {
            return writer;
        }
        let chunk = vec![0xABu8; 64 * 1024];
        let mut remaining = total;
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
            .unwrap_or_else(|e| panic!("PUT /api/output-cache 413: failed reading headers: {e}"));
        assert!(
            n > 0,
            "PUT /api/output-cache 413: unexpected EOF before headers: {:?}",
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
        "PUT /api/output-cache 413: expected application/json Content-Type, got `{content_type}`"
    );
    let body_start = header_end + 4;
    if let Some(len) = content_length {
        while raw.len() < body_start + len {
            let n = reader
                .read(&mut buf)
                .await
                .unwrap_or_else(|e| panic!("PUT /api/output-cache 413: failed reading body: {e}"));
            assert!(
                n > 0,
                "PUT /api/output-cache 413: unexpected EOF reading {len}-byte body"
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
    assert_eq!(
        status, 413,
        "expected 413, got head:\n{resp_head}\nbody:\n{resp_body}"
    );
    let err: ApiError = serde_json::from_str(resp_body)
        .unwrap_or_else(|e| panic!("expected JSON ApiError, got {resp_body:?}: {e}"));
    assert!(err.error.contains("limit"), "{}", err.error);
    server.stop().await;

    // 2. Unwritable cache_dir (regular file blocking directory creation) -> 503 Service Unavailable.
    let blocker = _tmp.path().join("cache-is-a-file");
    std::fs::write(&blocker, b"not a directory").unwrap();
    let mut cfg_unwritable = ServerConfig::new(&root);
    cfg_unwritable.config_dir = Some(config_dir);
    cfg_unwritable.cache_dir = Some(blocker);
    let server2 = TestServer::start(cfg_unwritable).await;
    let client2 = signed_in_client(&server2).await;

    let frame =
        encode_cached_cell_frame(&sample_meta("sales.dsnb", &fp("q"), 0), &[b"ipc"]).unwrap();
    let resp = client2
        .put(server2.url("/api/output-cache"))
        .header(ORIGIN, server2.origin())
        .body(frame)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let err: ApiError = resp.json().await.unwrap();
    assert!(
        err.error.contains("output cache unavailable"),
        "{}",
        err.error
    );
    server2.stop().await;
}

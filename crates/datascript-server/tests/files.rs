//! Integration tests for `datascript-server` workspace files API (M4-20 acceptance criteria).

use std::path::PathBuf;
use std::sync::Arc;

use datascript_compiler::Cell;
use datascript_datafusion::DataFusionEngine;
use datascript_engine::{Session, SystemClock};
use datascript_server::{
    ApiError, BoundServer, CheckResponse, DeleteResult, FileDocument, FileEntry, FileEntryKind,
    FileListResponse, MAX_DOCUMENT_JSON_BODY_BYTES, MAX_EDITABLE_FILE_BYTES, ServerConfig,
    WorkspaceFileKind, WorkspaceInfo, WriteResult, compute_file_version,
};
use reqwest::header::{CONTENT_TYPE, ORIGIN, SET_COOKIE};
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use serde_json::json;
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
    async fn start(root: &PathBuf, config_dir: PathBuf) -> Self {
        let session = Arc::new(Session::new(
            Arc::new(DataFusionEngine::default()),
            Arc::new(SystemClock),
        ));
        let mut cfg = ServerConfig::new(root);
        cfg.config_dir = Some(config_dir);
        let bound = BoundServer::bind(session, cfg)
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

    async fn signed_in_client(&self) -> Client {
        let client = Client::builder().cookie_store(true).build().unwrap();
        let resp = client.get(&self.launch_url).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        client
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
        "order_id,customer_id,amount\no-1,c-1,120.5\n",
    )
    .unwrap();
    std::fs::write(root.join("data/orders.parquet"), b"PAR1fake").unwrap();
    std::fs::write(root.join("data/events.ndjson"), "{\"id\":1}\n").unwrap();
    std::fs::write(root.join("README.md"), "# Workspace\n").unwrap();
    (dir, root)
}

#[tokio::test]
async fn info_advertises_workspace_files_capability_and_auth_protects_file_routes() {
    let (tmp, root) = setup_workspace();
    std::fs::write(root.join("query.ds"), "let x = 1;\n").unwrap();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;

    // Unauthenticated requests are rejected with 401.
    let unauth = Client::new();
    assert_eq!(
        unauth
            .get(server.url("/api/files"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        unauth
            .get(server.url("/api/file"))
            .query(&[("path", "query.ds")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        unauth
            .post(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": "new.ds", "text": "let a = 1;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        unauth
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": "query.ds", "expectedVersion": "v", "text": "let x = 2;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    let client = server.signed_in_client().await;

    // GET /api/info reports capabilities.workspaceFiles == true.
    let info: WorkspaceInfo = client
        .get(server.url("/api/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(info.capabilities.workspace_files);

    // Mutating POST/PUT without Origin or with bad Origin -> 403.
    assert_eq!(
        client
            .post(server.url("/api/file"))
            .json(&json!({ "path": "new.ds", "text": "let a = 1;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, "http://evil.example")
            .json(&json!({ "path": "query.ds", "expectedVersion": "v", "text": "let x = 2;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    server.stop().await;
}

#[tokio::test]
async fn list_files_hides_clutter_by_default_classifies_entries_and_blocks_escapes() {
    let (tmp, root) = setup_workspace();
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::create_dir_all(root.join("node_modules")).unwrap();
    std::fs::create_dir_all(root.join("target")).unwrap();
    std::fs::write(root.join(".DS_Store"), b"junk").unwrap();
    std::fs::write(root.join("Thumbs.db"), b"junk").unwrap();
    std::fs::write(
        root.join("notebooks/sales.dsnb"),
        "```ds\nlet x = 1;\n```\n",
    )
    .unwrap();
    std::fs::write(root.join("notebooks/adhoc.ds"), "let x = 1;\n").unwrap();
    std::fs::write(root.join("data/sheet.xlsx"), b"xlsx").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // Root listing hides dotfiles and clutter by default.
    let root_list: FileListResponse = client
        .get(server.url("/api/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(root_list.dir, "");
    let names: Vec<&str> = root_list.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["data", "notebooks", "README.md"]);
    assert_eq!(root_list.entries[0].kind, FileEntryKind::Directory);
    assert_eq!(root_list.entries[0].size_bytes, None);
    assert_eq!(root_list.entries[2].kind, FileEntryKind::Markdown);
    assert!(root_list.entries[2].size_bytes.is_some());

    // includeHidden=true surfaces dotfiles and clutter with `isHidden: true`.
    let hidden_list: FileListResponse = client
        .get(server.url("/api/files"))
        .query(&[("includeHidden", "true")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let hidden_names: Vec<&str> = hidden_list
        .entries
        .iter()
        .filter(|e| e.is_hidden)
        .map(|e| e.name.as_str())
        .collect();
    for expected in [".git", "node_modules", "target", ".DS_Store", "Thumbs.db"] {
        assert!(
            hidden_names.contains(&expected),
            "expected `{expected}` in {hidden_names:?}"
        );
    }

    // Subdirectory listings classify notebooks, scripts, and data files accurately.
    let nb_list: FileListResponse = client
        .get(server.url("/api/files"))
        .query(&[("dir", "notebooks")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nb_list.dir, "notebooks");
    assert_eq!(nb_list.entries.len(), 2);
    assert_eq!(nb_list.entries[0].path, "notebooks/adhoc.ds");
    assert_eq!(nb_list.entries[0].kind, FileEntryKind::Script);
    assert_eq!(nb_list.entries[1].path, "notebooks/sales.dsnb");
    assert_eq!(nb_list.entries[1].kind, FileEntryKind::Notebook);

    let data_list: FileListResponse = client
        .get(server.url("/api/files"))
        .query(&[("dir", "data")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        data_list
            .entries
            .iter()
            .all(|e| e.kind == FileEntryKind::Data),
        "{:?}",
        data_list.entries
    );

    // Sandbox escapes -> 403; missing dir -> 404; file as dir -> 400.
    for bad in ["..", "../workspace", "/etc", "notebooks/../../etc"] {
        let resp = client
            .get(server.url("/api/files"))
            .query(&[("dir", bad)])
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{bad}");
    }
    assert_eq!(
        client
            .get(server.url("/api/files"))
            .query(&[("dir", "does-not-exist")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(server.url("/api/files"))
            .query(&[("dir", "README.md")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    server.stop().await;
}

#[tokio::test]
async fn refuses_data_files_and_non_datascript_creates() {
    let (tmp, root) = setup_workspace();
    std::fs::write(root.join("data/events.json"), "[{\"id\":1}]\n").unwrap();
    std::fs::write(root.join("data/sheet.xlsx"), b"xlsx").unwrap();
    std::fs::write(root.join("data/orders.csv.gz"), b"gz").unwrap();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    let original_csv = std::fs::read(root.join("data/orders.csv")).unwrap();
    let original_parquet = std::fs::read(root.join("data/orders.parquet")).unwrap();
    let original_json = std::fs::read(root.join("data/events.json")).unwrap();

    // Data files are refused on GET, POST, and PUT.
    for path in [
        "data/orders.csv",
        "data/orders.parquet",
        "data/events.json",
        "data/events.ndjson",
        "data/sheet.xlsx",
        "data/orders.csv.gz",
        "data/new.csv",
        "data/new.parquet",
    ] {
        // GET refused.
        let get_resp = client
            .get(server.url("/api/file"))
            .query(&[("path", path)])
            .send()
            .await
            .unwrap();
        assert_eq!(get_resp.status(), StatusCode::FORBIDDEN, "GET {path}");

        // POST refused.
        let post_resp = client
            .post(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": path, "text": "tampered" }))
            .send()
            .await
            .unwrap();
        assert_eq!(post_resp.status(), StatusCode::FORBIDDEN, "POST {path}");

        // PUT refused.
        let put_resp = client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": path,
                "expectedVersion": "v1:0:deadbeef",
                "text": "tampered"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(put_resp.status(), StatusCode::FORBIDDEN, "PUT {path}");
    }

    // POST /api/file still refuses `.txt`, `.md`, extensionless, and bare dotfile paths.
    for path in [
        "README.md",
        "new.md",
        "notes.txt",
        "config.yaml",
        "plainfile",
        ".env",
        ".ds",
        ".dsnb",
    ] {
        let post_resp = client
            .post(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": path, "text": "created" }))
            .send()
            .await
            .unwrap();
        assert_eq!(post_resp.status(), StatusCode::FORBIDDEN, "POST {path}");
    }

    // Data files must be completely untouched and no non-DataScript files were created.
    assert_eq!(
        std::fs::read(root.join("data/orders.csv")).unwrap(),
        original_csv
    );
    assert_eq!(
        std::fs::read(root.join("data/orders.parquet")).unwrap(),
        original_parquet
    );
    assert_eq!(
        std::fs::read(root.join("data/events.json")).unwrap(),
        original_json
    );
    assert!(!root.join("data/new.csv").exists());
    assert!(!root.join("data/new.parquet").exists());
    assert!(!root.join("notes.txt").exists());
    assert!(!root.join("new.md").exists());

    server.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn refuses_in_root_and_dangling_symlinks_on_every_route() {
    use std::os::unix::fs::symlink;

    let (tmp, root) = setup_workspace();
    std::fs::write(root.join("notebooks/real.ds"), "let ok = 1;\n").unwrap();

    // In-root file symlink with a `.ds` extension pointing to a data file!
    symlink(root.join("data/orders.csv"), root.join("notes.ds")).unwrap();
    // In-root `.dsnb` symlink pointing to a data file.
    symlink(root.join("data/orders.csv"), root.join("notes.dsnb")).unwrap();
    // Dangling `.ds` symlink pointing to a nonexistent file.
    symlink(root.join("data/missing.csv"), root.join("dangling.ds")).unwrap();
    // In-root symlinked directory pointing to `notebooks`.
    symlink(root.join("notebooks"), root.join("linked_dir")).unwrap();

    let original_csv = std::fs::read(root.join("data/orders.csv")).unwrap();
    let original_real = std::fs::read(root.join("notebooks/real.ds")).unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // GET /api/files omits symlink entries from root listing and refuses `?dir=linked_dir`.
    let root_list: FileListResponse = client
        .get(server.url("/api/files"))
        .query(&[("includeHidden", "true")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for sym_name in ["notes.ds", "notes.dsnb", "dangling.ds", "linked_dir"] {
        assert!(
            !root_list.entries.iter().any(|e| e.name == sym_name),
            "symlink `{sym_name}` must not appear in GET /api/files"
        );
    }
    assert_eq!(
        client
            .get(server.url("/api/files"))
            .query(&[("dir", "linked_dir")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // Every symlink path (leaf or parent component, existing or dangling) is refused with 403.
    for sym_path in [
        "notes.ds",
        "notes.dsnb",
        "dangling.ds",
        "linked_dir/real.ds",
        "linked_dir/brand_new.ds",
    ] {
        let is_nb = sym_path.ends_with(".dsnb");
        let payload = if is_nb {
            json!({ "path": sym_path, "cells": [Cell::datascript("let pwn = 1;")] })
        } else {
            json!({ "path": sym_path, "text": "let pwn = 1;" })
        };
        let put_payload = if is_nb {
            json!({
                "path": sym_path,
                "expectedVersion": "v1:0:abc",
                "cells": [Cell::datascript("let pwn = 1;")]
            })
        } else {
            json!({
                "path": sym_path,
                "expectedVersion": "v1:0:abc",
                "text": "let pwn = 1;"
            })
        };

        assert_eq!(
            client
                .get(server.url("/api/file"))
                .query(&[("path", sym_path)])
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN,
            "GET {sym_path}"
        );
        assert_eq!(
            client
                .post(server.url("/api/file"))
                .header(ORIGIN, server.origin())
                .json(&payload)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN,
            "POST {sym_path}"
        );
        assert_eq!(
            client
                .put(server.url("/api/file"))
                .header(ORIGIN, server.origin())
                .json(&put_payload)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN,
            "PUT {sym_path}"
        );
    }

    // Targets remained untouched.
    assert_eq!(
        std::fs::read(root.join("data/orders.csv")).unwrap(),
        original_csv
    );
    assert_eq!(
        std::fs::read(root.join("notebooks/real.ds")).unwrap(),
        original_real
    );
    assert!(!root.join("data/missing.csv").exists());
    assert!(!root.join("notebooks/brand_new.ds").exists());

    server.stop().await;
}

#[tokio::test]
async fn create_file_is_atomic_create_new_and_refuses_existing_files() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // Create a `.dsnb` notebook with initial cells.
    let create_nb = client
        .post(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/new.dsnb",
            "cells": [
                Cell::markdown("# Hello"),
                Cell::datascript("let x = 1;"),
            ],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_nb.status(), StatusCode::CREATED);
    let entry: FileEntry = create_nb.json().await.unwrap();
    assert_eq!(entry.name, "new.dsnb");
    assert_eq!(entry.path, "notebooks/new.dsnb");
    assert_eq!(entry.kind, FileEntryKind::Notebook);
    assert!(entry.version.is_some());

    let disk_after_create = std::fs::read_to_string(root.join("notebooks/new.dsnb")).unwrap();
    assert!(disk_after_create.contains("# Hello"));
    assert!(disk_after_create.contains("```ds\nlet x = 1;\n```"));

    // Creating the same path again fails with 409 Conflict (O_CREAT|O_EXCL) and keeps disk bytes.
    let dup = client
        .post(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/new.dsnb",
            "cells": [Cell::datascript("let overwritten = true;")],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(dup.status(), StatusCode::CONFLICT);
    assert_eq!(
        std::fs::read_to_string(root.join("notebooks/new.dsnb")).unwrap(),
        disk_after_create
    );

    // Concurrent POSTs to the same new `.ds` path: exactly one 201, the rest 409.
    let mut handles = Vec::new();
    for idx in 0..6 {
        let c = client.clone();
        let url = server.url("/api/file");
        let origin = server.origin();
        handles.push(tokio::spawn(async move {
            c.post(url)
                .header(ORIGIN, origin)
                .json(&json!({
                    "path": "notebooks/race.ds",
                    "text": format!("let winner = {idx};\n"),
                }))
                .send()
                .await
                .unwrap()
                .status()
        }));
    }
    let mut created = 0;
    let mut conflicted = 0;
    for h in handles {
        match h.await.unwrap() {
            StatusCode::CREATED => created += 1,
            StatusCode::CONFLICT => conflicted += 1,
            other => panic!("unexpected status: {other}"),
        }
    }
    assert_eq!(created, 1);
    assert_eq!(conflicted, 5);

    // Missing parent directory -> 404 Not Found.
    assert_eq!(
        client
            .post(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": "no_such_dir/nb.dsnb" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );

    server.stop().await;
}

#[tokio::test]
async fn put_requires_expected_version_handles_409_conflicts_and_preserves_permissions() {
    let (tmp, root) = setup_workspace();
    let script_path = root.join("notebooks/query.ds");
    std::fs::write(&script_path, "let a = 1;\n").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o640)).unwrap();
    }

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // 1. PUT without expectedVersion (omitted, null, or empty) -> 428 Precondition Required.
    for body in [
        json!({ "path": "notebooks/query.ds", "text": "let a = 2;\n" }),
        json!({ "path": "notebooks/query.ds", "expectedVersion": null, "text": "let a = 2;\n" }),
        json!({ "path": "notebooks/query.ds", "expectedVersion": "", "text": "let a = 2;\n" }),
    ] {
        let resp = client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::PRECONDITION_REQUIRED, "{body}");
    }

    // 2. GET /api/file returns raw text and version matching `compute_file_version`.
    let doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/query.ds")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(doc.path, "notebooks/query.ds");
    assert_eq!(doc.kind, WorkspaceFileKind::Script);
    assert_eq!(doc.text.as_deref(), Some("let a = 1;\n"));
    assert_eq!(doc.cells, None);
    let expected_v0 = compute_file_version(
        &std::fs::metadata(&script_path).unwrap(),
        &std::fs::read(&script_path).unwrap(),
    );
    assert_eq!(doc.version, expected_v0);

    // 3. Valid PUT saves atomically, returns a fresh version, and preserves Unix permissions.
    let save1: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/query.ds",
            "expectedVersion": doc.version,
            "text": "let a = 2;\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(save1.version, doc.version);
    assert_eq!(
        std::fs::read_to_string(&script_path).unwrap(),
        "let a = 2;\n"
    );
    let expected_v1 = compute_file_version(
        &std::fs::metadata(&script_path).unwrap(),
        &std::fs::read(&script_path).unwrap(),
    );
    assert_eq!(save1.version, expected_v1);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&script_path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o640, "Unix permissions must be preserved across PUT");
    }

    // 4. External edit on disk makes `save1.version` stale -> 409 Conflict, disk preserved.
    std::fs::write(&script_path, "let a = 999; // external edit\n").unwrap();
    let conflict = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/query.ds",
            "expectedVersion": save1.version,
            "text": "let a = 3;\n",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(conflict.status(), StatusCode::CONFLICT);
    assert_eq!(
        std::fs::read_to_string(&script_path).unwrap(),
        "let a = 999; // external edit\n"
    );

    server.stop().await;
}

#[tokio::test]
async fn lossless_two_consecutive_saves_and_moved_untouched_cell_preserve_bytes() {
    let (tmp, root) = setup_workspace();
    let nb_path = root.join("notebooks/sales.dsnb");

    // Rich `.dsnb` with frontmatter, CRLF Markdown, tilde fence with `datascript` + extra info
    // token, 4-backtick fence, and a CRLF tilde-fenced untouched cell.
    let frontmatter = "---\ntitle: Sales\nowner: analytics\n---";
    let md_raw = "# Monthly Revenue\r\nExploring top orders.";
    let cell_a_raw = "~~~~datascript title=load\nlet orders = from '../data/orders.csv';\n~~~~";
    let cell_b_raw = "````ds\nlet big = from orders | where amount > 50;\n````";
    let cell_c_raw = "~~~ds\r\nfrom big\r\n| take 5\r\n~~~";
    let initial_file =
        format!("{frontmatter}\n\n{md_raw}\n\n\n{cell_a_raw}\n\n{cell_b_raw}\n\n{cell_c_raw}\n");
    std::fs::write(&nb_path, &initial_file).unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // Initial GET returns normalized cells + verbatim frontmatter.
    let doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/sales.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(doc.kind, WorkspaceFileKind::Notebook);
    assert_eq!(doc.frontmatter.as_deref(), Some(frontmatter));
    assert_eq!(doc.text, None);
    let mut cells = doc.cells.expect("notebook cells");
    assert_eq!(cells.len(), 4);
    assert_eq!(cells[0].text, "# Monthly Revenue\nExploring top orders.");
    assert_eq!(cells[3].text, "from big\n| take 5");

    // Save 1: edit cell A (index 1). Untouched cells (md, cell B, cell C) & frontmatter stay
    // byte-identical!
    cells[1].text = "let orders = from '../data/orders.csv' | where amount > 0;".into();
    let resp1 = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/sales.dsnb",
            "expectedVersion": doc.version,
            "cells": cells,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp1.status(), StatusCode::OK);
    let save1: WriteResult = resp1.json().await.unwrap();
    assert_ne!(save1.version, doc.version);

    let disk_after_save1 = std::fs::read_to_string(&nb_path).unwrap();
    assert!(disk_after_save1.starts_with(frontmatter));
    assert!(
        disk_after_save1.contains(md_raw),
        "md lost bytes: {disk_after_save1:?}"
    );
    assert!(
        disk_after_save1
            .contains("```ds\nlet orders = from '../data/orders.csv' | where amount > 0;\n```"),
        "cell A not updated: {disk_after_save1:?}"
    );
    assert!(
        disk_after_save1.contains(cell_b_raw),
        "cell B lost bytes: {disk_after_save1:?}"
    );
    assert!(
        disk_after_save1.contains(cell_c_raw),
        "cell C lost bytes: {disk_after_save1:?}"
    );

    let cell_a_after_save1 =
        "```ds\nlet orders = from '../data/orders.csv' | where amount > 0;\n```";

    // Save 2 (consecutive save using `save1.version`): edit cell B (index 2).
    // Cell A (from save 1) AND all other untouched cells (md, cell C, frontmatter) stay
    // byte-identical!
    cells[2].text = "let big = from orders | where amount > 100;".into();
    let resp2 = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/sales.dsnb",
            "expectedVersion": save1.version,
            "cells": cells,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp2.status(), StatusCode::OK);
    let save2: WriteResult = resp2.json().await.unwrap();
    assert_ne!(save2.version, save1.version);

    let disk_after_save2 = std::fs::read_to_string(&nb_path).unwrap();
    assert!(disk_after_save2.starts_with(frontmatter));
    assert!(
        disk_after_save2.contains(md_raw),
        "md lost bytes after save 2"
    );
    assert!(
        disk_after_save2.contains(cell_a_after_save1),
        "cell A lost bytes after save 2: {disk_after_save2:?}"
    );
    assert!(
        disk_after_save2.contains("```ds\nlet big = from orders | where amount > 100;\n```"),
        "cell B not updated after save 2: {disk_after_save2:?}"
    );
    assert!(
        disk_after_save2.contains(cell_c_raw),
        "cell C lost bytes after save 2: {disk_after_save2:?}"
    );

    // Save 3: move untouched CRLF tilde-fenced cell C before cell A (index 3 -> index 1).
    // The moved untouched cell must keep its exact original bytes (`~~~ds\r\n...\r\n~~~`)!
    let moved_c = cells.remove(3);
    cells.insert(1, moved_c);
    let resp3 = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/sales.dsnb",
            "expectedVersion": save2.version,
            "cells": cells,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp3.status(), StatusCode::OK);
    let save3: WriteResult = resp3.json().await.unwrap();
    assert_ne!(save3.version, save2.version);

    let disk_after_move = std::fs::read_to_string(&nb_path).unwrap();
    let pos_c = disk_after_move
        .find(cell_c_raw)
        .expect("moved cell C must keep its exact original bytes");
    let pos_a = disk_after_move
        .find(cell_a_after_save1)
        .expect("cell A must keep its exact bytes");
    assert!(pos_c < pos_a, "cell C must now precede cell A");
    assert!(
        disk_after_move.contains(md_raw),
        "md must keep its exact bytes"
    );

    server.stop().await;
}

#[tokio::test]
async fn resent_identical_put_returns_200_with_current_version_for_dsnb_and_ds() {
    let (tmp, root) = setup_workspace();
    std::fs::write(
        root.join("notebooks/retry.dsnb"),
        "# Intro\n\n```ds\nlet x = 1;\n```\n",
    )
    .unwrap();
    std::fs::write(root.join("notebooks/retry.ds"), "let x = 1;\r\n").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // 1. `.dsnb`: send the exact same PUT twice (second carries the now-stale v0).
    let nb_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/retry.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let updated_cells = vec![
        Cell::markdown("\n# Intro\n"),
        Cell::markdown("   \n  "), // whitespace-only Markdown cell normalized away on save
        Cell::datascript("let x = 42;"),
    ];

    let first_nb: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/retry.dsnb",
            "expectedVersion": nb_doc.version,
            "cells": updated_cells,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(first_nb.version, nb_doc.version);

    // Resend the EXACT same request with the stale `nb_doc.version` -> 200 with `first_nb.version`!
    let resend_nb_resp = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/retry.dsnb",
            "expectedVersion": nb_doc.version,
            "cells": updated_cells,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resend_nb_resp.status(), StatusCode::OK);
    let resend_nb: WriteResult = resend_nb_resp.json().await.unwrap();
    assert_eq!(resend_nb.version, first_nb.version);

    // Sending DIFFERENT cells with stale `nb_doc.version` still returns 409 Conflict.
    let stale_diff_nb = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/retry.dsnb",
            "expectedVersion": nb_doc.version,
            "cells": [Cell::datascript("let x = 99;")],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(stale_diff_nb.status(), StatusCode::CONFLICT);

    // 2. `.ds`: send the exact same PUT twice (and also verify CRLF/LF equivalence on stale check).
    let ds_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/retry.ds")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let first_ds: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/retry.ds",
            "expectedVersion": ds_doc.version,
            "text": "let x = 42;\r\nlet y = 7;\r\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(first_ds.version, ds_doc.version);

    // Resend with stale `ds_doc.version` and LF line endings -> 200 with `first_ds.version`!
    let resend_ds_resp = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/retry.ds",
            "expectedVersion": ds_doc.version,
            "text": "let x = 42;\nlet y = 7;\n",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resend_ds_resp.status(), StatusCode::OK);
    let resend_ds: WriteResult = resend_ds_resp.json().await.unwrap();
    assert_eq!(resend_ds.version, first_ds.version);

    server.stop().await;
}

#[tokio::test]
async fn concurrent_puts_serialize_cleanly_and_invalid_payloads_return_4xx() {
    let (tmp, root) = setup_workspace();
    let ds_path = root.join("notebooks/concurrent.ds");
    std::fs::write(&ds_path, "let v = 0;\n").unwrap();
    // Invalid UTF-8 bytes in a `.ds` file.
    std::fs::write(root.join("notebooks/bad_utf8.ds"), [0xff, 0xfe, 0x80]).unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    let doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/concurrent.ds")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Launch 5 concurrent PUTs with the same base version and distinct contents: per-path lock
    // ensures exactly 1 wins with 200 and 4 get 409, with intact file contents.
    let mut handles = Vec::new();
    for i in 1..=5 {
        let c = client.clone();
        let url = server.url("/api/file");
        let origin = server.origin();
        let ver = doc.version.clone();
        handles.push(tokio::spawn(async move {
            c.put(url)
                .header(ORIGIN, origin)
                .json(&json!({
                    "path": "notebooks/concurrent.ds",
                    "expectedVersion": ver,
                    "text": format!("let v = {i};\n"),
                }))
                .send()
                .await
                .unwrap()
                .status()
        }));
    }
    let mut ok = 0;
    let mut conflicts = 0;
    for h in handles {
        match h.await.unwrap() {
            StatusCode::OK => ok += 1,
            StatusCode::CONFLICT => conflicts += 1,
            other => panic!("unexpected status: {other}"),
        }
    }
    assert_eq!(ok, 1);
    assert_eq!(conflicts, 4);
    let final_text = std::fs::read_to_string(&ds_path).unwrap();
    assert!(
        (1..=5).any(|i| final_text == format!("let v = {i};\n")),
        "unexpected final file contents: {final_text:?}"
    );

    // Invalid UTF-8 file -> 422 Unprocessable Entity.
    assert_eq!(
        client
            .get(server.url("/api/file"))
            .query(&[("path", "notebooks/bad_utf8.ds")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );

    // Payload mismatch & missing file checks.
    assert_eq!(
        client
            .get(server.url("/api/file"))
            .query(&[("path", "notebooks/missing.dsnb")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .post(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": "notebooks/wrong.dsnb", "text": "let x = 1;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .post(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": "notebooks/wrong.ds", "cells": [] }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "notebooks/concurrent.ds",
                "expectedVersion": doc.version,
                "cells": [],
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    server.stop().await;
}

#[tokio::test]
async fn review_edge_cases_queries_noop_unclosed_fence_dir_named_ds_and_cleanup() {
    let (tmp, root) = setup_workspace();
    // CRLF `.dsnb` for no-op save test.
    let crlf_nb_path = root.join("notebooks/crlf.dsnb");
    let crlf_initial = "# Heading\r\n\r\n~~~~ds\r\nlet x = 1;\r\n~~~~\r\n";
    std::fs::write(&crlf_nb_path, crlf_initial).unwrap();

    // `.dsnb` for unclosed fence followed by another cell idempotent retry test.
    let fence_nb_path = root.join("notebooks/fence.dsnb");
    std::fs::write(&fence_nb_path, "# Start\n").unwrap();

    // A directory literally named `dir.ds` and a regular `.ds` file for path edge-case tests.
    std::fs::create_dir_all(root.join("notebooks/dir.ds")).unwrap();
    std::fs::write(root.join("notebooks/sample.ds"), "let a = 1;\n").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // 1. `GET /api/files?dir=&includeHidden=` (empty includeHidden), `?dir=.`, `?dir=./`, `?dir=notebooks/`.
    for url in [
        "/api/files?dir=&includeHidden=",
        "/api/files?dir=.",
        "/api/files?dir=./",
    ] {
        let resp = client.get(server.url(url)).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{url}");
        let list: FileListResponse = resp.json().await.unwrap();
        assert_eq!(list.dir, "", "{url}");
    }
    let trailing_slash: FileListResponse = client
        .get(server.url("/api/files?dir=notebooks/&includeHidden=0"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(trailing_slash.dir, "notebooks");

    // Invalid boolean in `includeHidden` returns 400 JSON `ApiError` (not text/plain).
    let bad_bool = client
        .get(server.url("/api/files?dir=&includeHidden=maybe"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_bool.status(), StatusCode::BAD_REQUEST);
    let err_json: serde_json::Value = bad_bool.json().await.unwrap();
    assert!(err_json.get("error").is_some(), "{err_json}");

    // 2. Trailing `/.`, NUL byte, and backslash paths are rejected cleanly.
    for bad_path in [
        "notebooks/sample.ds/.",
        "notebooks/sample.ds/./.",
        "notebooks\\sample.ds",
        "notebooks/bad\0.ds",
    ] {
        assert_eq!(
            client
                .get(server.url("/api/file"))
                .query(&[("path", bad_path)])
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST,
            "GET {bad_path}"
        );
        assert_eq!(
            client
                .post(server.url("/api/check"))
                .header(ORIGIN, server.origin())
                .json(&json!({ "path": bad_path, "text": "let x = 1;" }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST,
            "POST /api/check {bad_path}"
        );
    }
    // Backslash traversal -> 403 Forbidden.
    assert_eq!(
        client
            .get(server.url("/api/file"))
            .query(&[("path", "..\\x.ds")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // 3. Directory literally named `dir.ds`: GET -> 400, PUT -> 400, POST -> 409, check -> 400.
    assert_eq!(
        client
            .get(server.url("/api/file"))
            .query(&[("path", "notebooks/dir.ds")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "notebooks/dir.ds",
                "expectedVersion": "v1:0:abc",
                "text": "let x = 1;",
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .post(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": "notebooks/dir.ds", "text": "let x = 1;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        client
            .post(server.url("/api/check"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": "notebooks/dir.ds", "text": "let x = 1;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // 4. PUT on a missing / externally-deleted file -> 404 Not Found.
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "notebooks/deleted.dsnb",
                "expectedVersion": "v1:0:abc",
                "cells": [Cell::datascript("let x = 1;")],
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );

    // 5. No-op PUT on a CRLF `.dsnb` preserves exact bytes and keeps the exact same `version`.
    let crlf_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/crlf.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let noop_res: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/crlf.dsnb",
            "expectedVersion": crlf_doc.version,
            "cells": crlf_doc.cells.unwrap(),
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(noop_res.version, crlf_doc.version);
    assert_eq!(
        std::fs::read_to_string(&crlf_nb_path).unwrap(),
        crlf_initial
    );

    // 6. Idempotent retry on a `.dsnb` where the serializer appended a closing fence to an
    //    unclosed fence inside a Markdown cell followed by a DataScript cell.
    let fence_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/fence.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let unclosed_cells = vec![
        Cell::markdown("```json\n{\"a\": 1}"),
        Cell::datascript("let x = 1;"),
    ];
    let fence_save1: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/fence.dsnb",
            "expectedVersion": fence_doc.version,
            "cells": unclosed_cells,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let fence_retry = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/fence.dsnb",
            "expectedVersion": fence_doc.version,
            "cells": unclosed_cells,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(fence_retry.status(), StatusCode::OK);
    let fence_retry_body: WriteResult = fence_retry.json().await.unwrap();
    assert_eq!(fence_retry_body.version, fence_save1.version);

    // 7. No leftover `.ds-tmp-*` files in `notebooks/` after saves.
    for entry in std::fs::read_dir(root.join("notebooks")).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        assert!(
            !name.starts_with(".ds-tmp-"),
            "leftover temp file found: {name}"
        );
    }

    // 8. On Unix, POST /api/check also rejects a leaf symlink (`notes.ds -> data/orders.csv`).
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(root.join("data/orders.csv"), root.join("leaf_sym.ds")).unwrap();
        assert_eq!(
            client
                .post(server.url("/api/check"))
                .header(ORIGIN, server.origin())
                .json(&json!({ "path": "leaf_sym.ds", "text": "let x = 1;" }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );

        // 9. Unix filenames containing `\` are omitted from GET /api/files (since `/` is the only
        //    supported API separator).
        std::fs::write(root.join("notebooks/weird\\name.ds"), "let x = 1;\n").unwrap();
        let nb_list: FileListResponse = client
            .get(server.url("/api/files"))
            .query(&[("dir", "notebooks"), ("includeHidden", "true")])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            !nb_list.entries.iter().any(|e| e.name.contains('\\')),
            "backslash filename must be omitted from listing: {:?}",
            nb_list.entries
        );
    }

    // 10. CRLF `.ds` script: PUT with identical LF text is a true no-op (bytes & version
    //     unchanged); PUT with a one-line LF edit preserves CRLF across every line.
    let crlf_ds_path = root.join("notebooks/win_script.ds");
    let crlf_ds_initial = "let a = 1;\r\nlet b = 2;\r\nlet c = 3;\r\n";
    std::fs::write(&crlf_ds_path, crlf_ds_initial).unwrap();
    let crlf_ds_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/win_script.ds")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Unchanged LF text -> true no-op (exact same version, exact same CRLF bytes).
    let noop_ds: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/win_script.ds",
            "expectedVersion": crlf_ds_doc.version,
            "text": "let a = 1;\nlet b = 2;\nlet c = 3;\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(noop_ds.version, crlf_ds_doc.version);
    assert_eq!(
        std::fs::read(&crlf_ds_path).unwrap(),
        crlf_ds_initial.as_bytes()
    );

    // One-line edit sent as LF -> only the edited line changes; all lines preserve CRLF.
    let edited_ds: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/win_script.ds",
            "expectedVersion": crlf_ds_doc.version,
            "text": "let a = 1;\nlet b = 200;\nlet c = 3;\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(edited_ds.version, crlf_ds_doc.version);
    assert_eq!(
        std::fs::read(&crlf_ds_path).unwrap(),
        b"let a = 1;\r\nlet b = 200;\r\nlet c = 3;\r\n"
    );

    // 11. Oversized `.ds` file (> MAX_EDITABLE_FILE_BYTES) -> 413 Payload Too Large on GET and PUT.
    let huge_path = root.join("notebooks/huge.ds");
    let huge_file = std::fs::File::create(&huge_path).unwrap();
    huge_file.set_len(MAX_EDITABLE_FILE_BYTES + 1).unwrap();
    drop(huge_file);
    assert_eq!(
        client
            .get(server.url("/api/file"))
            .query(&[("path", "notebooks/huge.ds")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "notebooks/huge.ds",
                "expectedVersion": "v1:0:abc",
                "text": "let x = 1;",
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );

    server.stop().await;
}

#[tokio::test]
async fn list_files_classifies_text_markdown_empty_binary_and_data_files() {
    let (tmp, root) = setup_workspace();
    std::fs::write(root.join("notes.txt"), "hello world\n").unwrap();
    std::fs::write(root.join("config.yaml"), "port: 8080\n").unwrap();
    std::fs::write(root.join("GUIDE.MD"), "# Guide\n").unwrap();
    std::fs::write(root.join("empty.txt"), b"").unwrap();
    std::fs::write(root.join("empty.md"), b"").unwrap();
    std::fs::write(root.join("bom.txt"), b"\xEF\xBB\xBFhello bom\n").unwrap();
    std::fs::write(root.join("Makefile"), "all:\n\techo ok\n").unwrap();
    std::fs::write(root.join("binary.bin"), b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR").unwrap();
    std::fs::write(root.join("bad_utf8.txt"), b"hello\xFFworld").unwrap();
    std::fs::write(root.join("utf16.txt"), b"\xFF\xFEH\x00i\x00").unwrap();
    std::fs::write(root.join("corrupt.md"), b"# bad\0md").unwrap();
    // Multi-byte UTF-8 character straddling the 8 KiB boundary is still classified as text.
    let mut boundary_bytes = vec![b'a'; 8190];
    boundary_bytes.extend_from_slice("🦀 trailing\n".as_bytes());
    std::fs::write(root.join("boundary.txt"), &boundary_bytes).unwrap();
    // Data files remain `data` even though they are valid UTF-8.
    std::fs::write(root.join("data/events.json"), "[{\"id\":1}]\n").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    let root_list: FileListResponse = client
        .get(server.url("/api/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let kind_of = |name: &str| {
        root_list
            .entries
            .iter()
            .find(|e| e.name == name)
            .unwrap_or_else(|| panic!("missing `{name}` in {:?}", root_list.entries))
            .kind
    };

    assert_eq!(kind_of("notes.txt"), FileEntryKind::Text);
    assert_eq!(kind_of("config.yaml"), FileEntryKind::Text);
    assert_eq!(kind_of("empty.txt"), FileEntryKind::Text);
    assert_eq!(kind_of("bom.txt"), FileEntryKind::Text);
    assert_eq!(kind_of("Makefile"), FileEntryKind::Text);
    assert_eq!(kind_of("boundary.txt"), FileEntryKind::Text);
    assert_eq!(kind_of("README.md"), FileEntryKind::Markdown);
    assert_eq!(kind_of("GUIDE.MD"), FileEntryKind::Markdown);
    assert_eq!(kind_of("empty.md"), FileEntryKind::Markdown);
    assert_eq!(kind_of("binary.bin"), FileEntryKind::Other);
    assert_eq!(kind_of("bad_utf8.txt"), FileEntryKind::Other);
    assert_eq!(kind_of("utf16.txt"), FileEntryKind::Other);
    assert_eq!(kind_of("corrupt.md"), FileEntryKind::Other);

    let data_list: FileListResponse = client
        .get(server.url("/api/files"))
        .query(&[("dir", "data")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        data_list
            .entries
            .iter()
            .all(|e| e.kind == FileEntryKind::Data),
        "data files must stay `data`: {:?}",
        data_list.entries
    );
    assert!(data_list.entries.iter().any(|e| e.name == "orders.csv"));
    assert!(data_list.entries.iter().any(|e| e.name == "events.json"));

    server.stop().await;
}

#[tokio::test]
async fn text_and_markdown_round_trip_crlf_bom_and_idempotent_put() {
    let (tmp, root) = setup_workspace();
    let txt_path = root.join("notes.txt");
    let md_path = root.join("README.md");
    let crlf_path = root.join("win.txt");
    let bom_path = root.join("bom.txt");
    let bom_crlf_path = root.join("bom_crlf.md");

    std::fs::write(&txt_path, "first line\nsecond line\n").unwrap();
    std::fs::write(&crlf_path, "line 1\r\nline 2\r\nline 3\r\n").unwrap();
    std::fs::write(&bom_path, "\u{FEFF}alpha\nbeta\n").unwrap();
    std::fs::write(&bom_crlf_path, "\u{FEFF}# Title\r\nBody\r\n").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // 1. Plain `.txt` round-trip (GET -> PUT -> GET), plus `readOnly` omitted when false.
    let txt_raw: serde_json::Value = client
        .get(server.url("/api/file"))
        .query(&[("path", "notes.txt")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        txt_raw.get("readOnly").is_none(),
        "readOnly should be omitted for writable files: {txt_raw}"
    );
    assert!(
        txt_raw.get("readOnlyReason").is_none(),
        "readOnlyReason should be omitted for writable files: {txt_raw}"
    );
    let txt_doc: FileDocument = serde_json::from_value(txt_raw).unwrap();
    assert_eq!(txt_doc.path, "notes.txt");
    assert_eq!(txt_doc.kind, WorkspaceFileKind::Text);
    assert_eq!(txt_doc.text.as_deref(), Some("first line\nsecond line\n"));
    assert!(!txt_doc.read_only);
    assert_eq!(txt_doc.read_only_reason, None);

    // PUT without expectedVersion -> 428.
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": "notes.txt", "text": "updated\n" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::PRECONDITION_REQUIRED
    );
    // PUT with `cells` instead of `text` -> 400.
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "notes.txt",
                "expectedVersion": txt_doc.version,
                "cells": [Cell::markdown("wrong")],
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    let save_txt: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notes.txt",
            "expectedVersion": txt_doc.version,
            "text": "first line\nedited line\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(save_txt.version, txt_doc.version);
    assert_eq!(
        std::fs::read_to_string(&txt_path).unwrap(),
        "first line\nedited line\n"
    );

    // Idempotent retry with old expectedVersion and identical text -> 200 with current version.
    let retry_txt: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notes.txt",
            "expectedVersion": txt_doc.version,
            "text": "first line\nedited line\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(retry_txt.version, save_txt.version);

    // Stale expectedVersion with different text -> 409 Conflict.
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "notes.txt",
                "expectedVersion": txt_doc.version,
                "text": "conflicting edit\n",
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );

    // 2. Markdown `.md` round-trip.
    let md_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "README.md")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(md_doc.kind, WorkspaceFileKind::Markdown);
    assert_eq!(md_doc.text.as_deref(), Some("# Workspace\n"));
    assert!(!md_doc.read_only);

    let save_md: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "README.md",
            "expectedVersion": md_doc.version,
            "text": "# Workspace\n\nUpdated notes.\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(save_md.version, md_doc.version);
    assert_eq!(
        std::fs::read_to_string(&md_path).unwrap(),
        "# Workspace\n\nUpdated notes.\n"
    );

    // 3. CRLF preservation on no-op and edit.
    let crlf_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "win.txt")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let crlf_noop: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "win.txt",
            "expectedVersion": crlf_doc.version,
            "text": "line 1\nline 2\nline 3\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(crlf_noop.version, crlf_doc.version);
    assert_eq!(
        std::fs::read(&crlf_path).unwrap(),
        b"line 1\r\nline 2\r\nline 3\r\n"
    );

    let crlf_edit: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "win.txt",
            "expectedVersion": crlf_doc.version,
            "text": "line 1\nline TWO\nline 3\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(crlf_edit.version, crlf_doc.version);
    assert_eq!(
        std::fs::read(&crlf_path).unwrap(),
        b"line 1\r\nline TWO\r\nline 3\r\n"
    );

    // 4. UTF-8 BOM preservation (LF and CRLF+BOM).
    let bom_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "bom.txt")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bom_doc.kind, WorkspaceFileKind::Text);
    assert_eq!(bom_doc.text.as_deref(), Some("alpha\nbeta\n"));
    let expected_bom_v0 = compute_file_version(
        &std::fs::metadata(&bom_path).unwrap(),
        &std::fs::read(&bom_path).unwrap(),
    );
    assert_eq!(bom_doc.version, expected_bom_v0);

    // No-op save keeps exact BOM bytes and version.
    let bom_noop: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "bom.txt",
            "expectedVersion": bom_doc.version,
            "text": "alpha\nbeta\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bom_noop.version, bom_doc.version);
    assert_eq!(
        std::fs::read(&bom_path).unwrap(),
        b"\xEF\xBB\xBFalpha\nbeta\n"
    );

    // Edit keeps a single leading UTF-8 BOM.
    let bom_edit: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "bom.txt",
            "expectedVersion": bom_doc.version,
            "text": "alpha\ngamma\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(bom_edit.version, bom_doc.version);
    assert_eq!(
        std::fs::read(&bom_path).unwrap(),
        b"\xEF\xBB\xBFalpha\ngamma\n"
    );

    // Idempotent retry on BOM file with old expectedVersion returns 200.
    let bom_retry: WriteResult = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "bom.txt",
            "expectedVersion": bom_doc.version,
            "text": "alpha\ngamma\n",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bom_retry.version, bom_edit.version);

    // Combined BOM + CRLF on a `.md` file preserves both BOM and CRLF after an LF edit.
    let bom_crlf_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "bom_crlf.md")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bom_crlf_doc.kind, WorkspaceFileKind::Markdown);
    assert_eq!(bom_crlf_doc.text.as_deref(), Some("# Title\r\nBody\r\n"));
    let bom_crlf_save = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "bom_crlf.md",
            "expectedVersion": bom_crlf_doc.version,
            "text": "# Title\nUpdated body\n",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bom_crlf_save.status(), StatusCode::OK);
    assert_eq!(
        std::fs::read(&bom_crlf_path).unwrap(),
        b"\xEF\xBB\xBF# Title\r\nUpdated body\r\n"
    );

    server.stop().await;
}

#[tokio::test]
async fn late_nul_file_listed_as_text_but_rejected_with_422_on_get_and_put() {
    let (tmp, root) = setup_workspace();
    let mut late_nul = vec![b'a'; 8 * 1024];
    late_nul.extend_from_slice(b"after8k\0tail");
    let txt_path = root.join("sneaky.txt");
    let md_path = root.join("sneaky.md");
    std::fs::write(&txt_path, &late_nul).unwrap();
    std::fs::write(&md_path, &late_nul).unwrap();

    // Oversized text file keeps 413 Payload Too Large.
    let huge_txt = root.join("huge.txt");
    let f = std::fs::File::create(&huge_txt).unwrap();
    f.set_len(MAX_EDITABLE_FILE_BYTES + 1).unwrap();
    drop(f);

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // Listing only checks the first 8 KiB, so both are listed as text/markdown.
    let list: FileListResponse = client
        .get(server.url("/api/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        list.entries
            .iter()
            .find(|e| e.name == "sneaky.txt")
            .unwrap()
            .kind,
        FileEntryKind::Text
    );
    assert_eq!(
        list.entries
            .iter()
            .find(|e| e.name == "sneaky.md")
            .unwrap()
            .kind,
        FileEntryKind::Markdown
    );

    // GET checks the entire file and returns 422 with a plain ApiError JSON envelope.
    for path in ["sneaky.txt", "sneaky.md"] {
        let resp = client
            .get(server.url("/api/file"))
            .query(&[("path", path)])
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "GET {path}"
        );
        let body: serde_json::Value = resp.json().await.unwrap();
        assert!(
            body.get("error")
                .and_then(|v| v.as_str())
                .is_some_and(|s| s.contains("is not a text file (it contains NUL bytes)")),
            "expected NUL ApiError for {path}, got {body}"
        );

        // PUT also refuses with 422 using the same wording and never overwrites disk.
        let put_resp = client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": path,
                "expectedVersion": "v1:0:abc",
                "text": "overwrite attempt",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            put_resp.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "PUT {path}"
        );
        let put_body: serde_json::Value = put_resp.json().await.unwrap();
        assert!(
            put_body
                .get("error")
                .and_then(|v| v.as_str())
                .is_some_and(|s| s.contains("is not a text file (it contains NUL bytes)")),
            "expected NUL ApiError for PUT {path}, got {put_body}"
        );
    }
    assert_eq!(std::fs::read(&txt_path).unwrap(), late_nul);
    assert_eq!(std::fs::read(&md_path).unwrap(), late_nul);

    // Oversized text file returns 413 Payload Too Large.
    assert_eq!(
        client
            .get(server.url("/api/file"))
            .query(&[("path", "huge.txt")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );

    server.stop().await;
}

#[tokio::test]
async fn hidden_path_text_files_are_read_only_while_hidden_datascript_files_save() {
    let (tmp, root) = setup_workspace();
    std::fs::create_dir_all(root.join(".git/hooks")).unwrap();
    std::fs::create_dir_all(root.join(".hidden")).unwrap();
    std::fs::create_dir_all(root.join("sub/.vscode")).unwrap();

    std::fs::write(root.join(".git/config"), "[core]\n\tbare = false\n").unwrap();
    std::fs::write(root.join(".git/hooks/pre-commit"), "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::write(root.join(".env"), "API_KEY=secret\n").unwrap();
    std::fs::write(root.join(".hidden/notes.txt"), "private notes\n").unwrap();
    std::fs::write(root.join(".hidden/README.md"), "# Secret\n").unwrap();
    std::fs::write(root.join("sub/.vscode/settings.json"), "{}\n").unwrap();
    std::fs::write(root.join(".hidden/query.ds"), "let x = 1;\n").unwrap();
    std::fs::write(root.join(".hidden/nb.dsnb"), "```ds\nlet x = 1;\n```\n").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // GET on `.env` returns text with `readOnly: true`.
    let env_raw: serde_json::Value = client
        .get(server.url("/api/file"))
        .query(&[("path", ".env")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(env_raw.get("readOnly"), Some(&json!(true)));
    assert_eq!(env_raw.get("readOnlyReason"), Some(&json!("hiddenPath")));
    let env_doc: FileDocument = serde_json::from_value(env_raw).unwrap();
    assert_eq!(env_doc.kind, WorkspaceFileKind::Text);
    assert_eq!(env_doc.text.as_deref(), Some("API_KEY=secret\n"));
    assert!(env_doc.read_only);
    assert_eq!(
        env_doc.read_only_reason,
        Some(datascript_server::ReadOnlyReason::HiddenOrClutterPath)
    );

    // PUT to hidden text/Markdown paths is refused with 403 and leaves disk untouched.
    for (path, expected_body) in [
        (".git/config", "[core]\n\tbare = false\n"),
        (".git/hooks/pre-commit", "#!/bin/sh\nexit 0\n"),
        (".env", "API_KEY=secret\n"),
        (".hidden/notes.txt", "private notes\n"),
        (".hidden/README.md", "# Secret\n"),
    ] {
        let doc: FileDocument = client
            .get(server.url("/api/file"))
            .query(&[("path", path)])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(doc.read_only, "GET {path} should be readOnly");
        assert_eq!(doc.text.as_deref(), Some(expected_body));

        let put_resp = client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": path,
                "expectedVersion": doc.version,
                "text": "tampered\n",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(put_resp.status(), StatusCode::FORBIDDEN, "PUT {path}");
        assert_eq!(
            std::fs::read_to_string(root.join(path)).unwrap(),
            expected_body
        );
    }

    // `.json` under a hidden folder is still refused as a data file on both GET and PUT.
    assert_eq!(
        client
            .get(server.url("/api/file"))
            .query(&[("path", "sub/.vscode/settings.json")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "sub/.vscode/settings.json",
                "expectedVersion": "v1:0:abc",
                "text": "{\"tampered\":true}\n",
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // `.ds` and `.dsnb` under `.hidden/` are NOT read-only and still save normally.
    let hidden_ds: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", ".hidden/query.ds")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!hidden_ds.read_only);
    let save_ds = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": ".hidden/query.ds",
            "expectedVersion": hidden_ds.version,
            "text": "let x = 2;\n",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save_ds.status(), StatusCode::OK);
    assert_eq!(
        std::fs::read_to_string(root.join(".hidden/query.ds")).unwrap(),
        "let x = 2;\n"
    );

    let hidden_nb: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", ".hidden/nb.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!hidden_nb.read_only);
    let save_nb = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": ".hidden/nb.dsnb",
            "expectedVersion": hidden_nb.version,
            "cells": [Cell::datascript("let x = 2;")],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save_nb.status(), StatusCode::OK);
    assert!(
        std::fs::read_to_string(root.join(".hidden/nb.dsnb"))
            .unwrap()
            .contains("let x = 2;")
    );

    server.stop().await;
}

#[tokio::test]
async fn clutter_folders_and_executable_text_files_are_read_only_while_datascript_saves() {
    let (tmp, root) = setup_workspace();
    std::fs::create_dir_all(root.join("web/node_modules/pkg")).unwrap();
    std::fs::create_dir_all(root.join("target/debug")).unwrap();
    std::fs::create_dir_all(root.join("scripts")).unwrap();

    std::fs::write(root.join("web/package.json"), "{\"name\":\"app\"}\n").unwrap();
    std::fs::write(
        root.join("web/node_modules/pkg/index.js"),
        "module.exports = 1;\n",
    )
    .unwrap();
    std::fs::write(root.join("target/debug/build.txt"), "artifact log\n").unwrap();
    std::fs::write(root.join("web/node_modules/pkg/query.ds"), "let a = 1;\n").unwrap();
    std::fs::write(root.join("target/query.ds"), "let b = 1;\n").unwrap();
    std::fs::write(root.join("target/nb.dsnb"), "```ds\nlet c = 1;\n```\n").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let deploy = root.join("scripts/deploy.sh");
        std::fs::write(&deploy, "#!/bin/sh\necho deploy\n").unwrap();
        std::fs::set_permissions(&deploy, std::fs::Permissions::from_mode(0o755)).unwrap();

        let plain = root.join("scripts/plain.sh");
        std::fs::write(&plain, "#!/bin/sh\necho plain\n").unwrap();
        std::fs::set_permissions(&plain, std::fs::Permissions::from_mode(0o644)).unwrap();

        let exec_ds = root.join("scripts/exec_query.ds");
        std::fs::write(&exec_ds, "let x = 1;\n").unwrap();
        std::fs::set_permissions(&exec_ds, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // Text files under `node_modules/` and `target/` are read-only on GET and 403 on PUT.
    for (path, expected_body) in [
        ("web/node_modules/pkg/index.js", "module.exports = 1;\n"),
        ("target/debug/build.txt", "artifact log\n"),
    ] {
        let doc: FileDocument = client
            .get(server.url("/api/file"))
            .query(&[("path", path)])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(doc.read_only, "GET {path} should be readOnly");
        assert_eq!(doc.text.as_deref(), Some(expected_body));

        let put_resp = client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": path,
                "expectedVersion": doc.version,
                "text": "tampered\n",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(put_resp.status(), StatusCode::FORBIDDEN, "PUT {path}");
        assert_eq!(
            std::fs::read_to_string(root.join(path)).unwrap(),
            expected_body
        );
    }

    // `.ds` and `.dsnb` inside `node_modules/` and `target/` still save normally.
    for path in ["web/node_modules/pkg/query.ds", "target/query.ds"] {
        let doc: FileDocument = client
            .get(server.url("/api/file"))
            .query(&[("path", path)])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(!doc.read_only, "GET {path} should stay writable");
        let put_resp = client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": path,
                "expectedVersion": doc.version,
                "text": "let updated = 2;\n",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(put_resp.status(), StatusCode::OK, "PUT {path}");
        assert_eq!(
            std::fs::read_to_string(root.join(path)).unwrap(),
            "let updated = 2;\n"
        );
    }

    let target_nb: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "target/nb.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!target_nb.read_only);
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "target/nb.dsnb",
                "expectedVersion": target_nb.version,
                "cells": [Cell::datascript("let c = 2;")],
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // On Unix, executable text files are read-only while non-executable text and `+x` `.ds` save.
    #[cfg(unix)]
    {
        let deploy_raw: serde_json::Value = client
            .get(server.url("/api/file"))
            .query(&[("path", "scripts/deploy.sh")])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(deploy_raw.get("readOnly"), Some(&json!(true)));
        assert_eq!(deploy_raw.get("readOnlyReason"), Some(&json!("executable")));
        let deploy_doc: FileDocument = serde_json::from_value(deploy_raw).unwrap();
        assert!(
            deploy_doc.read_only,
            "GET executable .sh should be readOnly"
        );
        assert_eq!(
            deploy_doc.read_only_reason,
            Some(datascript_server::ReadOnlyReason::Executable)
        );
        let put_deploy = client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": "scripts/deploy.sh",
                "expectedVersion": deploy_doc.version,
                "text": "#!/bin/sh\necho pwned\n",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(put_deploy.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            std::fs::read_to_string(root.join("scripts/deploy.sh")).unwrap(),
            "#!/bin/sh\necho deploy\n"
        );

        let plain_doc: FileDocument = client
            .get(server.url("/api/file"))
            .query(&[("path", "scripts/plain.sh")])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(!plain_doc.read_only);
        assert_eq!(
            client
                .put(server.url("/api/file"))
                .header(ORIGIN, server.origin())
                .json(&json!({
                    "path": "scripts/plain.sh",
                    "expectedVersion": plain_doc.version,
                    "text": "#!/bin/sh\necho updated\n",
                }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        let exec_ds: FileDocument = client
            .get(server.url("/api/file"))
            .query(&[("path", "scripts/exec_query.ds")])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(!exec_ds.read_only);
        assert_eq!(
            client
                .put(server.url("/api/file"))
                .header(ORIGIN, server.origin())
                .json(&json!({
                    "path": "scripts/exec_query.ds",
                    "expectedVersion": exec_ds.version,
                    "text": "let x = 2;\n",
                }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }

    server.stop().await;
}

#[tokio::test]
async fn put_refuses_nul_byte_in_text_and_markdown_bodies() {
    let (tmp, root) = setup_workspace();
    let txt_path = root.join("notes.txt");
    let md_path = root.join("README.md");
    std::fs::write(&txt_path, "clean text\n").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    for (path, disk_path, original) in [
        ("notes.txt", &txt_path, "clean text\n"),
        ("README.md", &md_path, "# Workspace\n"),
    ] {
        let doc: FileDocument = client
            .get(server.url("/api/file"))
            .query(&[("path", path)])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let resp = client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": path,
                "expectedVersion": doc.version,
                "text": "before\0after",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "PUT NUL {path}");
        assert_eq!(std::fs::read_to_string(disk_path).unwrap(), original);
    }

    server.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn text_file_symlinks_are_omitted_from_listing_and_refused_on_get_and_put() {
    use std::os::unix::fs::symlink;

    let (tmp, root) = setup_workspace();
    symlink(root.join("data/orders.csv"), root.join("leak.txt")).unwrap();
    symlink(root.join("README.md"), root.join("alias.md")).unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    let list: FileListResponse = client
        .get(server.url("/api/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!list.entries.iter().any(|e| e.name == "leak.txt"));
    assert!(!list.entries.iter().any(|e| e.name == "alias.md"));

    for path in ["leak.txt", "alias.md"] {
        assert_eq!(
            client
                .get(server.url("/api/file"))
                .query(&[("path", path)])
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN,
            "GET {path}"
        );
        assert_eq!(
            client
                .put(server.url("/api/file"))
                .header(ORIGIN, server.origin())
                .json(&json!({
                    "path": path,
                    "expectedVersion": "v1:0:abc",
                    "text": "tampered",
                }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN,
            "PUT {path}"
        );
    }

    server.stop().await;
}

#[tokio::test]
async fn large_editable_documents_above_2mib_round_trip_through_get_check_post_and_put() {
    let (tmp, root) = setup_workspace();

    // >2 MiB `.dsnb` notebook (well above axum's default 2 MiB limit, within 16 MiB).
    let large_md = format!("# Large notebook\n\n{}\n", "a".repeat(2_600_000));
    let nb_disk =
        format!("{large_md}\n```ds\nlet n = 1;\nfrom '../data/orders.csv' | take n\n```\n");
    assert!(nb_disk.len() > 2 * 1024 * 1024);
    assert!((nb_disk.len() as u64) < MAX_EDITABLE_FILE_BYTES);
    std::fs::write(root.join("notebooks/large.dsnb"), &nb_disk).unwrap();

    // >2 MiB `.txt` and `.md` files (M4-25 carried-over acceptance criterion).
    let large_txt = format!("line 1\n{}\nend\n", "t".repeat(2_500_000));
    let large_readme = format!("# Big doc\n\n{}\n", "m".repeat(2_500_000));
    std::fs::write(root.join("large.txt"), &large_txt).unwrap();
    std::fs::write(root.join("large.md"), &large_readme).unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // 1. `.dsnb`: GET /api/file -> POST /api/check -> PUT /api/file.
    let nb_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notebooks/large.dsnb")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nb_doc.kind, WorkspaceFileKind::Notebook);
    let mut cells = nb_doc.cells.expect("notebook cells");
    assert_eq!(cells.len(), 2);

    let check_resp = client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/large.dsnb",
            "cells": &cells,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(check_resp.status(), StatusCode::OK);
    let checked: CheckResponse = check_resp.json().await.unwrap();
    assert_eq!(checked.cells.len(), 2);
    assert!(checked.cells.iter().all(|c| c.diagnostics.is_empty()));

    cells[1] = Cell::datascript("let n = 2;\nfrom '../data/orders.csv' | take n");
    let put_nb = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/large.dsnb",
            "expectedVersion": nb_doc.version,
            "cells": &cells,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_nb.status(), StatusCode::OK);
    let nb_written: WriteResult = put_nb.json().await.unwrap();
    assert_ne!(nb_written.version, nb_doc.version);
    assert!(
        std::fs::read_to_string(root.join("notebooks/large.dsnb"))
            .unwrap()
            .contains("let n = 2;")
    );

    // 2. POST /api/file creates a >2 MiB `.dsnb` notebook and a >2 MiB `.ds` script cleanly,
    //    and the `.ds` script round-trips through GET, POST /api/check, and PUT.
    let post_nb = client
        .post(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "notebooks/created_large.dsnb",
            "cells": &cells,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_nb.status(), StatusCode::CREATED);
    let created_entry: FileEntry = post_nb.json().await.unwrap();
    assert!(
        created_entry
            .size_bytes
            .is_some_and(|n| n > 2 * 1024 * 1024)
    );

    let large_script = format!("// {}\nlet x = 1;\n", "s".repeat(2_500_000));
    let post_ds = client
        .post(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "large.ds",
            "text": &large_script,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_ds.status(), StatusCode::CREATED);
    let ds_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "large.ds")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ds_doc.kind, WorkspaceFileKind::Script);
    let ds_text = ds_doc.text.expect("script text");
    assert_eq!(ds_text, large_script);

    let check_ds = client
        .post(server.url("/api/check"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "large.ds",
            "text": &ds_text,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(check_ds.status(), StatusCode::OK);
    let ds_checked: CheckResponse = check_ds.json().await.unwrap();
    assert_eq!(ds_checked.cells.len(), 1);
    assert!(ds_checked.cells[0].diagnostics.is_empty());

    let updated_script = format!("{ds_text}let y = x + 1;\n");
    let put_ds = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "large.ds",
            "expectedVersion": ds_doc.version,
            "text": &updated_script,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_ds.status(), StatusCode::OK);
    assert!(
        std::fs::read_to_string(root.join("large.ds"))
            .unwrap()
            .ends_with("let y = x + 1;\n")
    );

    // 3. `.txt` and `.md`: GET /api/file -> PUT /api/file round-trip above 2 MiB.
    for (path, expected_kind, marker) in [
        ("large.txt", WorkspaceFileKind::Text, "updated txt tail\n"),
        ("large.md", WorkspaceFileKind::Markdown, "updated md tail\n"),
    ] {
        let doc: FileDocument = client
            .get(server.url("/api/file"))
            .query(&[("path", path)])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(doc.kind, expected_kind, "GET {path}");
        let mut updated = doc.text.expect("text content");
        assert!(updated.len() > 2 * 1024 * 1024, "{path}");
        updated.push_str(marker);

        let put_resp = client
            .put(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({
                "path": path,
                "expectedVersion": doc.version,
                "text": updated,
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(put_resp.status(), StatusCode::OK, "PUT {path}");
        let result: WriteResult = put_resp.json().await.unwrap();
        assert_ne!(result.version, doc.version, "{path}");
        assert!(
            std::fs::read_to_string(root.join(path))
                .unwrap()
                .ends_with(marker),
            "{path} should reflect saved edit"
        );
    }

    // 4. Quote-dense `.txt` file (~11 MiB of `"` -> ~22 MiB JSON-encoded) round-trips cleanly
    //    within `MAX_EDITABLE_FILE_BYTES` (16 MiB) and `MAX_DOCUMENT_JSON_BODY_BYTES` (33 MiB).
    let quote_dense = "\"".repeat(11 * 1024 * 1024);
    assert!((quote_dense.len() as u64) < MAX_EDITABLE_FILE_BYTES);
    std::fs::write(root.join("quotes.txt"), &quote_dense).unwrap();

    let quotes_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "quotes.txt")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(quotes_doc.kind, WorkspaceFileKind::Text);
    let mut updated_quotes = quotes_doc.text.expect("quotes text");
    assert_eq!(updated_quotes.len(), quote_dense.len());
    updated_quotes.push_str("\nend\n");

    let put_quotes = client
        .put(server.url("/api/file"))
        .header(ORIGIN, server.origin())
        .json(&json!({
            "path": "quotes.txt",
            "expectedVersion": quotes_doc.version,
            "text": updated_quotes,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_quotes.status(), StatusCode::OK, "PUT quotes.txt");
    assert!(
        std::fs::read_to_string(root.join("quotes.txt"))
            .unwrap()
            .ends_with("\nend\n")
    );

    server.stop().await;
}

#[tokio::test]
async fn oversized_json_bodies_and_files_return_413_json_api_error() {
    let (tmp, root) = setup_workspace();
    std::fs::write(root.join("notes.txt"), "initial\n").unwrap();
    std::fs::write(root.join("crlf.txt"), "line1\r\nline2\r\n").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;

    // Mint a raw `Cookie` header for low-level HTTP/1.1 body-limit checks.
    let no_redirect = Client::builder().redirect(Policy::none()).build().unwrap();
    let signin = no_redirect.get(&server.launch_url).send().await.unwrap();
    let raw_set_cookie = signin
        .headers()
        .get(SET_COOKIE)
        .expect("Set-Cookie header")
        .to_str()
        .unwrap();
    let cookie_header = raw_set_cookie
        .split(';')
        .next()
        .expect("cookie pair")
        .to_owned();

    let doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "notes.txt")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let crlf_doc: FileDocument = client
        .get(server.url("/api/file"))
        .query(&[("path", "crlf.txt")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    async fn assert_json_api_error(
        resp: reqwest::Response,
        expected_status: StatusCode,
        context: &str,
    ) {
        assert_eq!(resp.status(), expected_status, "{context}");
        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            content_type.starts_with("application/json"),
            "{context}: expected application/json Content-Type, got `{content_type}`"
        );
        let body: ApiError = resp
            .json()
            .await
            .unwrap_or_else(|e| panic!("{context}: expected ApiError JSON body: {e}"));
        assert!(
            !body.error.trim().is_empty(),
            "{context}: ApiError.error must not be empty"
        );
    }

    async fn parse_raw_http_json_error<R: AsyncReadExt + Unpin>(
        reader: &mut R,
        expected_status: u16,
        context: &str,
    ) -> ApiError {
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let header_end = loop {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
            let n = reader
                .read(&mut buf)
                .await
                .unwrap_or_else(|e| panic!("{context}: failed reading response headers: {e}"));
            assert!(
                n > 0,
                "{context}: unexpected EOF before response headers: {:?}",
                String::from_utf8_lossy(&raw)
            );
            raw.extend_from_slice(&buf[..n]);
        };

        let head = std::str::from_utf8(&raw[..header_end]).expect("UTF-8 HTTP response headers");
        let status_line = head.lines().next().unwrap_or("");
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or_else(|| panic!("{context}: bad status line `{status_line}`"));
        assert_eq!(status, expected_status, "{context}: {head}");

        let mut content_type = "";
        let mut content_length: Option<usize> = None;
        for line in head.lines().skip(1) {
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
            "{context}: expected application/json Content-Type, got `{content_type}`"
        );

        let body_start = header_end + 4;
        if let Some(len) = content_length {
            while raw.len() < body_start + len {
                let n = reader
                    .read(&mut buf)
                    .await
                    .unwrap_or_else(|e| panic!("{context}: failed reading response body: {e}"));
                assert!(n > 0, "{context}: unexpected EOF reading {len}-byte body");
                raw.extend_from_slice(&buf[..n]);
            }
        } else {
            reader.read_to_end(&mut raw).await.unwrap();
        }

        let body = std::str::from_utf8(
            &raw[body_start..body_start + content_length.unwrap_or(raw.len() - body_start)],
        )
        .expect("UTF-8 JSON error body");
        let parsed: ApiError = serde_json::from_str(body)
            .unwrap_or_else(|e| panic!("{context}: expected ApiError JSON body `{body}`: {e}"));
        assert!(
            !parsed.error.trim().is_empty(),
            "{context}: ApiError.error must not be empty"
        );
        parsed
    }

    struct RawRequest<'a> {
        method_and_path: &'a str,
        cookie: Option<&'a str>,
        origin: Option<&'a str>,
        content_length: usize,
        stream_body: bool,
    }

    /// Sends an HTTP/1.1 JSON request over a raw `TcpStream` with a separate writer task so
    /// write-side closes after an early `413` never race with reading the response on Linux/
    /// Windows CI, and without allocating a 33 MiB buffer.
    async fn send_raw_request(
        port: u16,
        req: RawRequest<'_>,
        expected_status: u16,
        context: &str,
    ) -> ApiError {
        let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (mut reader, mut writer) = stream.into_split();
        let mut head = format!(
            "{} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
            req.method_and_path, req.content_length
        );
        if let Some(cookie) = req.cookie {
            head.push_str(&format!("Cookie: {cookie}\r\n"));
        }
        if let Some(origin) = req.origin {
            head.push_str(&format!("Origin: {origin}\r\n"));
        }
        head.push_str("\r\n");

        let total = req.content_length;
        let stream_body = req.stream_body;
        // Return `writer` so `OwnedWriteHalf::drop` does not send `SHUT_WR` (`FIN`) before the
        // server finishes writing its response (hyper's default `half_close(false)` aborts the
        // connection immediately on client `FIN`).
        let write_task = tokio::spawn(async move {
            if writer.write_all(head.as_bytes()).await.is_err() {
                return writer;
            }
            if !stream_body {
                let _ = writer.flush().await;
                return writer;
            }
            let chunk = vec![b'x'; 64 * 1024];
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

        let api_err = parse_raw_http_json_error(&mut reader, expected_status, context).await;
        let _writer = write_task.await;
        api_err
    }

    let origin = server.origin();
    let over_doc_cap = MAX_DOCUMENT_JSON_BODY_BYTES + 1;

    // 1. Auth and Origin middleware run BEFORE body-limit checks so unauthenticated / bad-Origin
    //    oversized requests are rejected immediately (without sending any body bytes) with
    //    401 / 403 JSON `ApiError` (never 413).
    send_raw_request(
        server.port,
        RawRequest {
            method_and_path: "POST /api/check",
            cookie: None,
            origin: Some(&origin),
            content_length: over_doc_cap,
            stream_body: false,
        },
        401,
        "unauthenticated oversized POST /api/check",
    )
    .await;
    send_raw_request(
        server.port,
        RawRequest {
            method_and_path: "POST /api/check",
            cookie: Some(&cookie_header),
            origin: Some("http://evil.example"),
            content_length: over_doc_cap,
            stream_body: false,
        },
        403,
        "bad-Origin oversized POST /api/check",
    )
    .await;

    // 2. Payloads exceeding `MAX_DOCUMENT_JSON_BODY_BYTES` (33 MiB) on `/api/check` and `/api/file`
    //    return `413 Payload Too Large` with a JSON `ApiError` naming both the body and file caps.
    let doc_cap_mib = format!("{} MiB", MAX_DOCUMENT_JSON_BODY_BYTES / (1024 * 1024));
    let file_cap_mib = format!("{} MiB", MAX_EDITABLE_FILE_BYTES / (1024 * 1024));
    for route in ["POST /api/check", "PUT /api/file", "POST /api/file"] {
        let err = send_raw_request(
            server.port,
            RawRequest {
                method_and_path: route,
                cookie: Some(&cookie_header),
                origin: Some(&origin),
                content_length: over_doc_cap,
                stream_body: true,
            },
            413,
            &format!("{route} > MAX_DOCUMENT_JSON_BODY_BYTES"),
        )
        .await;
        assert!(
            err.error.contains(&doc_cap_mib) && err.error.contains(&file_cap_mib),
            "{route}: expected 413 message to mention `{doc_cap_mib}` and `{file_cap_mib}`, got `{}`",
            err.error
        );
    }

    // 3. Payloads within the 33 MiB HTTP body limit whose serialized file content exceeds
    //    `MAX_EDITABLE_FILE_BYTES` (16 MiB) are also rejected with 413 JSON `ApiError` so the
    //    server never writes a file it refuses to read back.
    let over_file_cap = "y".repeat(MAX_EDITABLE_FILE_BYTES as usize + 1);
    assert!(over_file_cap.len() < MAX_DOCUMENT_JSON_BODY_BYTES);

    let put_over_file = client
        .put(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({
            "path": "notes.txt",
            "expectedVersion": &doc.version,
            "text": &over_file_cap,
        }))
        .send()
        .await
        .unwrap();
    assert_json_api_error(
        put_over_file,
        StatusCode::PAYLOAD_TOO_LARGE,
        "PUT /api/file > MAX_EDITABLE_FILE_BYTES",
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(root.join("notes.txt")).unwrap(),
        "initial\n"
    );

    let post_over_file = client
        .post(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({
            "path": "over_16mib.ds",
            "text": &over_file_cap,
        }))
        .send()
        .await
        .unwrap();
    assert_json_api_error(
        post_over_file,
        StatusCode::PAYLOAD_TOO_LARGE,
        "POST /api/file > MAX_EDITABLE_FILE_BYTES",
    )
    .await;
    assert!(!root.join("over_16mib.ds").exists());

    // 3b. Post-preservation CRLF expansion pushing a <=16 MiB LF payload over 16 MiB on disk is
    //     also caught and rejected with 413 JSON `ApiError` without modifying disk.
    let mut lf_under_cap = "a".repeat(MAX_EDITABLE_FILE_BYTES as usize - 30);
    lf_under_cap.push_str(&"\n".repeat(20));
    assert!((lf_under_cap.len() as u64) < MAX_EDITABLE_FILE_BYTES);
    assert!((lf_under_cap.len() as u64 + 20) > MAX_EDITABLE_FILE_BYTES);

    let put_crlf_over = client
        .put(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({
            "path": "crlf.txt",
            "expectedVersion": &crlf_doc.version,
            "text": &lf_under_cap,
        }))
        .send()
        .await
        .unwrap();
    assert_json_api_error(
        put_crlf_over,
        StatusCode::PAYLOAD_TOO_LARGE,
        "PUT /api/file CRLF expansion > MAX_EDITABLE_FILE_BYTES",
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(root.join("crlf.txt")).unwrap(),
        "line1\r\nline2\r\n"
    );

    // 4. Small-payload routes (`PATCH /api/prefs`) keep a 2 MiB limit (verified for both
    //    Content-Length and streaming Transfer-Encoding: chunked) and return JSON `ApiError`
    //    across all `ApiJson` rejection kinds (413, 400, 415, 422).
    let prefs_over_err = send_raw_request(
        server.port,
        RawRequest {
            method_and_path: "PATCH /api/prefs",
            cookie: Some(&cookie_header),
            origin: Some(&origin),
            content_length: 2 * 1024 * 1024 + 1,
            stream_body: true,
        },
        413,
        "PATCH /api/prefs > 2 MiB default limit (Content-Length)",
    )
    .await;
    assert!(
        prefs_over_err.error.contains("2 MiB"),
        "expected PATCH /api/prefs 413 message to mention `2 MiB`, got `{}`",
        prefs_over_err.error
    );

    // Streaming chunked body without `Content-Length` exceeding 2 MiB on `PATCH /api/prefs`.
    {
        let stream = TcpStream::connect(("127.0.0.1", server.port))
            .await
            .unwrap();
        let (mut reader, mut writer) = stream.into_split();
        let headers = format!(
            "PATCH /api/prefs HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nCookie: {cookie_header}\r\nOrigin: {origin}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            server.port
        );
        let write_task = tokio::spawn(async move {
            if writer.write_all(headers.as_bytes()).await.is_err() {
                return writer;
            }
            let prefix = br#"{"theme":"dark","pad":""#;
            let prefix_frame = format!("{:x}\r\n", prefix.len());
            if writer.write_all(prefix_frame.as_bytes()).await.is_err()
                || writer.write_all(prefix).await.is_err()
                || writer.write_all(b"\r\n").await.is_err()
            {
                return writer;
            }
            // Stream exactly `2 MiB + 1` bytes total so the server consumes every byte we send
            // before returning 413 (no unread buffer -> clean FIN, never TCP RST).
            let chunk = vec![b'z'; 64 * 1024];
            let mut remaining = (2 * 1024 * 1024 + 1) - prefix.len();
            while remaining > 0 {
                let n = remaining.min(chunk.len());
                let chunk_header = format!("{n:x}\r\n");
                if writer.write_all(chunk_header.as_bytes()).await.is_err()
                    || writer.write_all(&chunk[..n]).await.is_err()
                    || writer.write_all(b"\r\n").await.is_err()
                {
                    break;
                }
                remaining -= n;
            }
            let _ = writer.flush().await;
            writer
        });
        let chunked_err = parse_raw_http_json_error(
            &mut reader,
            413,
            "PATCH /api/prefs > 2 MiB default limit (chunked)",
        )
        .await;
        assert!(
            chunked_err.error.contains("2 MiB"),
            "expected chunked PATCH /api/prefs 413 message to mention `2 MiB`, got `{}`",
            chunked_err.error
        );
        let _writer = write_task.await;
    }

    let bad_json = client
        .patch(server.url("/api/prefs"))
        .header(ORIGIN, &origin)
        .header(CONTENT_TYPE, "application/json")
        .body("{not valid json")
        .send()
        .await
        .unwrap();
    assert_json_api_error(bad_json, StatusCode::BAD_REQUEST, "malformed JSON syntax").await;

    let wrong_content_type = client
        .patch(server.url("/api/prefs"))
        .header(ORIGIN, &origin)
        .header(CONTENT_TYPE, "text/plain")
        .body(r#"{"theme":"light"}"#)
        .send()
        .await
        .unwrap();
    assert_json_api_error(
        wrong_content_type,
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "non-JSON Content-Type",
    )
    .await;

    let wrong_field_type = client
        .patch(server.url("/api/prefs"))
        .header(ORIGIN, &origin)
        .json(&json!({ "rowLimit": "oops" }))
        .send()
        .await
        .unwrap();
    assert_json_api_error(
        wrong_field_type,
        StatusCode::UNPROCESSABLE_ENTITY,
        "JSON schema/type mismatch",
    )
    .await;

    server.stop().await;
}

#[tokio::test]
async fn m4_16_dir_rename_and_delete_require_auth_and_origin() {
    let (tmp, root) = setup_workspace();
    std::fs::write(root.join("notebooks/a.ds"), "let x = 1;\n").unwrap();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;

    let unauth = Client::new();
    assert_eq!(
        unauth
            .post(server.url("/api/dir"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "path": "newdir" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        unauth
            .patch(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .json(&json!({ "from": "notebooks/a.ds", "to": "notebooks/b.ds" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        unauth
            .delete(server.url("/api/file"))
            .header(ORIGIN, server.origin())
            .query(&[("path", "notebooks/a.ds")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    let client = server.signed_in_client().await;
    // Missing or mismatched Origin -> 403 Forbidden.
    assert_eq!(
        client
            .post(server.url("/api/dir"))
            .json(&json!({ "path": "newdir" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .patch(server.url("/api/file"))
            .header(ORIGIN, "http://evil.example")
            .json(&json!({ "from": "notebooks/a.ds", "to": "notebooks/b.ds" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .delete(server.url("/api/file"))
            .query(&[("path", "notebooks/a.ds")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert!(root.join("notebooks/a.ds").exists());

    server.stop().await;
}

#[tokio::test]
async fn m4_16_post_dir_creates_folders_and_rejects_conflicts_and_escapes() {
    let (tmp, root) = setup_workspace();
    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;
    let origin = server.origin();

    // Create top-level folder and nested subfolder.
    let resp = client
        .post(server.url("/api/dir"))
        .header(ORIGIN, &origin)
        .json(&json!({ "path": "reports" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CREATED);
    let entry: FileEntry = resp.json().await.unwrap();
    assert_eq!(entry.name, "reports");
    assert_eq!(entry.path, "reports");
    assert_eq!(entry.kind, FileEntryKind::Directory);
    assert_eq!(entry.size_bytes, None);
    assert_eq!(entry.version, None);
    assert!(root.join("reports").is_dir());

    let nested = client
        .post(server.url("/api/dir"))
        .header(ORIGIN, &origin)
        .json(&json!({ "path": "reports/q3" }))
        .send()
        .await
        .unwrap();
    assert_eq!(nested.status(), StatusCode::CREATED);
    let nested_entry: FileEntry = nested.json().await.unwrap();
    assert_eq!(nested_entry.path, "reports/q3");
    assert!(root.join("reports/q3").is_dir());

    // Already exists -> 409 Conflict.
    let conflict = client
        .post(server.url("/api/dir"))
        .header(ORIGIN, &origin)
        .json(&json!({ "path": "reports/q3" }))
        .send()
        .await
        .unwrap();
    assert_eq!(conflict.status(), StatusCode::CONFLICT);

    // Missing parent -> 404 Not Found.
    let missing_parent = client
        .post(server.url("/api/dir"))
        .header(ORIGIN, &origin)
        .json(&json!({ "path": "no_such_parent/child" }))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_parent.status(), StatusCode::NOT_FOUND);

    // Escapes and invalid paths rejected.
    for bad in ["../escape", "/tmp/evil", "reports/../../escape"] {
        let r = client
            .post(server.url("/api/dir"))
            .header(ORIGIN, &origin)
            .json(&json!({ "path": bad }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::FORBIDDEN, "{bad}");
    }
    for invalid in ["", ".", "reports/"] {
        let r = client
            .post(server.url("/api/dir"))
            .header(ORIGIN, &origin)
            .json(&json!({ "path": invalid }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST, "{invalid}");
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(root.join("data"), root.join("dir_link")).unwrap();
        let sym_child = client
            .post(server.url("/api/dir"))
            .header(ORIGIN, &origin)
            .json(&json!({ "path": "dir_link/sub" }))
            .send()
            .await
            .unwrap();
        assert_eq!(sym_child.status(), StatusCode::FORBIDDEN);
        assert!(!root.join("data/sub").exists());
    }

    server.stop().await;
}

#[tokio::test]
async fn m4_16_patch_file_renames_safely_no_clobber_and_rejects_data_and_symlinks() {
    let (tmp, root) = setup_workspace();
    std::fs::create_dir_all(root.join("notebooks/nested")).unwrap();
    std::fs::write(
        root.join("notebooks/sales.dsnb"),
        "# Sales\n\n```ds\nlet x = 1;\n```\n",
    )
    .unwrap();
    std::fs::write(root.join("notebooks/existing.dsnb"), "# Keep me\n").unwrap();
    std::fs::write(root.join("notebooks/nested/adhoc.ds"), "let y = 2;\n").unwrap();
    std::fs::write(root.join("notebooks/.DS_Store"), b"finder").unwrap();
    std::fs::create_dir_all(root.join("existing_folder")).unwrap();
    std::fs::write(root.join("existing_folder/keep.ds"), "let k = 1;\n").unwrap();

    // Folder with a hidden data file and folder with a visible data file.
    std::fs::create_dir_all(root.join("mixed_hidden/sub")).unwrap();
    std::fs::write(root.join("mixed_hidden/a.dsnb"), "# A\n").unwrap();
    std::fs::write(root.join("mixed_hidden/sub/.secret.csv"), "a\n1\n").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;
    let origin = server.origin();

    // 1. Atomic no-clobber refuses overwriting an existing file (409), leaving both intact.
    let clobber_file = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({ "from": "notebooks/sales.dsnb", "to": "notebooks/existing.dsnb" }))
        .send()
        .await
        .unwrap();
    assert_eq!(clobber_file.status(), StatusCode::CONFLICT);
    assert_eq!(
        std::fs::read_to_string(root.join("notebooks/existing.dsnb")).unwrap(),
        "# Keep me\n"
    );
    assert!(root.join("notebooks/sales.dsnb").exists());

    // 2. Rename a `.dsnb` file cleanly.
    let renamed_nb = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({ "from": "notebooks/sales.dsnb", "to": "notebooks/revenue.dsnb" }))
        .send()
        .await
        .unwrap();
    assert_eq!(renamed_nb.status(), StatusCode::OK);
    let nb_entry: FileEntry = renamed_nb.json().await.unwrap();
    assert_eq!(nb_entry.path, "notebooks/revenue.dsnb");
    assert_eq!(nb_entry.name, "revenue.dsnb");
    assert_eq!(nb_entry.kind, FileEntryKind::Notebook);
    assert!(nb_entry.version.is_some());
    assert!(!root.join("notebooks/sales.dsnb").exists());
    assert!(root.join("notebooks/revenue.dsnb").exists());

    // 3. Reject renaming data files, non-`.dsnb`/`.ds` files, and non-`.dsnb`/`.ds` destinations.
    for (from, to) in [
        ("data/orders.csv", "data/orders2.csv"),
        ("data/orders.csv", "notebooks/orders.ds"),
        ("README.md", "notes.dsnb"),
        ("notebooks/revenue.dsnb", "notebooks/revenue.csv"),
        ("notebooks/revenue.dsnb", "notebooks/revenue.txt"),
    ] {
        let resp = client
            .patch(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "from": from, "to": to }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{from} -> {to}");
    }
    assert!(root.join("data/orders.csv").exists());
    assert!(root.join("README.md").exists());

    // 4. Reject renaming folders containing data files (visible or hidden), naming the blocker.
    let data_dir_resp = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({ "from": "data", "to": "data_moved" }))
        .send()
        .await
        .unwrap();
    assert_eq!(data_dir_resp.status(), StatusCode::FORBIDDEN);
    let data_dir_err: ApiError = data_dir_resp.json().await.unwrap();
    assert!(
        data_dir_err.error.contains("data/"),
        "{}",
        data_dir_err.error
    );
    assert!(root.join("data").is_dir());

    let hidden_dir_resp = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({ "from": "mixed_hidden", "to": "mixed_moved" }))
        .send()
        .await
        .unwrap();
    assert_eq!(hidden_dir_resp.status(), StatusCode::FORBIDDEN);
    let hidden_err: ApiError = hidden_dir_resp.json().await.unwrap();
    assert!(
        hidden_err.error.contains("mixed_hidden/sub/.secret.csv"),
        "{}",
        hidden_err.error
    );

    // 5. Reject moving a folder into itself (400) or overwriting an existing folder (409).
    let into_self = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({ "from": "notebooks", "to": "notebooks/nested/moved" }))
        .send()
        .await
        .unwrap();
    assert_eq!(into_self.status(), StatusCode::BAD_REQUEST);

    let clobber_dir = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({ "from": "notebooks", "to": "existing_folder" }))
        .send()
        .await
        .unwrap();
    assert_eq!(clobber_dir.status(), StatusCode::CONFLICT);
    assert!(root.join("existing_folder/keep.ds").exists());
    assert!(root.join("notebooks/revenue.dsnb").exists());

    // 6. In-root symlink rejections (file symlink `notes.ds -> data/orders.csv` & symlink inside folder).
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(root.join("data/orders.csv"), root.join("notes.ds")).unwrap();
        let sym_file = client
            .patch(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "from": "notes.ds", "to": "renamed_link.ds" }))
            .send()
            .await
            .unwrap();
        assert_eq!(sym_file.status(), StatusCode::FORBIDDEN);
        assert!(root.join("data/orders.csv").exists());

        std::fs::create_dir_all(root.join("sym_folder")).unwrap();
        std::fs::write(root.join("sym_folder/ok.ds"), "let a = 1;\n").unwrap();
        symlink(
            root.join("data/orders.csv"),
            root.join("sym_folder/sneaky.ds"),
        )
        .unwrap();
        let sym_dir = client
            .patch(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "from": "sym_folder", "to": "sym_folder_moved" }))
            .send()
            .await
            .unwrap();
        assert_eq!(sym_dir.status(), StatusCode::FORBIDDEN);
        let sym_err: ApiError = sym_dir.json().await.unwrap();
        assert!(
            sym_err.error.contains("sym_folder/sneaky.ds"),
            "{}",
            sym_err.error
        );
    }

    // 7. Rename a safe folder containing nested subfolders, `.dsnb`, `.ds`, and `.DS_Store`.
    let renamed_dir = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({ "from": "notebooks", "to": "analyses" }))
        .send()
        .await
        .unwrap();
    assert_eq!(renamed_dir.status(), StatusCode::OK);
    let dir_entry: FileEntry = renamed_dir.json().await.unwrap();
    assert_eq!(dir_entry.path, "analyses");
    assert_eq!(dir_entry.kind, FileEntryKind::Directory);
    assert!(!root.join("notebooks").exists());
    assert!(root.join("analyses/revenue.dsnb").exists());
    assert!(root.join("analyses/nested/adhoc.ds").exists());

    server.stop().await;
}

#[tokio::test]
async fn m4_16_delete_file_enforces_verify_then_delete_os_clutter_and_symlink_safety() {
    let (tmp, root) = setup_workspace();
    std::fs::write(root.join("notebooks/solo.ds"), "let a = 1;\n").unwrap();

    // Safe folder with nested subfolders, notebooks, scripts, and OS clutter.
    std::fs::create_dir_all(root.join("clean_dir/level1/level2")).unwrap();
    std::fs::write(root.join("clean_dir/root.dsnb"), "# Root\n").unwrap();
    std::fs::write(root.join("clean_dir/.DS_Store"), b"finder").unwrap();
    std::fs::write(root.join("clean_dir/._root.dsnb"), b"appledouble").unwrap();
    std::fs::write(root.join("clean_dir/Thumbs.db"), b"thumbs").unwrap();
    std::fs::write(root.join("clean_dir/level1/desktop.ini"), b"ini").unwrap();
    std::fs::write(root.join("clean_dir/level1/level2/deep.ds"), "let d = 1;\n").unwrap();

    // Folder with notebooks AND one hidden data file -> refused BEFORE deleting anything.
    std::fs::create_dir_all(root.join("guarded/sub")).unwrap();
    std::fs::write(root.join("guarded/01_first.dsnb"), "# First\n").unwrap();
    std::fs::write(root.join("guarded/sub/02_second.ds"), "let s = 2;\n").unwrap();
    std::fs::write(root.join("guarded/sub/.hidden.csv"), "k,v\n1,2\n").unwrap();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;
    let origin = server.origin();

    // 1. Delete a `.ds` file cleanly.
    let del_file = client
        .delete(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .query(&[("path", "notebooks/solo.ds")])
        .send()
        .await
        .unwrap();
    assert_eq!(del_file.status(), StatusCode::OK);
    let del_res: DeleteResult = del_file.json().await.unwrap();
    assert_eq!(del_res.deleted, vec!["notebooks/solo.ds".to_owned()]);
    assert!(!root.join("notebooks/solo.ds").exists());

    // 2. Refuse deleting data files and non-`.dsnb`/`.ds` files.
    for protected in ["data/orders.csv", "data/orders.parquet", "README.md"] {
        let resp = client
            .delete(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .query(&[("path", protected)])
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{protected}");
        assert!(root.join(protected).exists());
    }

    // 3. Refuse deleting an in-root symlink (`notes.ds -> data/orders.csv`) and a folder with symlink.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(root.join("data/orders.csv"), root.join("notes.ds")).unwrap();
        let sym_resp = client
            .delete(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .query(&[("path", "notes.ds")])
            .send()
            .await
            .unwrap();
        assert_eq!(sym_resp.status(), StatusCode::FORBIDDEN);
        assert!(std::fs::symlink_metadata(root.join("notes.ds")).is_ok());
        assert!(root.join("data/orders.csv").exists());

        std::fs::create_dir_all(root.join("sym_tree")).unwrap();
        std::fs::write(root.join("sym_tree/a.dsnb"), "# A\n").unwrap();
        symlink(root.join("data/orders.csv"), root.join("sym_tree/link.ds")).unwrap();
        let sym_tree_resp = client
            .delete(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .query(&[("path", "sym_tree")])
            .send()
            .await
            .unwrap();
        assert_eq!(sym_tree_resp.status(), StatusCode::FORBIDDEN);
        let sym_tree_err: ApiError = sym_tree_resp.json().await.unwrap();
        assert!(
            sym_tree_err.error.contains("sym_tree/link.ds"),
            "{}",
            sym_tree_err.error
        );
        // Nothing deleted!
        assert!(root.join("sym_tree/a.dsnb").exists());
    }

    // 4. Folder with one hidden data file refused BEFORE anything is deleted (error names file).
    let guarded_resp = client
        .delete(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .query(&[("path", "guarded")])
        .send()
        .await
        .unwrap();
    assert_eq!(guarded_resp.status(), StatusCode::FORBIDDEN);
    let guarded_err: ApiError = guarded_resp.json().await.unwrap();
    assert!(
        guarded_err.error.contains("guarded/sub/.hidden.csv"),
        "expected error to name hidden data file, got: {}",
        guarded_err.error
    );
    assert!(root.join("guarded/01_first.dsnb").exists());
    assert!(root.join("guarded/sub/02_second.ds").exists());
    assert!(root.join("guarded/sub/.hidden.csv").exists());

    // 5. Folder containing only notebooks/scripts, nested subfolders, and OS clutter deletes cleanly.
    let clean_resp = client
        .delete(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .query(&[("path", "clean_dir")])
        .send()
        .await
        .unwrap();
    assert_eq!(clean_resp.status(), StatusCode::OK);
    let clean_res: DeleteResult = clean_resp.json().await.unwrap();
    assert!(!root.join("clean_dir").exists());
    assert!(
        clean_res
            .deleted
            .contains(&"clean_dir/root.dsnb".to_owned())
    );
    assert!(
        clean_res
            .deleted
            .contains(&"clean_dir/.DS_Store".to_owned())
    );
    assert!(
        clean_res
            .deleted
            .contains(&"clean_dir/level1/level2/deep.ds".to_owned())
    );
    assert_eq!(
        clean_res.deleted.last().map(String::as_str),
        Some("clean_dir")
    );

    // 6. Missing path -> 404 Not Found.
    let missing = client
        .delete(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .query(&[("path", "clean_dir")])
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn m4_35_case_only_rename_explains_intermediate_name_on_case_insensitive_fs() {
    let (tmp, root) = setup_workspace();
    std::fs::write(root.join("sales.dsnb"), "```ds\nlet x = 1;\n```\n").unwrap();
    std::fs::create_dir_all(root.join("reports")).unwrap();
    std::fs::write(root.join("reports/q1.ds"), "let q = 1;\n").unwrap();

    // Probe at runtime whether the test directory lives on a case-insensitive filesystem
    // (macOS default APFS, Windows NTFS) or a case-sensitive filesystem (Linux ext4, etc.).
    let is_case_insensitive = std::fs::symlink_metadata(root.join("Sales.dsnb")).is_ok();

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;
    let origin = server.origin();

    let file_rename = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({ "from": "sales.dsnb", "to": "Sales.dsnb" }))
        .send()
        .await
        .unwrap();

    let dir_rename = client
        .patch(server.url("/api/file"))
        .header(ORIGIN, &origin)
        .json(&json!({ "from": "reports", "to": "Reports" }))
        .send()
        .await
        .unwrap();

    if is_case_insensitive {
        // Case-only file rename returns 409 with clear intermediate-name guidance.
        assert_eq!(file_rename.status(), StatusCode::CONFLICT);
        let file_err: ApiError = file_rename.json().await.unwrap();
        assert!(
            file_err.error.contains("letter case")
                && file_err.error.contains("intermediate name")
                && file_err.error.contains("sales.dsnb")
                && file_err.error.contains("Sales.dsnb"),
            "unexpected case-only file rename error: {}",
            file_err.error
        );

        // Case-only folder rename returns 409 with clear intermediate-name guidance.
        assert_eq!(dir_rename.status(), StatusCode::CONFLICT);
        let dir_err: ApiError = dir_rename.json().await.unwrap();
        assert!(
            dir_err.error.contains("letter case")
                && dir_err.error.contains("intermediate name")
                && dir_err.error.contains("reports")
                && dir_err.error.contains("Reports"),
            "unexpected case-only folder rename error: {}",
            dir_err.error
        );

        // Following the suggestion (renaming through an intermediate name) succeeds cleanly.
        let step1 = client
            .patch(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "from": "sales.dsnb", "to": "sales_tmp.dsnb" }))
            .send()
            .await
            .unwrap();
        assert_eq!(step1.status(), StatusCode::OK);
        let step2 = client
            .patch(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "from": "sales_tmp.dsnb", "to": "Sales.dsnb" }))
            .send()
            .await
            .unwrap();
        assert_eq!(step2.status(), StatusCode::OK);
        let entry: FileEntry = step2.json().await.unwrap();
        assert_eq!(entry.path, "Sales.dsnb");
    } else {
        // Case-sensitive filesystem: direct case-only renames succeed atomically.
        assert_eq!(file_rename.status(), StatusCode::OK);
        let entry: FileEntry = file_rename.json().await.unwrap();
        assert_eq!(entry.path, "Sales.dsnb");

        assert_eq!(dir_rename.status(), StatusCode::OK);
        let dir_entry: FileEntry = dir_rename.json().await.unwrap();
        assert_eq!(dir_entry.path, "Reports");
    }

    server.stop().await;
}

#[cfg(windows)]
#[tokio::test]
async fn windows_ads_and_ntfs_junction_blocked_across_file_routes() {
    let (tmp, root) = setup_workspace();
    let outside = tmp.path().join("outside_junc");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.ds"), "let secret = 1;\n").unwrap();

    let junc = root.join("junc_dir");
    let output = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&junc)
        .arg(&outside)
        .output()
        .expect("invoke cmd /C mklink /J");
    assert!(
        output.status.success(),
        "mklink /J failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    std::fs::create_dir_all(root.join("holder")).unwrap();
    std::fs::write(root.join("holder").join("ok.ds"), "let ok = 1;\n").unwrap();
    let holder_junc = root.join("holder").join("nested_junc");
    let output2 = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&holder_junc)
        .arg(&outside)
        .output()
        .expect("invoke cmd /C mklink /J");
    assert!(
        output2.status.success(),
        "mklink /J failed: {}",
        String::from_utf8_lossy(&output2.stderr)
    );

    let server = TestServer::start(&root, tmp.path().join("cfg")).await;
    let client = server.signed_in_client().await;
    let origin = server.origin();

    // 1. ADS (`:`) paths are rejected with 403 on `/api/file` and `/api/dir`.
    let ads_path = "data/orders.csv:evil.ds";
    assert_eq!(
        client
            .get(server.url("/api/file"))
            .query(&[("path", ads_path)])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "path": ads_path, "text": "let x = 1;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .put(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "path": ads_path, "expectedVersion": "v1:0:a", "text": "let x = 1;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .patch(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "from": ads_path, "to": "renamed.ds" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .delete(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .query(&[("path", ads_path)])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(server.url("/api/dir"))
            .header(ORIGIN, &origin)
            .json(&json!({ "path": "dir:stream" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // 2. NTFS junction is omitted from `GET /api/files` and blocked (403) across `/api/files`,
    //    `/api/file`, and `/api/dir`.
    let root_list: FileListResponse = client
        .get(server.url("/api/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!root_list.entries.iter().any(|e| e.name == "junc_dir"));

    assert_eq!(
        client
            .get(server.url("/api/files"))
            .query(&[("dir", "junc_dir")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .get(server.url("/api/file"))
            .query(&[("path", "junc_dir/secret.ds")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "path": "junc_dir/new.ds", "text": "let x = 1;" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(server.url("/api/dir"))
            .header(ORIGIN, &origin)
            .json(&json!({ "path": "junc_dir/sub" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .delete(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .query(&[("path", "junc_dir")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // Deleting or renaming a folder containing a junction is refused (403) before deleting anything.
    assert_eq!(
        client
            .delete(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .query(&[("path", "holder")])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .patch(server.url("/api/file"))
            .header(ORIGIN, &origin)
            .json(&json!({ "from": "holder", "to": "holder_renamed" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert!(root.join("holder/ok.ds").exists());
    assert!(outside.join("secret.ds").exists());

    server.stop().await;
    let _ = std::fs::remove_dir(&holder_junc);
    let _ = std::fs::remove_dir(&junc);
}

//! Integration tests for `datascript-server` workspace files API (M4-20 acceptance criteria).

use std::path::PathBuf;
use std::sync::Arc;

use datascript_compiler::Cell;
use datascript_datafusion::DataFusionEngine;
use datascript_engine::{Session, SystemClock};
use datascript_server::{
    BoundServer, FileDocument, FileEntry, FileEntryKind, FileListResponse, MAX_EDITABLE_FILE_BYTES,
    ServerConfig, WorkspaceFileKind, WorkspaceInfo, WriteResult, compute_file_version,
};
use reqwest::header::ORIGIN;
use reqwest::{Client, StatusCode};
use serde_json::json;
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
    let txt_doc: FileDocument = serde_json::from_value(txt_raw).unwrap();
    assert_eq!(txt_doc.path, "notes.txt");
    assert_eq!(txt_doc.kind, WorkspaceFileKind::Text);
    assert_eq!(txt_doc.text.as_deref(), Some("first line\nsecond line\n"));
    assert!(!txt_doc.read_only);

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
    let env_doc: FileDocument = serde_json::from_value(env_raw).unwrap();
    assert_eq!(env_doc.kind, WorkspaceFileKind::Text);
    assert_eq!(env_doc.text.as_deref(), Some("API_KEY=secret\n"));
    assert!(env_doc.read_only);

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
        let deploy_doc: FileDocument = client
            .get(server.url("/api/file"))
            .query(&[("path", "scripts/deploy.sh")])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            deploy_doc.read_only,
            "GET executable .sh should be readOnly"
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

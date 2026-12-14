//! Integration tests for `datascript-server` IDE endpoints (`POST /api/complete`,
//! `POST /api/hover`, `POST /api/signature-help`) including LSP parity over shared test vectors,
//! cross-cell `let` completion, host-table completion, and D-016 sandbox enforcement (M4-33).

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use datascript_compiler::{Cell, SourceRef};
use datascript_datafusion::DataFusionEngine;
use datascript_diagnostics::SourceFile;
use datascript_engine::{FixedClock, Session};
use datascript_lsp::Config as LspConfig;
use datascript_server::{
    ApiError, BoundServer, CompletionItemKind, CompletionResponse, HoverResponse, IdeRequest,
    MAX_DOCUMENT_JSON_BODY_BYTES, ServerConfig, SignatureHelpResponse,
};
use reqwest::header::{ORIGIN, SET_COOKIE};
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream, WriteHalf};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::task::JoinHandle;

const LSP_TIMEOUT: Duration = Duration::from_secs(15);

// ---------------------------------------------------------------------------
// Test HTTP server helper
// ---------------------------------------------------------------------------

struct TestServer {
    port: u16,
    launch_url: String,
    shutdown: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<std::io::Result<()>>>,
}

impl TestServer {
    async fn start(engine: DataFusionEngine, config: ServerConfig) -> Self {
        let session = Arc::new(Session::new(Arc::new(engine), Arc::new(FixedClock(0))));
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

    async fn signed_in_client(&self) -> Client {
        let client = Client::builder().cookie_store(true).build().unwrap();
        let resp = client.get(&self.launch_url).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        client
    }

    async fn complete(&self, client: &Client, req: &IdeRequest) -> CompletionResponse {
        let resp = client
            .post(self.url("/api/complete"))
            .header(ORIGIN, self.origin())
            .json(req)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        resp.json().await.unwrap()
    }

    async fn hover(&self, client: &Client, req: &IdeRequest) -> Option<HoverResponse> {
        let resp = client
            .post(self.url("/api/hover"))
            .header(ORIGIN, self.origin())
            .json(req)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        resp.json().await.unwrap()
    }

    async fn signature_help(
        &self,
        client: &Client,
        req: &IdeRequest,
    ) -> Option<SignatureHelpResponse> {
        let resp = client
            .post(self.url("/api/signature-help"))
            .header(ORIGIN, self.origin())
            .json(req)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        resp.json().await.unwrap()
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

// ---------------------------------------------------------------------------
// Minimal in-process LSP client helper for parity tests
// ---------------------------------------------------------------------------

struct LspClient {
    writer: Arc<Mutex<WriteHalf<DuplexStream>>>,
    incoming: mpsc::UnboundedReceiver<Value>,
    queued: VecDeque<Value>,
    next_id: i64,
    doc_version: i32,
}

impl LspClient {
    async fn start(root: &Path) -> Self {
        let (client_end, server_end) = tokio::io::duplex(1 << 20);
        let (server_read, server_write) = tokio::io::split(server_end);
        let session = Arc::new(Session::new(
            Arc::new(DataFusionEngine::default()),
            Arc::new(FixedClock(0)),
        ));
        let config = LspConfig {
            debounce: Duration::from_millis(5),
            syntax_grace: Duration::from_secs(30),
        };
        tokio::spawn(datascript_lsp::serve(
            server_read,
            server_write,
            session,
            config,
        ));
        let (read, write) = tokio::io::split(client_end);
        let writer = Arc::new(Mutex::new(write));
        let (sender, incoming) = mpsc::unbounded_channel();
        tokio::spawn(read_lsp_messages(
            BufReader::new(read),
            sender,
            Arc::clone(&writer),
        ));
        let mut client = LspClient {
            writer,
            incoming,
            queued: VecDeque::new(),
            next_id: 0,
            doc_version: 0,
        };
        let root_uri = uri_of(root);
        let _ = client
            .request(
                "initialize",
                json!({
                    "processId": null,
                    "rootUri": root_uri,
                    "workspaceFolders": [{ "uri": root_uri, "name": "w" }],
                    "capabilities": {
                        "textDocument": {
                            "completion": { "completionItem": { "snippetSupport": true } }
                        }
                    }
                }),
            )
            .await;
        client.notify("initialized", json!({})).await;
        client
    }

    async fn send(&self, message: Value) {
        let body = message.to_string();
        let mut writer = self.writer.lock().await;
        let frame = format!("Content-Length: {}\r\n\r\n{body}", body.len());
        writer.write_all(frame.as_bytes()).await.unwrap();
        writer.flush().await.unwrap();
    }

    async fn notify(&self, method: &str, params: Value) {
        self.send(json!({ "jsonrpc": "2.0", "method": method, "params": params }))
            .await;
    }

    async fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await;
        if let Some(idx) = self
            .queued
            .iter()
            .position(|m| m["id"] == id && m.get("method").is_none())
        {
            let msg = self.queued.remove(idx).unwrap();
            assert!(msg.get("error").is_none(), "{method} failed: {msg}");
            return msg["result"].clone();
        }
        loop {
            let msg = tokio::time::timeout(LSP_TIMEOUT, self.incoming.recv())
                .await
                .expect("LSP response timeout")
                .expect("LSP stream closed");
            if msg["id"] == id && msg.get("method").is_none() {
                assert!(msg.get("error").is_none(), "{method} failed: {msg}");
                return msg["result"].clone();
            }
            self.queued.push_back(msg);
        }
    }

    async fn open_or_change(&mut self, uri: &str, text: &str) {
        self.doc_version += 1;
        if self.doc_version == 1 {
            self.notify(
                "textDocument/didOpen",
                json!({
                    "textDocument": {
                        "uri": uri,
                        "languageId": "datascript",
                        "version": self.doc_version,
                        "text": text,
                    }
                }),
            )
            .await;
        } else {
            self.notify(
                "textDocument/didChange",
                json!({
                    "textDocument": { "uri": uri, "version": self.doc_version },
                    "contentChanges": [{ "text": text }],
                }),
            )
            .await;
        }
    }

    async fn completion(&mut self, uri: &str, line: u32, character: u32) -> Value {
        self.request(
            "textDocument/completion",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character },
            }),
        )
        .await
    }

    async fn hover(&mut self, uri: &str, line: u32, character: u32) -> Value {
        self.request(
            "textDocument/hover",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character },
            }),
        )
        .await
    }

    async fn signature_help(&mut self, uri: &str, line: u32, character: u32) -> Value {
        self.request(
            "textDocument/signatureHelp",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character },
            }),
        )
        .await
    }
}

async fn read_lsp_messages(
    mut reader: BufReader<tokio::io::ReadHalf<DuplexStream>>,
    sender: mpsc::UnboundedSender<Value>,
    writer: Arc<Mutex<WriteHalf<DuplexStream>>>,
) {
    loop {
        let mut length: Option<usize> = None;
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            if line == "\r\n" {
                break;
            }
            if let Some(rest) = line.strip_prefix("Content-Length:") {
                length = rest.trim().parse().ok();
            }
        }
        let Some(length) = length else {
            return;
        };
        let mut body = vec![0u8; length];
        if reader.read_exact(&mut body).await.is_err() {
            return;
        }
        let msg: Value = serde_json::from_slice(&body).unwrap();
        if msg.get("method").is_some() && msg.get("id").is_some() {
            let reply = json!({ "jsonrpc": "2.0", "id": msg["id"], "result": null }).to_string();
            let frame = format!("Content-Length: {}\r\n\r\n{reply}", reply.len());
            let mut w = writer.lock().await;
            let _ = w.write_all(frame.as_bytes()).await;
            let _ = w.flush().await;
            continue;
        }
        if sender.send(msg).is_err() {
            return;
        }
    }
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

fn uri_of(path: &Path) -> String {
    let stripped = strip_verbatim(path.to_path_buf());
    tower_lsp_server::ls_types::Uri::from_file_path(&stripped)
        .expect("absolute path converts to file URI")
        .as_str()
        .to_owned()
}

/// Splits a marked string containing `‸` into `(text, utf16_offset, lsp_line_0, lsp_char_0)`.
fn split_cursor(marked: &str) -> (String, u32, u32, u32) {
    let byte = marked.find('‸').expect("cursor marker ‸");
    let text = marked.replace('‸', "");
    let src = SourceFile::new("query.ds", text.as_str());
    let utf16 = src.utf16_offset(byte as u32);
    let lc = src.utf16_line_col(byte as u32);
    (text, utf16, lc.line - 1, lc.column - 1)
}

fn lsp_range_to_utf16(text: &str, range: &Value) -> (u32, u32) {
    let src = SourceFile::new("query.ds", text);
    let start_line = range["start"]["line"].as_u64().unwrap() as u32 + 1;
    let start_col = range["start"]["character"].as_u64().unwrap() as u32 + 1;
    let end_line = range["end"]["line"].as_u64().unwrap() as u32 + 1;
    let end_col = range["end"]["character"].as_u64().unwrap() as u32 + 1;
    let start_b = src
        .byte_offset_from_utf16_line_col(datascript_diagnostics::LineCol {
            line: start_line,
            column: start_col,
        })
        .unwrap();
    let end_b = src
        .byte_offset_from_utf16_line_col(datascript_diagnostics::LineCol {
            line: end_line,
            column: end_col,
        })
        .unwrap();
    (src.utf16_offset(start_b), src.utf16_offset(end_b))
}

fn expected_lsp_kind(kind: CompletionItemKind) -> u64 {
    // LSP CompletionItemKind numeric values (matches `datascript-lsp/src/ide.rs`).
    match kind {
        CompletionItemKind::Column => 5,    // FIELD
        CompletionItemKind::Property => 10, // PROPERTY
        CompletionItemKind::Value => 20,    // ENUM_MEMBER
        CompletionItemKind::Table => 22,    // STRUCT
        CompletionItemKind::Variable => 6,  // VARIABLE
        CompletionItemKind::Function => 3,  // FUNCTION
        CompletionItemKind::Operator | CompletionItemKind::Keyword => 14, // KEYWORD
        CompletionItemKind::File => 17,     // FILE
        CompletionItemKind::Folder => 19,   // FOLDER
    }
}

fn setup_ide_workspace() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    std::fs::create_dir_all(root.join("data/sub")).unwrap();
    std::fs::create_dir_all(root.join("notebooks")).unwrap();
    std::fs::write(
        root.join("orders.csv"),
        "order_id,customer_id,amount\no-1,c-1,120.5\no-2,c-2,45.0\n",
    )
    .unwrap();
    std::fs::write(
        root.join("data/customers.csv"),
        "customer_id,name,country\nc-1,Ada,UK\nc-2,Grace,US\n",
    )
    .unwrap();
    std::fs::write(root.join("data/sub/extra.csv"), "k,v\n1,a\n").unwrap();
    std::fs::write(root.join("notes.txt"), "not a data file\n").unwrap();
    std::fs::write(root.join(".hidden.csv"), "h\n1\n").unwrap();
    // Outside file next to workspace root for sandbox escape checks.
    std::fs::write(dir.path().join("outside.csv"), "secret\n1\n").unwrap();
    (dir, root)
}

// ---------------------------------------------------------------------------
// 1. Shared test vectors: Server IDE vs LSP parity
// ---------------------------------------------------------------------------

#[tokio::test]
async fn server_ide_matches_lsp_over_shared_vectors() {
    let (_tmp, root) = setup_ide_workspace();
    let canonical_root = strip_verbatim(std::fs::canonicalize(&root).unwrap());
    let server = TestServer::start(
        DataFusionEngine::default(),
        ServerConfig::new(&canonical_root),
    )
    .await;
    let http = server.signed_in_client().await;
    let mut lsp = LspClient::start(&canonical_root).await;
    let doc_uri = uri_of(&canonical_root.join("query.ds"));

    // --- Completion vectors ---
    let completion_vectors = [
        "‸",
        "fr‸",
        "from 'orders.csv'\n| ‸",
        "from 'orders.csv' | project-aw‸",
        "from 'orders.csv' | where am‸",
        "from 'orders.csv' | project amount, order_id | where ‸",
        "from 'orders.csv' | extend net = amount * 0.9, bonus = ‸",
        "from 'orders.csv' | summarize ‸",
        "from 'orders.csv' | summarize count() by ‸",
        "from 'orders.csv' | where amount > 1 ‸",
        "from 'orders.csv' | sort by amount ‸",
        "let big = from 'orders.csv';\nlet p = 'orders.csv';\nlet n = 10;\nfrom ‸",
        "let big = from 'orders.csv';\nfrom 'orders.csv' | join ‸",
        "from 'orders.csv' | join kind = ‸",
        "from 'orders.csv' | join 'data/customers.csv' on $left.‸",
        "from 'orders.csv' | join 'data/customers.csv' on $left.customer_id == $right.‸",
        "from 'or‸",
        "from 'data/‸'",
        "from read_csv('orders.csv', ‸",
        "from read_csv('orders.csv', header = ‸",
        "from 'orders.csv' | render ‸",
        "from 'orders.csv' | render barchart with (‸",
        "from 'orders.csv' | where customer_id == 'café 🚀' and am‸",
        "// comment ‸",
    ];

    for vector in completion_vectors {
        let (text, utf16, line, ch) = split_cursor(vector);
        lsp.open_or_change(&doc_uri, &text).await;
        let lsp_val = lsp.completion(&doc_uri, line, ch).await;
        let lsp_items: Vec<Value> = match lsp_val {
            Value::Array(arr) => arr,
            Value::Object(mut obj) => obj
                .remove("items")
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default(),
            Value::Null => Vec::new(),
            other => panic!("unexpected LSP completion payload: {other}"),
        };

        let srv = server
            .complete(
                &http,
                &IdeRequest {
                    path: Some("query.ds".into()),
                    cells: vec![Cell::datascript(text.clone())],
                    target_cell_index: 0,
                    offset: utf16,
                },
            )
            .await;

        assert_eq!(
            srv.items.len(),
            lsp_items.len(),
            "item count mismatch for `{vector}`:\nserver={:?}\nlsp={:?}",
            srv.items.iter().map(|i| &i.label).collect::<Vec<_>>(),
            lsp_items
                .iter()
                .map(|i| i["label"].as_str().unwrap_or(""))
                .collect::<Vec<_>>(),
        );

        for (srv_item, lsp_item) in srv.items.iter().zip(&lsp_items) {
            assert_eq!(
                srv_item.label,
                lsp_item["label"].as_str().unwrap(),
                "label mismatch for `{vector}`"
            );
            assert_eq!(
                expected_lsp_kind(srv_item.kind),
                lsp_item["kind"].as_u64().unwrap(),
                "kind mismatch on `{}` for `{vector}`",
                srv_item.label
            );
            assert_eq!(
                srv_item.detail.as_deref(),
                lsp_item["detail"].as_str(),
                "detail mismatch on `{}` for `{vector}`",
                srv_item.label
            );
            let lsp_doc = lsp_item
                .get("documentation")
                .and_then(|d| d["value"].as_str());
            assert_eq!(
                srv_item.documentation.as_deref(),
                lsp_doc,
                "doc mismatch on `{}` for `{vector}`",
                srv_item.label
            );
            let srv_insert = srv_item.insert_text.as_deref().unwrap_or(&srv_item.label);
            let lsp_edit = &lsp_item["textEdit"];
            assert_eq!(
                srv_insert,
                lsp_edit["newText"].as_str().unwrap(),
                "insertText mismatch on `{}` for `{vector}`",
                srv_item.label
            );
            let (lsp_from, lsp_to) = lsp_range_to_utf16(&text, &lsp_edit["range"]);
            assert_eq!(
                (srv.from, srv.to),
                (lsp_from, lsp_to),
                "range mismatch on `{}` for `{vector}`",
                srv_item.label
            );
            let lsp_is_snippet = lsp_item["insertTextFormat"].as_u64() == Some(2);
            assert_eq!(
                srv_item.snippet, lsp_is_snippet,
                "snippet flag mismatch on `{}` for `{vector}`",
                srv_item.label
            );
        }
    }

    // --- Hover vectors ---
    let hover_vectors = [
        "from 'orders.csv' | where am‸ount > 10",
        "from 'orders.csv' | wh‸ere amount > 10",
        "from 'orders.csv' | project-aw‸ay amount",
        "from 'orders.csv' | extend n = str‸len(order_id)",
        "from 'or‸ders.csv' | take 5",
        "let big = from 'orders.csv';\nfrom b‸ig | take 5",
        "let cutoff = 100;\nfrom 'orders.csv' | where amount > cut‸off",
        "from 'orders.csv' | join 'data/customers.csv' on $left.customer_id == $right.customer_‸id",
        "from 'orders.csv' | where customer_id == 'café 🚀' and am‸ount > 1",
        "from 'orders.csv' | take 5 // no hover‸",
    ];

    for vector in hover_vectors {
        let (text, utf16, line, ch) = split_cursor(vector);
        lsp.open_or_change(&doc_uri, &text).await;
        let lsp_val = lsp.hover(&doc_uri, line, ch).await;
        let srv = server
            .hover(
                &http,
                &IdeRequest {
                    path: Some("query.ds".into()),
                    cells: vec![Cell::datascript(text.clone())],
                    target_cell_index: 0,
                    offset: utf16,
                },
            )
            .await;

        if lsp_val.is_null() {
            assert!(
                srv.is_none(),
                "expected None hover for `{vector}`, got {srv:?}"
            );
        } else {
            let srv_hover = srv.unwrap_or_else(|| panic!("expected hover for `{vector}`"));
            assert_eq!(
                srv_hover.contents,
                lsp_val["contents"]["value"].as_str().unwrap(),
                "hover contents mismatch for `{vector}`"
            );
            let span = srv_hover.span.expect("hover span");
            let (lsp_from, lsp_to) = lsp_range_to_utf16(&text, &lsp_val["range"]);
            assert_eq!(
                (span.start, span.end),
                (lsp_from, lsp_to),
                "hover range mismatch for `{vector}`"
            );
            assert_eq!(span.cell_index, 0);
        }
    }

    // --- Signature help vectors ---
    let sig_vectors = [
        "from 'orders.csv' | extend x = substring(‸",
        "from 'orders.csv' | extend x = substring(order_id, ‸",
        "from 'orders.csv' | extend x = substring(order_id, 0, ‸",
        "from 'orders.csv' | extend x = coalesce(1, 2, ‸",
        "from 'orders.csv' | extend x = round(amount, ‸",
        "from 'orders.csv' | extend x = length(substring(order_id, ‸))",
        "from 'orders.csv' | extend x = length(order_id)‸",
    ];

    for vector in sig_vectors {
        let (text, utf16, line, ch) = split_cursor(vector);
        lsp.open_or_change(&doc_uri, &text).await;
        let lsp_val = lsp.signature_help(&doc_uri, line, ch).await;
        let srv = server
            .signature_help(
                &http,
                &IdeRequest {
                    path: Some("query.ds".into()),
                    cells: vec![Cell::datascript(text.clone())],
                    target_cell_index: 0,
                    offset: utf16,
                },
            )
            .await;

        if lsp_val.is_null() {
            assert!(
                srv.is_none(),
                "expected None signature help for `{vector}`, got {srv:?}"
            );
        } else {
            let srv_sig = srv.unwrap_or_else(|| panic!("expected signature help for `{vector}`"));
            assert_eq!(
                srv_sig.active_signature as u64,
                lsp_val["activeSignature"].as_u64().unwrap(),
                "activeSignature mismatch for `{vector}`"
            );
            assert_eq!(
                srv_sig.active_parameter.map(|p| p as u64),
                lsp_val.get("activeParameter").and_then(Value::as_u64),
                "activeParameter mismatch for `{vector}`"
            );
            let lsp_sigs = lsp_val["signatures"].as_array().unwrap();
            assert_eq!(srv_sig.signatures.len(), lsp_sigs.len());
            for (s, ls) in srv_sig.signatures.iter().zip(lsp_sigs) {
                assert_eq!(s.label, ls["label"].as_str().unwrap());
                assert_eq!(
                    s.documentation.as_deref(),
                    ls["documentation"]["value"].as_str()
                );
                let lsp_params = ls["parameters"].as_array().unwrap();
                assert_eq!(s.parameters.len(), lsp_params.len());
                for (p, lp) in s.parameters.iter().zip(lsp_params) {
                    let offsets = lp["label"].as_array().unwrap();
                    assert_eq!(p.start as u64, offsets[0].as_u64().unwrap());
                    assert_eq!(p.end as u64, offsets[1].as_u64().unwrap());
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Cross-cell `let` completion, hover & signature help in `.dsnb` notebooks
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cross_cell_lets_are_offered_even_when_unreferenced() {
    let (_tmp, root) = setup_ide_workspace();
    let server = TestServer::start(DataFusionEngine::default(), ServerConfig::new(&root)).await;
    let http = server.signed_in_client().await;

    // Cell 0 defines tabular + scalar lets (relative to `notebooks/analysis.dsnb`).
    // Cell 1 is Markdown.
    // Cell 2 is the target cell that does NOT reference `upstream_orders` yet.
    // Cell 3 defines a downstream `let` that must NOT be offered in Cell 2.
    let cells = vec![
        Cell::datascript(
            "let upstream_orders = from '../orders.csv' | project order_id, amount;\nlet threshold = 50;",
        ),
        Cell::markdown("# Exploration\nNotes about orders 🚀"),
        Cell::datascript("from "),
        Cell::datascript("let later_table = from '../data/customers.csv';"),
    ];

    // Completion at `from ‸` in cell 2 offers `upstream_orders` (unreferenced so far!) and NOT `later_table`.
    let resp = server
        .complete(
            &http,
            &IdeRequest {
                path: Some("notebooks/analysis.dsnb".into()),
                cells: cells.clone(),
                target_cell_index: 2,
                offset: 5,
            },
        )
        .await;
    let table_labels: Vec<&str> = resp
        .items
        .iter()
        .filter(|i| i.kind == CompletionItemKind::Table)
        .map(|i| i.label.as_str())
        .collect();
    assert_eq!(table_labels, ["upstream_orders"]);

    // Columns from `upstream_orders` + upstream scalar `threshold` in cell 2.
    let mut cells_expr = cells.clone();
    cells_expr[2] = Cell::datascript("from upstream_orders | where ");
    let resp = server
        .complete(
            &http,
            &IdeRequest {
                path: Some("notebooks/analysis.dsnb".into()),
                cells: cells_expr.clone(),
                target_cell_index: 2,
                offset: "from upstream_orders | where ".len() as u32,
            },
        )
        .await;
    let cols: Vec<&str> = resp
        .items
        .iter()
        .filter(|i| i.kind == CompletionItemKind::Column)
        .map(|i| i.label.as_str())
        .collect();
    assert_eq!(cols, ["order_id", "amount"]);
    assert!(
        resp.items
            .iter()
            .any(|i| i.kind == CompletionItemKind::Variable && i.label == "threshold"),
        "upstream scalar `let` should be offered in expressions"
    );

    // Hover on `upstream_orders` in cell 2 shows its projected columns and cellIndex = 2.
    let hover = server
        .hover(
            &http,
            &IdeRequest {
                path: Some("notebooks/analysis.dsnb".into()),
                cells: cells_expr.clone(),
                target_cell_index: 2,
                offset: 8, // inside `upstream_orders`
            },
        )
        .await
        .expect("hover on upstream let");
    assert!(hover.contents.contains("let upstream_orders: table"));
    assert!(hover.contents.contains("`order_id`: string"));
    assert!(hover.contents.contains("`amount`: real"));
    let span = hover.span.expect("span");
    assert_eq!(span.cell_index, 2);
    assert_eq!(span.start, 5);
    assert_eq!(span.end, 20);

    // Hover at offset 0 of an empty cell after upstream lets must NOT leak upstream hover.
    let mut cells_empty = cells.clone();
    cells_empty[2] = Cell::datascript("");
    let hover_empty = server
        .hover(
            &http,
            &IdeRequest {
                path: Some("notebooks/analysis.dsnb".into()),
                cells: cells_empty,
                target_cell_index: 2,
                offset: 0,
            },
        )
        .await;
    assert!(hover_empty.is_none());

    // Signature help inside cell 2 with upstream lets present.
    let mut cells_sig = cells;
    cells_sig[2] = Cell::datascript("from upstream_orders | extend s = substring(order_id, ");
    let sig = server
        .signature_help(
            &http,
            &IdeRequest {
                path: Some("notebooks/analysis.dsnb".into()),
                cells: cells_sig,
                target_cell_index: 2,
                offset: "from upstream_orders | extend s = substring(order_id, ".len() as u32,
            },
        )
        .await
        .expect("signature help");
    assert_eq!(sig.active_signature, 0);
    assert_eq!(sig.active_parameter, Some(1));
    assert_eq!(sig.signatures[0].parameters[1].label, "start: integer");
}

// ---------------------------------------------------------------------------
// 3. Host-table completion & hover
// ---------------------------------------------------------------------------

#[tokio::test]
async fn host_table_completion_shadowing_and_hover() {
    let (_tmp, root) = setup_ide_workspace();
    let orders_path = root.join("orders.csv");
    let customers_path = root.join("data/customers.csv");
    let engine = DataFusionEngine::default()
        .with_table(
            "live_orders",
            SourceRef::for_path(orders_path.to_str().unwrap()),
        )
        .with_table(
            "my customers",
            SourceRef::for_path(customers_path.to_str().unwrap()),
        );
    let mut config = ServerConfig::new(&root);
    config.host_tables = vec!["live_orders".into(), "my customers".into()];

    let server = TestServer::start(engine, config).await;
    let http = server.signed_in_client().await;

    // Offered after `from`, `join`, `union` (and quoted for names with spaces).
    for (text, offset) in [
        ("from ", 5),
        ("from live_orders | join ", 24),
        ("from live_orders | union ", 25),
    ] {
        let resp = server
            .complete(
                &http,
                &IdeRequest {
                    path: None,
                    cells: vec![Cell::datascript(text)],
                    target_cell_index: 0,
                    offset,
                },
            )
            .await;
        let tables: Vec<&str> = resp
            .items
            .iter()
            .filter(|i| i.kind == CompletionItemKind::Table)
            .map(|i| i.label.as_str())
            .collect();
        assert_eq!(tables, ["['my customers']", "live_orders"], "{text}");
    }

    // Columns of host table work after `from live_orders | where `.
    let resp = server
        .complete(
            &http,
            &IdeRequest {
                path: None,
                cells: vec![Cell::datascript("from live_orders | where ")],
                target_cell_index: 0,
                offset: 25,
            },
        )
        .await;
    let cols: Vec<&str> = resp
        .items
        .iter()
        .filter(|i| i.kind == CompletionItemKind::Column)
        .map(|i| i.label.as_str())
        .collect();
    assert_eq!(cols, ["order_id", "customer_id", "amount"]);

    // Shadowed by an upstream `let` of the same name.
    let resp = server
        .complete(
            &http,
            &IdeRequest {
                path: None,
                cells: vec![
                    Cell::datascript("let live_orders = 42;"),
                    Cell::datascript("from "),
                ],
                target_cell_index: 1,
                offset: 5,
            },
        )
        .await;
    let tables: Vec<&str> = resp
        .items
        .iter()
        .filter(|i| i.kind == CompletionItemKind::Table)
        .map(|i| i.label.as_str())
        .collect();
    assert_eq!(tables, ["['my customers']"]);

    // Hover on host table name shows its columns.
    let hover = server
        .hover(
            &http,
            &IdeRequest {
                path: None,
                cells: vec![Cell::datascript("from live_orders | take 5")],
                target_cell_index: 0,
                offset: 8,
            },
        )
        .await
        .expect("host table hover");
    assert!(hover.contents.contains("live_orders: table"));
    assert!(hover.contents.contains("`amount`: real"));
}

// ---------------------------------------------------------------------------
// 4. Sandbox enforcement (D-016), auth & validation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn file_completion_respects_sandbox_and_rejects_escapes() {
    let (_tmp, root) = setup_ide_workspace();

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(
            root.parent().unwrap().join("outside.csv"),
            root.join("escape_link.csv"),
        )
        .unwrap();
        symlink(root.parent().unwrap(), root.join("escape_dir")).unwrap();
    }

    let server = TestServer::start(DataFusionEngine::default(), ServerConfig::new(&root)).await;
    let http = server.signed_in_client().await;

    // From `notebooks/sales.dsnb`, `../data/` stays inside root and lists `sub/` + `customers.csv`.
    let in_root = server
        .complete(
            &http,
            &IdeRequest {
                path: Some("notebooks/sales.dsnb".into()),
                cells: vec![Cell::datascript("from '../data/'")],
                target_cell_index: 0,
                offset: 14,
            },
        )
        .await;
    let labels: Vec<(&str, CompletionItemKind, bool)> = in_root
        .items
        .iter()
        .map(|i| (i.label.as_str(), i.kind, i.retrigger))
        .collect();
    assert_eq!(
        labels,
        [
            ("sub/", CompletionItemKind::Folder, true),
            ("customers.csv", CompletionItemKind::File, false),
        ]
    );

    // Escaping above workspace root (`../../`, `/etc/`, symlink dir) yields zero file items.
    for (nb_path, query, offset) in [
        (Some("notebooks/sales.dsnb"), "from '../../'", 12),
        (None, "from '../'", 9),
        (None, "from '/etc/'", 11),
        (None, "from 'escape_dir/'", 17),
    ] {
        let resp = server
            .complete(
                &http,
                &IdeRequest {
                    path: nb_path.map(str::to_owned),
                    cells: vec![Cell::datascript(query)],
                    target_cell_index: 0,
                    offset,
                },
            )
            .await;
        assert!(
            resp.items.is_empty(),
            "sandbox escape `{query}` must not list files, got {:?}",
            resp.items
        );
    }

    // Root listing skips dotfiles (`.hidden.csv`) and symlinks (`escape_link.csv`, `escape_dir`).
    let root_files = server
        .complete(
            &http,
            &IdeRequest {
                path: None,
                cells: vec![Cell::datascript("from ''")],
                target_cell_index: 0,
                offset: 6,
            },
        )
        .await;
    let names: Vec<&str> = root_files.items.iter().map(|i| i.label.as_str()).collect();
    assert!(names.contains(&"data/"));
    assert!(names.contains(&"orders.csv"));
    assert!(!names.contains(&".hidden.csv"));
    assert!(!names.contains(&"escape_link.csv"));
    assert!(!names.contains(&"escape_dir/"));
    assert!(!names.contains(&"notes.txt"));
}

#[tokio::test]
async fn ide_endpoints_enforce_auth_origin_and_input_validation() {
    let (_tmp, root) = setup_ide_workspace();
    let server = TestServer::start(DataFusionEngine::default(), ServerConfig::new(&root)).await;
    let anon = Client::new();
    let authed = server.signed_in_client().await;

    let body = IdeRequest {
        path: None,
        cells: vec![Cell::datascript("from ")],
        target_cell_index: 0,
        offset: 5,
    };

    for route in ["/api/complete", "/api/hover", "/api/signature-help"] {
        // Unauthenticated -> 401
        let r = anon
            .post(server.url(route))
            .header(ORIGIN, server.origin())
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED, "{route}");

        // Wrong Origin -> 403
        let r = authed
            .post(server.url(route))
            .header(ORIGIN, "http://evil.example")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::FORBIDDEN, "{route}");

        // Markdown target cell -> 400 ApiError
        let r = authed
            .post(server.url(route))
            .header(ORIGIN, server.origin())
            .json(&IdeRequest {
                path: None,
                cells: vec![Cell::markdown("# heading")],
                target_cell_index: 0,
                offset: 0,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST, "{route}");
        let err: ApiError = r.json().await.unwrap();
        assert!(err.error.contains("not a DataScript cell"), "{}", err.error);

        // Out-of-bounds targetCellIndex -> 400 ApiError
        let r = authed
            .post(server.url(route))
            .header(ORIGIN, server.origin())
            .json(&IdeRequest {
                path: None,
                cells: vec![Cell::datascript("from ")],
                target_cell_index: 3,
                offset: 0,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST, "{route}");
    }
}

#[test]
fn strip_verbatim_removes_windows_extended_prefixes() {
    assert_eq!(
        strip_verbatim(PathBuf::from(r"\\?\C:\Users\runneradmin\workspace")),
        PathBuf::from(r"C:\Users\runneradmin\workspace")
    );
    assert_eq!(
        strip_verbatim(PathBuf::from(r"\\?\UNC\server\share\workspace")),
        PathBuf::from(r"\\server\share\workspace")
    );
    assert_eq!(
        strip_verbatim(PathBuf::from("/tmp/workspace")),
        PathBuf::from("/tmp/workspace")
    );
}

async fn sign_in_cookie_header(launch_url: &str) -> String {
    let no_redir = Client::builder().redirect(Policy::none()).build().unwrap();
    let resp = no_redir.get(launch_url).send().await.unwrap();
    assert_eq!(resp.status(), StatusCode::FOUND);
    resp.headers()
        .get(SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}

async fn send_oversized_json_post(
    port: u16,
    route: &str,
    cookie: &str,
    origin: &str,
    content_length: usize,
) -> (u16, ApiError) {
    let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let (mut reader, mut writer) = stream.into_split();
    let head = format!(
        "POST {route} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {content_length}\r\nCookie: {cookie}\r\nOrigin: {origin}\r\nConnection: close\r\n\r\n"
    );
    let write_task = tokio::spawn(async move {
        if writer.write_all(head.as_bytes()).await.is_err() {
            return writer;
        }
        let chunk = vec![b'x'; 64 * 1024];
        let mut remaining = content_length;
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
            .unwrap_or_else(|e| panic!("failed reading response headers for {route}: {e}"));
        assert!(
            n > 0,
            "unexpected EOF before response headers for {route}: {:?}",
            String::from_utf8_lossy(&raw)
        );
        raw.extend_from_slice(&buf[..n]);
    };

    let head_str = std::str::from_utf8(&raw[..header_end]).expect("UTF-8 HTTP response headers");
    let status: u16 = head_str
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let mut content_type = "";
    let mut resp_content_length: Option<usize> = None;
    for line in head_str.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-type") {
                content_type = v.trim();
            } else if k.eq_ignore_ascii_case("content-length") {
                resp_content_length = v.trim().parse().ok();
            }
        }
    }
    assert!(
        content_type.starts_with("application/json"),
        "{route}: expected application/json Content-Type, got `{content_type}`"
    );

    let body_start = header_end + 4;
    if let Some(len) = resp_content_length {
        while raw.len() < body_start + len {
            let n = reader
                .read(&mut buf)
                .await
                .unwrap_or_else(|e| panic!("failed reading response body for {route}: {e}"));
            assert!(n > 0, "unexpected EOF reading {len}-byte body for {route}");
            raw.extend_from_slice(&buf[..n]);
        }
    } else {
        reader.read_to_end(&mut raw).await.unwrap();
    }

    write_task.abort();
    let _ = write_task.await;

    let body_end = body_start + resp_content_length.unwrap_or(raw.len() - body_start);
    let body = std::str::from_utf8(&raw[body_start..body_end]).expect("UTF-8 JSON error body");
    let err: ApiError = serde_json::from_str(body)
        .unwrap_or_else(|e| panic!("expected ApiError JSON for {route}, got {body:?}: {e}"));
    (status, err)
}

#[tokio::test]
async fn ide_request_path_validates_sandbox_directories_symlinks_and_body_cap() {
    let (_tmp, root) = setup_ide_workspace();
    std::fs::write(root.join("notebooks/real.dsnb"), "```ds\nlet x = 1;\n```\n").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(
            root.join("notebooks/real.dsnb"),
            root.join("notebooks/link_nb.dsnb"),
        )
        .unwrap();
        symlink(root.parent().unwrap(), root.join("escape_dir")).unwrap();
        symlink(root.join("notebooks"), root.join("in_root_link_dir")).unwrap();
    }

    let server = TestServer::start(DataFusionEngine::default(), ServerConfig::new(&root)).await;
    let authed = server.signed_in_client().await;
    let cookie = sign_in_cookie_header(&server.launch_url).await;

    let path_cases: Vec<(&str, StatusCode)> = vec![
        ("../../etc/passwd", StatusCode::FORBIDDEN),
        ("../outside.dsnb", StatusCode::FORBIDDEN),
        ("/tmp/x.ds", StatusCode::FORBIDDEN),
        ("notebooks/", StatusCode::BAD_REQUEST),
        ("notebooks", StatusCode::BAD_REQUEST),
        #[cfg(unix)]
        ("notebooks/link_nb.dsnb", StatusCode::FORBIDDEN),
        #[cfg(unix)]
        ("escape_dir/nb.dsnb", StatusCode::FORBIDDEN),
        #[cfg(unix)]
        ("in_root_link_dir/real.dsnb", StatusCode::FORBIDDEN),
    ];

    for route in ["/api/complete", "/api/hover", "/api/signature-help"] {
        for &(bad_path, expected_status) in &path_cases {
            let resp = authed
                .post(server.url(route))
                .header(ORIGIN, server.origin())
                .json(&IdeRequest {
                    path: Some(bad_path.to_owned()),
                    cells: vec![Cell::datascript("from 'orders.csv' | take 1")],
                    target_cell_index: 0,
                    offset: 5,
                })
                .send()
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                expected_status,
                "{route} with path `{bad_path}`"
            );
            let err: ApiError = resp.json().await.unwrap();
            assert!(
                !err.error.is_empty(),
                "{route} with path `{bad_path}` returned empty ApiError"
            );
        }

        // Body exceeding `MAX_DOCUMENT_JSON_BODY_BYTES` -> 413 JSON `ApiError`.
        let (status, err) = send_oversized_json_post(
            server.port,
            route,
            &cookie,
            &server.origin(),
            MAX_DOCUMENT_JSON_BODY_BYTES + 1,
        )
        .await;
        assert_eq!(status, 413, "{route} > MAX_DOCUMENT_JSON_BODY_BYTES");
        assert!(
            err.error.contains("limit"),
            "{route} 413 error message: {}",
            err.error
        );
    }

    server.stop().await;
}

#[cfg(windows)]
#[tokio::test]
async fn windows_ide_rejects_ads_and_ntfs_junction() {
    let (_tmp, root) = setup_ide_workspace();
    let outside_dir = root.parent().unwrap().join("outside_junc_target");
    std::fs::create_dir_all(&outside_dir).unwrap();
    std::fs::write(outside_dir.join("secret.csv"), "a\n1\n").unwrap();

    let junc_dir = root.join("junc_dir");
    let output = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(strip_verbatim(junc_dir.clone()))
        .arg(strip_verbatim(outside_dir))
        .output()
        .expect("invoke cmd /C mklink /J");
    assert!(
        output.status.success(),
        "mklink /J failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let server = TestServer::start(DataFusionEngine::default(), ServerConfig::new(&root)).await;
    let authed = server.signed_in_client().await;

    // 1. ADS `:` and NTFS junction in `IdeRequest.path` -> 403 JSON ApiError on all IDE routes.
    for route in ["/api/complete", "/api/hover", "/api/signature-help"] {
        for bad_path in ["data/orders.csv:evil.ds", "junc_dir/nb.dsnb"] {
            let resp = authed
                .post(server.url(route))
                .header(ORIGIN, server.origin())
                .json(&IdeRequest {
                    path: Some(bad_path.to_owned()),
                    cells: vec![Cell::datascript("from 'orders.csv'")],
                    target_cell_index: 0,
                    offset: 5,
                })
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{route} `{bad_path}`");
            let err: ApiError = resp.json().await.unwrap();
            assert!(!err.error.is_empty());
        }
    }

    // 2. ADS `:` and NTFS junction typed inside a query completion path -> 200 with empty file items.
    for (query, offset) in [("from 'dir:stream/'", 17), ("from 'junc_dir/'", 15)] {
        let resp = server
            .complete(
                &authed,
                &IdeRequest {
                    path: None,
                    cells: vec![Cell::datascript(query)],
                    target_cell_index: 0,
                    offset,
                },
            )
            .await;
        assert!(
            resp.items.is_empty(),
            "expected empty completions for `{query}`, got {:?}",
            resp.items
        );
    }

    // 3. Root file completion omits NTFS junctions.
    let root_items = server
        .complete(
            &authed,
            &IdeRequest {
                path: None,
                cells: vec![Cell::datascript("from ''")],
                target_cell_index: 0,
                offset: 6,
            },
        )
        .await;
    assert!(!root_items.items.iter().any(|i| i.label == "junc_dir/"));

    server.stop().await;
    let _ = std::fs::remove_dir(&junc_dir);
}

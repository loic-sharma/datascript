#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use datascript_datafusion::DataFusionEngine;
use datascript_engine::{Session, SystemClock};
use datascript_server::{BoundServer, ServerConfig};
use serde::{Deserialize, Serialize};
use tauri::ipc::CapabilityBuilder;
use tauri::menu::{MenuBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use url::Url;

static NEXT_WINDOW_ID: AtomicU64 = AtomicU64::new(1);

struct WorkspaceServerHandle {
    port: u16,
    shutdown_tx: Option<oneshot::Sender<()>>,
    join_handle: tauri::async_runtime::JoinHandle<std::io::Result<()>>,
}

struct SpikeState {
    started_at: Instant,
    servers: Mutex<HashMap<String, WorkspaceServerHandle>>,
    probe_events: Mutex<Vec<ProbeEvent>>,
    nav_events: Mutex<Vec<String>>,
    download_events: Mutex<Vec<String>>,
    download_dir: PathBuf,
    blocking_download_dialog: bool,
    run_events: Mutex<Vec<(u128, String)>>,
    sec_fetch_headers: Mutex<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ProbeEvent {
    window: String,
    kind: String,
    payload: serde_json::Value,
    elapsed_ms: u128,
}

#[derive(Debug, Clone, Serialize)]
struct PingReply {
    ok: bool,
    from: String,
    window: String,
}

#[tauri::command]
fn spike_workspace_ping(window: tauri::WebviewWindow) -> PingReply {
    PingReply {
        ok: true,
        from: "workspace".to_string(),
        window: window.label().to_string(),
    }
}

#[tauri::command]
async fn spike_workspace_pick_folder(app: AppHandle) -> Option<String> {
    let (tx, rx) = oneshot::channel();
    app.dialog().file().pick_folder(move |path| {
        let _ = tx.send(path.map(|p| p.to_string()));
    });
    rx.await.ok().flatten()
}

#[tauri::command]
fn spike_welcome_ping(window: tauri::WebviewWindow) -> PingReply {
    PingReply {
        ok: true,
        from: "welcome".to_string(),
        window: window.label().to_string(),
    }
}

#[tauri::command]
async fn spike_welcome_pick_folder(app: AppHandle) -> Option<String> {
    let (tx, rx) = oneshot::channel();
    app.dialog().file().pick_folder(move |path| {
        let _ = tx.send(path.map(|p| p.to_string()));
    });
    rx.await.ok().flatten()
}

#[tauri::command]
fn spike_report_probe(
    window: tauri::WebviewWindow,
    state: State<'_, SpikeState>,
    kind: String,
    payload: serde_json::Value,
) {
    let elapsed_ms = state.started_at.elapsed().as_millis();
    let ev = ProbeEvent {
        window: window.label().to_string(),
        kind: kind.clone(),
        payload: payload.clone(),
        elapsed_ms,
    };
    eprintln!(
        "[probe +{elapsed_ms}ms][{}] {}: {}",
        ev.window, ev.kind, ev.payload
    );
    state.probe_events.lock().unwrap().push(ev);
}

fn build_edit_menu<R: tauri::Runtime>(app: &AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;

    let mut menu = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    {
        let app_menu = SubmenuBuilder::new(app, "DataScript Spike")
            .item(&PredefinedMenuItem::about(app, None, None)?)
            .separator()
            .item(&PredefinedMenuItem::quit(app, None)?)
            .build()?;
        menu = menu.item(&app_menu);
    }
    menu.item(&edit_menu).build()
}

fn is_allowed_workspace_url(url: &Url, allowed_port: u16) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(allowed_port)
}

fn open_workspace_window(
    app: &AppHandle,
    workspace_dir: &Path,
    config_dir: Option<PathBuf>,
    incognito: bool,
    init_script: Option<String>,
) -> Result<(String, u16), String> {
    let id = NEXT_WINDOW_ID.fetch_add(1, Ordering::Relaxed);
    let label = format!("ws-{id}");

    // Start BoundServer directly on Tauri's tokio runtime (`tauri::async_runtime`).
    let dir = workspace_dir.to_path_buf();
    let bound = tauri::async_runtime::block_on(async move {
        let engine = DataFusionEngine::default();
        let session = Arc::new(Session::new(Arc::new(engine), Arc::new(SystemClock)));
        let mut config = ServerConfig::new(dir);
        config.config_dir = config_dir;
        BoundServer::bind(session, config).await
    })
    .map_err(|e| format!("failed to bind BoundServer: {e}"))?;

    let port = bound.port();
    let launch_url_str = bound.launch_url();
    let launch_url = Url::parse(&launch_url_str).map_err(|e| e.to_string())?;
    eprintln!("[spike] started BoundServer for {label} at {launch_url_str}");

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let label_for_task = label.clone();
    let join_handle = tauri::async_runtime::spawn(async move {
        let res = bound
            .serve_with_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;
        eprintln!("[spike] BoundServer for {label_for_task} exited: {res:?}");
        res
    });

    // Add per-window runtime capability scoped strictly to `http://127.0.0.1:<port>/*`
    // BEFORE creating the window so IPC is available from document start.
    let remote_pattern = format!("http://127.0.0.1:{port}/*");
    app.add_capability(
        CapabilityBuilder::new(format!("cap-{label}"))
            .window(&label)
            .local(false)
            .remote(remote_pattern)
            .permission("core:default")
            .permission("allow-spike-workspace-ping")
            .permission("allow-spike-workspace-pick-folder")
            .permission("allow-spike-report-probe"),
    )
    .map_err(|e| format!("failed to add runtime capability: {e}"))?;

    let state = app.state::<SpikeState>();
    state.servers.lock().unwrap().insert(
        label.clone(),
        WorkspaceServerHandle {
            port,
            shutdown_tx: Some(shutdown_tx),
            join_handle,
        },
    );

    let nav_label = label.clone();
    let nav_app = app.clone();
    let new_win_label = label.clone();
    let new_win_app = app.clone();
    let dl_label = label.clone();
    let dl_app = app.clone();

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(launch_url))
        .title(format!("DataScript Spike — {label} (:{port})"))
        .inner_size(1200.0, 800.0)
        .incognito(incognito)
        .on_navigation(move |url| {
            let allowed = is_allowed_workspace_url(url, port);
            let msg = format!(
                "[{nav_label}] on_navigation url={} allowed={allowed}",
                url.as_str()
            );
            eprintln!("[spike] {msg}");
            nav_app
                .state::<SpikeState>()
                .nav_events
                .lock()
                .unwrap()
                .push(msg);
            allowed
        })
        .on_new_window(move |url, _features| {
            let msg = format!(
                "[{new_win_label}] on_new_window url={} -> Deny",
                url.as_str()
            );
            eprintln!("[spike] {msg}");
            new_win_app
                .state::<SpikeState>()
                .nav_events
                .lock()
                .unwrap()
                .push(msg);
            NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| {
            let state = dl_app.state::<SpikeState>();
            match event {
                DownloadEvent::Requested { url, destination } => {
                    let initial_dest = destination.display().to_string();
                    let msg = format!(
                        "[{dl_label}] DownloadEvent::Requested url={} initial_destination={}",
                        url.as_str(),
                        initial_dest
                    );
                    eprintln!("[spike] {msg}");
                    state.download_events.lock().unwrap().push(msg);

                    if state.blocking_download_dialog {
                        eprintln!(
                            "[spike] [{dl_label}] invoking blocking_save_file inside on_download..."
                        );
                        if let Some(chosen) = dl_app.dialog().file().blocking_save_file()
                            && let Ok(p) = chosen.into_path()
                        {
                            *destination = p;
                            return true;
                        }
                        return false;
                    }

                    // Redirect into spike temp dir, prefixing with window label to avoid races.
                    let fname = destination
                        .file_name()
                        .map(|n| format!("{dl_label}-{}", n.to_string_lossy()))
                        .unwrap_or_else(|| format!("{dl_label}-download.bin"));
                    let target = state.download_dir.join(fname);
                    eprintln!(
                        "[spike] [{dl_label}] redirecting download to {}",
                        target.display()
                    );
                    *destination = target;
                    true
                }
                DownloadEvent::Finished { url, path, success } => {
                    let msg = format!(
                        "[{dl_label}] DownloadEvent::Finished url={} path={:?} success={success}",
                        url.as_str(),
                        path
                    );
                    eprintln!("[spike] {msg}");
                    state.download_events.lock().unwrap().push(msg);
                    true
                }
                _ => true,
            }
        });

    if let Some(script) = init_script {
        builder = builder.initialization_script(&script);
    }

    builder
        .build()
        .map_err(|e| format!("failed to build workspace window {label}: {e}"))?;

    Ok((label, port))
}

/// Starts a tiny raw HTTP server to inspect the exact headers (specifically `Sec-Fetch-Site`) that
/// the OS webview sends on a same-origin `<a download>` request.
fn open_sec_fetch_probe_window(app: &AppHandle) -> Result<(), String> {
    let listener =
        tauri::async_runtime::block_on(async { TcpListener::bind(("127.0.0.1", 0)).await })
            .map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let app_for_srv = app.clone();

    tauri::async_runtime::spawn(async move {
        for _ in 0..4 {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 4096];
            let Ok(n) = stream.read(&mut buf).await else {
                continue;
            };
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let first_line = req.lines().next().unwrap_or("").to_string();
            if first_line.starts_with("GET /dl") {
                app_for_srv
                    .state::<SpikeState>()
                    .sec_fetch_headers
                    .lock()
                    .unwrap()
                    .push(req.clone());
                let body = "a,b\n1,2\n";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/csv\r\nContent-Disposition: attachment; filename=\"header-probe.csv\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            } else {
                let html = "<!DOCTYPE html><html><body><a id='d' href='/dl' download='header-probe.csv'>dl</a><script>document.getElementById('d').click();</script></body></html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    html.len(),
                    html
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        }
    });

    let dl_app = app.clone();
    let url = Url::parse(&format!("http://127.0.0.1:{port}/")).unwrap();
    WebviewWindowBuilder::new(app, "sec-fetch-probe", WebviewUrl::External(url))
        .title("Sec-Fetch-Site Probe")
        .visible(false)
        .on_download(move |_webview, event| {
            if let DownloadEvent::Requested { destination, .. } = event {
                let st = dl_app.state::<SpikeState>();
                *destination = st.download_dir.join("sec-fetch-probe.csv");
            }
            true
        })
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn open_welcome_window(app: &AppHandle, init_script: Option<String>) -> Result<(), String> {
    let nav_app = app.clone();
    let mut builder =
        WebviewWindowBuilder::new(app, "welcome", WebviewUrl::App("index.html".into()))
            .title("DataScript Spike — Welcome")
            .inner_size(640.0, 480.0)
            .on_navigation(move |url| {
                let allowed = url.as_str() == "about:blank"
                    || url.scheme() == "tauri"
                    || url.host_str() == Some("tauri.localhost");
                let msg = format!(
                    "[welcome] on_navigation url={} allowed={allowed}",
                    url.as_str()
                );
                eprintln!("[spike] {msg}");
                nav_app
                    .state::<SpikeState>()
                    .nav_events
                    .lock()
                    .unwrap()
                    .push(msg);
                allowed
            });

    if let Some(script) = init_script {
        builder = builder.initialization_script(&script);
    }

    builder
        .build()
        .map_err(|e| format!("failed to build welcome window: {e}"))?;
    Ok(())
}

/// Initialization script injected only in `--probe` mode to verify every runtime invariant inside
/// the real OS webview without modifying the `web/` SPA.
const WORKSPACE_PROBE_INIT_SCRIPT: &str = r##"
(() => {
  if (window.__DS_SPIKE_PROBED__) return;
  window.__DS_SPIKE_PROBED__ = true;

  const hasInternalsAtDocStart = typeof window.__TAURI_INTERNALS__ !== "undefined";
  const hasGlobalTauriAtDocStart = typeof window.__TAURI__ !== "undefined";
  const cspViolations = [];
  window.addEventListener("securitypolicyviolation", (e) => {
    cspViolations.push({
      violatedDirective: e.violatedDirective,
      effectiveDirective: e.effectiveDirective,
      blockedURI: e.blockedURI,
      sourceFile: e.sourceFile,
      lineNumber: e.lineNumber,
    });
  });

  const report = (kind, payload) => {
    try {
      if (window.__TAURI__?.core?.invoke) {
        return window.__TAURI__.core.invoke("spike_report_probe", { kind, payload });
      }
    } catch (e) {
      console.error("report failed", e);
    }
    return Promise.resolve();
  };

  window.addEventListener("beforeunload", () => {
    report("beforeunload_fired", { href: location.href });
    try {
      fetch("/api/prefs", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: "light" }),
        keepalive: true,
      });
    } catch {}
  });
  window.addEventListener("pagehide", (e) => {
    report("pagehide_fired", { persisted: e.persisted });
    try {
      fetch("/api/prefs", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rowLimit: 4321 }),
        keepalive: true,
      });
    } catch {}
  });

  window.addEventListener("DOMContentLoaded", async () => {
    const waitRoot = async () => {
      for (let i = 0; i < 60; i++) {
        const root = document.getElementById("root");
        if (root && root.children.length > 0) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    };
    const spaMounted = await waitRoot();

    // 1. Report doc-start & sign-in/cookie/theme/storage state BEFORE any Tauri IPC call
    const cspBeforeAnyIpc = cspViolations.slice();
    let infoStatus = null;
    let infoBody = null;
    try {
      const resp = await fetch("/api/info");
      infoStatus = resp.status;
      infoBody = await resp.json();
    } catch (e) {
      infoBody = String(e);
    }

    await report("init_and_signin", {
      href: location.href,
      origin: location.origin,
      hasInternalsAtDocStart,
      hasGlobalTauriAtDocStart,
      spaMounted,
      documentCookieEmpty: document.cookie === "",
      themeAttr: document.documentElement.dataset.theme || null,
      themePrefAttr: document.documentElement.dataset.themePref || null,
      localStorageInitialLen: (() => { try { return localStorage.length; } catch (e) { return String(e); } })(),
      infoStatus,
      rootName: infoBody?.rootName || null,
      cspViolationsBeforeIpc: cspBeforeAnyIpc.length,
    });

    // 2. Test Origin check on mutating routes (POST /api/check & PATCH /api/prefs)
    let checkStatus = null;
    let checkOk = null;
    let patchStatus = null;
    try {
      const r1 = await fetch("/api/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cells: [{ kind: "datascript", text: "from 'orders.csv' | take 5" }],
        }),
      });
      checkStatus = r1.status;
      const body1 = await r1.json();
      checkOk = body1?.ok ?? null;
      const r2 = await fetch("/api/prefs", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: "dark" }),
      });
      patchStatus = r2.status;
    } catch (e) {
      checkStatus = String(e);
    }
    await report("origin_checks", { checkStatus, checkOk, patchStatus });

    // 3. Test Tauri IPC from localhost page with server CSP active
    let workspacePing = null;
    try {
      workspacePing = { ok: true, value: await window.__TAURI__.core.invoke("spike_workspace_ping") };
    } catch (e) {
      workspacePing = { ok: false, error: String(e) };
    }
    let welcomePing = null;
    try {
      welcomePing = { ok: true, value: await window.__TAURI__.core.invoke("spike_welcome_ping") };
    } catch (e) {
      welcomePing = { ok: false, error: String(e) };
    }
    await report("ipc_from_localhost", {
      workspacePing,
      welcomePing,
      cspViolationsAfterIpc: cspViolations,
    });

    // 4. Test WebSocket streaming run + Arrow binary frames + cancel + workspaceChanged
    const wsResult = await new Promise((resolve) => {
      const wsUrl = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/ws?clientId=spike-probe`;
      const ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      let binaryFrames = 0;
      let totalBinaryBytes = 0;
      let textMessages = [];
      let doneOk = null;
      let resultRows = null;
      let cancelAck = null;
      let watcherEvents = 0;
      const timer = setTimeout(() => {
        resolve({ error: "timeout", binaryFrames, totalBinaryBytes, textMessages, doneOk, resultRows, cancelAck, watcherEvents });
      }, 10000);

      ws.onopen = () => {
        ws.send(JSON.stringify({
          type: "run",
          runId: "probe-run-1",
          cells: [{ kind: "datascript", text: "from 'orders.csv' | take 10" }],
          targetCellIndex: 0,
          mode: "cell",
        }));
      };
      ws.onerror = (e) => {
        clearTimeout(timer);
        resolve({ error: "ws_error", detail: String(e) });
      };
      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          binaryFrames++;
          totalBinaryBytes += ev.data.byteLength;
        } else {
          const msg = JSON.parse(ev.data);
          textMessages.push(msg.type);
          if (msg.type === "workspaceChanged") {
            watcherEvents++;
          } else if (msg.type === "resultDone" && msg.runId === "probe-run-1") {
            resultRows = msg.rows;
          } else if (msg.type === "done" && msg.runId === "probe-run-1") {
            doneOk = msg.ok;
            ws.send(JSON.stringify({
              type: "run",
              runId: "probe-run-cancel",
              cells: [{ kind: "datascript", text: "from 'orders.csv' | sort by amount desc | take 50" }],
              targetCellIndex: 0,
              mode: "cell",
            }));
            ws.send(JSON.stringify({ type: "cancel", runId: "probe-run-cancel" }));
          } else if ((msg.type === "cancelled" || msg.type === "done") && msg.runId === "probe-run-cancel") {
            cancelAck = msg.type;
            window.__DS_SPIKE_WS__ = ws;
            window.__DS_SPIKE_WATCHER_COUNT__ = () => watcherEvents;
            clearTimeout(timer);
            resolve({ binaryFrames, totalBinaryBytes, textMessages, doneOk, resultRows, cancelAck });
          }
        }
      };
    });
    await report("ws_streaming", wsResult);

    // 5. Test same-origin #fragment, target=_blank, window.open, and mailto:
    location.hash = "#spike-fragment";
    const hashAfter = location.hash;

    const extAnchor = document.createElement("a");
    extAnchor.href = "https://example.com/blank-link";
    extAnchor.target = "_blank";
    extAnchor.rel = "noopener noreferrer";
    extAnchor.textContent = "ext";
    document.body.appendChild(extAnchor);
    extAnchor.click();
    extAnchor.remove();

    try { window.open("https://example.com/window-open"); } catch {}

    const mailAnchor = document.createElement("a");
    mailAnchor.href = "mailto:test@example.com";
    mailAnchor.textContent = "mail";
    document.body.appendChild(mailAnchor);
    mailAnchor.click();
    mailAnchor.remove();

    // 6. Test real export route (POST /api/export + <a download>)
    let exportTicket = null;
    try {
      const expResp = await fetch("/api/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cells: [{ kind: "datascript", text: "from 'orders.csv' | take 5" }],
          targetCellIndex: 0,
          statementIndex: 0,
          format: "csv",
        }),
      });
      exportTicket = { status: expResp.status, body: await expResp.json() };
      if (expResp.ok && exportTicket.body?.url) {
        const dl = document.createElement("a");
        dl.href = exportTicket.body.url;
        dl.download = exportTicket.body.filename || "export.csv";
        dl.style.display = "none";
        document.body.appendChild(dl);
        dl.click();
        dl.remove();
      }
    } catch (e) {
      exportTicket = { error: String(e) };
    }
    await report("export_triggered", exportTicket);

    // 7. Test blob: download (like ChartResultsView.tsx, revoked after 1 s)
    try {
      const blob = new Blob(["<svg xmlns='http://www.w3.org/2000/svg'/>"], { type: "image/svg+xml" });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = "chart.svg";
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      await report("blob_download_triggered", { blobUrl });
    } catch (e) {
      await report("blob_download_triggered", { error: String(e) });
    }

    // Wait briefly for downloads and external file watcher event
    await new Promise((r) => setTimeout(r, 2000));
    await report("probe_complete", {
      hashAfter,
      stillOnLocalhost: location.hostname === "127.0.0.1",
      watcherEventsReceived: window.__DS_SPIKE_WATCHER_COUNT__ ? window.__DS_SPIKE_WATCHER_COUNT__() : 0,
      cspViolations,
    });
  });
})();
"##;

const COLD_START_INIT_SCRIPT: &str = r##"
(() => {
  window.addEventListener("DOMContentLoaded", async () => {
    const report = (kind, payload) =>
      window.__TAURI__.core.invoke("spike_report_probe", { kind, payload });
    await report("cold_start_dom_content_loaded", { href: location.href });
    const waitRoot = async () => {
      for (let i = 0; i < 200; i++) {
        const root = document.getElementById("root");
        if (root && root.children.length > 0) return true;
        await new Promise((r) => setTimeout(r, 10));
      }
      return false;
    };
    const mounted = await waitRoot();
    const paints = performance.getEntriesByType("paint").map((e) => ({
      name: e.name,
      startTime: Math.round(e.startTime),
    }));
    await report("cold_start_first_paint", { mounted, paints });
  });
})();
"##;

const WELCOME_PROBE_INIT_SCRIPT: &str = r##"
(() => {
  window.addEventListener("DOMContentLoaded", async () => {
    const report = (kind, payload) =>
      window.__TAURI__.core.invoke("spike_report_probe", { kind, payload });

    let welcomePing = null;
    try {
      welcomePing = { ok: true, value: await window.__TAURI__.core.invoke("spike_welcome_ping") };
    } catch (e) {
      welcomePing = { ok: false, error: String(e) };
    }
    let workspacePing = null;
    try {
      workspacePing = { ok: true, value: await window.__TAURI__.core.invoke("spike_workspace_ping") };
    } catch (e) {
      workspacePing = { ok: false, error: String(e) };
    }
    await report("welcome_ipc", {
      href: location.href,
      origin: location.origin,
      welcomePing,
      workspacePing,
    });
  });
})();
"##;

fn main() {
    let started_at = Instant::now();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let probe_mode = args.iter().any(|a| a == "--probe");
    let cold_start_mode = args.iter().any(|a| a == "--cold-start");
    let open_welcome = args.iter().any(|a| a == "--welcome") || probe_mode;
    let two_windows = args.iter().any(|a| a == "--two-windows") || probe_mode;
    let incognito = args.iter().any(|a| a == "--incognito");
    let blocking_download_dialog = args.iter().any(|a| a == "--blocking-download-dialog");

    let temp_base =
        std::env::temp_dir().join(format!("datascript-tauri-spike-{}", std::process::id()));
    let download_dir = temp_base.join("downloads");
    let _ = std::fs::create_dir_all(&download_dir);

    let (workspace_dir, probe_config_dir) = if probe_mode {
        let ws = temp_base.join("workspace");
        let cfg = temp_base.join("config");
        let _ = std::fs::create_dir_all(&ws);
        let _ = std::fs::create_dir_all(&cfg);
        let src_orders =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/data/orders.csv");
        let _ = std::fs::copy(&src_orders, ws.join("orders.csv"));
        (ws, Some(cfg))
    } else {
        let ws = args
            .iter()
            .find(|a| !a.starts_with("--"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/data"));
        (ws, None)
    };

    let state = SpikeState {
        started_at,
        servers: Mutex::new(HashMap::new()),
        probe_events: Mutex::new(Vec::new()),
        nav_events: Mutex::new(Vec::new()),
        download_events: Mutex::new(Vec::new()),
        download_dir: download_dir.clone(),
        blocking_download_dialog,
        run_events: Mutex::new(Vec::new()),
        sec_fetch_headers: Mutex::new(Vec::new()),
    };

    let ws_for_setup = workspace_dir.clone();
    let cfg_for_setup = probe_config_dir.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            spike_workspace_ping,
            spike_workspace_pick_folder,
            spike_welcome_ping,
            spike_welcome_pick_folder,
            spike_report_probe,
        ])
        .setup(move |app| {
            let menu = build_edit_menu(app.handle())?;
            app.set_menu(menu)?;

            let init_script = if probe_mode {
                Some(WORKSPACE_PROBE_INIT_SCRIPT.to_string())
            } else if cold_start_mode {
                Some(COLD_START_INIT_SCRIPT.to_string())
            } else {
                None
            };
            let (_ws1, _p1) = open_workspace_window(
                app.handle(),
                &ws_for_setup,
                cfg_for_setup.clone(),
                incognito,
                init_script,
            )
            .map_err(std::io::Error::other)?;

            if two_windows {
                // Open a second workspace window with `incognito(true)` to probe cookie isolation.
                let init2 = if probe_mode {
                    Some(WORKSPACE_PROBE_INIT_SCRIPT.to_string())
                } else {
                    None
                };
                let (_ws2, _p2) = open_workspace_window(
                    app.handle(),
                    &ws_for_setup,
                    cfg_for_setup.clone(),
                    true,
                    init2,
                )
                .map_err(std::io::Error::other)?;
            }

            if open_welcome {
                let welcome_init = if probe_mode {
                    Some(WELCOME_PROBE_INIT_SCRIPT.to_string())
                } else {
                    None
                };
                open_welcome_window(app.handle(), welcome_init).map_err(std::io::Error::other)?;
            }

            if cold_start_mode {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let deadline = Instant::now() + Duration::from_secs(10);
                    loop {
                        let done = {
                            let st = handle.state::<SpikeState>();
                            st.probe_events
                                .lock()
                                .unwrap()
                                .iter()
                                .any(|e| e.kind == "cold_start_first_paint")
                        };
                        if done || Instant::now() >= deadline {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    let st = handle.state::<SpikeState>();
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&*st.probe_events.lock().unwrap()).unwrap()
                    );
                    handle.exit(0);
                });
            }

            if probe_mode {
                open_sec_fetch_probe_window(app.handle()).map_err(std::io::Error::other)?;

                let handle = app.handle().clone();
                let ws_for_watcher = ws_for_setup.clone();
                let cfg_for_check = cfg_for_setup.clone();
                tauri::async_runtime::spawn(async move {
                    // Wait until both workspaces have connected WS, then touch a file to test workspaceChanged.
                    let ws_deadline = Instant::now() + Duration::from_secs(10);
                    loop {
                        let ws_ready = {
                            let st = handle.state::<SpikeState>();
                            st.probe_events
                                .lock()
                                .unwrap()
                                .iter()
                                .filter(|e| e.kind == "ws_streaming")
                                .count()
                        };
                        if ws_ready >= 2 || Instant::now() >= ws_deadline {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    let _ = std::fs::write(
                        ws_for_watcher.join("watcher_test.ds"),
                        "from 'orders.csv' | take 1\n",
                    );

                    // Wait for ws-1, ws-2, and welcome probes to finish (up to 15 s).
                    let deadline = Instant::now() + Duration::from_secs(15);
                    loop {
                        let done_count = {
                            let st = handle.state::<SpikeState>();
                            let evs = st.probe_events.lock().unwrap();
                            let ws_done = evs.iter().filter(|e| e.kind == "probe_complete").count();
                            let welcome_done =
                                evs.iter().filter(|e| e.kind == "welcome_ipc").count();
                            (ws_done, welcome_done)
                        };
                        if done_count.0 >= 2 && done_count.1 >= 1 {
                            break;
                        }
                        if Instant::now() >= deadline {
                            eprintln!("[probe] timed out waiting for probes: {done_count:?}");
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }

                    let prefs_before_close = read_prefs_json(cfg_for_check.as_deref());

                    // Test closing ws-2 via close() and ws-1 via destroy() to see beforeunload/pagehide
                    eprintln!("[probe] closing ws-2 via close()...");
                    if let Some(w2) = handle.get_webview_window("ws-2") {
                        let _ = w2.close();
                    }
                    tokio::time::sleep(Duration::from_millis(1200)).await;
                    let prefs_after_close = read_prefs_json(cfg_for_check.as_deref());

                    eprintln!("[probe] closing ws-1 via destroy()...");
                    if let Some(w1) = handle.get_webview_window("ws-1") {
                        let _ = w1.destroy();
                    }
                    tokio::time::sleep(Duration::from_millis(1200)).await;
                    let prefs_after_destroy = read_prefs_json(cfg_for_check.as_deref());

                    let st = handle.state::<SpikeState>();
                    let dl_files: Vec<String> = std::fs::read_dir(&st.download_dir)
                        .ok()
                        .into_iter()
                        .flatten()
                        .filter_map(|e| e.ok())
                        .map(|e| {
                            let size = e.metadata().map(|m| m.len()).unwrap_or(0);
                            format!("{} ({size} bytes)", e.file_name().to_string_lossy())
                        })
                        .collect();

                    let summary = serde_json::json!({
                        "probeEvents": *st.probe_events.lock().unwrap(),
                        "navEvents": *st.nav_events.lock().unwrap(),
                        "downloadEvents": *st.download_events.lock().unwrap(),
                        "downloadedFiles": dl_files,
                        "secFetchHeaders": *st.sec_fetch_headers.lock().unwrap(),
                        "prefsBeforeClose": prefs_before_close,
                        "prefsAfterClose": prefs_after_close,
                        "prefsAfterDestroy": prefs_after_destroy,
                        "runEvents": *st.run_events.lock().unwrap(),
                    });
                    println!("=== SPIKE_PROBE_SUMMARY_BEGIN ===");
                    println!("{}", serde_json::to_string_pretty(&summary).unwrap());
                    println!("=== SPIKE_PROBE_SUMMARY_END ===");

                    let _ = std::fs::remove_dir_all(&temp_base);
                    handle.exit(0);
                });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri spike");

    app.run(|app_handle, event| match event {
        RunEvent::Ready => {
            let st = app_handle.state::<SpikeState>();
            let ms = st.started_at.elapsed().as_millis();
            let line = format!("[spike +{ms}ms] RunEvent::Ready");
            eprintln!("{line}");
            append_event_log(&line);
            st.run_events
                .lock()
                .unwrap()
                .push((ms, "Ready".to_string()));
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        RunEvent::Opened { urls } => {
            let st = app_handle.state::<SpikeState>();
            let ms = st.started_at.elapsed().as_millis();
            let urls_str: Vec<String> = urls.iter().map(|u| u.to_string()).collect();
            let line = format!("[spike +{ms}ms] RunEvent::Opened urls={urls_str:?}");
            eprintln!("{line}");
            append_event_log(&line);
            st.run_events
                .lock()
                .unwrap()
                .push((ms, format!("Opened({urls_str:?})")));
        }
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } => {
            let st = app_handle.state::<SpikeState>();
            let server = st.servers.lock().unwrap().remove(&label);
            if let Some(mut srv) = server {
                let port = srv.port;
                eprintln!("[spike] window {label} destroyed; signalling shutdown for :{port}");
                if let Some(tx) = srv.shutdown_tx.take() {
                    let _ = tx.send(());
                }
                let wait_start = Instant::now();
                let timed_out = tauri::async_runtime::block_on(async move {
                    match tokio::time::timeout(Duration::from_secs(2), srv.join_handle).await {
                        Ok(res) => {
                            eprintln!(
                                "[spike] server :{port} stopped cleanly in {}ms: {res:?}",
                                wait_start.elapsed().as_millis()
                            );
                            false
                        }
                        Err(_) => {
                            eprintln!("[spike] WARNING: server :{port} DID NOT STOP within 2s");
                            true
                        }
                    }
                });
                st.run_events.lock().unwrap().push((
                    st.started_at.elapsed().as_millis(),
                    format!("ServerShutdown({label}, port={port}, timed_out={timed_out})"),
                ));
            }
        }
        _ => {}
    });
}

fn append_event_log(line: &str) {
    if let Ok(path) = std::env::var("SPIKE_EVENT_LOG") {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(f, "{line}");
        }
    }
}

fn read_prefs_json(config_dir: Option<&Path>) -> Option<String> {
    let dir = config_dir?;
    // `prefs.rs` writes under `<config_dir>/workspaces/<hash>.json` (or similar); scan recursively.
    fn find_json(p: &Path) -> Option<String> {
        for entry in std::fs::read_dir(p).ok()?.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if let Some(found) = find_json(&path) {
                    return Some(found);
                }
            } else if path.extension().and_then(|e| e.to_str()) == Some("json") {
                return std::fs::read_to_string(&path).ok();
            }
        }
        None
    }
    find_json(dir)
}

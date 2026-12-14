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

const UI_PROBE_INIT_SCRIPT: &str = r##"
(() => {
  if (window.__DS_UI_PROBED__) return;
  window.__DS_UI_PROBED__ = true;

  const cspViolations = [];
  window.addEventListener("securitypolicyviolation", (e) => {
    cspViolations.push({
      violatedDirective: e.violatedDirective,
      effectiveDirective: e.effectiveDirective,
      blockedURI: e.blockedURI,
      sourceFile: e.sourceFile,
    });
  });

  const waitFor = (fn, timeoutMs = 30000) => new Promise((resolve) => {
    const immediate = fn();
    if (immediate) { resolve(immediate); return; }
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      obs.disconnect();
      clearTimeout(timer);
      clearInterval(poll);
      resolve(val);
    };
    const check = () => {
      const val = fn();
      if (val) finish(val);
    };
    const obs = new MutationObserver(check);
    obs.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    const poll = setInterval(check, 50);
    const timer = setTimeout(() => finish(null), timeoutMs);
  });

  const inspectCanvas = (container) => {
    const canvas = container.querySelector("canvas");
    if (!canvas) {
      const svg = container.querySelector("svg");
      if (svg) {
        const r = svg.getBoundingClientRect();
        return { kind: "svg", width: Math.round(r.width), height: Math.round(r.height), nonEmpty: svg.childNodes.length > 0 };
      }
      return { kind: "none" };
    }
    const r = canvas.getBoundingClientRect();
    let nonTransparent = 0;
    try {
      const ctx = canvas.getContext("2d");
      if (ctx && canvas.width > 0 && canvas.height > 0) {
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        for (let i = 3; i < data.length; i += 64) {
          if (data[i] > 0) nonTransparent++;
        }
      }
    } catch (e) {
      nonTransparent = -1;
    }
    return {
      kind: "canvas",
      width: Math.round(r.width),
      height: Math.round(r.height),
      pixelWidth: canvas.width,
      pixelHeight: canvas.height,
      sampledNonTransparentPixels: nonTransparent,
    };
  };

  window.addEventListener("DOMContentLoaded", async () => {
    // Wait for SPA to mount and /api/info to be loaded.
    const treeRow = await waitFor(() => document.querySelector('[data-testid="tree-row-spike_bench.dsnb"]'), 15000, 50);
    if (!treeRow) {
      await window.__TAURI__.core.invoke("spike_report_probe", {
        kind: "ui_probe_error",
        payload: { error: "tree-row-spike_bench.dsnb not found" },
      });
      return;
    }

    // Ensure workspace rowLimit is 120,000 so the real UI streams 120,000 rows (reload once so WorkspaceInfo picks it up).
    if (location.hash !== "#ui-probe-ready") {
      await fetch("/api/prefs", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rowLimit: 120000 }),
      });
      location.hash = "#ui-probe-ready";
      location.reload();
      return;
    }

    treeRow.click();
    const cells = await waitFor(() => {
      const list = document.querySelectorAll('[data-testid="notebook-cell"]');
      return list.length >= 4 ? list : null;
    }, 15000, 50);

    if (!cells) {
      await window.__TAURI__.core.invoke("spike_report_probe", {
        kind: "ui_probe_error",
        payload: { error: "expected 4 notebook cells" },
      });
      return;
    }

    const cmEditors = document.querySelectorAll(".cm-editor").length;

    // --- 1. 120,000-row streaming grid + scroll benchmark ---
    const cell0 = cells[0];
    const runBtn0 = cell0.querySelector('[data-testid="cell-run-button"]');
    const t0 = performance.now();
    runBtn0.click();

    let firstRowsMs = null;
    const gridScroll = await waitFor(() => {
      const scroller = cell0.querySelector('[data-testid="results-grid-scroll"]');
      if (!scroller) return null;
      const rows = scroller.querySelectorAll('[role="row"]');
      if (rows.length > 1) {
        if (firstRowsMs === null) firstRowsMs = Math.round(performance.now() - t0);
        return scroller;
      }
      return null;
    }, 30000, 10);

    const statusDone0 = await waitFor(() => {
      const running = runBtn0.getAttribute("data-running") === "true";
      const status = cell0.querySelector('[data-testid="cell-status-line"]');
      if (!running && status && status.textContent && status.textContent.includes("120,000")) {
        return status.textContent.trim();
      }
      return null;
    }, 30000, 20);
    const fullResultMs = Math.round(performance.now() - t0);

    // Programmatic scroll across 60 animation frames from top -> bottom -> mid.
    let scrollStats = null;
    if (gridScroll) {
      const maxScroll = Math.max(0, gridScroll.scrollHeight - gridScroll.clientHeight);
      const frameDeltas = [];
      let maxDomRows = 0;
      let bottomReached = 0;
      let prev = performance.now();
      for (let step = 1; step <= 60; step++) {
        const frac = step <= 45 ? step / 45 : 1 - (step - 45) / 30;
        gridScroll.scrollTop = Math.round(maxScroll * frac);
        await new Promise((r) => requestAnimationFrame(r));
        const now = performance.now();
        frameDeltas.push(now - prev);
        prev = now;
        const domRows = gridScroll.querySelectorAll('[role="row"]').length;
        if (domRows > maxDomRows) maxDomRows = domRows;
        if (step === 45) bottomReached = gridScroll.scrollTop;
      }
      frameDeltas.sort((a, b) => a - b);
      const avg = frameDeltas.reduce((a, b) => a + b, 0) / frameDeltas.length;
      const p95 = frameDeltas[Math.min(frameDeltas.length - 1, Math.floor(frameDeltas.length * 0.95))];
      const max = frameDeltas[frameDeltas.length - 1];
      const over20ms = frameDeltas.filter((d) => d > 20).length;
      const over33ms = frameDeltas.filter((d) => d > 33).length;
      scrollStats = {
        scrollHeight: gridScroll.scrollHeight,
        clientHeight: gridScroll.clientHeight,
        maxScroll,
        bottomReached,
        maxDomRows,
        frames: frameDeltas.length,
        avgFrameMs: Math.round(avg * 10) / 10,
        p95FrameMs: Math.round(p95 * 10) / 10,
        maxFrameMs: Math.round(max * 10) / 10,
        framesOver20ms: over20ms,
        framesOver33ms: over33ms,
      };
    }

    // --- 2. Mid-stream Cancel on a heavy self-join + sort query ---
    const cell1 = cells[1];
    const runBtn1 = cell1.querySelector('[data-testid="cell-run-button"]');
    const tCancelStart = performance.now();
    runBtn1.click();
    const becameRunning = await waitFor(
      () => runBtn1.getAttribute("data-running") === "true",
      5000,
    );
    let cancelStats = { becameRunning: !!becameRunning };
    if (becameRunning) {
      // Wait 50 ms so the heavy 2.25M-row self-join sort is genuinely executing mid-stream.
      await new Promise((r) => setTimeout(r, 50));
      const stillRunningBeforeClick = runBtn1.getAttribute("data-running") === "true";
      const tClickCancel = performance.now();
      if (stillRunningBeforeClick) {
        runBtn1.click();
      }
      const cancelledMatch = await waitFor(() => {
        const banner = cell1.querySelector('[data-testid="cell-output-cancelled"]');
        if (banner) return { kind: "banner", text: banner.textContent.trim() };
        const status = cell1.querySelector('[data-testid="cell-status-line"]');
        if (status && /cancel/i.test(status.textContent || "")) {
          return { kind: "status", text: status.textContent.trim() };
        }
        return null;
      }, 10000);
      cancelStats = {
        becameRunning: true,
        stillRunningBeforeClick,
        cancelled: !!cancelledMatch,
        cancelledKind: cancelledMatch ? cancelledMatch.kind : null,
        cancelledText: cancelledMatch ? cancelledMatch.text : null,
        statusAfter: cell1.querySelector('[data-testid="cell-status-line"]')?.textContent?.trim() || null,
        cancelLatencyMs: Math.round(performance.now() - tClickCancel),
        totalMs: Math.round(performance.now() - tCancelStart),
      };
    }

    // --- 3. ECharts barchart ---
    const cell2 = cells[2];
    const runBtn2 = cell2.querySelector('[data-testid="cell-run-button"]');
    const tBar = performance.now();
    runBtn2.click();
    const barContainer = await waitFor(() => {
      const running = runBtn2.getAttribute("data-running") === "true";
      const c = cell2.querySelector('[data-testid="chart-canvas-container"]');
      if (!running && c && inspectCanvas(c).sampledNonTransparentPixels > 0) return c;
      return null;
    }, 15000);
    const barMs = Math.round(performance.now() - tBar);
    const barStatus = cell2.querySelector('[data-testid="cell-status-line"]')?.textContent?.trim() || null;
    const barKind = cell2.querySelector('[data-testid="chart-render-kind"]')?.textContent?.trim() || null;
    const barInfo = barContainer ? inspectCanvas(barContainer) : { kind: "missing" };

    // --- 4. ECharts timechart ---
    const cell3 = cells[3];
    const runBtn3 = cell3.querySelector('[data-testid="cell-run-button"]');
    const tTime = performance.now();
    runBtn3.click();
    const timeContainer = await waitFor(() => {
      const running = runBtn3.getAttribute("data-running") === "true";
      const c = cell3.querySelector('[data-testid="chart-canvas-container"]');
      if (!running && c && inspectCanvas(c).sampledNonTransparentPixels > 0) return c;
      return null;
    }, 15000);
    const timeMs = Math.round(performance.now() - tTime);
    const timeStatus = cell3.querySelector('[data-testid="cell-status-line"]')?.textContent?.trim() || null;
    const timeKind = cell3.querySelector('[data-testid="chart-render-kind"]')?.textContent?.trim() || null;
    const timeInfo = timeContainer ? inspectCanvas(timeContainer) : { kind: "missing" };

    // Capture CSP violations BEFORE our first Tauri IPC call!
    const cspBeforeIpc = cspViolations.slice();

    await window.__TAURI__.core.invoke("spike_report_probe", {
      kind: "ui_probe_complete",
      payload: {
        userAgent: navigator.userAgent,
        cmEditors,
        grid120k: {
          firstRowsMs,
          fullResultMs,
          statusLine: statusDone0,
          scroll: scrollStats,
        },
        cancelMidStream: cancelStats,
        barchart: { renderMs: barMs, statusLine: barStatus, kindLabel: barKind, canvas: barInfo },
        timechart: { renderMs: timeMs, statusLine: timeStatus, kindLabel: timeKind, canvas: timeInfo },
        cspViolationsBeforeIpc: cspBeforeIpc,
      },
    });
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
    let ui_probe_mode = args.iter().any(|a| a == "--ui-probe");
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
    } else if ui_probe_mode {
        let ws = temp_base.join("ui-workspace");
        let cfg = temp_base.join("ui-config");
        let _ = std::fs::create_dir_all(&ws);
        let _ = std::fs::create_dir_all(&cfg);
        write_ui_probe_fixture(&ws);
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
            } else if ui_probe_mode {
                Some(UI_PROBE_INIT_SCRIPT.to_string())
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

            if ui_probe_mode {
                if let Some(w) = app.get_webview_window("ws-1") {
                    let _ = w.set_focus();
                }
                let handle = app.handle().clone();
                let temp_cleanup = temp_base.clone();
                tauri::async_runtime::spawn(async move {
                    let deadline = Instant::now() + Duration::from_secs(60);
                    loop {
                        let done = {
                            let st = handle.state::<SpikeState>();
                            st.probe_events.lock().unwrap().iter().any(|e| {
                                e.kind == "ui_probe_complete" || e.kind == "ui_probe_error"
                            })
                        };
                        if done || Instant::now() >= deadline {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    let st = handle.state::<SpikeState>();
                    println!("=== SPIKE_UI_PROBE_SUMMARY_BEGIN ===");
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&*st.probe_events.lock().unwrap()).unwrap()
                    );
                    println!("=== SPIKE_UI_PROBE_SUMMARY_END ===");
                    let _ = std::fs::remove_dir_all(&temp_cleanup);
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

fn write_ui_probe_fixture(ws: &Path) {
    use std::io::Write;
    let file = std::fs::File::create(ws.join("big.csv")).expect("create big.csv");
    let mut w = std::io::BufWriter::new(file);
    writeln!(w, "id,region,amount,timestamp,note").expect("write header");
    let regions = ["EMEA", "APAC", "AMER", "LATAM"];
    for i in 1..=120_000usize {
        let region = regions[i % regions.len()];
        let amount = ((i * 37) % 1000) as f64 + 0.25;
        let month = (i % 6) + 1;
        let day = (i % 28) + 1;
        writeln!(
            w,
            "{i},{region},{amount:.2},2024-{month:02}-{day:02}T12:00:00Z,order-{i}"
        )
        .expect("write row");
    }
    w.flush().expect("flush big.csv");

    let notebook = [
        "```ds",
        "from 'big.csv'",
        "```",
        "",
        "```ds",
        "let s = from 'big.csv' | take 3000;",
        "from s | join kind = inner s on region | sort by amount desc, id desc",
        "```",
        "",
        "```ds",
        "from 'big.csv'",
        "| summarize revenue = sum(amount), orders = count() by region",
        "| sort by revenue desc, region asc",
        "| render barchart with (title = 'Revenue by region', xtitle = 'Region', ytitle = 'Revenue')",
        "```",
        "",
        "```ds",
        "from 'big.csv'",
        "| summarize revenue = sum(amount) by month = start_of_month(timestamp), region",
        "| sort by month asc, region asc",
        "| render timechart with (title = 'Monthly revenue by region', xtitle = 'Month', ytitle = 'Revenue')",
        "```",
        "",
    ]
    .join("\n");
    std::fs::write(ws.join("spike_bench.dsnb"), notebook).expect("write spike_bench.dsnb");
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

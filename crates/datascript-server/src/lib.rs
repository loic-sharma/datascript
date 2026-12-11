//! Local web UI server (`ds ui`) for DataScript (WEB_UI.md §6, M4-01).
//!
//! Binds strictly to `127.0.0.1` (defaulting to an OS-assigned random port), exchanges a
//! per-launch URL token for an `HttpOnly; SameSite=Strict` session cookie scoped by port
//! (`ds_session_<port>`), enforces `Origin` checks on mutating API routes, serves the embedded
//! SPA with a strict Content-Security-Policy, persists per-workspace preferences in the user's
//! OS config directory, and wires every check and schema lookup to a shared [`Session`] confined
//! to the workspace root sandbox (D-016).

#![cfg_attr(not(windows), forbid(unsafe_code))]

mod api;
mod assets;
mod auth;
mod export;
mod files;
mod ide;
mod output_cache;
mod path_guard;
mod prefs;
mod watcher;
mod ws;

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::handler::Handler;
use axum::middleware;
use axum::routing::{get, patch, post, put};
use datascript_engine::Session;
use tokio::net::TcpListener;
use tokio::sync::broadcast;

pub use api::{
    ApiError, CellCheckResult, CheckRequest, CheckResponse, MAX_DOCUMENT_JSON_BODY_BYTES,
    SchemaColumn, SchemaKind, SchemaResponse,
};
pub use assets::CONTENT_SECURITY_POLICY;
pub use export::{
    DEFAULT_EXPORT_TICKET_TTL, EXPORT_FORMATS, ExportDiagnosticsResponse, ExportFailedEvent,
    ExportRequest, ExportTicketResponse,
};
pub use files::{
    CreateDirRequest, CreateFileRequest, DeleteResult, FileDocument, FileEntry, FileListResponse,
    MAX_EDITABLE_FILE_BYTES, PartialDeleteError, RenameFileRequest, WriteFileRequest, WriteResult,
    compute_file_version,
};
pub use ide::{
    CompletionItem, CompletionItemKind, CompletionResponse, HoverResponse, IdeRequest,
    SignatureHelpResponse, SignatureInfo, SignatureParameter,
};
pub use output_cache::{
    CachedCellMeta, CachedEntryCandidate, CachedResultMeta, DEFAULT_MAX_CACHE_BYTES,
    DEFAULT_MAX_CACHE_ENTRIES, DEFAULT_MAX_LOOKUP_RESPONSE_BYTES, MAX_CACHE_ENTRY_BYTES,
    MAX_CACHE_REQUEST_BODY_BYTES, OUTPUT_CACHE_BATCH_MAGIC, OUTPUT_CACHE_ENTRY_MAGIC,
    OUTPUT_CACHE_SCHEMA_VERSION, OutputCacheClearResponse, OutputCacheConfig, OutputCacheError,
    OutputCacheLookupCell, OutputCacheLookupRequest, OutputCachePutResponse, OutputCacheStore,
    decode_cached_cell_frame, decode_lookup_batch_frame, encode_cached_cell_frame,
    encode_lookup_batch_frame, match_cells_to_cached_entries,
};
pub use path_guard::{FileEntryKind, ReadOnlyReason, WorkspaceFileKind};
pub use prefs::{DEFAULT_ROW_LIMIT, PrefsPatch, Theme, WorkspacePrefs};
pub use watcher::{CLIENT_ID_HEADER, FileChangeKind, WorkspaceChangedEvent, WorkspaceFileChange};
pub use ws::{
    MAX_CONCURRENT_RUNS, RunMode, WsBatchHeader, WsClientMessage, WsRunRequest, WsServerMessage,
    decode_batch_frame, encode_batch_frame,
};

/// Server capabilities reported by `GET /api/info` (WEB_UI.md §6).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerCapabilities {
    /// Whether workspace file CRUD endpoints (`/api/files`, `/api/file`) are available (M4-20).
    pub workspace_files: bool,
    /// Whether streaming full-result export (`/api/export`) is available (M4-14).
    pub streaming_export: bool,
    /// Formats this server can stream for export (populated in M4-14, e.g. `["csv", "ndjson"]`).
    pub export_formats: Vec<String>,
    /// Whether host tables (`--table`) are supported by this runtime.
    pub host_tables: bool,
    /// Whether the server-side local output cache (`/api/output-cache`) is available (M4-07).
    #[serde(default)]
    pub output_cache: bool,
}

/// Workspace metadata, capabilities, and persisted preferences returned by `GET /api/info`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    /// Display name of the workspace root folder.
    pub root_name: String,
    /// Runtime capabilities.
    pub capabilities: ServerCapabilities,
    /// Persisted preferences for this workspace root.
    pub prefs: WorkspacePrefs,
    /// Registered host table names (`--table`), sorted.
    pub host_tables: Vec<String>,
}

/// Configuration for starting a [`BoundServer`].
#[derive(Debug, Clone)]
pub struct ServerConfig {
    /// Workspace root directory. Every query source and workspace path is confined here (D-016).
    pub root: PathBuf,
    /// Optional override for the preferences config directory (defaults to
    /// `dirs::config_dir()/datascript`). Intended for isolated tests.
    pub config_dir: Option<PathBuf>,
    /// Optional override for the local output cache directory (defaults to
    /// `dirs::cache_dir()/datascript/ui`, M4-07). Intended for isolated tests.
    pub cache_dir: Option<PathBuf>,
    /// Size and entry-count limits for the local output cache (M4-07).
    pub output_cache: OutputCacheConfig,
    /// Registered host table names (`--table`), surfaced in `GET /api/info` and recognized by
    /// `GET /api/schema`.
    pub host_tables: Vec<String>,
    /// Port to bind on `127.0.0.1` (`0` picks a random free port).
    pub port: u16,
    /// Optional lifetime override for unconsumed export download tickets (defaults to
    /// [`DEFAULT_EXPORT_TICKET_TTL`], 60 s). Intended for isolated tests.
    pub export_ticket_ttl: Option<Duration>,
}

impl ServerConfig {
    /// Creates a default config rooted at `root`, binding a random port on `127.0.0.1`.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        ServerConfig {
            root: root.into(),
            config_dir: None,
            cache_dir: None,
            output_cache: OutputCacheConfig::default(),
            host_tables: Vec::new(),
            port: 0,
            export_ticket_ttl: None,
        }
    }
}

/// Shared state held by axum handlers and middleware.
#[derive(Debug)]
pub(crate) struct AppState {
    pub(crate) session: Arc<Session>,
    pub(crate) root: PathBuf,
    pub(crate) root_name: String,
    pub(crate) host_tables: Vec<String>,
    pub(crate) auth: auth::AuthState,
    pub(crate) prefs: prefs::PrefsStore,
    pub(crate) output_cache: Arc<output_cache::OutputCacheStore>,
    pub(crate) files: files::WorkspaceFiles,
    pub(crate) exports: export::ExportStore,
    pub(crate) workspace_events: broadcast::Sender<watcher::BroadcastWorkspaceEvent>,
    pub(crate) export_events: broadcast::Sender<export::RoutedExportFailed>,
}

/// A server bound to a `127.0.0.1` TCP socket, ready to serve requests.
#[derive(Debug)]
pub struct BoundServer {
    listener: TcpListener,
    addr: SocketAddr,
    state: Arc<AppState>,
    _watcher: watcher::WorkspaceWatcher,
}

impl BoundServer {
    /// Validates `config.root`, binds `127.0.0.1:<port>`, and prepares the launch token, session
    /// cookie state, and preference store.
    pub async fn bind(session: Arc<Session>, config: ServerConfig) -> io::Result<Self> {
        let meta = std::fs::metadata(&config.root)?;
        if !meta.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("`{}` is not a directory", config.root.display()),
            ));
        }
        let root = strip_verbatim(&std::fs::canonicalize(&config.root)?);
        let root_name = root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| root.display().to_string());

        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], config.port))).await?;
        let addr = listener.local_addr()?;
        let auth = auth::AuthState::new(addr.port())?;

        let mut host_tables = config.host_tables;
        host_tables.sort();
        host_tables.dedup();

        let prefs = prefs::PrefsStore::new(root.clone(), config.config_dir);
        let output_cache = Arc::new(output_cache::OutputCacheStore::new(
            root.clone(),
            config.cache_dir,
            config.output_cache,
        ));
        let export_ttl = config
            .export_ticket_ttl
            .unwrap_or(DEFAULT_EXPORT_TICKET_TTL);
        let state = Arc::new(AppState {
            session,
            root,
            root_name,
            host_tables,
            auth,
            prefs,
            output_cache,
            files: files::WorkspaceFiles::new(),
            exports: export::ExportStore::new(export_ttl),
            workspace_events: watcher::channel(),
            export_events: export::event_channel(),
        });
        let watcher_handle = watcher::start(Arc::clone(&state));

        Ok(BoundServer {
            listener,
            addr,
            state,
            _watcher: watcher_handle,
        })
    }

    /// The bound local socket address (`127.0.0.1:<port>`).
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// The bound TCP port on `127.0.0.1`.
    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// The canonical workspace root directory.
    pub fn root(&self) -> &std::path::Path {
        &self.state.root
    }

    /// The per-launch secret token expected in `GET /?token=<token>`.
    pub fn launch_token(&self) -> &str {
        self.state.auth.launch_token()
    }

    /// The full launch URL to print and open in the browser (`http://127.0.0.1:<port>/?token=...`).
    pub fn launch_url(&self) -> String {
        format!(
            "http://127.0.0.1:{}/?token={}",
            self.port(),
            self.launch_token()
        )
    }

    /// The port-scoped session cookie name (`ds_session_<port>`).
    pub fn cookie_name(&self) -> &str {
        self.state.auth.cookie_name()
    }

    /// Builds the axum [`Router`] for this server.
    fn router(state: Arc<AppState>) -> Router {
        let api_routes = Router::new()
            .route("/info", get(api::get_info))
            .route(
                "/prefs",
                patch(api::patch_prefs.layer(DefaultBodyLimit::max(api::DEFAULT_JSON_BODY_BYTES))),
            )
            .route(
                "/check",
                post(api::post_check).layer(DefaultBodyLimit::max(MAX_DOCUMENT_JSON_BODY_BYTES)),
            )
            .route(
                "/complete",
                post(ide::post_complete).layer(DefaultBodyLimit::max(MAX_DOCUMENT_JSON_BODY_BYTES)),
            )
            .route(
                "/hover",
                post(ide::post_hover).layer(DefaultBodyLimit::max(MAX_DOCUMENT_JSON_BODY_BYTES)),
            )
            .route(
                "/signature-help",
                post(ide::post_signature_help)
                    .layer(DefaultBodyLimit::max(MAX_DOCUMENT_JSON_BODY_BYTES)),
            )
            .route("/schema", get(api::get_schema))
            .route("/files", get(files::get_files))
            .route(
                "/dir",
                post(files::post_dir.layer(DefaultBodyLimit::max(api::DEFAULT_JSON_BODY_BYTES))),
            )
            .route(
                "/file",
                get(files::get_file)
                    .post(
                        files::post_file.layer(DefaultBodyLimit::max(MAX_DOCUMENT_JSON_BODY_BYTES)),
                    )
                    .put(files::put_file.layer(DefaultBodyLimit::max(MAX_DOCUMENT_JSON_BODY_BYTES)))
                    .patch(
                        files::patch_file
                            .layer(DefaultBodyLimit::max(api::DEFAULT_JSON_BODY_BYTES)),
                    )
                    .delete(files::delete_file),
            )
            .route(
                "/export",
                post(export::post_export)
                    .layer(DefaultBodyLimit::max(MAX_DOCUMENT_JSON_BODY_BYTES)),
            )
            .route("/export/{ticket}", get(export::get_export))
            .route(
                "/output-cache",
                put(output_cache::put_output_cache
                    .layer(DefaultBodyLimit::max(MAX_CACHE_REQUEST_BODY_BYTES)))
                .delete(output_cache::delete_output_cache),
            )
            .route(
                "/output-cache/lookup",
                post(output_cache::post_output_cache_lookup)
                    .layer(DefaultBodyLimit::max(api::DEFAULT_JSON_BODY_BYTES)),
            )
            .route("/ws", get(ws::ws_handler))
            .fallback(api::api_not_found)
            .layer(middleware::from_fn_with_state(
                state.clone(),
                auth::require_api_auth,
            ));

        Router::new()
            .route("/", get(auth::index_handler))
            .nest("/api", api_routes)
            .fallback(get(assets::asset_handler))
            .with_state(state)
    }

    /// Serves requests until the listener fails.
    pub async fn serve(self) -> io::Result<()> {
        let _watcher = self._watcher;
        let router = Self::router(self.state);
        axum::serve(self.listener, router).await
    }

    /// Serves requests until `shutdown` resolves, then shuts down gracefully.
    pub async fn serve_with_shutdown<F>(self, shutdown: F) -> io::Result<()>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let _watcher = self._watcher;
        let router = Self::router(self.state);
        axum::serve(self.listener, router)
            .with_graceful_shutdown(shutdown)
            .await
    }
}

/// Drops the Windows verbatim `\\?\` prefix that `std::fs::canonicalize` adds so POSIX-style
/// relative paths (`../data/orders.csv`) and display strings work consistently on Windows.
pub(crate) fn strip_verbatim(path: &Path) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path.to_path_buf();
    };
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\")
        && rest.as_bytes().get(1) == Some(&b':')
    {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

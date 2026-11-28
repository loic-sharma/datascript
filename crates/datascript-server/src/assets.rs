//! Embedded SPA asset serving and Content-Security-Policy (WEB_UI.md §6, M4-01).

use std::path::{Component, Path};
use std::sync::Arc;

use axum::extract::State;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use rust_embed::RustEmbed;

use crate::AppState;
use crate::auth;

/// Strict Content-Security-Policy sent on SPA HTML responses (WEB_UI.md §6).
pub const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'";

#[derive(RustEmbed)]
#[folder = "../../web/dist/"]
struct Assets;

/// Serves the embedded SPA `index.html` with strict CSP and security headers.
pub(crate) fn serve_index() -> Response {
    match Assets::get("index.html") {
        Some(file) => {
            let mut resp = (StatusCode::OK, file.data.into_owned()).into_response();
            let headers = resp.headers_mut();
            headers.insert(
                CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            );
            headers.insert(
                "content-security-policy",
                HeaderValue::from_static(CONTENT_SECURITY_POLICY),
            );
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
            headers.insert(
                "x-content-type-options",
                HeaderValue::from_static("nosniff"),
            );
            resp
        }
        None => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "embedded web/dist/index.html is missing",
        )
            .into_response(),
    }
}

/// Serves embedded static assets (JS, CSS, SVG, fonts, WASM) for authenticated sessions.
pub(crate) async fn asset_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !state.auth.has_valid_cookie(&headers) {
        return auth::unauthenticated_page();
    }
    let path = uri.path().trim_start_matches('/');
    if !is_safe_asset_path(path) {
        return StatusCode::NOT_FOUND.into_response();
    }
    if path.eq_ignore_ascii_case("index.html") {
        return serve_index();
    }
    match Assets::get(path) {
        Some(file) => {
            let ct = content_type(path);
            let mut resp = (StatusCode::OK, file.data.into_owned()).into_response();
            let resp_headers = resp.headers_mut();
            resp_headers.insert(CONTENT_TYPE, HeaderValue::from_static(ct));
            resp_headers.insert(
                "x-content-type-options",
                HeaderValue::from_static("nosniff"),
            );
            resp_headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
            if ct.starts_with("text/html") {
                resp_headers.insert(
                    "content-security-policy",
                    HeaderValue::from_static(CONTENT_SECURITY_POLICY),
                );
                resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            }
            resp
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Ensures an embedded asset path contains only relative normal POSIX segments (never `..`, `\`,
/// `:`, drive prefixes, or leading roots that could escape `web/dist/` in debug mode on Windows).
fn is_safe_asset_path(path: &str) -> bool {
    if path.is_empty() || path.contains(['\\', ':', '\0']) {
        return false;
    }
    let mut has_component = false;
    for component in Path::new(path).components() {
        match component {
            Component::Normal(_) => has_component = true,
            _ => return false,
        }
    }
    has_component
}

fn content_type(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
    match ext.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

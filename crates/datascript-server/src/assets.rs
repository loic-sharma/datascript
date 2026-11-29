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

/// Fallback HTML served when `web/dist/index.html` has not been built yet (for example on a fresh
/// clone built with `cargo build` before running `npm run build` in `web/`).
const FALLBACK_INDEX_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DataScript UI</title>
</head>
<body>
  <main>
    <h1>DataScript UI</h1>
    <p>The web UI bundle has not been built yet. Run <code>npm run build</code> inside <code>web/</code> (see <code>web/README.md</code>).</p>
  </main>
</body>
</html>
"#;

#[derive(RustEmbed)]
#[folder = "../../web/dist/"]
#[allow_missing = true]
struct Assets;

/// Serves the embedded SPA `index.html` with strict CSP and security headers, falling back to a
/// built-in placeholder when `web/dist/` has not been built yet.
pub(crate) fn serve_index() -> Response {
    let body = match Assets::get("index.html") {
        Some(file) => file.data.into_owned(),
        None => FALLBACK_INDEX_HTML.as_bytes().to_vec(),
    };
    let mut resp = (StatusCode::OK, body).into_response();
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

/// Serves embedded static assets (JS, CSS, SVG, fonts, WASM) for authenticated sessions.
pub(crate) async fn asset_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !state.auth.has_valid_cookie(&headers) {
        return auth::unauthenticated_page();
    }
    let raw_path = uri.path().trim_start_matches('/');
    let Some(path) = percent_decode_utf8(raw_path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !is_safe_asset_path(&path) {
        return StatusCode::NOT_FOUND.into_response();
    }
    if path.eq_ignore_ascii_case("index.html") {
        return serve_index();
    }
    match Assets::get(&path) {
        Some(file) => {
            let ct = content_type(&path);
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

/// Percent-decodes a URI path segment string into UTF-8. Rejects malformed `%` escapes and
/// invalid UTF-8 sequences so safety checks always inspect the decoded path.
fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = hex_nibble(*bytes.get(i + 1)?)?;
            let lo = hex_nibble(*bytes.get(i + 2)?)?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_decode_and_safety_checks_work_together() {
        let decoded = percent_decode_utf8("fonts/Inter%20Var.woff2").unwrap();
        assert_eq!(decoded, "fonts/Inter Var.woff2");
        assert!(is_safe_asset_path(&decoded));

        // Encoded traversal, backslashes, drive letters, and NUL bytes must fail safety checks.
        for bad in [
            "%2e%2e/secret.txt",
            "assets/%5cwindows",
            "C%3a/Windows/win.ini",
            "index.html%00.js",
        ] {
            let decoded = percent_decode_utf8(bad).unwrap();
            assert!(
                !is_safe_asset_path(&decoded),
                "should reject {bad} -> {decoded}"
            );
        }

        // Malformed percent-encoding or invalid UTF-8 is rejected outright.
        assert!(percent_decode_utf8("bad%2").is_none());
        assert!(percent_decode_utf8("bad%ZZ").is_none());
        assert!(percent_decode_utf8("bad%FF").is_none());
    }

    #[test]
    fn serve_index_always_returns_html_with_strict_csp() {
        let resp = serve_index();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get(CONTENT_TYPE).unwrap(),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            resp.headers().get("content-security-policy").unwrap(),
            CONTENT_SECURITY_POLICY
        );
        assert_eq!(resp.headers().get(CACHE_CONTROL).unwrap(), "no-store");
        assert_eq!(
            resp.headers().get("referrer-policy").unwrap(),
            "no-referrer"
        );
        assert_eq!(
            resp.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
    }
}

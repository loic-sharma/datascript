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
use crate::prefs::Theme;

/// Strict Content-Security-Policy sent on SPA HTML responses (WEB_UI.md §6).
pub const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'";

/// Fallback HTML served when `web/dist/index.html` has not been built yet (for example on a fresh
/// clone built with `cargo build` before running `npm run build` in `web/`).
const FALLBACK_INDEX_HTML: &str = r#"<!DOCTYPE html>
<html lang="en" data-theme="dark">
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

/// Serves the embedded SPA `index.html` with strict CSP, security headers, and the workspace's
/// saved theme preference stamped onto `<html>` so first paint never flashes the wrong theme.
/// Falls back to a built-in placeholder when `web/dist/` has not been built yet.
pub(crate) fn serve_index(theme: Theme) -> Response {
    let raw = match Assets::get("index.html") {
        Some(file) => String::from_utf8_lossy(&file.data).into_owned(),
        None => FALLBACK_INDEX_HTML.to_string(),
    };
    let body = inject_theme_attrs(&raw, theme).into_bytes();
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

/// Stamps `data-theme` and `data-theme-pref` onto the `<html>` start tag of `index.html`.
///
/// For `Theme::System`, `data-theme` defaults to `"dark"` and `data-theme-pref="system"` lets
/// `/theme-init.js` resolve `prefers-color-scheme` synchronously before first paint.
fn inject_theme_attrs(html: &str, theme: Theme) -> String {
    let (resolved, pref) = match theme {
        Theme::Dark => ("dark", "dark"),
        Theme::Light => ("light", "light"),
        Theme::System => ("dark", "system"),
    };
    let Some(open_start) = html.find("<html") else {
        return html.to_string();
    };
    let rest = &html[open_start..];
    let Some(close_rel) = rest.find('>') else {
        return html.to_string();
    };
    let tag_inner = &rest[5..close_rel];
    // Strip any existing `data-theme` / `data-theme-pref` attributes while preserving others
    // (such as `lang="en"`), regardless of attribute order.
    let preserved: Vec<&str> = tag_inner
        .split_whitespace()
        .filter(|attr| !attr.starts_with("data-theme=") && !attr.starts_with("data-theme-pref="))
        .collect();
    let mut new_tag = String::from("<html");
    for attr in preserved {
        new_tag.push(' ');
        new_tag.push_str(attr);
    }
    new_tag.push_str(&format!(
        r#" data-theme="{resolved}" data-theme-pref="{pref}">"#
    ));
    let mut out = String::with_capacity(html.len() + 32);
    out.push_str(&html[..open_start]);
    out.push_str(&new_tag);
    out.push_str(&rest[close_rel + 1..]);
    out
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
        return serve_index(state.prefs.load().theme);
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

    #[tokio::test]
    async fn serve_index_returns_html_with_strict_csp_and_injected_theme() {
        for (theme, expected_attr) in [
            (Theme::Dark, r#"data-theme="dark" data-theme-pref="dark""#),
            (
                Theme::Light,
                r#"data-theme="light" data-theme-pref="light""#,
            ),
            (
                Theme::System,
                r#"data-theme="dark" data-theme-pref="system""#,
            ),
        ] {
            let resp = serve_index(theme);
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
            let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                .await
                .unwrap();
            let html = String::from_utf8(body.to_vec()).unwrap();
            assert!(
                html.contains(expected_attr),
                "expected `{expected_attr}` in served index HTML: {html}"
            );
        }
    }

    #[test]
    fn inject_theme_attrs_handles_arbitrary_attribute_order() {
        let html = "<!DOCTYPE html>\n<html data-theme=\"dark\" lang=\"en\" dir=\"ltr\">\n</html>";
        assert!(
            inject_theme_attrs(html, Theme::Light).contains(
                r#"<html lang="en" dir="ltr" data-theme="light" data-theme-pref="light">"#
            )
        );
        let bare = "<html><body></body></html>";
        assert_eq!(
            inject_theme_attrs(bare, Theme::System),
            r#"<html data-theme="dark" data-theme-pref="system"><body></body></html>"#
        );
    }
}

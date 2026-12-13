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

/// Loads the workspace's theme preference on a blocking worker thread and serves `index.html`.
pub(crate) async fn serve_index_for_state(state: &Arc<AppState>) -> Response {
    let state = Arc::clone(state);
    let theme = tokio::task::spawn_blocking(move || state.prefs.load().theme)
        .await
        .unwrap_or_default();
    serve_index(theme)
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
    let Some(open_start) = find_html_open_tag(html) else {
        return html.to_string();
    };
    let after_name = open_start + 5; // past `<html`
    let Some(close_offset) = find_tag_end(&html[after_name..]) else {
        return html.to_string();
    };
    let tag_inner = &html[after_name..after_name + close_offset];
    let preserved = extract_preserved_attrs(tag_inner);

    let mut out = String::with_capacity(html.len() + 48);
    out.push_str(&html[..open_start]);
    out.push_str("<html");
    for attr in preserved {
        out.push(' ');
        out.push_str(attr);
    }
    out.push_str(&format!(
        r#" data-theme="{resolved}" data-theme-pref="{pref}">"#
    ));
    out.push_str(&html[after_name + close_offset + 1..]);
    out
}

/// Finds the byte offset of an `<html` start tag (case-insensitive) followed by a tag boundary.
fn find_html_open_tag(html: &str) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut i = 0;
    while i + 5 <= bytes.len() {
        if bytes[i] == b'<'
            && bytes[i + 1..i + 5].eq_ignore_ascii_case(b"html")
            && (i + 5 == bytes.len()
                || matches!(bytes[i + 5], b'>' | b'/' | b' ' | b'\t' | b'\n' | b'\r'))
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Finds the byte offset of the closing `>` of a start tag, ignoring `>` inside quoted values.
fn find_tag_end(rest: &str) -> Option<usize> {
    let mut quote: Option<u8> = None;
    for (idx, b) in rest.bytes().enumerate() {
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => match b {
                b'"' | b'\'' => quote = Some(b),
                b'>' => return Some(idx),
                _ => {}
            },
        }
    }
    None
}

/// Parses HTML attributes from inside `<html ...>`, returning exact source slices for every
/// attribute except `data-theme` and `data-theme-pref` (with or without values).
fn extract_preserved_attrs(tag_inner: &str) -> Vec<&str> {
    let bytes = tag_inner.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut kept = Vec::new();

    while i < len {
        while i < len && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let attr_start = i;
        while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'=' && bytes[i] != b'/' {
            i += 1;
        }
        let name = &tag_inner[attr_start..i];
        let mut attr_end = i;

        // Check for optional `= value` (with optional whitespace around `=`).
        let mut j = i;
        while j < len && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j < len && bytes[j] == b'=' {
            j += 1;
            while j < len && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < len && (bytes[j] == b'"' || bytes[j] == b'\'') {
                let q = bytes[j];
                j += 1;
                while j < len && bytes[j] != q {
                    j += 1;
                }
                if j < len {
                    j += 1; // closing quote
                }
            } else {
                while j < len && !bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
            }
            attr_end = j;
            i = j;
        }

        if !name.is_empty()
            && !name.eq_ignore_ascii_case("data-theme")
            && !name.eq_ignore_ascii_case("data-theme-pref")
        {
            kept.push(&tag_inner[attr_start..attr_end]);
        }
    }

    kept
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
        return serve_index_for_state(&state).await;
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
    fn inject_theme_attrs_handles_quoted_values_and_valueless_attributes() {
        // Quoted `>` inside an attribute must not truncate the tag.
        let quoted_gt = r#"<!DOCTYPE html><html lang="en" title="x>y"><body></body></html>"#;
        assert_eq!(
            inject_theme_attrs(quoted_gt, Theme::Light),
            r#"<!DOCTYPE html><html lang="en" title="x>y" data-theme="light" data-theme-pref="light"><body></body></html>"#
        );

        // Repeated spaces inside a quoted attribute value must be preserved verbatim.
        let quoted_spaces = r#"<html lang="en" data-note="a   b"></html>"#;
        assert_eq!(
            inject_theme_attrs(quoted_spaces, Theme::Dark),
            r#"<html lang="en" data-note="a   b" data-theme="dark" data-theme-pref="dark"></html>"#
        );

        // Valueless and whitespace-spaced `data-theme` / `data-theme-pref` attributes are stripped.
        let valueless = r#"<html data-theme lang="en" DATA-THEME-PREF = 'dark' dir="ltr"></html>"#;
        assert_eq!(
            inject_theme_attrs(valueless, Theme::Light),
            r#"<html lang="en" dir="ltr" data-theme="light" data-theme-pref="light"></html>"#
        );

        let bare = "<html><body></body></html>";
        assert_eq!(
            inject_theme_attrs(bare, Theme::System),
            r#"<html data-theme="dark" data-theme-pref="system"><body></body></html>"#
        );
    }

    #[test]
    fn content_type_maps_known_extensions_case_insensitively_with_octet_stream_fallback() {
        for (path, expected) in [
            ("index.html", "text/html; charset=utf-8"),
            ("PAGE.HTM", "text/html; charset=utf-8"),
            ("assets/app.js", "text/javascript; charset=utf-8"),
            ("assets/worker.MJS", "text/javascript; charset=utf-8"),
            ("assets/main.css", "text/css; charset=utf-8"),
            ("manifest.json", "application/json; charset=utf-8"),
            ("assets/app.js.map", "application/json; charset=utf-8"),
            ("logo.svg", "image/svg+xml"),
            ("icon.PNG", "image/png"),
            ("favicon.ico", "image/x-icon"),
            ("engine.wasm", "application/wasm"),
            ("fonts/inter.woff", "font/woff"),
            ("fonts/inter.woff2", "font/woff2"),
            ("fonts/inter.ttf", "font/ttf"),
            ("robots.txt", "text/plain; charset=utf-8"),
            ("README", "application/octet-stream"),
            ("archive.bin", "application/octet-stream"),
        ] {
            assert_eq!(content_type(path), expected, "{path}");
        }
    }
}

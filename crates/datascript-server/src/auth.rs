//! Cookie-based session authentication and `Origin` enforcement (WEB_UI.md §6, M4-01).
//!
//! Opening `GET /?token=<launch_token>` validates the per-launch token, mints a separate random
//! session id, sets `ds_session_<port>=<session_id>; HttpOnly; SameSite=Strict; Path=/`, and
//! responds `302 Found` to `/`. The port is part of the cookie name because RFC 6265 shares
//! cookies across ports on `127.0.0.1`.

use std::collections::VecDeque;
use std::io;
use std::sync::{Arc, Mutex};

use axum::Json;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, Request, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_TYPE, COOKIE, LOCATION, ORIGIN, SET_COOKIE, UPGRADE,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use crate::AppState;
use crate::api::ApiError;
use crate::assets::{self, CONTENT_SECURITY_POLICY};

/// Maximum concurrent session IDs retained in memory for one server launch.
const MAX_SESSIONS: usize = 64;

/// 32 random bytes → 64 lowercase hex characters (256 bits of entropy).
const SECRET_BYTES: usize = 32;

/// Static HTML returned on `GET /` without a valid session cookie or `?token=`.
const UNAUTHENTICATED_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DataScript UI — Sign in required</title>
  <style>
    :root {
      color-scheme: dark light;
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #141414;
      color: #e5e5e5;
    }
    main {
      max-width: 34rem;
      padding: 2rem;
      border: 1px solid #2e2e2e;
      border-radius: 6px;
      background: #1b1b1b;
    }
    h1 {
      margin: 0 0 0.75rem;
      font-size: 1.125rem;
      font-weight: 600;
    }
    p {
      margin: 0;
      line-height: 1.5;
      color: #b0b0b0;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #e5e5e5;
    }
  </style>
</head>
<body>
  <main>
    <h1>Sign in required</h1>
    <p>Open the launch URL printed by <code>ds ui</code> in your terminal to sign in to this session.</p>
  </main>
</body>
</html>
"#;

/// Per-server authentication state: launch token, port-scoped cookie name, allowed origin, and
/// active session IDs.
#[derive(Debug)]
pub(crate) struct AuthState {
    launch_token: String,
    cookie_name: String,
    allowed_origin: String,
    sessions: Mutex<VecDeque<String>>,
}

impl AuthState {
    /// Creates fresh authentication state bound to `port` on `127.0.0.1`.
    pub(crate) fn new(port: u16) -> io::Result<Self> {
        let launch_token = generate_secret()?;
        Ok(AuthState {
            launch_token,
            cookie_name: format!("ds_session_{port}"),
            allowed_origin: format!("http://127.0.0.1:{port}"),
            sessions: Mutex::new(VecDeque::new()),
        })
    }

    pub(crate) fn launch_token(&self) -> &str {
        &self.launch_token
    }

    pub(crate) fn cookie_name(&self) -> &str {
        &self.cookie_name
    }

    /// Returns whether `candidate` matches the launch token in constant time.
    pub(crate) fn verify_launch_token(&self, candidate: &str) -> bool {
        constant_time_eq(candidate.as_bytes(), self.launch_token.as_bytes())
    }

    /// Mints a new random session id distinct from the launch token and records it.
    pub(crate) fn mint_session(&self) -> io::Result<String> {
        let mut session_id = generate_secret()?;
        while constant_time_eq(session_id.as_bytes(), self.launch_token.as_bytes()) {
            session_id = generate_secret()?;
        }
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_SESSIONS {
            guard.pop_front();
        }
        guard.push_back(session_id.clone());
        Ok(session_id)
    }

    /// Returns whether `headers` carries a `Cookie` header containing an active `ds_session_<port>`,
    /// promoting the matched session to most-recently-used so active tabs are not evicted.
    pub(crate) fn has_valid_cookie(&self, headers: &HeaderMap) -> bool {
        self.active_cookie_session(headers).is_some()
    }

    /// Returns the matched active session id from `headers` (promoting it to most-recently-used),
    /// or `None` if no valid `ds_session_<port>` cookie is present.
    pub(crate) fn active_cookie_session(&self, headers: &HeaderMap) -> Option<String> {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_empty() {
            return None;
        }
        let mut matched_idx = None;
        for header_value in headers.get_all(COOKIE) {
            let Ok(raw) = header_value.to_str() else {
                continue;
            };
            for pair in raw.split(';') {
                let Some((name, value)) = pair.split_once('=') else {
                    continue;
                };
                if name.trim() != self.cookie_name {
                    continue;
                }
                let candidate = value.trim();
                for (idx, active) in guard.iter().enumerate() {
                    if constant_time_eq(candidate.as_bytes(), active.as_bytes()) {
                        matched_idx = Some(idx);
                    }
                }
            }
        }
        let idx = matched_idx?;
        let sid = guard.remove(idx)?;
        guard.push_back(sid.clone());
        Some(sid)
    }

    /// Verifies that the request carries exactly one `Origin` header matching this server's local
    /// origin (`http://127.0.0.1:<port>`). Reused by mutating API routes and WebSocket upgrades.
    pub(crate) fn verify_origin(&self, headers: &HeaderMap) -> bool {
        let mut iter = headers.get_all(ORIGIN).iter();
        let Some(first) = iter.next() else {
            return false;
        };
        if iter.next().is_some() {
            return false;
        }
        first
            .to_str()
            .is_ok_and(|origin| origin == self.allowed_origin)
    }

    fn set_cookie_header(&self, session_id: &str) -> HeaderValue {
        let value = format!(
            "{}={session_id}; HttpOnly; SameSite=Strict; Path=/",
            self.cookie_name
        );
        HeaderValue::from_str(&value).expect("hex session id is valid header value")
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct IndexQuery {
    token: Option<String>,
}

/// `GET /` and `GET /?token=<token>`:
/// - valid `?token=` → mints a session id, sets `ds_session_<port>`, `302` to `/`;
/// - valid cookie (and no `?token=`) → serves embedded SPA `index.html` with strict CSP;
/// - neither (or invalid `?token=`) → serves a static `401` page telling the user to open the
///   URL printed by `ds ui`.
pub(crate) async fn index_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Result<Query<IndexQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return unauthenticated_page();
    };
    if let Some(token) = query.token {
        if state.auth.verify_launch_token(&token) {
            // Reuse an already-valid session cookie so revisiting the launch URL never churns
            // active sessions; otherwise mint a fresh session id distinct from the launch token.
            let session_id = match state.auth.active_cookie_session(&headers) {
                Some(existing) => existing,
                None => match state.auth.mint_session() {
                    Ok(id) => id,
                    Err(_) => {
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(ApiError::new("failed to generate a session id")),
                        )
                            .into_response();
                    }
                },
            };
            let mut resp = StatusCode::FOUND.into_response();
            let resp_headers = resp.headers_mut();
            resp_headers.insert(LOCATION, HeaderValue::from_static("/"));
            resp_headers.insert(SET_COOKIE, state.auth.set_cookie_header(&session_id));
            resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp_headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
            resp_headers.insert(
                "x-content-type-options",
                HeaderValue::from_static("nosniff"),
            );
            return resp;
        }
        return unauthenticated_page();
    }

    if state.auth.has_valid_cookie(&headers) {
        return assets::serve_index_for_state(&state).await;
    }

    unauthenticated_page()
}

/// Static page served when `GET /` has neither a valid cookie nor a valid `?token=`.
pub(crate) fn unauthenticated_page() -> Response {
    let mut resp = (StatusCode::UNAUTHORIZED, UNAUTHENTICATED_HTML).into_response();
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

/// Axum middleware applied to all `/api/*` routes (reused by M4-20, M4-10, M4-14, M4-04, M4-16):
/// - requires a valid `ds_session_<port>` cookie on every request;
/// - requires a matching `Origin` header on mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`),
///   WebSocket upgrades (`Upgrade` header), and `/api/ws`.
pub(crate) async fn require_api_auth(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    if !state.auth.has_valid_cookie(request.headers()) {
        return (
            StatusCode::UNAUTHORIZED,
            [(CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(ApiError::new(
                "authentication required; open the launch URL printed by `ds ui`",
            )),
        )
            .into_response();
    }

    let needs_origin = is_mutating_method(request.method())
        || request.headers().contains_key(UPGRADE)
        || request.uri().path() == "/ws";
    if needs_origin && !state.auth.verify_origin(request.headers()) {
        return (
            StatusCode::FORBIDDEN,
            [(CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(ApiError::new("invalid or missing Origin header")),
        )
            .into_response();
    }

    let mut resp = next.run(request).await;
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    resp
}

fn is_mutating_method(method: &Method) -> bool {
    !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}

pub(crate) fn generate_secret() -> io::Result<String> {
    let mut bytes = [0u8; SECRET_BYTES];
    getrandom::fill(&mut bytes).map_err(|e| io::Error::other(format!("OS RNG failed: {e}")))?;
    Ok(hex::encode(bytes))
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cookie_headers(name: &str, value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            COOKIE,
            HeaderValue::from_str(&format!("{name}={value}")).unwrap(),
        );
        headers
    }

    #[test]
    fn active_session_is_promoted_on_use_and_not_evicted_on_lru_overflow() {
        let auth = AuthState::new(12345).unwrap();
        let first = auth.mint_session().unwrap();
        let second = auth.mint_session().unwrap();
        // Fill up to capacity while periodically touching `first`.
        for _ in 0..MAX_SESSIONS {
            assert_eq!(
                auth.active_cookie_session(&cookie_headers(auth.cookie_name(), &first)),
                Some(first.clone())
            );
            let _ = auth.mint_session().unwrap();
        }
        // `first` stayed active and survived eviction; idle `second` was evicted.
        assert!(auth.has_valid_cookie(&cookie_headers(auth.cookie_name(), &first)));
        assert!(!auth.has_valid_cookie(&cookie_headers(auth.cookie_name(), &second)));
    }

    #[test]
    fn constant_time_eq_compares_lengths_and_every_byte_position() {
        assert!(constant_time_eq(b"", b""));
        assert!(constant_time_eq(b"abcdef0123456789", b"abcdef0123456789"));
        assert!(!constant_time_eq(b"", b"a"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
        assert!(!constant_time_eq(b"abcd", b"abc"));
        // Single-bit differences at start, middle, and end.
        assert!(!constant_time_eq(b"abcdef", b"bbcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abedef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
    }
}

//! Loopback-only HTTP bridge + native child Webview for embedded YouTube
//! videos in the Tauri desktop app.
//!
//! In production Tauri builds on macOS (`WKWebView`) and Linux (`WebKitGTK`),
//! the main window loads from the custom `tauri://localhost` origin. WebKit
//! strips the `Referer` header on cross-origin requests from custom schemes to
//! `https://`, and YouTube's embed player also rejects nested iframes whose
//! `ancestorOrigins` chain includes a non-HTTP(S) `tauri://localhost` top-level
//! document, triggering **Error 153 ("Video player configuration error")**.
//!
//! To eliminate `tauri://localhost` from the embed's frame hierarchy entirely,
//! the desktop app hosts a tiny, locked-down redirect page from
//! `http://localhost:<ephemeral-port>/player/<video_id>` inside a native Tauri
//! child `Webview` (`label = "yt-player"`, `WebviewUrl::External(...)`)
//! positioned over the reader's player slot (mirroring `page_view.rs`). That
//! page redirects top-level to `https://www.youtube.com/embed/<video_id>` with
//! `Referrer-Policy: origin` so YouTube receives a valid HTTP `Referer`
//! (`http://localhost:<port>/`) and runs as a first-party origin for signed-in
//! cookies, with zero Tauri IPC capabilities (capabilities are scoped strictly
//! to `webviews: ["main"]`, not the whole window), a strict CSP, and a
//! loopback-only `Host` check. Transcript jump-to-time (`seek_youtube_view`)
//! queues pending seeks in `YoutubeEmbedHandle` across the redirect and replays
//! them via a bounded retry loop against `#movie_player` / `<video>`. The
//! `/embed/<video_id>` wrapper route remains available for non-native iframe
//! callers.

use crate::error::{AppError, AppResult};
use crate::state::AppState;
use bytes::Bytes;
use http::{header, Method, Request, Response, StatusCode};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::Serialize;
use std::convert::Infallible;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::{
    Color, NewWindowResponse, PageLoadEvent, WebviewBuilder, WebviewWindowBuilder,
};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};

/// Label of the single, reused native child webview hosting the YouTube player.
/// Not listed in `capabilities/default.json` (which is scoped to
/// `webviews: ["main"]`), so remote content cannot invoke any Tauri IPC
/// commands.
const YT_WEBVIEW_LABEL: &str = "yt-player";
/// Label of the dedicated YouTube/Google sign-in window sharing the default
/// persistent WebView cookie store with `yt-player`. Also omitted from
/// `capabilities/default.json`, so remote pages have zero Tauri IPC access.
const YT_SIGNIN_WINDOW_LABEL: &str = "yt-signin";
const YT_AUTH_CHANGED_EVENT: &str = "youtube-auth-changed";
/// Serializes the check-and-build path for the fixed-label `yt-signin` window.
static YT_SIGNIN_OPEN_LOCK: Mutex<()> = Mutex::new(());
const MAX_CONNECTIONS: usize = 16;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
const YOUTUBE_EMBED_HOST: &str = "https://www.youtube.com";
const YOUTUBE_SIGNIN_URL: &str = "https://accounts.google.com/ServiceLogin?service=youtube&passive=true&continue=https%3A%2F%2Fwww.youtube.com%2F";
const YOUTUBE_ACCOUNT_CHOOSER_URL: &str = "https://accounts.google.com/AccountChooser?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F";
const BRIDGE_CSP: &str = "default-src 'none'; frame-src https://www.youtube.com; frame-ancestors 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const BRIDGE_PLAYER_CSP: &str = "default-src 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/// Payload emitted on [`YT_AUTH_CHANGED_EVENT`] whenever YouTube sign-in state
/// may have changed (auto-completed sign-in or closed sign-in window).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeAuthChangedPayload {
    pub signed_in: bool,
}

/// Standard desktop browser User-Agent used for `yt-player` and `yt-signin`.
///
/// Default embedded WebView User-Agents (notably macOS `WKWebView`, which omits
/// `Version/... Safari/605.1.15`) are rejected by Google Sign-In with
/// `403: disallowed_useragent` and trigger stricter YouTube bot checks.
pub fn youtube_browser_user_agent() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15"
    }
    #[cfg(target_os = "windows")]
    {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15"
    }
}

/// Action taken when `yt-player` requests opening a new window (`target="_blank"` / `window.open`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlayerNewWindowAction {
    OpenSignin(url::Url),
    OpenExternal(url::Url),
    Deny,
}

/// Action taken when `yt-player` initiates a navigation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlayerNavigationAction {
    RedirectToSignin(url::Url),
    Allow,
    Deny,
}

pub(crate) fn is_youtube_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "youtube.com" || h == "www.youtube.com" || h == "m.youtube.com"
}

fn is_google_accounts_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "accounts.google.com" || h == "accounts.youtube.com"
}

/// Whether `url` is an interactive Google/YouTube sign-in page (as opposed to
/// background iframes like `accounts.google.com/RotateCookiesPage`,
/// `accounts.youtube.com/accounts/SetSID`, or `www.youtube.com/embed/...`).
pub fn is_youtube_interactive_signin_url(url: &url::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let path = url.path().to_ascii_lowercase();
    if host.eq_ignore_ascii_case("accounts.google.com") {
        return path.starts_with("/servicelogin")
            || path.starts_with("/v3/signin")
            || path.starts_with("/interactivelogin")
            || path.starts_with("/accountchooser")
            || path.starts_with("/signin")
            || path.starts_with("/o/oauth2")
            || path.starts_with("/login")
            || path.starts_with("/lifecycle");
    }
    if host.eq_ignore_ascii_case("accounts.youtube.com") {
        // Background cookie-sync endpoints must never be intercepted.
        if path.starts_with("/accounts/setsid")
            || path.starts_with("/accounts/checkconnection")
            || path.starts_with("/rotatecookiespage")
        {
            return false;
        }
        return path.starts_with("/accounts/signin")
            || path.starts_with("/servicelogin")
            || path.starts_with("/signin")
            || path == "/"
            || path.is_empty();
    }
    if is_youtube_host(host) {
        return path == "/signin"
            || path.starts_with("/signin/")
            || path.starts_with("/servicelogin")
            || path.starts_with("/accountchooser");
    }
    false
}

/// Whether `url` is allowed as the initial URL of the `yt-signin` window.
pub fn is_allowed_signin_start_url(url: &url::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    is_google_accounts_host(host) || is_youtube_host(host)
}

/// Resolve the starting URL for the `yt-signin` window, falling back to the
/// canonical Google/YouTube ServiceLogin URL (or AccountChooser when already
/// signed in) if no valid target URL was provided.
pub fn resolve_signin_url(target: Option<url::Url>, already_signed_in: bool) -> url::Url {
    if let Some(url) = target {
        if is_allowed_signin_start_url(&url) {
            return url;
        }
    }
    let fallback = if already_signed_in {
        YOUTUBE_ACCOUNT_CHOOSER_URL
    } else {
        YOUTUBE_SIGNIN_URL
    };
    url::Url::parse(fallback).expect("valid static YouTube sign-in URL")
}

/// Whether `url` is a post-sign-in YouTube destination indicating Google has
/// redirected back to YouTube after completing authentication.
pub fn is_youtube_post_signin_url(url: &url::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if !is_youtube_host(host) {
        return false;
    }
    let path = url.path().to_ascii_lowercase();
    !(path == "/signin"
        || path.starts_with("/signin/")
        || path == "/logout"
        || path.starts_with("/logout/")
        || path.starts_with("/servicelogin"))
}

/// Classify a `window.open` / `target="_blank"` request from `yt-player`.
pub fn classify_player_new_window(url: &url::Url) -> PlayerNewWindowAction {
    if is_youtube_interactive_signin_url(url) {
        return PlayerNewWindowAction::OpenSignin(url.clone());
    }
    // `tauri-runtime-wry` maps empty `window.open("", "_blank")` URLs to
    // `about:blank`. In the YouTube player, a blank popup is used by JS-driven
    // sign-in flows — route it to the canonical sign-in window instead of
    // silently dropping the click.
    if url.as_str().eq_ignore_ascii_case("about:blank") {
        return PlayerNewWindowAction::OpenSignin(resolve_signin_url(None, false));
    }
    if matches!(url.scheme(), "http" | "https") {
        return PlayerNewWindowAction::OpenExternal(url.clone());
    }
    PlayerNewWindowAction::Deny
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    matches!(h.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

fn is_allowed_player_https_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    is_youtube_host(&h)
        || is_google_accounts_host(&h)
        || h == "consent.youtube.com"
        || h == "www.youtube-nocookie.com"
}

/// Classify a navigation request inside `yt-player`.
///
/// Interactive sign-in URLs are intercepted and routed to `yt-signin` because
/// `accounts.google.com` forbids framing (`X-Frame-Options: DENY`). Background
/// iframes (`RotateCookiesPage`, `www.youtube.com/embed/...`, `about:blank`,
/// loopback bridge) are allowed through untouched. Other destinations are
/// denied so player content cannot navigate the cookie-bearing webview to an
/// arbitrary page.
pub fn classify_player_navigation(url: &url::Url) -> PlayerNavigationAction {
    if is_youtube_interactive_signin_url(url) {
        return PlayerNavigationAction::RedirectToSignin(url.clone());
    }
    if url.scheme() == "about" && url.path() == "blank" {
        return PlayerNavigationAction::Allow;
    }
    let Some(host) = url.host_str() else {
        return PlayerNavigationAction::Deny;
    };
    if url.scheme() == "http"
        && is_loopback_host(host)
        && (url.path().starts_with("/embed/") || url.path().starts_with("/player/"))
    {
        return PlayerNavigationAction::Allow;
    }
    if url.scheme() == "https" && is_allowed_player_https_host(host) {
        return PlayerNavigationAction::Allow;
    }
    PlayerNavigationAction::Deny
}

/// Check whether a cookie domain belongs to YouTube or Google.
///
/// On macOS `WKWebView`, `wry`'s `cookies_for_url` performs an exact
/// `cookie.domain() == url.domain()` comparison, which misses leading-dot
/// domain cookies like `.youtube.com` when queried with `www.youtube.com`.
/// Reading `webview.cookies()` and matching by domain suffix works reliably
/// across macOS, Windows, and Linux.
pub fn is_youtube_or_google_cookie_domain(domain: Option<&str>) -> bool {
    let Some(raw) = domain else {
        return false;
    };
    let normalized = raw.trim().trim_start_matches('.').to_ascii_lowercase();
    normalized == "youtube.com"
        || normalized.ends_with(".youtube.com")
        || normalized == "google.com"
        || normalized.ends_with(".google.com")
}

/// Check whether a list of `(cookie_name, cookie_value)` pairs contains an
/// authenticated Google/YouTube session cookie.
pub fn has_youtube_auth_cookie_names<'a>(
    cookies: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> bool {
    cookies.into_iter().any(|(name, value)| {
        !value.trim().is_empty()
            && matches!(
                name,
                "SID"
                    | "__Secure-1PSID"
                    | "__Secure-3PSID"
                    | "SAPISID"
                    | "__Secure-1PAPISID"
                    | "__Secure-3PAPISID"
                    | "LOGIN_INFO"
            )
    })
}

/// Check whether a list of `(domain, name, value)` cookie entries from the
/// shared WebView cookie jar contains an authenticated YouTube/Google session.
pub fn has_youtube_auth_cookie_entries<'a>(
    cookies: impl IntoIterator<Item = (Option<&'a str>, &'a str, &'a str)>,
) -> bool {
    has_youtube_auth_cookie_names(
        cookies
            .into_iter()
            .filter(|(domain, _, _)| is_youtube_or_google_cookie_domain(*domain))
            .map(|(_, name, value)| (name, value)),
    )
}

pub struct YoutubeEmbedHandle {
    pub port: u16,
    pub last_video_id: Option<String>,
    pub pending_seek_sec: Option<f64>,
    shutdown: watch::Sender<bool>,
    join: Option<tauri::async_runtime::JoinHandle<()>>,
}

/// Whether `url` is a YouTube embed page (`https://www.youtube.com/embed/...`)
/// where a queued transcript seek should be replayed once page load finishes.
pub fn is_youtube_embed_page_url(url: &url::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    is_youtube_host(host) && url.path().starts_with("/embed/")
}

/// Build the JavaScript snippet evaluated inside `yt-player` to seek and start
/// playback at `seconds`.
///
/// Skips loopback redirect origins (`localhost`, `127.0.0.1`, `::1`), cancels
/// any prior retry timer so rapid transcript clicks only apply the latest
/// timestamp, and retries `#movie_player.seekTo` / `<video>` playback until
/// ready or a bounded 10-second deadline expires.
pub fn build_seek_script(seconds: f64) -> String {
    let clamped = if seconds.is_finite() {
        seconds.max(0.0)
    } else {
        0.0
    };
    format!(
        "(function (s) {{ \
            var host = (window.location && window.location.hostname || '').toLowerCase(); \
            if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {{ return; }} \
            if (window.__paprYtSeekTimer) {{ clearTimeout(window.__paprYtSeekTimer); window.__paprYtSeekTimer = null; }} \
            var deadline = Date.now() + 10000; \
            function trySeek() {{ \
                window.__paprYtSeekTimer = null; \
                var mp = document.getElementById('movie_player'); \
                if (mp && typeof mp.seekTo === 'function') {{ \
                    mp.seekTo(s, true); \
                    if (typeof mp.playVideo === 'function') mp.playVideo(); \
                    return; \
                }} \
                var v = document.querySelector('video'); \
                if (v) {{ \
                    v.currentTime = s; \
                    var p = v.play(); \
                    if (p && typeof p.catch === 'function') p.catch(function () {{}}); \
                    return; \
                }} \
                if (Date.now() < deadline) {{ \
                    window.__paprYtSeekTimer = setTimeout(trySeek, 100); \
                }} \
            }} \
            trySeek(); \
        }})({clamped});"
    )
}

/// Parse an optional non-negative integer `start` query parameter from a raw
/// URL query string (e.g. `start=42` -> `Some(42)`). Returns `None` when
/// absent or malformed so untrusted input is never interpolated into HTML.
pub fn parse_start_seconds(query: Option<&str>) -> Option<u64> {
    let query = query?;
    for pair in query.split('&') {
        if let Some((key, val)) = pair.split_once('=') {
            if key == "start" {
                if !val.is_empty() && val.bytes().all(|b| b.is_ascii_digit()) {
                    return val.parse::<u64>().ok();
                }
                return None;
            }
        }
    }
    None
}

/// Validate a YouTube video ID: exactly 11 ASCII `[A-Za-z0-9_-]` characters.
pub fn is_valid_video_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Reject non-loopback `Host` headers to prevent DNS-rebinding access.
pub fn is_allowed_host(host: Option<&str>, port: u16) -> bool {
    let Some(raw) = host else {
        return false;
    };
    let normalized = raw.trim().to_ascii_lowercase();
    normalized == format!("localhost:{port}")
        || normalized == format!("127.0.0.1:{port}")
        || normalized == format!("[::1]:{port}")
        || normalized == "localhost"
        || normalized == "127.0.0.1"
        || normalized == "[::1]"
}

/// Render the minimal HTML wrapper page served at `http://localhost:<port>/embed/<video_id>`.
pub fn render_embed_html(video_id: &str, port: u16) -> String {
    debug_assert!(is_valid_video_id(video_id));
    let origin_encoded = format!("http%3A%2F%2Flocalhost%3A{port}");
    let embed_src = format!(
        "{YOUTUBE_EMBED_HOST}/embed/{video_id}?enablejsapi=1&rel=0&origin={origin_encoded}&widget_referrer={origin_encoded}"
    );
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="origin">
<style>
html, body, iframe {{
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  border: 0;
  overflow: hidden;
  background: #000;
  display: block;
}}
</style>
</head>
<body>
<iframe
  id="yt-player"
  src="{embed_src}"
  referrerpolicy="origin"
  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
  allowfullscreen
></iframe>
<script>
(function () {{
  var YT_ORIGIN = "{YOUTUBE_EMBED_HOST}";
  var frame = document.getElementById("yt-player");
  var ready = false;
  var queue = [];

  function isAllowedParentOrigin(origin) {{
    if (origin === "tauri://localhost" || origin === "http://tauri.localhost" || origin === "https://tauri.localhost") {{
      return true;
    }}
    return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  }}

  function sanitizeCommand(raw) {{
    if (typeof raw !== "string") return null;
    try {{
      var msg = JSON.parse(raw);
      if (!msg || typeof msg !== "object") return null;
      if (msg.event === "listening") {{
        return JSON.stringify({{ event: "listening" }});
      }}
      if (msg.event === "command" && typeof msg.func === "string") {{
        if (msg.func === "playVideo" || msg.func === "pauseVideo") {{
          return JSON.stringify({{ event: "command", func: msg.func, args: [] }});
        }}
        if (msg.func === "seekTo" && Array.isArray(msg.args) && typeof msg.args[0] === "number" && Number.isFinite(msg.args[0])) {{
          var seconds = Math.max(0, msg.args[0]);
          var allowSeekAhead = msg.args[1] !== false;
          return JSON.stringify({{ event: "command", func: "seekTo", args: [seconds, allowSeekAhead] }});
        }}
      }}
    }} catch (_) {{}}
    return null;
  }}

  function sendToPlayer(payload) {{
    if (!frame || !frame.contentWindow) return;
    if (!ready) {{
      if (queue.length < 16) queue.push(payload);
      return;
    }}
    frame.contentWindow.postMessage(payload, YT_ORIGIN);
  }}

  if (frame) {{
    frame.addEventListener("load", function () {{
      ready = true;
      if (frame.contentWindow) {{
        frame.contentWindow.postMessage(JSON.stringify({{ event: "listening" }}), YT_ORIGIN);
        while (queue.length > 0) {{
          frame.contentWindow.postMessage(queue.shift(), YT_ORIGIN);
        }}
      }}
    }});
  }}

  window.__paprYtSeek = function (seconds) {{
    if (typeof seconds !== "number" || !Number.isFinite(seconds)) return;
    var clamped = Math.max(0, seconds);
    sendToPlayer(JSON.stringify({{ event: "command", func: "seekTo", args: [clamped, true] }}));
    sendToPlayer(JSON.stringify({{ event: "command", func: "playVideo", args: [] }}));
  }};

  // A transcript seek can arrive before this script has installed
  // `__paprYtSeek` (or while navigation is committing). Apply the latest
  // queued seek once the wrapper is ready.
  var pendingSeek = window.__paprYtPendingSeek;
  if (pendingSeek == null) {{
    try {{
      var storedSeek = sessionStorage.getItem("paprYtPendingSeek");
      if (storedSeek !== null) pendingSeek = Number(storedSeek);
    }} catch (_) {{}}
  }}
  window.__paprYtPendingSeek = null;
  try {{ sessionStorage.removeItem("paprYtPendingSeek"); }} catch (_) {{}}
  if (typeof pendingSeek === "number" && Number.isFinite(pendingSeek)) {{
    window.__paprYtSeek(pendingSeek);
  }}

  window.addEventListener("message", function (event) {{
    if (event.source !== window.parent) return;
    if (!isAllowedParentOrigin(event.origin)) return;
    var safe = sanitizeCommand(event.data);
    if (safe) sendToPlayer(safe);
  }});
}})();
</script>
</body>
</html>
"#
    )
}

/// Render the first-party top-level redirect page served at
/// `http://localhost:<port>/player/<video_id>` for the native `yt-player`
/// child `Webview`.
///
/// Navigating top-level from `http://localhost:<port>` with
/// `Referrer-Policy: origin` to `https://www.youtube.com/embed/<video_id>`
/// preserves BOTH:
/// 1. The PR #128 Error 153 fix: YouTube receives a valid HTTP `Referer`
///    (`http://localhost:<port>/`) and `ancestorOrigins` contains no
///    `tauri://localhost`.
/// 2. First-party cookie access on macOS `WKWebView`: once navigated,
///    `https://www.youtube.com` is the true top-level first-party origin
///    (not a cross-site third-party iframe inside `http://localhost`), so
///    WebKit ITP does not block/partition the user's signed-in YouTube cookies.
pub fn render_player_redirect_html(video_id: &str, start_sec: Option<u64>) -> String {
    debug_assert!(is_valid_video_id(video_id));
    let start_param = match start_sec {
        Some(sec) => format!("&start={sec}"),
        None => String::new(),
    };
    let target_url = format!(
        "{YOUTUBE_EMBED_HOST}/embed/{video_id}?enablejsapi=1&rel=0&playsinline=1{start_param}"
    );
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="origin">
<noscript><meta http-equiv="refresh" content="0;url={target_url}"></noscript>
<style>html,body{{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden}}</style>
</head>
<body>
<script>window.location.replace("{target_url}");</script>
</body>
</html>
"#
    )
}

fn plain_resp(status: StatusCode, body: &'static str) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(Full::new(Bytes::from_static(body.as_bytes())))
        .unwrap()
}

pub fn build_response(
    method: &Method,
    path_and_query: &str,
    host: Option<&str>,
    port: u16,
) -> Response<Full<Bytes>> {
    if !is_allowed_host(host, port) {
        return plain_resp(StatusCode::FORBIDDEN, "Forbidden host");
    }
    if *method != Method::GET && *method != Method::HEAD {
        return plain_resp(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    let (path, query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };
    if let Some(video_id) = path.strip_prefix("/player/") {
        if !is_valid_video_id(video_id) {
            return plain_resp(StatusCode::BAD_REQUEST, "Invalid YouTube video ID");
        }
        let start_sec = parse_start_seconds(query);
        let body = if *method == Method::HEAD {
            Bytes::new()
        } else {
            Bytes::from(render_player_redirect_html(video_id, start_sec))
        };
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .header("Referrer-Policy", "origin")
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Security-Policy", BRIDGE_PLAYER_CSP)
            .body(Full::new(body))
            .unwrap();
    }
    let Some(video_id) = path.strip_prefix("/embed/") else {
        return plain_resp(StatusCode::NOT_FOUND, "Not found");
    };
    if !is_valid_video_id(video_id) {
        return plain_resp(StatusCode::BAD_REQUEST, "Invalid YouTube video ID");
    }

    let body = if *method == Method::HEAD {
        Bytes::new()
    } else {
        Bytes::from(render_embed_html(video_id, port))
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header("Referrer-Policy", "origin")
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", BRIDGE_CSP)
        .body(Full::new(body))
        .unwrap()
}

async fn handle_request(
    req: Request<Incoming>,
    port: u16,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok());
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or_else(|| req.uri().path());
    Ok(build_response(req.method(), path_and_query, host, port))
}

fn spawn_connection(stream: TcpStream, port: u16, permits: &Arc<Semaphore>) {
    let Ok(permit) = Arc::clone(permits).try_acquire_owned() else {
        drop(stream);
        return;
    };
    let io = TokioIo::new(stream);
    tokio::spawn(async move {
        let _permit = permit;
        let service = service_fn(move |req| handle_request(req, port));
        if let Err(err) = http1::Builder::new()
            .timer(TokioTimer::new())
            .header_read_timeout(HEADER_READ_TIMEOUT)
            .serve_connection(io, service)
            .await
        {
            log::debug!("YouTube embed bridge connection closed: {err}");
        }
    });
}

async fn accept_optional(
    listener: Option<&TcpListener>,
) -> std::io::Result<(TcpStream, SocketAddr)> {
    match listener {
        Some(l) => l.accept().await,
        None => std::future::pending().await,
    }
}

async fn serve_loop(
    ipv4_listener: TcpListener,
    ipv6_listener: Option<TcpListener>,
    port: u16,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = ipv4_listener.accept() => {
                match accepted {
                    Ok((stream, _)) => spawn_connection(stream, port, &permits),
                    Err(e) => log::warn!("YouTube embed bridge IPv4 accept failed: {e}"),
                }
            }
            accepted = accept_optional(ipv6_listener.as_ref()) => {
                match accepted {
                    Ok((stream, _)) => spawn_connection(stream, port, &permits),
                    Err(e) => log::warn!("YouTube embed bridge IPv6 accept failed: {e}"),
                }
            }
        }
    }
}

/// Lazily start (or reuse) the loopback HTTP embed bridge and return its bound port.
async fn ensure_bridge_port(app: &AppHandle, state: &AppState) -> AppResult<u16> {
    {
        let guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.as_ref() {
            return Ok(handle.port);
        }
    }

    let _op = state.yt_embed_lock.lock().await;
    {
        let guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.as_ref() {
            return Ok(handle.port);
        }
    }

    let ipv4_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    let ipv4_listener = TcpListener::bind(ipv4_addr)
        .await
        .map_err(|e| AppError::other(format!("Failed to bind YouTube embed bridge: {e}")))?;
    let port = ipv4_listener
        .local_addr()
        .map_err(|e| AppError::other(format!("Failed to read YouTube embed bridge port: {e}")))?
        .port();

    // Best-effort IPv6 loopback listener on the same ephemeral port so macOS
    // `localhost` resolution (which often tries `::1` before `127.0.0.1`)
    // connects immediately without waiting for IPv6 fallback.
    let ipv6_addr = SocketAddr::from((Ipv6Addr::LOCALHOST, port));
    let ipv6_listener = match TcpListener::bind(ipv6_addr).await {
        Ok(l) => Some(l),
        Err(e) => {
            log::debug!("YouTube embed bridge IPv6 loopback bind skipped on port {port}: {e}");
            None
        }
    };

    log::info!(
        "YouTube embed bridge listening on http://localhost:{port} (ipv6={})",
        ipv6_listener.is_some()
    );

    let (tx, rx) = watch::channel(false);
    let app_clone = app.clone();
    let join = tauri::async_runtime::spawn(async move {
        serve_loop(ipv4_listener, ipv6_listener, port, rx).await;
        let st = app_clone.state::<AppState>();
        let mut guard = st.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|h| h.port == port) {
            guard.take();
        }
    });

    {
        let mut guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(YoutubeEmbedHandle {
            port,
            last_video_id: None,
            pending_seek_sec: None,
            shutdown: tx,
            join: Some(join),
        });
    }

    Ok(port)
}

/// Lazily start (or reuse) the loopback HTTP embed bridge and return its origin
/// (`http://localhost:<port>`).
#[tauri::command]
pub async fn get_youtube_embed_origin(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<String> {
    let port = ensure_bridge_port(&app, &state).await?;
    Ok(format!("http://localhost:{port}"))
}

/// Open (or navigate and reposition) the native child `Webview` hosting the
/// loopback YouTube player redirect at `http://localhost:<port>/player/<video_id>`.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn open_youtube_view(
    app: AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> AppResult<()> {
    if !is_valid_video_id(&video_id) {
        return Err(AppError::other("Invalid YouTube video ID"));
    }
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return Err(AppError::other("Invalid YouTube player bounds"));
    }

    let port = ensure_bridge_port(&app, &state).await?;
    {
        let mut guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.as_mut() {
            handle.last_video_id = Some(video_id.clone());
            handle.pending_seek_sec = None;
        }
    }
    let parsed: url::Url = format!("http://localhost:{port}/player/{video_id}")
        .parse()
        .map_err(|e| AppError::other(format!("Invalid YouTube player URL: {e}")))?;

    let position = LogicalPosition::new(x.max(0.0), y.max(0.0));
    let size = LogicalSize::new(width.max(1.0), height.max(1.0));
    let should_show = visible && width >= 1.0 && height >= 1.0;

    let view = if let Some(view) = app.get_webview(YT_WEBVIEW_LABEL) {
        view.navigate(parsed)
            .map_err(|e| AppError::other(e.to_string()))?;
        view.set_position(position)
            .map_err(|e| AppError::other(e.to_string()))?;
        view.set_size(size)
            .map_err(|e| AppError::other(e.to_string()))?;
        view
    } else {
        let window = app
            .get_window("main")
            .ok_or_else(|| AppError::other("main window not found"))?;
        let app_nav = app.clone();
        let app_popup = app.clone();
        let app_page = app.clone();
        let builder = WebviewBuilder::new(YT_WEBVIEW_LABEL, WebviewUrl::External(parsed))
            .background_color(Color(0, 0, 0, 255))
            .user_agent(youtube_browser_user_agent())
            .on_navigation(move |url| match classify_player_navigation(url) {
                PlayerNavigationAction::RedirectToSignin(signin_url) => {
                    let app_task = app_nav.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(err) = open_youtube_signin_window(&app_task, Some(signin_url)) {
                            log::warn!("Failed to open YouTube sign-in window: {err}");
                        }
                    });
                    false
                }
                PlayerNavigationAction::Allow => true,
                PlayerNavigationAction::Deny => false,
            })
            .on_new_window(move |url, _features| {
                match classify_player_new_window(&url) {
                    PlayerNewWindowAction::OpenSignin(signin_url) => {
                        let app_task = app_popup.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(err) =
                                open_youtube_signin_window(&app_task, Some(signin_url))
                            {
                                log::warn!("Failed to open YouTube sign-in window: {err}");
                            }
                        });
                    }
                    PlayerNewWindowAction::OpenExternal(ext_url) => {
                        if let Err(err) =
                            app_popup.opener().open_url(ext_url.as_str(), None::<&str>)
                        {
                            log::warn!("Failed to open external YouTube link: {err}");
                        }
                    }
                    PlayerNewWindowAction::Deny => {}
                }
                NewWindowResponse::Deny
            })
            .on_page_load(move |webview, payload| {
                if payload.event() != PageLoadEvent::Finished {
                    return;
                }
                if !is_youtube_embed_page_url(payload.url()) {
                    return;
                }
                let pending = {
                    let st = app_page.state::<AppState>();
                    let mut guard = st.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
                    guard.as_mut().and_then(|h| h.pending_seek_sec.take())
                };
                if let Some(sec) = pending {
                    if let Err(err) = webview.eval(build_seek_script(sec)) {
                        log::debug!("Failed to replay pending YouTube seek: {err}");
                    }
                }
            });
        window
            .add_child(builder, position, size)
            .map_err(|e| AppError::other(e.to_string()))?
    };

    if should_show {
        view.show().map_err(|e| AppError::other(e.to_string()))?;
    } else {
        view.hide().map_err(|e| AppError::other(e.to_string()))?;
    }
    Ok(())
}

/// Reposition, resize, and toggle visibility of the YouTube child webview.
#[tauri::command]
pub async fn set_youtube_view_bounds(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> AppResult<()> {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return Err(AppError::other("Invalid YouTube player bounds"));
    }
    if let Some(view) = app.get_webview(YT_WEBVIEW_LABEL) {
        if !visible || width < 1.0 || height < 1.0 {
            view.hide().map_err(|e| AppError::other(e.to_string()))?;
        } else {
            view.set_position(LogicalPosition::new(x, y))
                .map_err(|e| AppError::other(e.to_string()))?;
            view.set_size(LogicalSize::new(width, height))
                .map_err(|e| AppError::other(e.to_string()))?;
            view.show().map_err(|e| AppError::other(e.to_string()))?;
        }
    }
    Ok(())
}

/// Show or hide the YouTube child webview without tearing it down.
#[tauri::command]
pub async fn set_youtube_view_visible(app: AppHandle, visible: bool) -> AppResult<()> {
    if let Some(view) = app.get_webview(YT_WEBVIEW_LABEL) {
        if visible {
            view.show().map_err(|e| AppError::other(e.to_string()))?;
        } else {
            view.hide().map_err(|e| AppError::other(e.to_string()))?;
        }
    }
    Ok(())
}

/// Seek and resume playback in the YouTube child webview (transcript jump-to-time).
#[tauri::command]
pub async fn seek_youtube_view(app: AppHandle, seconds: f64) -> AppResult<()> {
    if !seconds.is_finite() {
        return Err(AppError::other("Invalid seek timestamp"));
    }
    let clamped = seconds.max(0.0);
    if let Some(view) = app.get_webview(YT_WEBVIEW_LABEL) {
        {
            let state = app.state::<AppState>();
            let mut guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(handle) = guard.as_mut() {
                handle.pending_seek_sec = Some(clamped);
            }
        }
        view.eval(build_seek_script(clamped))
            .map_err(|e| AppError::other(e.to_string()))?;
    }
    Ok(())
}

/// Tear down the YouTube child webview (left YouTube article, switched to web
/// view, or reader unmounted).
#[tauri::command]
pub async fn close_youtube_view(app: AppHandle) -> AppResult<()> {
    {
        let state = app.state::<AppState>();
        let mut guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.as_mut() {
            handle.pending_seek_sec = None;
        }
    }
    if let Some(view) = app.get_webview(YT_WEBVIEW_LABEL) {
        view.close().map_err(|e| AppError::other(e.to_string()))?;
    }
    Ok(())
}

/// Reload the active YouTube child webview (e.g. after signing in or if the
/// embedded player gets stuck).
#[tauri::command]
pub async fn reload_youtube_view(app: AppHandle) -> AppResult<()> {
    reload_player_if_open(&app);
    Ok(())
}

fn check_youtube_signed_in(app: &AppHandle) -> bool {
    let webview = app
        .get_webview(YT_WEBVIEW_LABEL)
        .or_else(|| app.get_webview("main"));
    let Some(view) = webview else {
        return false;
    };
    match view.cookies() {
        Ok(cookies) => has_youtube_auth_cookie_entries(
            cookies.iter().map(|c| (c.domain(), c.name(), c.value())),
        ),
        Err(err) => {
            log::debug!("Failed to inspect YouTube cookies: {err}");
            false
        }
    }
}

fn reload_player_if_open(app: &AppHandle) {
    if let Some(view) = app.get_webview(YT_WEBVIEW_LABEL) {
        let player_url = {
            let state = app.state::<AppState>();
            let mut guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(handle) = guard.as_mut() {
                handle.pending_seek_sec = None;
                handle.last_video_id.as_deref().and_then(|vid| {
                    format!("http://localhost:{}/player/{vid}", handle.port)
                        .parse()
                        .ok()
                })
            } else {
                None
            }
        };
        let res = if let Some(url) = player_url {
            view.navigate(url)
        } else {
            view.reload()
        };
        if let Err(err) = res {
            log::debug!("Failed to reload YouTube child webview: {err}");
        }
    }
    crate::page_view::reload_if_youtube(app);
}

fn emit_youtube_auth_changed(app: &AppHandle, signed_in: bool) {
    let _ = app.emit(
        YT_AUTH_CHANGED_EVENT,
        YoutubeAuthChangedPayload { signed_in },
    );
}

/// Open (or focus and navigate) the dedicated in-app YouTube sign-in window
/// sharing the default persistent WebView cookie store with `yt-player`.
pub(crate) fn open_youtube_signin_window(
    app: &AppHandle,
    target_url: Option<url::Url>,
) -> AppResult<()> {
    let _open_guard = YT_SIGNIN_OPEN_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let already_signed_in = check_youtube_signed_in(app);
    let url = resolve_signin_url(target_url.clone(), already_signed_in);

    if let Some(existing) = app.get_webview_window(YT_SIGNIN_WINDOW_LABEL) {
        if target_url.is_some() {
            let _ = existing.navigate(url);
        }
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let handled = Arc::new(AtomicBool::new(false));
    let handled_page = Arc::clone(&handled);
    let app_page = app.clone();
    let app_popup = app.clone();

    let win = WebviewWindowBuilder::new(app, YT_SIGNIN_WINDOW_LABEL, WebviewUrl::External(url))
        .title("Sign in to YouTube")
        .inner_size(520.0, 680.0)
        .min_inner_size(400.0, 520.0)
        .center()
        .user_agent(youtube_browser_user_agent())
        .on_navigation(|nav_url| nav_url.scheme() == "https" || nav_url.as_str() == "about:blank")
        .on_new_window(move |popup_url, _features| {
            if matches!(popup_url.scheme(), "http" | "https") {
                let _ = app_popup
                    .opener()
                    .open_url(popup_url.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            if !is_youtube_post_signin_url(payload.url()) {
                return;
            }
            let app_task = app_page.clone();
            let handled_task = Arc::clone(&handled_page);
            let win_task = window.clone();
            tauri::async_runtime::spawn(async move {
                let signed_in = win_task
                    .cookies()
                    .map(|cookies| {
                        has_youtube_auth_cookie_entries(
                            cookies.iter().map(|c| (c.domain(), c.name(), c.value())),
                        )
                    })
                    .unwrap_or(false);
                if signed_in && !handled_task.swap(true, Ordering::SeqCst) {
                    reload_player_if_open(&app_task);
                    emit_youtube_auth_changed(&app_task, true);
                    let _ = win_task.close();
                }
            });
        })
        .build()
        .map_err(|e| AppError::other(format!("Failed to open YouTube sign-in window: {e}")))?;

    let app_close = app.clone();
    let handled_close = Arc::clone(&handled);
    win.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) && !handled_close.swap(true, Ordering::SeqCst) {
            let app_task = app_close.clone();
            tauri::async_runtime::spawn(async move {
                let signed_in = check_youtube_signed_in(&app_task);
                reload_player_if_open(&app_task);
                emit_youtube_auth_changed(&app_task, signed_in);
            });
        }
    });

    Ok(())
}

/// Open (or focus) the in-app YouTube sign-in window so the user can
/// authenticate inside Papr's shared WebView cookie store.
#[tauri::command]
pub async fn open_youtube_signin(app: AppHandle) -> AppResult<()> {
    open_youtube_signin_window(&app, None)
}

/// Check whether Papr's shared WebView cookie store currently holds a signed-in
/// YouTube/Google session cookie.
#[tauri::command]
pub async fn get_youtube_auth_status(app: AppHandle) -> AppResult<bool> {
    Ok(check_youtube_signed_in(&app))
}

/// Stop the loopback YouTube embed bridge synchronously during app exit.
pub fn stop_server_sync(app: &AppHandle) {
    let state = app.state::<AppState>();
    let handle = {
        let mut guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
        guard.take()
    };
    if let Some(mut handle) = handle {
        let _ = handle.shutdown.send(true);
        if let Some(join) = handle.join.take() {
            join.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn video_id_validation_accepts_valid_and_rejects_malicious() {
        assert!(is_valid_video_id("dQw4w9WgXcQ"));
        assert!(is_valid_video_id("abc_123-XYZ"));
        assert!(!is_valid_video_id("short"));
        assert!(!is_valid_video_id("too_long_video_id"));
        assert!(!is_valid_video_id("dQw4w9WgXc/"));
        assert!(!is_valid_video_id("dQw4w9WgXc\""));
        assert!(!is_valid_video_id("dQw4w9WgXc<"));
        assert!(!is_valid_video_id("dQw4w9WgXc?"));
    }

    #[test]
    fn host_validation_blocks_dns_rebinding() {
        assert!(is_allowed_host(Some("127.0.0.1:45678"), 45678));
        assert!(is_allowed_host(Some("localhost:45678"), 45678));
        assert!(is_allowed_host(Some("LOCALHOST:45678"), 45678));
        assert!(is_allowed_host(Some("[::1]:45678"), 45678));
        assert!(is_allowed_host(Some("127.0.0.1"), 45678));
        assert!(is_allowed_host(Some("[::1]"), 45678));
        assert!(!is_allowed_host(Some("127.0.0.1:9999"), 45678));
        assert!(!is_allowed_host(Some("evil.example:45678"), 45678));
        assert!(!is_allowed_host(None, 45678));
    }

    #[tokio::test]
    async fn build_response_serves_locked_down_embed_html() {
        let resp = build_response(
            &Method::GET,
            "/embed/dQw4w9WgXcQ",
            Some("localhost:43210"),
            43210,
        );
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get("Referrer-Policy")
                .and_then(|v| v.to_str().ok()),
            Some("origin")
        );
        assert_eq!(
            resp.headers()
                .get("Content-Security-Policy")
                .and_then(|v| v.to_str().ok()),
            Some(BRIDGE_CSP)
        );
        assert_eq!(
            resp.headers()
                .get("X-Content-Type-Options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );

        let body_bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let html = std::str::from_utf8(&body_bytes).unwrap();
        assert!(html.contains(
            "https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0&origin=http%3A%2F%2Flocalhost%3A43210&widget_referrer=http%3A%2F%2Flocalhost%3A43210"
        ));
        assert!(html.contains(r#"referrerpolicy="origin""#));
        assert!(html.contains("window.__paprYtSeek"));
        assert!(html.contains("window.__paprYtPendingSeek"));
        assert!(BRIDGE_CSP.contains("frame-ancestors 'none'"));
        assert!(html.contains("seekTo"));
        assert!(html.contains("playVideo"));
    }

    #[test]
    fn build_response_rejects_bad_requests() {
        assert_eq!(
            build_response(&Method::GET, "/embed/dQw4w9WgXcQ", Some("evil.com"), 43210).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            build_response(
                &Method::POST,
                "/embed/dQw4w9WgXcQ",
                Some("localhost:43210"),
                43210
            )
            .status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
        assert_eq!(
            build_response(
                &Method::GET,
                "/other/dQw4w9WgXcQ",
                Some("localhost:43210"),
                43210
            )
            .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            build_response(
                &Method::GET,
                "/embed/not-valid",
                Some("localhost:43210"),
                43210
            )
            .status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn loopback_server_serves_embed_over_http() {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = watch::channel(false);
        let server = tokio::spawn(serve_loop(listener, None, port, rx));

        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        let req = format!(
            "GET /embed/dQw4w9WgXcQ HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).await.unwrap();

        assert!(raw.starts_with("HTTP/1.1 200 OK\r\n"), "{raw}");
        assert!(
            raw.to_ascii_lowercase().contains("referrer-policy: origin"),
            "{raw}"
        );
        assert!(
            raw.contains("https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0&origin=http%3A%2F%2Flocalhost%3A"),
            "{raw}"
        );

        let _ = tx.send(true);
        server.await.unwrap();
    }

    #[test]
    fn youtube_browser_user_agent_looks_like_standard_desktop_browser() {
        let ua = youtube_browser_user_agent();
        assert!(ua.starts_with("Mozilla/5.0 "));
        assert!(ua.contains("Safari/"));
    }

    #[test]
    fn interactive_signin_url_matches_login_and_skips_background_frames() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        assert!(is_youtube_interactive_signin_url(&u(
            "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F"
        )));
        assert!(is_youtube_interactive_signin_url(&u(
            "https://accounts.google.com/v3/signin/identifier?service=youtube"
        )));
        assert!(is_youtube_interactive_signin_url(&u(
            "https://accounts.google.com/AccountChooser?service=youtube"
        )));
        assert!(is_youtube_interactive_signin_url(&u(
            "https://www.youtube.com/signin?action_handle_signin=true"
        )));

        // Background / normal embed frames must NOT be intercepted.
        assert!(!is_youtube_interactive_signin_url(&u(
            "https://accounts.google.com/RotateCookiesPage?origin=https://www.youtube.com"
        )));
        assert!(!is_youtube_interactive_signin_url(&u(
            "https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1"
        )));
        assert!(!is_youtube_interactive_signin_url(&u(
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        )));
        assert!(!is_youtube_interactive_signin_url(&u(
            "http://accounts.google.com/ServiceLogin"
        )));
        assert!(!is_youtube_interactive_signin_url(&u(
            "https://evil.example/ServiceLogin"
        )));
    }

    #[test]
    fn classify_player_new_window_routes_auth_external_and_denies_unsafe() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        let signin = u("https://accounts.google.com/ServiceLogin?service=youtube");
        assert_eq!(
            classify_player_new_window(&signin),
            PlayerNewWindowAction::OpenSignin(signin)
        );

        let watch = u("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
        assert_eq!(
            classify_player_new_window(&watch),
            PlayerNewWindowAction::OpenExternal(watch)
        );

        assert_eq!(
            classify_player_new_window(&u("javascript:alert(1)")),
            PlayerNewWindowAction::Deny
        );
        assert_eq!(
            classify_player_new_window(&u("file:///etc/passwd")),
            PlayerNewWindowAction::Deny
        );
        assert_eq!(
            classify_player_new_window(&u("tauri://localhost/")),
            PlayerNewWindowAction::Deny
        );
    }

    #[test]
    fn classify_player_navigation_intercepts_signin_and_allows_embed_frames() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        let signin = u("https://www.youtube.com/signin?next=%2F");
        assert_eq!(
            classify_player_navigation(&signin),
            PlayerNavigationAction::RedirectToSignin(signin)
        );

        assert_eq!(
            classify_player_navigation(&u("http://localhost:43210/embed/dQw4w9WgXcQ")),
            PlayerNavigationAction::Allow
        );
        assert_eq!(
            classify_player_navigation(&u("http://localhost:43210/player/dQw4w9WgXcQ")),
            PlayerNavigationAction::Allow
        );
        assert_eq!(
            classify_player_navigation(&u(
                "https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1"
            )),
            PlayerNavigationAction::Allow
        );
        assert_eq!(
            classify_player_navigation(&u(
                "https://accounts.google.com/RotateCookiesPage?origin=https://www.youtube.com"
            )),
            PlayerNavigationAction::Allow
        );
        assert_eq!(
            classify_player_navigation(&u("about:blank")),
            PlayerNavigationAction::Allow
        );
        assert_eq!(
            classify_player_navigation(&u("https://evil.example/embed/dQw4w9WgXcQ")),
            PlayerNavigationAction::Deny
        );
        assert_eq!(
            classify_player_navigation(&u("http://localhost:43210/other")),
            PlayerNavigationAction::Deny
        );
        assert_eq!(
            classify_player_navigation(&u("data:text/html,<h1>x</h1>")),
            PlayerNavigationAction::Deny
        );
        assert_eq!(
            classify_player_navigation(&u("blob:https://www.youtube.com/abc")),
            PlayerNavigationAction::Deny
        );
        assert_eq!(
            classify_player_navigation(&u("file:///tmp/evil.html")),
            PlayerNavigationAction::Deny
        );
        assert_eq!(
            classify_player_navigation(&u("tauri://localhost/")),
            PlayerNavigationAction::Deny
        );
    }

    #[test]
    fn resolve_signin_url_validates_target_and_falls_back() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        let custom = u("https://accounts.google.com/ServiceLogin?service=youtube&hl=zh-CN");
        assert_eq!(resolve_signin_url(Some(custom.clone()), false), custom);

        // Untrusted host or non-https falls back to canonical Google sign-in.
        assert_eq!(
            resolve_signin_url(Some(u("https://evil.example/login")), false).as_str(),
            YOUTUBE_SIGNIN_URL
        );
        assert_eq!(
            resolve_signin_url(Some(u("http://accounts.google.com/ServiceLogin")), false).as_str(),
            YOUTUBE_SIGNIN_URL
        );
        // When already signed in and no target is specified, open AccountChooser.
        assert_eq!(
            resolve_signin_url(None, true).as_str(),
            YOUTUBE_ACCOUNT_CHOOSER_URL
        );
    }

    #[test]
    fn post_signin_url_detects_youtube_landing_pages() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        assert!(is_youtube_post_signin_url(&u("https://www.youtube.com/")));
        assert!(is_youtube_post_signin_url(&u(
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        )));
        assert!(is_youtube_post_signin_url(&u("https://m.youtube.com/")));

        assert!(!is_youtube_post_signin_url(&u(
            "https://www.youtube.com/signin"
        )));
        assert!(!is_youtube_post_signin_url(&u(
            "https://www.youtube.com/logout"
        )));
        assert!(!is_youtube_post_signin_url(&u(
            "https://accounts.google.com/ServiceLogin"
        )));
        assert!(!is_youtube_post_signin_url(&u("http://www.youtube.com/")));
    }

    #[test]
    fn auth_cookie_detection_distinguishes_authenticated_and_anonymous_sessions() {
        assert!(has_youtube_auth_cookie_names([("SID", "abc123")]));
        assert!(has_youtube_auth_cookie_names([
            ("VISITOR_INFO1_LIVE", "anon"),
            ("__Secure-3PSID", "g.a000..."),
        ]));
        assert!(has_youtube_auth_cookie_names([("LOGIN_INFO", "AFmmF2...")]));

        // Anonymous or empty cookies must not be treated as signed in.
        assert!(!has_youtube_auth_cookie_names([
            ("VISITOR_INFO1_LIVE", "anon"),
            ("CONSENT", "YES+"),
            ("PREF", "tz=UTC"),
        ]));
        assert!(!has_youtube_auth_cookie_names([("SID", "   ")]));
        assert!(!has_youtube_auth_cookie_names(std::iter::empty()));
    }

    #[tokio::test]
    async fn build_response_serves_first_party_player_redirect() {
        let resp = build_response(
            &Method::GET,
            "/player/dQw4w9WgXcQ",
            Some("localhost:43210"),
            43210,
        );
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get("Referrer-Policy")
                .and_then(|v| v.to_str().ok()),
            Some("origin")
        );
        assert_eq!(
            resp.headers()
                .get("Content-Security-Policy")
                .and_then(|v| v.to_str().ok()),
            Some(BRIDGE_PLAYER_CSP)
        );
        let body_bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let html = std::str::from_utf8(&body_bytes).unwrap();
        assert!(html.contains(
            r#"window.location.replace("https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0&playsinline=1")"#
        ));
        assert!(html.contains(r#"<meta name="referrer" content="origin">"#));

        assert_eq!(
            build_response(
                &Method::GET,
                "/player/not-valid",
                Some("localhost:43210"),
                43210
            )
            .status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn classify_player_new_window_routes_about_blank_and_accounts_youtube_to_signin() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        assert_eq!(
            classify_player_new_window(&u("about:blank")),
            PlayerNewWindowAction::OpenSignin(u(YOUTUBE_SIGNIN_URL))
        );
        let yt_acct = u("https://accounts.youtube.com/accounts/SignIn?next=%2F");
        assert_eq!(
            classify_player_new_window(&yt_acct),
            PlayerNewWindowAction::OpenSignin(yt_acct)
        );
        // Background SetSID on accounts.youtube.com must not be intercepted as interactive sign-in.
        assert!(!is_youtube_interactive_signin_url(&u(
            "https://accounts.youtube.com/accounts/SetSID?ssdc=1"
        )));
    }

    #[test]
    fn cookie_domain_matching_handles_leading_dot_youtube_and_google_cookies() {
        assert!(is_youtube_or_google_cookie_domain(Some(".youtube.com")));
        assert!(is_youtube_or_google_cookie_domain(Some("www.youtube.com")));
        assert!(is_youtube_or_google_cookie_domain(Some("youtube.com")));
        assert!(is_youtube_or_google_cookie_domain(Some(".google.com")));
        assert!(!is_youtube_or_google_cookie_domain(Some("notyoutube.com")));
        assert!(!is_youtube_or_google_cookie_domain(Some("evil.example")));
        assert!(!is_youtube_or_google_cookie_domain(None));

        assert!(has_youtube_auth_cookie_entries([
            (Some(".youtube.com"), "LOGIN_INFO", "AFmmF2..."),
            (Some("example.com"), "session", "xyz"),
        ]));
        assert!(has_youtube_auth_cookie_entries([(
            Some(".google.com"),
            "__Secure-3PSID",
            "g.a000...",
        )]));
        // Auth-named cookie on an unrelated domain must NOT count.
        assert!(!has_youtube_auth_cookie_entries([(
            Some("evil.example"),
            "SID",
            "fake",
        )]));
    }

    #[test]
    fn build_seek_script_skips_loopback_cancels_timer_and_retries_bounded() {
        let script = build_seek_script(42.5);
        assert!(script.ends_with("(42.5);"));
        assert!(script.contains("host === 'localhost'"));
        assert!(script.contains("host === '127.0.0.1'"));
        assert!(script.contains("clearTimeout(window.__paprYtSeekTimer)"));
        assert!(script.contains("Date.now() + 10000"));
        assert!(script.contains("setTimeout(trySeek, 100)"));
        assert!(script.contains("mp.seekTo(s, true)"));
        assert!(script.contains("mp.playVideo()"));
        assert!(script.contains("document.querySelector('video')"));
        assert!(script.contains("v.currentTime = s"));
        // Dead legacy fallback symbols must not appear in the native seek script.
        assert!(!script.contains("__paprYtSeek("));
        assert!(!script.contains("__paprYtPendingSeek"));
        assert!(!script.contains("paprYtPendingSeek"));

        // Negative and non-finite inputs clamp safely to 0.
        assert!(build_seek_script(-10.0).ends_with("(0);"));
        assert!(build_seek_script(f64::NAN).ends_with("(0);"));
        assert!(build_seek_script(f64::INFINITY).ends_with("(0);"));
    }

    #[test]
    fn youtube_embed_page_url_matches_only_https_youtube_embed_paths() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        assert!(is_youtube_embed_page_url(&u(
            "https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0&playsinline=1"
        )));
        assert!(is_youtube_embed_page_url(&u(
            "https://youtube.com/embed/dQw4w9WgXcQ"
        )));
        assert!(!is_youtube_embed_page_url(&u(
            "http://localhost:43210/player/dQw4w9WgXcQ"
        )));
        assert!(!is_youtube_embed_page_url(&u(
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        )));
        assert!(!is_youtube_embed_page_url(&u(
            "http://www.youtube.com/embed/dQw4w9WgXcQ"
        )));
        assert!(!is_youtube_embed_page_url(&u(
            "https://evil.example/embed/dQw4w9WgXcQ"
        )));
    }

    #[test]
    fn parse_start_seconds_accepts_non_negative_integers_and_rejects_invalid() {
        assert_eq!(parse_start_seconds(Some("start=42")), Some(42));
        assert_eq!(parse_start_seconds(Some("start=0")), Some(0));
        assert_eq!(
            parse_start_seconds(Some("foo=1&start=125&bar=2")),
            Some(125)
        );
        assert_eq!(parse_start_seconds(None), None);
        assert_eq!(parse_start_seconds(Some("")), None);
        assert_eq!(parse_start_seconds(Some("foo=bar")), None);
        assert_eq!(parse_start_seconds(Some("start=")), None);
        assert_eq!(parse_start_seconds(Some("start=-5")), None);
        assert_eq!(parse_start_seconds(Some("start=abc")), None);
        assert_eq!(parse_start_seconds(Some("start=12.5")), None);
        assert_eq!(
            parse_start_seconds(Some("start=42\"onerror=alert(1)")),
            None
        );
    }

    #[tokio::test]
    async fn build_response_forwards_valid_start_param_and_ignores_invalid() {
        let resp = build_response(
            &Method::GET,
            "/player/dQw4w9WgXcQ?start=42",
            Some("localhost:43210"),
            43210,
        );
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get("Referrer-Policy")
                .and_then(|v| v.to_str().ok()),
            Some("origin")
        );
        assert_eq!(
            resp.headers()
                .get("Content-Security-Policy")
                .and_then(|v| v.to_str().ok()),
            Some(BRIDGE_PLAYER_CSP)
        );
        let body_bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let html = std::str::from_utf8(&body_bytes).unwrap();
        assert!(html.contains(
            r#"window.location.replace("https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0&playsinline=1&start=42")"#
        ));

        // Invalid start parameter must be ignored without breaking headers or injecting markup.
        for bad_path in [
            "/player/dQw4w9WgXcQ?start=-5",
            "/player/dQw4w9WgXcQ?start=abc",
            "/player/dQw4w9WgXcQ?start=12.5",
            "/player/dQw4w9WgXcQ?start=",
            "/player/dQw4w9WgXcQ?start=42%22%3E%3Cscript%3E",
        ] {
            let resp = build_response(&Method::GET, bad_path, Some("localhost:43210"), 43210);
            assert_eq!(resp.status(), StatusCode::OK, "path={bad_path}");
            assert_eq!(
                resp.headers()
                    .get("Referrer-Policy")
                    .and_then(|v| v.to_str().ok()),
                Some("origin")
            );
            assert_eq!(
                resp.headers()
                    .get("Content-Security-Policy")
                    .and_then(|v| v.to_str().ok()),
                Some(BRIDGE_PLAYER_CSP)
            );
            let bytes = resp.into_body().collect().await.unwrap().to_bytes();
            let html = std::str::from_utf8(&bytes).unwrap();
            assert!(
                html.contains(
                    r#"window.location.replace("https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0&playsinline=1")"#
                ),
                "path={bad_path} html={html}"
            );
            assert!(!html.contains("&start="), "path={bad_path} html={html}");
        }
    }

    #[tokio::test]
    async fn loopback_server_forwards_player_start_query_over_http() {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = watch::channel(false);
        let server = tokio::spawn(serve_loop(listener, None, port, rx));

        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        let req = format!(
            "GET /player/dQw4w9WgXcQ?start=42 HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).await.unwrap();

        assert!(raw.starts_with("HTTP/1.1 200 OK\r\n"), "{raw}");
        assert!(
            raw.to_ascii_lowercase().contains("referrer-policy: origin"),
            "{raw}"
        );
        assert!(
            raw.contains("https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0&playsinline=1&start=42"),
            "{raw}"
        );

        let _ = tx.send(true);
        server.await.unwrap();
    }
}

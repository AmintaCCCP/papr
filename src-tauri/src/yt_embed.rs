//! Loopback-only HTTP bridge for embedded YouTube videos in the Tauri desktop app.
//!
//! In production Tauri builds on macOS (`WKWebView`) and Linux (`WebKitGTK`),
//! the main window loads from the custom `tauri://localhost` origin. WebKit
//! strips the `Referer` header on cross-origin requests from custom schemes to
//! `https://`, which causes YouTube's embedded player to reject playback with
//! **Error 153 ("Video player configuration error")**.
//!
//! Serving a tiny, locked-down wrapper page from `http://localhost:<ephemeral-port>`
//! (bound strictly to loopback on IPv4 `127.0.0.1` and best-effort IPv6 `[::1]`
//! so macOS `localhost` resolution connects immediately) with
//! `Referrer-Policy: origin` gives YouTube's inner iframe a valid HTTP
//! `Referer: http://localhost:<port>/` plus matching `origin` and
//! `widget_referrer` query parameters. The bridge validates the 11-character
//! video ID, enforces a strict CSP, blocks DNS rebinding via `Host` checks,
//! and relays allowlisted IFrame Player API `postMessage` commands (`listening`,
//! `seekTo`, `playVideo`, `pauseVideo`) for transcript jump-to-time.

use crate::error::{AppError, AppResult};
use crate::state::AppState;
use bytes::Bytes;
use http::{header, Method, Request, Response, StatusCode};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use std::convert::Infallible;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};

const MAX_CONNECTIONS: usize = 16;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
const YOUTUBE_EMBED_HOST: &str = "https://www.youtube.com";
const BRIDGE_CSP: &str = "default-src 'none'; frame-src https://www.youtube.com; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

pub struct YoutubeEmbedHandle {
    pub port: u16,
    shutdown: watch::Sender<bool>,
    join: Option<tauri::async_runtime::JoinHandle<()>>,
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
    path: &str,
    host: Option<&str>,
    port: u16,
) -> Response<Full<Bytes>> {
    if !is_allowed_host(host, port) {
        return plain_resp(StatusCode::FORBIDDEN, "Forbidden host");
    }
    if *method != Method::GET && *method != Method::HEAD {
        return plain_resp(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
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
    Ok(build_response(req.method(), req.uri().path(), host, port))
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

/// Lazily start (or reuse) the loopback HTTP embed bridge and return its origin
/// (`http://localhost:<port>`).
#[tauri::command]
pub async fn get_youtube_embed_origin(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<String> {
    {
        let guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.as_ref() {
            return Ok(format!("http://localhost:{}", handle.port));
        }
    }

    let _op = state.yt_embed_lock.lock().await;
    {
        let guard = state.yt_embed.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.as_ref() {
            return Ok(format!("http://localhost:{}", handle.port));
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
            shutdown: tx,
            join: Some(join),
        });
    }

    Ok(format!("http://localhost:{port}"))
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
}

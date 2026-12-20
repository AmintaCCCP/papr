//! MCP Streamable HTTP transport (`POST /mcp`, `GET /mcp` SSE, `DELETE /mcp`).
//!
//! Implements the Model Context Protocol Streamable HTTP specification
//! (`2025-03-26` / `2025-06-18`) on top of `hyper` 1 + `tokio`, reusing the exact
//! same JSON-RPC 2.0 dispatcher, tool handlers, and resource handlers as the
//! stdio transport in [`super`].
//!
//! Security defaults:
//! - Binds to loopback (`127.0.0.1`) by default.
//! - Enforces strict `Host` and `Origin` header validation to mitigate DNS
//!   rebinding attacks against localhost servers.

use super::{
    handle_value_message, jsonrpc_error, McpConfig, McpState, JSONRPC_INVALID_REQUEST,
    JSONRPC_PARSE_ERROR,
};
use crate::embeddings::EmbeddingManager;
use bytes::Bytes;
use http::header::{self, HeaderName, HeaderValue};
use http::{Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Either, Full, Limited};
use hyper::body::{Body, Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use rand::Rng;
use serde_json::Value;
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};

/// Default bind host (loopback only, per MCP HTTP security best practices).
pub const DEFAULT_HTTP_HOST: &str = "127.0.0.1";
/// Default TCP port for the local MCP Streamable HTTP server.
/// Sits directly above the mobile web server default port (`14320`).
pub const DEFAULT_HTTP_PORT: u16 = 14321;
/// Canonical Streamable HTTP endpoint path.
pub const MCP_PATH: &str = "/mcp";

const MCP_SESSION_ID_HEADER: &str = "mcp-session-id";
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 64;
const MAX_SESSIONS: usize = 128;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);
const BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);
const SSE_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(25);

/// Configuration for the MCP Streamable HTTP listener.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpHttpConfig {
    pub host: String,
    pub port: u16,
}

impl Default for McpHttpConfig {
    fn default() -> Self {
        Self {
            host: DEFAULT_HTTP_HOST.to_string(),
            port: DEFAULT_HTTP_PORT,
        }
    }
}

/// Format the canonical MCP Streamable HTTP endpoint URL for a host and port.
pub fn format_endpoint_url(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("http://[{trimmed}]:{port}{MCP_PATH}")
    } else {
        format!("http://{trimmed}:{port}{MCP_PATH}")
    }
}

/// Streaming response body for `GET /mcp` SSE connections.
struct SseBody {
    rx: mpsc::Receiver<Bytes>,
}

impl Body for SseBody {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(chunk)) => Poll::Ready(Some(Ok(Frame::data(chunk)))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

type RespBody = Either<Full<Bytes>, SseBody>;

struct SessionEntry {
    created_at: Instant,
    close_tx: watch::Sender<bool>,
}

struct HttpServerState {
    mcp: McpState,
    allowed_bind_host: String,
    sessions: Mutex<HashMap<String, SessionEntry>>,
}

impl HttpServerState {
    fn new(
        config: McpConfig,
        allowed_bind_host: String,
        embeddings: Option<Arc<EmbeddingManager>>,
    ) -> Self {
        Self {
            mcp: McpState::with_embeddings(config, embeddings),
            allowed_bind_host,
            sessions: Mutex::new(HashMap::new()),
        }
    }

    fn create_session(&self) -> String {
        let id = random_session_id();
        let (close_tx, _) = watch::channel(false);
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if sessions.len() >= MAX_SESSIONS {
            if let Some(oldest_key) = sessions
                .iter()
                .min_by_key(|(_, entry)| entry.created_at)
                .map(|(k, _)| k.clone())
            {
                if let Some(removed) = sessions.remove(&oldest_key) {
                    let _ = removed.close_tx.send(true);
                }
            }
        }
        sessions.insert(
            id.clone(),
            SessionEntry {
                created_at: Instant::now(),
                close_tx,
            },
        );
        id
    }

    fn has_session(&self, id: &str) -> bool {
        let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.contains_key(id)
    }

    fn session_close_rx(&self, id: &str) -> Option<watch::Receiver<bool>> {
        let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.get(id).map(|entry| entry.close_tx.subscribe())
    }

    fn delete_session(&self, id: &str) -> bool {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = sessions.remove(id) {
            let _ = entry.close_tx.send(true);
            true
        } else {
            false
        }
    }
}

/// A bound MCP Streamable HTTP server ready to accept connections.
pub struct BoundMcpHttpServer {
    listener: TcpListener,
    local_addr: SocketAddr,
    host_display: String,
    state: Arc<HttpServerState>,
}

impl BoundMcpHttpServer {
    /// Actual bound socket address (useful when binding with port `0`).
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Full HTTP endpoint URL (e.g. `http://127.0.0.1:14321/mcp`).
    pub fn endpoint_url(&self) -> String {
        format_endpoint_url(&self.host_display, self.local_addr.port())
    }

    /// Serve incoming HTTP connections until `shutdown` transitions to `true`.
    pub async fn serve(self, mut shutdown: watch::Receiver<bool>) -> Result<(), String> {
        let conn_slots = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
        let mut consecutive_errs: u32 = 0;

        loop {
            if *shutdown.borrow() {
                break;
            }
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                accept_res = self.listener.accept() => {
                    match accept_res {
                        Ok((stream, _peer)) => {
                            consecutive_errs = 0;
                            let permit = match conn_slots.clone().try_acquire_owned() {
                                Ok(permit) => permit,
                                Err(_) => {
                                    drop(stream);
                                    continue;
                                }
                            };
                            let io = TokioIo::new(stream);
                            let state = Arc::clone(&self.state);
                            let mut conn_shutdown = shutdown.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                let svc_shutdown = conn_shutdown.clone();
                                let svc = service_fn(move |req| {
                                    handle_http_request(
                                        Arc::clone(&state),
                                        svc_shutdown.clone(),
                                        req,
                                    )
                                });
                                let conn = http1::Builder::new()
                                    .timer(TokioTimer::new())
                                    .header_read_timeout(HEADER_READ_TIMEOUT)
                                    .serve_connection(io, svc);
                                tokio::select! {
                                    res = conn => {
                                        if let Err(err) = res {
                                            log::debug!("mcp http connection closed: {err}");
                                        }
                                    }
                                    _ = conn_shutdown.changed() => {}
                                }
                            });
                        }
                        Err(err) => {
                            consecutive_errs += 1;
                            log::warn!("mcp http accept error ({consecutive_errs}): {err}");
                            if consecutive_errs >= 8 {
                                return Err(format!("mcp http accept loop failed: {err}"));
                            }
                            tokio::time::sleep(Duration::from_millis(
                                50 * u64::from(consecutive_errs),
                            ))
                            .await;
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

/// Bind the MCP Streamable HTTP server without starting the accept loop yet.
pub async fn bind_http(
    config: McpConfig,
    http_config: &McpHttpConfig,
    embeddings: Option<Arc<EmbeddingManager>>,
) -> Result<BoundMcpHttpServer, String> {
    let host_trimmed = http_config.host.trim();
    if host_trimmed.is_empty() {
        return Err("MCP HTTP host must not be empty".to_string());
    }
    let bind_target = if host_trimmed.contains(':') && !host_trimmed.starts_with('[') {
        format!("[{host_trimmed}]:{}", http_config.port)
    } else {
        format!("{host_trimmed}:{}", http_config.port)
    };
    let listener = TcpListener::bind(&bind_target)
        .await
        .map_err(|e| format!("failed to bind {bind_target}: {e}"))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("failed to inspect local address: {e}"))?;
    // Keep the host the caller bound: `allowed_bind_host` is derived from the
    // same value, so showing the resolved IP for a hostname bind would hand
    // out a URL whose Host header the server itself rejects.
    let host_display = if host_trimmed.eq_ignore_ascii_case("localhost") {
        "localhost".to_string()
    } else {
        normalize_host_str(host_trimmed)
    };
    let state = Arc::new(HttpServerState::new(
        config,
        normalize_host_str(host_trimmed),
        embeddings,
    ));
    Ok(BoundMcpHttpServer {
        listener,
        local_addr,
        host_display,
        state,
    })
}

/// Convenience entry point for CLI: binds the HTTP server, invokes `on_ready`
/// with the listening URL, and serves until `Ctrl-C`.
pub async fn run_http(
    config: McpConfig,
    http_config: McpHttpConfig,
    on_ready: impl FnOnce(&str),
) -> Result<(), String> {
    let bound = bind_http(config, &http_config, None).await?;
    let url = bound.endpoint_url();
    on_ready(&url);

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = shutdown_tx.send(true);
    });
    bound.serve(shutdown_rx).await
}

// ───────────────────────────── HTTP Request Handling ─────────────────────────────

async fn handle_http_request(
    state: Arc<HttpServerState>,
    shutdown: watch::Receiver<bool>,
    req: Request<Incoming>,
) -> Result<Response<RespBody>, Infallible> {
    // 1. Validate Host and Origin headers against DNS rebinding.
    if let Err(msg) = validate_host_header(&req, &state.allowed_bind_host) {
        return Ok(plain_error(StatusCode::FORBIDDEN, msg, None));
    }
    let allowed_origin = match validate_origin_header(&req, &state.allowed_bind_host) {
        Ok(origin) => origin,
        Err(msg) => return Ok(plain_error(StatusCode::FORBIDDEN, msg, None)),
    };

    // 2. Route path check.
    let path = req.uri().path();
    if path != MCP_PATH && path != "/mcp/" {
        return Ok(plain_error(
            StatusCode::NOT_FOUND,
            "Not found. MCP Streamable HTTP endpoint is served at /mcp.",
            allowed_origin.as_deref(),
        ));
    }

    let resp = match *req.method() {
        Method::OPTIONS => handle_options(allowed_origin.as_deref()),
        Method::POST => handle_post(&state, req, allowed_origin.as_deref()).await,
        Method::GET => handle_get(&state, shutdown, req, allowed_origin.as_deref()),
        Method::DELETE => handle_delete(&state, &req, allowed_origin.as_deref()),
        _ => method_not_allowed(allowed_origin.as_deref()),
    };
    Ok(resp)
}

fn handle_options(allowed_origin: Option<&str>) -> Response<RespBody> {
    let mut builder = Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header(header::ALLOW, "POST, GET, DELETE, OPTIONS");
    if let Some(origin) = allowed_origin {
        builder = apply_cors_headers(builder, origin);
    }
    builder
        .body(Either::Left(Full::new(Bytes::new())))
        .expect("valid OPTIONS response")
}

async fn handle_post(
    state: &HttpServerState,
    req: Request<Incoming>,
    allowed_origin: Option<&str>,
) -> Response<RespBody> {
    // Verify Content-Type is application/json (allowing charset parameter).
    let content_type = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let media_type = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if media_type != "application/json" {
        return plain_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Content-Type must be application/json",
            allowed_origin,
        );
    }

    let accept_header = req
        .headers()
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let incoming_session_id = req
        .headers()
        .get(MCP_SESSION_ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    // If the client supplied an Mcp-Session-Id, validate it before reading/dispatching.
    if let Some(ref sid) = incoming_session_id {
        if !state.has_session(sid) {
            return json_response(
                StatusCode::NOT_FOUND,
                &jsonrpc_error(
                    Value::Null,
                    JSONRPC_INVALID_REQUEST,
                    "Unknown or expired MCP session ID",
                ),
                None,
                allowed_origin,
            );
        }
    }

    let collected = match tokio::time::timeout(
        BODY_READ_TIMEOUT,
        Limited::new(req.into_body(), MAX_BODY_BYTES).collect(),
    )
    .await
    {
        Ok(Ok(c)) => c.to_bytes(),
        Ok(Err(_)) => {
            return plain_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Request body too large or unreadable",
                allowed_origin,
            );
        }
        Err(_) => {
            return plain_error(
                StatusCode::REQUEST_TIMEOUT,
                "Timed out reading request body",
                allowed_origin,
            );
        }
    };

    let raw_str = match std::str::from_utf8(&collected) {
        Ok(s) => s,
        Err(e) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &jsonrpc_error(
                    Value::Null,
                    JSONRPC_PARSE_ERROR,
                    format!("Request body is not valid UTF-8: {e}"),
                ),
                None,
                allowed_origin,
            );
        }
    };

    let payload: Value = match serde_json::from_str(raw_str) {
        Ok(v) => v,
        Err(e) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &jsonrpc_error(
                    Value::Null,
                    JSONRPC_PARSE_ERROR,
                    format!("Invalid JSON: {e}"),
                ),
                None,
                allowed_origin,
            );
        }
    };

    // Support both single JSON-RPC message objects and JSON-RPC batch arrays.
    let (is_batch, messages) = match payload {
        Value::Array(arr) => {
            if arr.is_empty() {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &jsonrpc_error(
                        Value::Null,
                        JSONRPC_INVALID_REQUEST,
                        "JSON-RPC batch must not be empty",
                    ),
                    None,
                    allowed_origin,
                );
            }
            (true, arr)
        }
        other => (false, vec![other]),
    };

    let mut responses = Vec::new();
    let mut new_session_id: Option<String> = None;

    for msg in &messages {
        let is_init = msg
            .as_object()
            .and_then(|o| o.get("method").and_then(Value::as_str))
            == Some("initialize")
            && msg.as_object().and_then(|o| o.get("id")).is_some();

        if let Some(resp) = handle_value_message(&state.mcp, msg).await {
            if is_init && resp.get("error").is_none() && incoming_session_id.is_none() {
                new_session_id = Some(state.create_session());
            }
            responses.push(resp);
        }
    }

    let response_session_id = new_session_id.as_deref().or(incoming_session_id.as_deref());

    // Notification-only payloads receive 202 Accepted with no body per MCP Streamable HTTP.
    if responses.is_empty() {
        let mut builder = Response::builder().status(StatusCode::ACCEPTED);
        if let Some(sid) = response_session_id {
            builder = apply_session_header(builder, sid);
        }
        if let Some(origin) = allowed_origin {
            builder = apply_cors_headers(builder, origin);
        }
        return builder
            .body(Either::Left(Full::new(Bytes::new())))
            .expect("valid 202 response");
    }

    if wants_sse_only(&accept_header) {
        let mut sse_payload = String::new();
        for resp in &responses {
            if let Ok(line) = serde_json::to_string(resp) {
                sse_payload.push_str("event: message\ndata: ");
                sse_payload.push_str(&line);
                sse_payload.push_str("\n\n");
            }
        }
        let mut builder = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-cache");
        if let Some(sid) = response_session_id {
            builder = apply_session_header(builder, sid);
        }
        if let Some(origin) = allowed_origin {
            builder = apply_cors_headers(builder, origin);
        }
        return builder
            .body(Either::Left(Full::new(Bytes::from(sse_payload))))
            .expect("valid SSE response");
    }

    let body_value = if is_batch {
        Value::Array(responses)
    } else {
        responses.into_iter().next().unwrap_or(Value::Null)
    };
    json_response(
        StatusCode::OK,
        &body_value,
        response_session_id,
        allowed_origin,
    )
}

fn handle_get(
    state: &HttpServerState,
    mut shutdown: watch::Receiver<bool>,
    req: Request<Incoming>,
    allowed_origin: Option<&str>,
) -> Response<RespBody> {
    let accept = req
        .headers()
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !accept.to_ascii_lowercase().contains("text/event-stream") {
        return method_not_allowed(allowed_origin);
    }

    let session_close_rx = if let Some(sid) = req
        .headers()
        .get(MCP_SESSION_ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match state.session_close_rx(sid) {
            Some(rx) => Some(rx),
            None => {
                return plain_error(
                    StatusCode::NOT_FOUND,
                    "Unknown or expired MCP session ID",
                    allowed_origin,
                );
            }
        }
    } else {
        None
    };

    let (tx, rx) = mpsc::channel::<Bytes>(8);
    tokio::spawn(async move {
        if tx
            .send(Bytes::from_static(b": connected\n\n"))
            .await
            .is_err()
        {
            return;
        }
        let mut interval = tokio::time::interval(SSE_KEEPALIVE_INTERVAL);
        interval.tick().await; // consume immediate first tick
        let mut session_rx = session_close_rx;

        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                _ = async {
                    if let Some(ref mut srx) = session_rx {
                        let _ = srx.changed().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    break;
                }
                _ = interval.tick() => {
                    if tx.send(Bytes::from_static(b": keepalive\n\n")).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache");
    if let Some(origin) = allowed_origin {
        builder = apply_cors_headers(builder, origin);
    }
    builder
        .body(Either::Right(SseBody { rx }))
        .expect("valid SSE stream response")
}

fn handle_delete(
    state: &HttpServerState,
    req: &Request<Incoming>,
    allowed_origin: Option<&str>,
) -> Response<RespBody> {
    let Some(sid) = req
        .headers()
        .get(MCP_SESSION_ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return plain_error(
            StatusCode::BAD_REQUEST,
            "Missing Mcp-Session-Id header",
            allowed_origin,
        );
    };

    if !state.delete_session(sid) {
        return plain_error(
            StatusCode::NOT_FOUND,
            "Unknown or expired MCP session ID",
            allowed_origin,
        );
    }

    let mut builder = Response::builder().status(StatusCode::NO_CONTENT);
    if let Some(origin) = allowed_origin {
        builder = apply_cors_headers(builder, origin);
    }
    builder
        .body(Either::Left(Full::new(Bytes::new())))
        .expect("valid DELETE response")
}

// ───────────────────────────── Security & Header Helpers ─────────────────────────────

fn normalize_host_str(host: &str) -> String {
    let trimmed = host.trim();
    let stripped = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    stripped.to_ascii_lowercase()
}

fn is_loopback_host(host: &str) -> bool {
    let h = normalize_host_str(host);
    if h == "localhost" {
        return true;
    }
    h.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn is_unspecified_host(host: &str) -> bool {
    let h = normalize_host_str(host);
    h.parse::<IpAddr>().is_ok_and(|ip| ip.is_unspecified())
}

fn extract_host_without_port(raw_host: &str) -> Option<String> {
    let trimmed = raw_host.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        let end = rest.find(']')?;
        let ipv6 = &rest[..end];
        let after = &rest[end + 1..];
        if !after.is_empty() && !after.starts_with(':') {
            return None;
        }
        return Some(ipv6.to_ascii_lowercase());
    }
    if let Some((host, port)) = trimmed.rsplit_once(':') {
        if port.chars().all(|c| c.is_ascii_digit()) && !port.is_empty() {
            return Some(host.to_ascii_lowercase());
        }
    }
    Some(trimmed.to_ascii_lowercase())
}

fn is_host_allowed(candidate_host: &str, allowed_bind_host: &str) -> bool {
    if is_loopback_host(candidate_host) {
        return true;
    }
    if is_unspecified_host(allowed_bind_host) {
        // Wildcard bind: a browser may reach the socket via any literal IP
        // (e.g. the LAN address), but an attacker-controlled hostname is a
        // DNS-rebinding vector and must be rejected.
        return normalize_host_str(candidate_host).parse::<IpAddr>().is_ok();
    }
    !is_loopback_host(allowed_bind_host) && normalize_host_str(candidate_host) == allowed_bind_host
}

fn validate_host_header(
    req: &Request<Incoming>,
    allowed_bind_host: &str,
) -> Result<(), &'static str> {
    let raw_host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .ok_or("Missing Host header")?;
    let host = extract_host_without_port(raw_host).ok_or("Invalid Host header")?;
    if !is_host_allowed(&host, allowed_bind_host) {
        return Err("Forbidden Host header (DNS rebinding protection)");
    }
    Ok(())
}

fn validate_origin_header(
    req: &Request<Incoming>,
    allowed_bind_host: &str,
) -> Result<Option<String>, &'static str> {
    let Some(raw_origin) = req.headers().get(header::ORIGIN) else {
        return Ok(None);
    };
    let origin_str = raw_origin
        .to_str()
        .map_err(|_| "Invalid Origin header")?
        .trim();
    if origin_str.is_empty() || origin_str.eq_ignore_ascii_case("null") {
        return Err("Forbidden Origin header");
    }
    let parsed = url::Url::parse(origin_str).map_err(|_| "Forbidden Origin header")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Forbidden Origin scheme");
    }
    let host = parsed.host_str().ok_or("Forbidden Origin host")?;
    if !is_host_allowed(host, allowed_bind_host) {
        return Err("Forbidden Origin header (localhost only)");
    }
    Ok(Some(origin_str.to_string()))
}

fn wants_sse_only(accept: &str) -> bool {
    let lower = accept.to_ascii_lowercase();
    lower.contains("text/event-stream")
        && !lower.contains("application/json")
        && !lower.contains("*/*")
}

fn random_session_id() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill(&mut bytes);
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn apply_session_header(
    builder: http::response::Builder,
    session_id: &str,
) -> http::response::Builder {
    if let Ok(val) = HeaderValue::from_str(session_id) {
        builder.header(HeaderName::from_static(MCP_SESSION_ID_HEADER), val)
    } else {
        builder
    }
}

fn apply_cors_headers(builder: http::response::Builder, origin: &str) -> http::response::Builder {
    let mut b = builder
        .header(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            "POST, GET, DELETE, OPTIONS",
        )
        .header(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
        )
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Mcp-Session-Id, MCP-Protocol-Version",
        )
        .header(header::VARY, "Origin");
    if let Ok(val) = HeaderValue::from_str(origin) {
        b = b.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    b
}

fn json_response(
    status: StatusCode,
    value: &Value,
    session_id: Option<&str>,
    allowed_origin: Option<&str>,
) -> Response<RespBody> {
    let bytes = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8");
    if let Some(sid) = session_id {
        builder = apply_session_header(builder, sid);
    }
    if let Some(origin) = allowed_origin {
        builder = apply_cors_headers(builder, origin);
    }
    builder
        .body(Either::Left(Full::new(Bytes::from(bytes))))
        .expect("valid JSON response")
}

fn plain_error(
    status: StatusCode,
    message: &str,
    allowed_origin: Option<&str>,
) -> Response<RespBody> {
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8");
    if let Some(origin) = allowed_origin {
        builder = apply_cors_headers(builder, origin);
    }
    builder
        .body(Either::Left(Full::new(Bytes::from(message.to_string()))))
        .expect("valid plain error response")
}

fn method_not_allowed(allowed_origin: Option<&str>) -> Response<RespBody> {
    let mut builder = Response::builder()
        .status(StatusCode::METHOD_NOT_ALLOWED)
        .header(header::ALLOW, "POST, GET, DELETE, OPTIONS")
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8");
    if let Some(origin) = allowed_origin {
        builder = apply_cors_headers(builder, origin);
    }
    builder
        .body(Either::Left(Full::new(Bytes::from_static(
            b"Method not allowed",
        ))))
        .expect("valid 405 response")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{self, NewArticle};
    use crate::models::SourceType;
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "papr-mcp-http-unit-{prefix}-{}-{seq}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn seed_test_db(dir: &TempDir) -> (PathBuf, i64) {
        let db_path = dir.path.join("papr.db");
        let conn = db::open(&db_path).unwrap();
        let feed_id = db::insert_feed(
            &conn,
            "https://example.com/feed.xml",
            Some("https://example.com"),
            "Rust Weekly",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        db::upsert_article(
            &conn,
            feed_id,
            &NewArticle {
                guid: "http-1".into(),
                url: Some("https://example.com/http-1".into()),
                title: "Streamable HTTP MCP in Rust".into(),
                author: Some("Alice".into()),
                summary: None,
                content_html: Some("<p>Streamable HTTP works cleanly over localhost.</p>".into()),
                body_text: "Streamable HTTP works cleanly over localhost.".into(),
                image_url: None,
                published_at: Some("2026-06-20T10:00:00Z".into()),
                enclosures: vec![],
                ..Default::default()
            },
            false,
            &[],
        )
        .unwrap();
        let article_id: i64 = conn
            .query_row("SELECT id FROM articles WHERE guid = 'http-1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        (db_path, article_id)
    }

    async fn spawn_server(
        db_path: PathBuf,
        read_only: bool,
    ) -> (String, watch::Sender<bool>, tokio::task::JoinHandle<()>) {
        let models_dir = db_path.parent().unwrap().join("models");
        let bound = bind_http(
            McpConfig {
                db_path,
                models_dir,
                read_only,
            },
            &McpHttpConfig {
                host: DEFAULT_HTTP_HOST.to_string(),
                port: 0,
            },
            None,
        )
        .await
        .unwrap();
        let url = bound.endpoint_url();
        let (tx, rx) = watch::channel(false);
        let handle = tokio::spawn(async move {
            let _ = bound.serve(rx).await;
        });
        (url, tx, handle)
    }

    #[test]
    fn host_and_origin_helpers_block_dns_rebinding() {
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("::1"));
        assert!(is_loopback_host("[::1]"));
        assert!(!is_loopback_host("evil.example"));

        assert_eq!(
            extract_host_without_port("127.0.0.1:14321").as_deref(),
            Some("127.0.0.1")
        );
        assert_eq!(
            extract_host_without_port("localhost:14321").as_deref(),
            Some("localhost")
        );
        assert_eq!(
            extract_host_without_port("[::1]:14321").as_deref(),
            Some("::1")
        );

        assert!(is_host_allowed("127.0.0.1", "127.0.0.1"));
        assert!(is_host_allowed("localhost", "127.0.0.1"));
        assert!(!is_host_allowed("evil.example", "127.0.0.1"));
        assert_eq!(
            format_endpoint_url("127.0.0.1", 14321),
            "http://127.0.0.1:14321/mcp"
        );
        assert_eq!(format_endpoint_url("::1", 14321), "http://[::1]:14321/mcp");
    }

    #[tokio::test]
    async fn http_initialize_tools_resources_and_session_lifecycle() {
        let dir = TempDir::new("lifecycle");
        let (db_path, article_id) = seed_test_db(&dir);
        let (url, shutdown_tx, handle) = spawn_server(db_path, true).await;
        let client = reqwest::Client::new();

        // 1. initialize -> 200 OK + Mcp-Session-Id
        let init_resp = client
            .post(&url)
            .header("Accept", "application/json, text/event-stream")
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-03-26", "capabilities": {} }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(init_resp.status(), reqwest::StatusCode::OK);
        let session_id = init_resp
            .headers()
            .get("mcp-session-id")
            .expect("initialize must return Mcp-Session-Id")
            .to_str()
            .unwrap()
            .to_string();
        assert_eq!(session_id.len(), 32);
        let init_json: Value = init_resp.json().await.unwrap();
        assert_eq!(init_json["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init_json["result"]["serverInfo"]["name"], "papr");

        // 2. notifications/initialized -> 202 Accepted
        let notif_resp = client
            .post(&url)
            .header("Mcp-Session-Id", &session_id)
            .json(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/initialized"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(notif_resp.status(), reqwest::StatusCode::ACCEPTED);

        // 3. tools/list -> read-only tools only
        let tools_resp: Value = client
            .post(&url)
            .header("Mcp-Session-Id", &session_id)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/list",
                "params": {}
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let tool_names: Vec<&str> = tools_resp["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(tool_names.contains(&"list_articles"));
        assert!(tool_names.contains(&"read_article"));
        assert!(!tool_names.contains(&"mark_articles"));

        // 4. tools/call -> read_article
        let call_resp: Value = client
            .post(&url)
            .header("Mcp-Session-Id", &session_id)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "read_article",
                    "arguments": { "id": article_id }
                }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(call_resp["result"]["isError"], json!(false));
        let text = call_resp["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("Streamable HTTP MCP in Rust"));

        // 5. write tool rejected in read-only mode
        let write_resp: Value = client
            .post(&url)
            .header("Mcp-Session-Id", &session_id)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "mark_articles",
                    "arguments": { "state": "read", "ids": [article_id] }
                }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(write_resp["error"]["code"], json!(-32001));

        // 6. SSE response when Accept requests text/event-stream only
        let sse_resp = client
            .post(&url)
            .header("Mcp-Session-Id", &session_id)
            .header("Accept", "text/event-stream")
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "ping",
                "params": {}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(sse_resp.status(), reqwest::StatusCode::OK);
        assert!(sse_resp
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("text/event-stream"));
        let sse_body = sse_resp.text().await.unwrap();
        assert!(sse_body.contains("event: message\ndata: "));
        assert!(sse_body.contains("\"id\":5"));

        // 7. DELETE /mcp terminates the session, subsequent call returns 404
        let del_resp = client
            .delete(&url)
            .header("Mcp-Session-Id", &session_id)
            .send()
            .await
            .unwrap();
        assert_eq!(del_resp.status(), reqwest::StatusCode::NO_CONTENT);

        let after_del = client
            .post(&url)
            .header("Mcp-Session-Id", &session_id)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "ping"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(after_del.status(), reqwest::StatusCode::NOT_FOUND);

        let _ = shutdown_tx.send(true);
        let _ = handle.await;
    }

    #[tokio::test]
    async fn http_rejects_invalid_origin_and_host_headers() {
        let dir = TempDir::new("security");
        let (db_path, _) = seed_test_db(&dir);
        let (url, shutdown_tx, handle) = spawn_server(db_path, true).await;
        let client = reqwest::Client::new();

        // External Origin -> 403 Forbidden
        let bad_origin = client
            .post(&url)
            .header("Origin", "https://evil.example")
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "ping"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_origin.status(), reqwest::StatusCode::FORBIDDEN);

        // Null Origin -> 403 Forbidden
        let null_origin = client
            .post(&url)
            .header("Origin", "null")
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "ping"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(null_origin.status(), reqwest::StatusCode::FORBIDDEN);

        // Valid localhost Origin -> 200 OK with CORS echo
        let ok_origin = client
            .post(&url)
            .header("Origin", "http://localhost:5173")
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "ping"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_origin.status(), reqwest::StatusCode::OK);
        assert_eq!(
            ok_origin
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("http://localhost:5173")
        );

        // Spoofed Host header -> 403 Forbidden
        let bad_host = client
            .post(&url)
            .header("Host", "evil.example:14321")
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "ping"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_host.status(), reqwest::StatusCode::FORBIDDEN);

        let _ = shutdown_tx.send(true);
        let _ = handle.await;
    }

    #[tokio::test]
    async fn http_allow_writes_executes_mark_articles() {
        let dir = TempDir::new("writes");
        let (db_path, article_id) = seed_test_db(&dir);
        let (url, shutdown_tx, handle) = spawn_server(db_path.clone(), false).await;
        let client = reqwest::Client::new();

        let resp: Value = client
            .post(&url)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "mark_articles",
                    "arguments": { "state": "read", "ids": [article_id] }
                }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(resp["result"]["isError"], json!(false));

        let conn = db::open_reader(&db_path).unwrap();
        let detail = db::get_article(&conn, article_id).unwrap();
        assert!(detail.is_read);

        let _ = shutdown_tx.send(true);
        let _ = handle.await;
    }
}

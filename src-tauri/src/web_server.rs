//! Local LAN HTTP server for the mobile web / iOS PWA client.
//!
//! Serves a self-contained mobile SPA (`src-tauri/mobile-web/`) plus a token-
//! authenticated JSON API backed directly by the desktop app's `AppState`.
//! Pairing uses a short-lived one-time code (`?pair=...`) exchanged for a
//! bearer/cookie session; ordinary `/api/*` routes never accept URL query
//! credentials. Mutations emit `"mobile-sync"` to the desktop webview.
//!
//! Transport is deliberately plaintext HTTP on the local network: a random
//! LAN address cannot present a certificate the phone already trusts, and iOS
//! refuses to install a service worker on an untrusted origin anyway. Read the
//! session token as a bearer credential — pair only on networks you trust, and
//! the server is meant to be stopped when not in use. Consequently there is no
//! service-worker/offline mode; "Add to Home Screen" gets the standalone UI
//! from the manifest only.

use crate::ai_pipelines::{
    self, dedup_patch_job, BriefingOutcome, BriefingRequest, DedupAiPolicy, DedupRequest,
    DedupRunGuard, DedupSink, TranslateBudgetPolicy, TranslateOutcome, TranslateRequest,
};
use crate::commands::{
    extract_fulltext_with_state, load_ai_config, mark_all_read, mark_read, mark_starred,
    referer_candidates, summary_system_prompt, summary_user_turn, translate_target_lang, IMAGE_UA,
    MAX_IMAGE_BYTES,
};
use crate::error::{AppError, AppResult};
use crate::integrations::{run_integration_with_state, IntegrationConfig};
use crate::models::{AiBriefing, ArticleQuery};
use crate::state::{AppState, DedupWebJob, DedupWebPhase};
use crate::{ai, db};
use bytes::Bytes;
use http::{header, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
#[cfg(not(unix))]
use std::net::UdpSocket;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::net::TcpListener;
use tokio::sync::watch;

pub const DEFAULT_PORT: u16 = 14320;
const MAX_JSON_BODY_BYTES: usize = 64 * 1024;
const PAIR_CODE_TTL: Duration = Duration::from_secs(600);
const MAX_IMAGE_REDIRECTS: usize = 5;
/// Concurrent connections kept alive for the phone; extra sockets are dropped
/// immediately instead of piling up tasks inside the desktop process.
const MAX_CONNECTIONS: usize = 64;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);
const BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);

static NEXT_SERVER_ID: AtomicU64 = AtomicU64::new(1);

const INDEX_HTML: &str = include_str!("../mobile-web/index.html");
const STYLES_CSS: &str = include_str!("../mobile-web/styles.css");
const APP_JS: &str = include_str!("../mobile-web/app.js");
const MANIFEST_JSON: &str = include_str!("../mobile-web/manifest.webmanifest");
const ICON_SVG: &str = include_str!("../icons/papr-icon.svg");
const APPLE_TOUCH_ICON_PNG: &[u8] = include_bytes!("../icons/128x128@2x.png");
const ICON_128_PNG: &[u8] = include_bytes!("../icons/128x128.png");
const ICON_512_PNG: &[u8] = include_bytes!("../icons/icon.png");

pub struct WebServerHandle {
    pub id: u64,
    pub port: u16,
    pub token: String,
    pub pair_code: std::sync::Mutex<Option<(String, Instant)>>,
    shutdown: watch::Sender<bool>,
    join: Option<tauri::async_runtime::JoinHandle<()>>,
}

/// Loopback-only HTTP server dedicated to serving cached offline podcast audio
/// with HTTP Range-request support so desktop `PlayerBar` can seek offline
/// episodes even when the LAN mobile web server is disabled.
pub struct LocalMediaServerHandle {
    pub port: u16,
    pub token: String,
    _shutdown: watch::Sender<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebServerStatus {
    pub running: bool,
    pub port: u16,
    pub token: Option<String>,
    pub url: Option<String>,
    pub urls: Vec<String>,
    pub pair_code_expires_in_secs: Option<u64>,
}

pub(crate) fn read_saved_port(conn: &rusqlite::Connection) -> u16 {
    db::get_setting(conn, "web_server_port")
        .ok()
        .flatten()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p >= 1024)
        .unwrap_or(DEFAULT_PORT)
}

fn random_code(len: usize) -> String {
    const CHARSET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
    let mut rng = rand::thread_rng();
    (0..len)
        .map(|_| CHARSET[rng.gen_range(0..CHARSET.len())] as char)
        .collect()
}

fn ensure_web_token(conn: &rusqlite::Connection) -> AppResult<String> {
    if let Ok(Some(t)) = db::get_setting(conn, "web_server_token") {
        let trimmed = t.trim();
        if trimmed.len() >= 12 {
            return Ok(trimmed.to_string());
        }
    }
    let token = random_code(20);
    db::set_setting(conn, "web_server_token", &token)?;
    Ok(token)
}

fn is_rfc1918(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

fn is_virtual_tun(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    (a == 198 && (b == 18 || b == 19)) || (a == 100 && (64..=127).contains(&b))
}

fn is_virtual_iface_name(name: &str) -> bool {
    const PREFIXES: [&str; 10] = [
        "lo", "utun", "tun", "tap", "awdl", "llw", "bridge", "docker", "veth", "wg",
    ];
    PREFIXES.iter().any(|p| name.starts_with(p))
}

#[cfg(unix)]
fn detect_lan_ips() -> Vec<String> {
    let mut primary = Vec::new();
    let mut secondary = Vec::new();

    unsafe {
        let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut ifap) == 0 && !ifap.is_null() {
            let mut cur = ifap;
            while !cur.is_null() {
                let ifa = &*cur;
                cur = ifa.ifa_next;
                let flags = ifa.ifa_flags as i32;
                if (flags & libc::IFF_UP) == 0
                    || (flags & libc::IFF_RUNNING) == 0
                    || (flags & libc::IFF_LOOPBACK) != 0
                    || ifa.ifa_addr.is_null()
                {
                    continue;
                }
                if i32::from((*ifa.ifa_addr).sa_family) != libc::AF_INET {
                    continue;
                }
                let name = if ifa.ifa_name.is_null() {
                    ""
                } else {
                    std::ffi::CStr::from_ptr(ifa.ifa_name)
                        .to_str()
                        .unwrap_or("")
                };
                if is_virtual_iface_name(name) {
                    continue;
                }
                let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                if ip.is_loopback()
                    || ip.is_unspecified()
                    || ip.is_link_local()
                    || is_virtual_tun(ip)
                {
                    continue;
                }
                let s = ip.to_string();
                if is_rfc1918(ip) {
                    if !primary.contains(&s) {
                        primary.push(s);
                    }
                } else if !secondary.contains(&s) {
                    secondary.push(s);
                }
            }
            libc::freeifaddrs(ifap);
        }
    }

    primary.extend(secondary);
    if primary.is_empty() {
        primary.push("127.0.0.1".to_string());
    }
    primary
}

#[cfg(not(unix))]
fn detect_lan_ips() -> Vec<String> {
    let probes = [
        "192.168.1.1:80",
        "192.168.0.1:80",
        "10.0.0.1:80",
        "172.16.0.1:80",
        "8.8.8.8:80",
    ];
    let mut rfc1918 = Vec::new();
    let mut other = Vec::new();

    for target in probes {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(addr) = sock.local_addr() {
                    if let IpAddr::V4(v4) = addr.ip() {
                        if v4.is_loopback() || v4.is_unspecified() || v4.is_link_local() {
                            continue;
                        }
                        let s = v4.to_string();
                        if is_rfc1918(v4) {
                            if !rfc1918.contains(&s) {
                                rfc1918.push(s);
                            }
                        } else if !is_virtual_tun(v4) && !other.contains(&s) {
                            other.push(s);
                        }
                    }
                }
            }
        }
    }

    rfc1918.extend(other);
    if rfc1918.is_empty() {
        rfc1918.push("127.0.0.1".to_string());
    }
    rfc1918
}

fn active_pair_code(slot: &Option<(String, Instant)>, now: Instant) -> Option<(String, u64)> {
    slot.as_ref().and_then(|(code, exp)| {
        let remaining = exp.checked_duration_since(now)?;
        if remaining.is_zero() {
            return None;
        }
        let secs = remaining.as_secs().max(1);
        Some((code.clone(), secs))
    })
}

fn mint_pair_code(slot: &mut Option<(String, Instant)>, now: Instant) -> (String, u64) {
    let code = random_code(12);
    *slot = Some((code.clone(), now + PAIR_CODE_TTL));
    (code, PAIR_CODE_TTL.as_secs())
}

fn build_status(
    running: bool,
    port: u16,
    token: Option<String>,
    pair_code: Option<(String, u64)>,
) -> WebServerStatus {
    if !running {
        return WebServerStatus {
            running: false,
            port,
            token: None,
            url: None,
            urls: Vec::new(),
            pair_code_expires_in_secs: None,
        };
    }
    let (code_opt, expires_in) = match pair_code {
        Some((code, secs)) => (Some(code), Some(secs)),
        None => (None, None),
    };
    let urls: Vec<String> = detect_lan_ips()
        .into_iter()
        .map(|ip| match &code_opt {
            Some(code) => format!("http://{ip}:{port}/?pair={code}"),
            None => format!("http://{ip}:{port}/"),
        })
        .collect();
    let url = urls.first().cloned();
    WebServerStatus {
        running: true,
        port,
        token,
        url,
        urls,
        pair_code_expires_in_secs: expires_in,
    }
}

/// Start (or reuse) the server. Caller MUST hold `state.web_server_lock`.
pub(crate) async fn start_server_locked(app: &AppHandle, port: u16) -> AppResult<WebServerStatus> {
    let state = app.state::<AppState>();

    {
        let guard = state.web_server.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref() {
            if existing.port == port {
                let mut pc = existing.pair_code.lock().unwrap_or_else(|e| e.into_inner());
                let now = Instant::now();
                let pair =
                    active_pair_code(&pc, now).unwrap_or_else(|| mint_pair_code(&mut pc, now));
                return Ok(build_status(
                    true,
                    port,
                    Some(existing.token.clone()),
                    Some(pair),
                ));
            }
        }
    }

    // Bind the new port BEFORE tearing down any existing listener so a bind
    // failure (e.g. port already in use) keeps the old server running.
    let addr: SocketAddr = ([0, 0, 0, 0], port).into();
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| AppError::other(format!("Failed to bind port {port}: {e}")))?;

    let token = state.db.write(ensure_web_token).await?;
    let pair_code = random_code(12);

    // Commit the "started" intent BEFORE switching listeners: if the write
    // fails, the new socket is dropped, the old server (if any) keeps serving
    // and saved state still matches what is actually running.
    state
        .db
        .write_mut(move |conn| -> AppResult<()> {
            let tx = conn.transaction()?;
            db::set_setting(&tx, "web_server_enabled", "1")?;
            db::set_setting(&tx, "web_server_port", &port.to_string())?;
            tx.commit()?;
            Ok(())
        })
        .await?;

    stop_server_await(app).await;

    let server_id = NEXT_SERVER_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, mut rx) = watch::channel(false);
    let app_clone = app.clone();
    let token_clone = token.clone();
    let conn_slots = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));

    let join = tauri::async_runtime::spawn(async move {
        let mut consecutive_errs: u32 = 0;
        loop {
            tokio::select! {
                changed = rx.changed() => {
                    if changed.is_err() || *rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    match accept_res {
                        Ok((stream, _)) => {
                            consecutive_errs = 0;
                            let permit = match conn_slots.clone().try_acquire_owned() {
                                Ok(permit) => permit,
                                Err(_) => {
                                    log::debug!(
                                        "mobile web connection limit reached; dropping socket"
                                    );
                                    drop(stream);
                                    continue;
                                }
                            };
                            let io = TokioIo::new(stream);
                            let app_req = app_clone.clone();
                            let tok_req = token_clone.clone();
                            let mut conn_rx = rx.clone();
                            tauri::async_runtime::spawn(async move {
                                let _permit = permit; // released when the connection ends
                                let svc = service_fn(move |req| {
                                    handle_request(app_req.clone(), tok_req.clone(), req)
                                });
                                let conn = http1::Builder::new()
                                    // hyper requires a timer before it accepts any
                                    // timeout; without one, setting a timeout panics
                                    // on the first connection.
                                    .timer(hyper_util::rt::TokioTimer::new())
                                    .header_read_timeout(HEADER_READ_TIMEOUT)
                                    .serve_connection(io, svc);
                                tokio::select! {
                                    res = conn => {
                                        if let Err(err) = res {
                                            log::debug!("mobile web connection closed: {err}");
                                        }
                                    }
                                    _ = conn_rx.changed() => {}
                                }
                            });
                        }
                        Err(err) => {
                            consecutive_errs += 1;
                            log::warn!("mobile web accept error ({consecutive_errs}): {err}");
                            if consecutive_errs >= 8 {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(50 * u64::from(consecutive_errs))).await;
                        }
                    }
                }
            }
        }
        // Clear stale handle only if it still belongs to this listener instance.
        let st = app_clone.state::<AppState>();
        let mut guard = st.web_server.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|h| h.id == server_id) {
            guard.take();
        }
        log::info!("mobile web server on port {port} stopped");
    });

    {
        let mut guard = state.web_server.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(WebServerHandle {
            id: server_id,
            port,
            token: token.clone(),
            pair_code: std::sync::Mutex::new(Some((
                pair_code.clone(),
                Instant::now() + PAIR_CODE_TTL,
            ))),
            shutdown: tx,
            join: Some(join),
        });
    }

    Ok(build_status(
        true,
        port,
        Some(token),
        Some((pair_code, PAIR_CODE_TTL.as_secs())),
    ))
}

async fn stop_server_await(app: &AppHandle) {
    let handle = {
        let state = app.state::<AppState>();
        let mut guard = state.web_server.lock().unwrap_or_else(|e| e.into_inner());
        guard.take()
    };
    if let Some(mut h) = handle {
        let _ = h.shutdown.send(true);
        if let Some(join) = h.join.take() {
            let _ = join.await;
        }
    }
}

pub fn stop_server_sync(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut guard = state.web_server.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(h) = guard.take() {
        let _ = h.shutdown.send(true);
    }
}

#[tauri::command]
pub async fn web_server_status(state: State<'_, AppState>) -> AppResult<WebServerStatus> {
    let running = {
        let guard = state.web_server.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|h| {
            let pc = h.pair_code.lock().unwrap_or_else(|e| e.into_inner());
            let pair = active_pair_code(&pc, Instant::now());
            (h.port, h.token.clone(), pair)
        })
    };
    if let Some((port, token, pair)) = running {
        return Ok(build_status(true, port, Some(token), pair));
    }
    let port = state.db.read(read_saved_port).await;
    Ok(build_status(false, port, None, None))
}

#[tauri::command]
pub async fn web_server_refresh_pair_code(
    state: State<'_, AppState>,
) -> AppResult<WebServerStatus> {
    let _op = state.web_server_lock.lock().await;
    let refreshed = {
        let guard = state.web_server.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|h| {
            let mut pc = h.pair_code.lock().unwrap_or_else(|e| e.into_inner());
            let pair = mint_pair_code(&mut pc, Instant::now());
            (h.port, h.token.clone(), pair)
        })
    };
    if let Some((port, token, pair)) = refreshed {
        return Ok(build_status(true, port, Some(token), Some(pair)));
    }
    let port = state.db.read(read_saved_port).await;
    Ok(build_status(false, port, None, None))
}

#[tauri::command]
pub async fn web_server_start(
    app: AppHandle,
    state: State<'_, AppState>,
    port: Option<u16>,
) -> AppResult<WebServerStatus> {
    let port = port.filter(|&p| p >= 1024).unwrap_or(DEFAULT_PORT);
    let _op = state.web_server_lock.lock().await;
    start_server_locked(&app, port).await
}

#[tauri::command]
pub async fn web_server_stop(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<WebServerStatus> {
    let _op = state.web_server_lock.lock().await;
    // Persist the disabled flag first: if that write fails we return an error
    // and leave the server running, so runtime and saved state still agree —
    // the next launch will not silently reopen a server the user stopped.
    state
        .db
        .write(|conn| db::set_setting(conn, "web_server_enabled", "0"))
        .await?;
    stop_server_await(&app).await;
    let port = state.db.read(read_saved_port).await;
    Ok(build_status(false, port, None, None))
}

// ─────────────────────────── Security helpers ───────────────────────────

fn ct_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

fn extract_cookie_token(req: &Request<Incoming>) -> Option<String> {
    let cookie = req.headers().get(header::COOKIE)?.to_str().ok()?;
    for part in cookie.split(';') {
        let trimmed = part.trim();
        if let Some(val) = trimmed.strip_prefix("papr_token=") {
            return Some(val.to_string());
        }
    }
    None
}

fn is_authorized(req: &Request<Incoming>, expected: &str) -> bool {
    if let Some(auth) = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(bearer) = auth.strip_prefix("Bearer ") {
            if ct_eq(bearer.trim(), expected) {
                return true;
            }
        }
    }
    if let Some(cookie_tok) = extract_cookie_token(req) {
        if ct_eq(cookie_tok.trim(), expected) {
            return true;
        }
    }
    false
}

fn consume_pair_code(app: &AppHandle, code: &str) -> bool {
    let state = app.state::<AppState>();
    let guard = state.web_server.lock().unwrap_or_else(|e| e.into_inner());
    let Some(handle) = guard.as_ref() else {
        return false;
    };
    let mut pc = handle.pair_code.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((expected, exp)) = pc.as_ref() {
        if Instant::now() < *exp && ct_eq(code.trim(), expected) {
            *pc = None;
            return true;
        }
    }
    false
}

fn is_global_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            !v4.is_loopback()
                && !v4.is_private()
                && !v4.is_link_local()
                && !v4.is_multicast()
                && !v4.is_broadcast()
                && !v4.is_unspecified()
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 192 && b == 0)
        }
        IpAddr::V6(v6) => {
            // `::ffff:127.0.0.1` and friends are loopback/private in disguise;
            // judge them by the embedded IPv4 address, not by IPv6 flags.
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_global_ip(IpAddr::V4(v4));
            }
            let seg0 = v6.segments()[0];
            !v6.is_loopback()
                && !v6.is_multicast()
                && !v6.is_unspecified()
                && (seg0 & 0xfe00) != 0xfc00
                && (seg0 & 0xffc0) != 0xfe80
        }
    }
}

fn validate_resolved_addrs(addrs: &[SocketAddr]) -> Result<(), std::io::Error> {
    if addrs.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "No addresses resolved for image host",
        ));
    }
    for addr in addrs {
        if !is_global_ip(addr.ip()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "Resolved private IP blocked",
            ));
        }
    }
    Ok(())
}

/// Custom DNS resolver for the shared LAN image-proxy client that rejects
/// empty answers and any non-global IP (loopback, private, link-local, CGNAT,
/// IPv4-mapped IPv6) before hyper opens a socket.
struct PublicDnsResolver;

impl reqwest::dns::Resolve for PublicDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                .collect();
            validate_resolved_addrs(&addrs)
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;
            let iter: reqwest::dns::Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

fn shared_image_client() -> AppResult<&'static reqwest::Client> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    let res = CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            // `PublicDnsResolver` only validates DNS answers resolved inside
            // this process; an HTTP proxy from the environment would re-resolve
            // the host elsewhere, so proxied images must connect directly.
            .no_proxy()
            .cookie_store(false)
            .dns_resolver(Arc::new(PublicDnsResolver))
            .build()
            .map_err(|e| format!("image client: {e}"))
    });
    match res {
        Ok(client) => Ok(client),
        Err(msg) => Err(AppError::other(msg.clone())),
    }
}

/// Validates that an image URL uses `http`/`https`, is not a local hostname,
/// and (for literal IPs, which bypass `reqwest::dns::Resolve` in hyper) refers
/// to a globally routable IP address.
fn validate_public_url(raw: &str) -> AppResult<url::Url> {
    let parsed = url::Url::parse(raw).map_err(|_| AppError::other("Invalid image URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::other("Unsupported image URL scheme"));
    }
    match parsed.host() {
        None => return Err(AppError::other("Image URL missing host")),
        Some(url::Host::Ipv4(v4)) => {
            if !is_global_ip(IpAddr::V4(v4)) {
                return Err(AppError::other("Private IP image URL blocked"));
            }
        }
        Some(url::Host::Ipv6(v6)) => {
            if !is_global_ip(IpAddr::V6(v6)) {
                return Err(AppError::other("Private IP image URL blocked"));
            }
        }
        Some(url::Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if lower == "localhost" || lower.ends_with(".localhost") || lower.ends_with(".local") {
                return Err(AppError::other("Localhost image URL blocked"));
            }
        }
    }
    Ok(parsed)
}

/// SSRF-safe image proxy fetch: disables automatic redirects, validates each
/// hop URL before sending through a shared `reqwest::Client` whose DNS
/// resolver pins to globally routable IPs, and streams chunks up to
/// `MAX_IMAGE_BYTES`.
async fn fetch_public_image_bytes(raw_url: &str, page_url: Option<&str>) -> AppResult<Vec<u8>> {
    let client = shared_image_client()?;
    fetch_public_image_bytes_with_client(client, raw_url, page_url).await
}

async fn fetch_public_image_bytes_with_client(
    client: &reqwest::Client,
    raw_url: &str,
    page_url: Option<&str>,
) -> AppResult<Vec<u8>> {
    let mut current_url = raw_url.to_string();
    for _hop in 0..=MAX_IMAGE_REDIRECTS {
        let parsed = validate_public_url(&current_url)?;

        let mut redirected_to: Option<String> = None;
        let mut last_err = AppError::code("badImageUrl");
        for referer in referer_candidates(parsed.as_str(), page_url) {
            let mut req = client.get(parsed.as_str()).header("User-Agent", IMAGE_UA);
            if let Some(r) = &referer {
                req = req.header("Referer", r.as_str());
            }
            let mut resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    last_err = e.into();
                    break;
                }
            };
            if resp.status().is_redirection() {
                let loc = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| AppError::other("Redirect missing Location"))?;
                let next = parsed
                    .join(loc)
                    .map_err(|_| AppError::other("Invalid redirect URL"))?;
                redirected_to = Some(next.to_string());
                break;
            }
            if !resp.status().is_success() {
                last_err = AppError::other(format!("HTTP {}", resp.status()));
                continue;
            }
            if resp.content_length().is_some_and(|n| n > MAX_IMAGE_BYTES) {
                return Err(AppError::code("imageTooLarge"));
            }
            let mut buf = Vec::new();
            while let Some(chunk) = resp.chunk().await? {
                if buf.len() as u64 + chunk.len() as u64 > MAX_IMAGE_BYTES {
                    return Err(AppError::code("imageTooLarge"));
                }
                buf.extend_from_slice(&chunk);
            }
            return Ok(buf);
        }

        if let Some(next_url) = redirected_to {
            current_url = next_url;
            continue;
        }
        return Err(last_err);
    }
    Err(AppError::other("Too many image redirects"))
}

// ─────────────────────────── HTTP routing ───────────────────────────

type Resp = Response<Full<Bytes>>;

fn text_resp(status: StatusCode, content_type: &str, body: impl Into<Bytes>) -> Resp {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-cache")
        // The page is served over plain HTTP on a LAN; keep the full URL (which
        // older `?token=` stable links still carry) out of any Referer header.
        .header("Referrer-Policy", "no-referrer")
        .body(Full::new(body.into()))
        .unwrap()
}

fn asset_resp(content_type: &str, body: impl Into<Bytes>, cache: &str) -> Resp {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, cache)
        .body(Full::new(body.into()))
        .unwrap()
}

fn json_resp<T: Serialize>(status: StatusCode, value: &T) -> Resp {
    let bytes = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(bytes)))
        .unwrap()
}

fn json_resp_with_etag<T: Serialize>(status: StatusCode, value: &T, etag: &str) -> Resp {
    let bytes = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::ETAG, etag)
        .body(Full::new(Bytes::from(bytes)))
        .unwrap()
}

fn not_modified_resp(etag: &str) -> Resp {
    Response::builder()
        .status(StatusCode::NOT_MODIFIED)
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::ETAG, etag)
        .body(Full::new(Bytes::new()))
        .unwrap()
}

fn bootstrap_etag(rev_token: &str) -> String {
    format!("W/\"b-{rev_token}\"")
}

fn articles_etag(
    rev_token: &str,
    kind: Option<&str>,
    value: Option<i64>,
    unread_only: bool,
    search: Option<&str>,
    limit: i64,
    offset: i64,
) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x100000001b3);
    };
    mix(kind.unwrap_or("").as_bytes());
    mix(&value.unwrap_or(i64::MIN).to_le_bytes());
    mix(&[u8::from(unread_only)]);
    mix(search.unwrap_or("").as_bytes());
    mix(&limit.to_le_bytes());
    mix(&offset.to_le_bytes());
    format!("W/\"a-{rev_token}-{hash:016x}\"")
}

fn normalize_etag(tag: &str) -> &str {
    let trimmed = tag.trim();
    trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
        .unwrap_or(trimmed)
}

/// Weak ETag comparison per RFC 9110 §13.1.2.
fn etag_matches(if_none_match: Option<&str>, current_etag: &str) -> bool {
    let Some(header_val) = if_none_match else {
        return false;
    };
    let target = normalize_etag(current_etag);
    header_val.split(',').any(|candidate| {
        let c = candidate.trim();
        c == "*" || normalize_etag(c) == target
    })
}

async fn serve_bootstrap(db: &db::DbPool, if_none_match: Option<&str>) -> Resp {
    let rev_token = db.revision_token();
    let etag = bootstrap_etag(&rev_token);
    if etag_matches(if_none_match, &etag) {
        return not_modified_resp(&etag);
    }
    match api_bootstrap_from_pool(db).await {
        Ok(v) => json_resp_with_etag(StatusCode::OK, &v, &etag),
        Err(e) => err_resp(e),
    }
}

async fn serve_articles(
    db: &db::DbPool,
    params: &HashMap<String, String>,
    if_none_match: Option<&str>,
) -> Resp {
    let kind = params.get("kind").map(String::as_str);
    let value = params.get("value").and_then(|s| s.parse::<i64>().ok());
    let unread_only = params
        .get("unreadOnly")
        .map(|s| s == "true" || s == "1")
        .unwrap_or(false);
    let search = params
        .get("search")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let limit = params
        .get("limit")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(40)
        .clamp(1, 100);
    let offset = params
        .get("offset")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);

    let rev_token = db.revision_token();
    let etag = articles_etag(
        &rev_token,
        kind,
        value,
        unread_only,
        search.as_deref(),
        limit,
        offset,
    );
    if etag_matches(if_none_match, &etag) {
        return not_modified_resp(&etag);
    }

    let query = build_article_query(kind, value);
    match db
        .read(move |conn| {
            db::list_articles(
                conn,
                &query,
                unread_only,
                search.as_deref(),
                false,
                limit,
                offset,
            )
        })
        .await
    {
        Ok(list) => json_resp_with_etag(StatusCode::OK, &list, &etag),
        Err(e) => err_resp(e),
    }
}

async fn serve_highlights(db: &db::DbPool, params: &HashMap<String, String>) -> Resp {
    let limit = params
        .get("limit")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(50)
        .clamp(1, 200);
    let offset = params
        .get("offset")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    // Cursor form `<createdAt>|<id>` (from the last item of the previous
    // page): stable when rows are deleted between requests, unlike `offset`.
    let cursor = params.get("cursor").and_then(|raw| {
        let (created_at, id) = raw.rsplit_once('|')?;
        let id = id.parse::<i64>().ok()?;
        if created_at.is_empty() {
            return None;
        }
        Some((created_at.to_string(), id))
    });
    if let Some((created_at, before_id)) = cursor {
        return match db
            .read(move |conn| {
                db::list_all_highlights_cursor(conn, limit, Some((&created_at, before_id)))
            })
            .await
        {
            Ok(list) => json_resp(StatusCode::OK, &list),
            Err(e) => err_resp(e),
        };
    }
    match db
        .read(move |conn| db::list_all_highlights_page(conn, limit, offset))
        .await
    {
        Ok(list) => json_resp(StatusCode::OK, &list),
        Err(e) => err_resp(e),
    }
}

async fn serve_article_highlights(db: &db::DbPool, article_id: i64) -> Resp {
    match db
        .read(move |conn| {
            if !db::article_exists(conn, article_id)? {
                return Ok(None);
            }
            Ok(Some(db::list_highlights(conn, article_id)?))
        })
        .await
    {
        Ok(Some(list)) => json_resp(StatusCode::OK, &list),
        Ok(None) => json_resp(
            StatusCode::NOT_FOUND,
            &json!({ "error": "article not found" }),
        ),
        Err(e) => err_resp(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutPlaybackPositionBody {
    position_secs: f64,
    #[serde(default)]
    duration_secs: Option<f64>,
    #[serde(default)]
    updated_at: Option<i64>,
}

async fn serve_get_playback_position(db: &db::DbPool, article_id: i64) -> Resp {
    match db
        .read(move |conn| {
            if !db::article_exists(conn, article_id)? {
                return Ok(None);
            }
            Ok(Some(db::get_playback_position(conn, article_id)?))
        })
        .await
    {
        Ok(Some(pos)) => json_resp(StatusCode::OK, &json!({ "position": pos })),
        Ok(None) => json_resp(
            StatusCode::NOT_FOUND,
            &json!({ "error": "article not found" }),
        ),
        Err(e) => err_resp(e),
    }
}

async fn serve_put_playback_position(
    db: &db::DbPool,
    article_id: i64,
    body: PutPlaybackPositionBody,
) -> (bool, Resp) {
    if !body.position_secs.is_finite() || body.position_secs < 0.0 {
        return (
            false,
            json_resp(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "invalid playback position" }),
            ),
        );
    }
    let ts = body.updated_at.unwrap_or_else(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    });
    match db
        .write(move |conn| {
            db::upsert_playback_position(
                conn,
                article_id,
                body.position_secs,
                body.duration_secs,
                ts,
            )
        })
        .await
    {
        Ok(pos) => (true, json_resp(StatusCode::OK, &json!({ "position": pos }))),
        Err(e) => (false, err_resp(e)),
    }
}

fn err_resp(err: AppError) -> Resp {
    let msg = err.to_string();
    let status = if msg.contains("articleChanged") {
        StatusCode::CONFLICT
    } else if msg.to_ascii_lowercase().contains("not found") {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::BAD_REQUEST
    };
    json_resp(status, &json!({ "error": msg }))
}

fn parse_query_params(raw: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(q) = raw else { return map };
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let mut it = pair.splitn(2, '=');
        let k = it.next().unwrap_or("");
        let v = it.next().unwrap_or("");
        let dk = percent_encoding::percent_decode_str(k)
            .decode_utf8_lossy()
            .to_string();
        let dv = percent_encoding::percent_decode_str(v)
            .decode_utf8_lossy()
            .to_string();
        map.insert(dk, dv);
    }
    map
}

async fn read_json_body<T: for<'de> Deserialize<'de>>(
    req: Request<Incoming>,
) -> Result<T, AppError> {
    let is_json = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|ct| ct.to_ascii_lowercase().starts_with("application/json"))
        .unwrap_or(false);
    if !is_json {
        return Err(AppError::other("Content-Type must be application/json"));
    }
    let collected = tokio::time::timeout(
        BODY_READ_TIMEOUT,
        Limited::new(req.into_body(), MAX_JSON_BODY_BYTES).collect(),
    )
    .await
    .map_err(|_| AppError::other("read body: timed out"))?
    .map_err(|e| AppError::other(format!("read body: {e}")))?;
    let bytes = collected.to_bytes();
    if bytes.is_empty() {
        serde_json::from_slice(b"{}").map_err(|e| AppError::other(format!("invalid json: {e}")))
    } else {
        serde_json::from_slice(&bytes).map_err(|e| AppError::other(format!("invalid json: {e}")))
    }
}

fn build_article_query(kind: Option<&str>, value: Option<i64>) -> ArticleQuery {
    match kind.unwrap_or("unread") {
        "all" => ArticleQuery::All,
        "starred" => ArticleQuery::Starred,
        "readLater" => ArticleQuery::ReadLater,
        "feed" => ArticleQuery::Feed(value.unwrap_or(0)),
        "folder" => ArticleQuery::Folder(value.unwrap_or(0)),
        "tag" => ArticleQuery::Tag(value.unwrap_or(0)),
        "topic" => ArticleQuery::Topic(value.unwrap_or(0)),
        "aiDedup" => ArticleQuery::AiDedup,
        _ => ArticleQuery::Unread,
    }
}

fn sniff_image_mime(bytes: &[u8], url: &str) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.starts_with(b"BM") {
        "image/bmp"
    } else if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
        "image/x-icon"
    } else if bytes.len() >= 12 && &bytes[4..12] == b"ftypavif" {
        "image/avif"
    } else {
        let trimmed = std::str::from_utf8(&bytes[..bytes.len().min(256)])
            .unwrap_or("")
            .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if trimmed.starts_with("<svg")
            || trimmed.starts_with("<?xml")
            || url.to_ascii_lowercase().contains(".svg")
        {
            "image/svg+xml"
        } else {
            "application/octet-stream"
        }
    }
}

// ─────────────────────────── AI dedup over the LAN ───────────────────────────

/// Map the mobile `articleParams` shape to an `ArticleQuery` — the same filter
/// the article list uses, so "dedup this view" means the view on screen.
fn dedup_query(kind: Option<&str>, value: Option<i64>) -> ArticleQuery {
    build_article_query(kind, value)
}

/// `dedupAlreadyRunning` → 409 (a run is in flight); everything else is a
/// bad request.
fn dedup_err_resp(err: AppError) -> Resp {
    let status = match err.code_str() {
        "dedupAlreadyRunning" => StatusCode::CONFLICT,
        _ => StatusCode::BAD_REQUEST,
    };
    json_resp(
        status,
        &json!({ "error": err.to_string(), "code": err.code_str() }),
    )
}

/// Start a dedup run and return its id. Returns as soon as the job is
/// registered — the pipeline runs on a spawned task.
async fn dedup_start(
    app: &AppHandle,
    kind: Option<&str>,
    value: Option<i64>,
    consent: bool,
) -> AppResult<String> {
    // The LAN surface exports full article text to the configured LLM provider,
    // so a run requires an explicit per-run consent flag from the client (the
    // mobile UI sets it when the user taps the dedup button). A missing flag is
    // a silent export, not a default.
    if !consent {
        return Err(AppError::code("aiConsentRequired"));
    }
    let state = app.state::<AppState>();
    let query = dedup_query(kind, value);
    // The consent flag above is only what the *client* claims. The LAN token is
    // long-lived and may sit in a phone's home-screen shortcut, so a stolen or
    // shared token must not be enough to export article text: the desktop owner
    // has to switch this on first (Settings → Mobile Web → "Allow AI dedup").
    // Off by default — the safe default is no export.
    let allowed = state
        .db
        .read(|conn| {
            db::get_setting(conn, "lan_dedup_enabled")
                .ok()
                .flatten()
                .is_some_and(|v| v == "1")
        })
        .await;
    if !allowed {
        return Err(AppError::code("dedupDisabledOnLan"));
    }
    // Saved / read-later / AI-digest views are user curation, never dedup
    // fodder (same rule as the desktop command).
    if matches!(
        query,
        ArticleQuery::Starred | ArticleQuery::ReadLater | ArticleQuery::AiDedup
    ) {
        // Same stable code as the desktop command, so both frontends localise it.
        return Err(AppError::code("dedupUnsupportedScope"));
    }
    // Single-flight, shared with the desktop command: whichever surface starts
    // a run first wins and the other gets a 409.
    if state
        .dedup_running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err(AppError::code("dedupAlreadyRunning"));
    }
    let run_id = random_code(24);
    let cancel = Arc::new(papr_core::ai::CancelSignal::new());
    {
        let mut job = state
            .dedup_web_job
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *job = Some(DedupWebJob {
            run_id: run_id.clone(),
            cancel: Arc::clone(&cancel),
            phase: DedupWebPhase::Scanning,
            candidate_count: 0,
            cluster_count: 0,
            done_clusters: 0,
            merged_clusters: 0,
            merged_source_count: 0,
            failed_count: 0,
            first_merged_article_id: None,
            error_code: None,
        });
    }

    let app_task = app.clone();
    let run_id_task = run_id.clone();
    let guard = DedupRunGuard(Arc::clone(&state.dedup_running));
    tauri::async_runtime::spawn(async move {
        let _guard = guard; // releases the lock when this task ends, however it ends
        let result =
            dedup_run_web(app_task.clone(), run_id_task.clone(), query, cancel.clone()).await;
        let state = app_task.state::<AppState>();
        match result {
            Ok(()) => {}
            Err(e) => {
                // A cancellation that surfaces as an error reads as cancelled,
                // not failed — the user pressed the button.
                let cancelled = cancel.is_cancelled();
                dedup_patch_job(&state, &run_id_task, |job| {
                    job.phase = if cancelled {
                        DedupWebPhase::Cancelled
                    } else {
                        DedupWebPhase::Error
                    };
                    if !cancelled {
                        job.error_code = Some(e.code_str().to_string());
                    }
                });
            }
        }
        // Dropping `_guard` releases the single-flight lock.
    });
    Ok(run_id)
}

fn dedup_status(app: &AppHandle, run_id: &str) -> Option<Value> {
    let state = app.state::<AppState>();
    let job = state
        .dedup_web_job
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let job = job.as_ref().filter(|j| j.run_id == run_id)?;
    Some(json!({
        "phase": job.phase.as_str(),
        "candidateCount": job.candidate_count,
        "clusterCount": job.cluster_count,
        "doneClusters": job.done_clusters,
        "mergedClusters": job.merged_clusters,
        "mergedSourceCount": job.merged_source_count,
        "failedCount": job.failed_count,
        "firstMergedArticleId": job.first_merged_article_id,
        "errorCode": job.error_code,
    }))
}

/// The run body. Delegates to the shared hybrid pipeline via
/// [`crate::ai_pipelines::run_dedup`] so desktop and web execute the exact
/// same Stage 0.5 pre-clustering, batched Stage 1 (`AiTaskKind::DedupCluster`),
/// concurrent Stage 2 (`AiTaskKind::DedupMerge`), budget checks, and usage
/// recording.
async fn dedup_run_web(
    app: AppHandle,
    run_id: String,
    query: ArticleQuery,
    cancel: Arc<papr_core::ai::CancelSignal>,
) -> AppResult<()> {
    ai_pipelines::run_dedup(
        &app,
        DedupRequest {
            run_id,
            query,
            window_hours: None,
            cancel,
            policy: DedupAiPolicy::UiBudgeted {
                bypass_budget_once: false,
            },
            sink: DedupSink::Web,
        },
    )
    .await
}

/// Map the mobile view filter to the scope arguments the briefing writer
/// accepts. Only All / Unread / Starred / Folder / Feed make sense as a
/// briefing scope; everything else (tag, topic, AI dedup) falls back to All.
fn briefing_scope(query: &ArticleQuery) -> (Option<i64>, Option<i64>, bool, bool) {
    match query {
        ArticleQuery::Folder(id) => (Some(*id), None, false, false),
        ArticleQuery::Feed(id) => (None, Some(*id), false, false),
        ArticleQuery::Unread => (None, None, true, false),
        ArticleQuery::Starred => (None, None, false, true),
        _ => (None, None, false, false),
    }
}

/// Bound a user-supplied scope label before it reaches the prompt and the DB.
fn clamp_scope_label(raw: Option<&str>) -> String {
    let s = raw.unwrap_or("").trim();
    if s.is_empty() {
        return "All".to_string();
    }
    s.chars().take(80).collect()
}

async fn api_list_briefings(app: &AppHandle) -> AppResult<Vec<AiBriefing>> {
    let state = app.state::<AppState>();
    state.db.read(|conn| db::list_ai_briefings(conn, 40)).await
}

/// Generate and persist one briefing without streaming to the client. The LAN
/// client shows a busy state and renders the stored markdown when the call
/// returns. Routing, budget and usage use the same path as the desktop command.
async fn api_generate_briefing(
    app: &AppHandle,
    days: i64,
    kind: Option<&str>,
    value: Option<i64>,
    scope_label: Option<&str>,
) -> AppResult<AiBriefing> {
    let (folder_id, feed_id, unread_only, starred_only) =
        briefing_scope(&build_article_query(kind, value));
    let outcome = ai_pipelines::run_briefing(
        app,
        BriefingRequest {
            days,
            folder_id,
            feed_id,
            unread_only,
            starred_only,
            scope_label: clamp_scope_label(scope_label),
            bypass_budget_once: false,
            cancel: None,
            as_of_utc: None,
            schedule_id: None,
            scheduled_date: None,
        },
        |_tok| true,
    )
    .await?;
    match outcome {
        BriefingOutcome::Saved(saved) => Ok(saved),
        BriefingOutcome::Incomplete => Err(AppError::code("aiIncompleteResponse")),
        BriefingOutcome::Empty | BriefingOutcome::Cancelled => {
            Err(AppError::code("aiEmptyResponse"))
        }
        BriefingOutcome::StreamError(e) => Err(e),
    }
}

async fn handle_request(
    app: AppHandle,
    expected_token: String,
    req: Request<Incoming>,
) -> Result<Resp, hyper::Error> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let params = parse_query_params(req.uri().query());
    let if_none_match = req
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    if method == Method::GET {
        match path.as_str() {
            "/" | "/index.html" => {
                return Ok(text_resp(
                    StatusCode::OK,
                    "text/html; charset=utf-8",
                    INDEX_HTML,
                ));
            }
            "/styles.css" => {
                return Ok(text_resp(
                    StatusCode::OK,
                    "text/css; charset=utf-8",
                    STYLES_CSS,
                ))
            }
            "/app.js" => {
                return Ok(text_resp(
                    StatusCode::OK,
                    "application/javascript; charset=utf-8",
                    APP_JS,
                ))
            }
            "/manifest.webmanifest" => {
                return Ok(asset_resp(
                    "application/manifest+json; charset=utf-8",
                    MANIFEST_JSON,
                    "no-cache",
                ))
            }
            "/apple-touch-icon.png" => {
                return Ok(asset_resp(
                    "image/png",
                    APPLE_TOUCH_ICON_PNG,
                    "public, max-age=86400",
                ))
            }
            "/icon-128.png" => {
                return Ok(asset_resp(
                    "image/png",
                    ICON_128_PNG,
                    "public, max-age=86400",
                ))
            }
            "/icon-512.png" => {
                return Ok(asset_resp(
                    "image/png",
                    ICON_512_PNG,
                    "public, max-age=86400",
                ))
            }
            "/icon.svg" => {
                return Ok(asset_resp(
                    "image/svg+xml",
                    ICON_SVG,
                    "public, max-age=86400",
                ))
            }
            _ => {}
        }
    }

    // One-time pairing code exchange -> returns long-lived token + sets HttpOnly cookie
    if method == Method::POST && path == "/api/pair" {
        #[derive(Deserialize)]
        struct Body {
            code: String,
        }
        return Ok(match read_json_body::<Body>(req).await {
            Ok(b) if consume_pair_code(&app, &b.code) => Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-store")
                .header(
                    header::SET_COOKIE,
                    format!("papr_token={expected_token}; Path=/; HttpOnly; SameSite=Lax"),
                )
                .body(Full::new(Bytes::from(
                    serde_json::to_vec(&json!({ "token": expected_token })).unwrap(),
                )))
                .unwrap(),
            Ok(_) => json_resp(
                StatusCode::UNAUTHORIZED,
                &json!({ "error": "Invalid or expired pairing code" }),
            ),
            Err(e) => err_resp(e),
        });
    }

    // All other /api/* endpoints require Bearer header or HttpOnly cookie (never URL query params)
    if path.starts_with("/api/") && !is_authorized(&req, &expected_token) {
        return Ok(json_resp(
            StatusCode::UNAUTHORIZED,
            &json!({ "error": "Unauthorized" }),
        ));
    }

    let resp = match (method.clone(), path.as_str()) {
        // ── Auth check / cookie sync ──
        (Method::POST, "/api/auth") => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .header(
                header::SET_COOKIE,
                format!("papr_token={expected_token}; Path=/; HttpOnly; SameSite=Lax"),
            )
            .body(Full::new(Bytes::from_static(b"{\"ok\":true}")))
            .unwrap(),

        // ── Bootstrap ──
        (Method::GET, "/api/bootstrap") => {
            let state = app.state::<AppState>();
            serve_bootstrap(&state.db, if_none_match.as_deref()).await
        }

        // ── Articles list ──
        (Method::GET, "/api/articles") => {
            let state = app.state::<AppState>();
            serve_articles(&state.db, &params, if_none_match.as_deref()).await
        }

        // ── Mark all read ──
        (Method::POST, "/api/articles/mark-all-read") => {
            #[derive(Deserialize)]
            struct Body {
                kind: Option<String>,
                value: Option<i64>,
            }
            match read_json_body::<Body>(req).await {
                Ok(b) => {
                    let q = build_article_query(b.kind.as_deref(), b.value);
                    match mark_all_read(app.clone(), q).await {
                        Ok(ids) => {
                            let _ = app.emit("mobile-sync", ());
                            json_resp(StatusCode::OK, &json!({ "count": ids.len() }))
                        }
                        Err(e) => err_resp(e),
                    }
                }
                Err(e) => err_resp(e),
            }
        }

        // ── Image proxy (SSRF-safe + SVG sandboxed + private cache) ──
        (Method::GET, "/api/image") => {
            let Some(url) = params.get("url").cloned().filter(|u| !u.is_empty()) else {
                return Ok(text_resp(
                    StatusCode::BAD_REQUEST,
                    "text/plain",
                    "missing url",
                ));
            };
            let page_url = params.get("pageUrl").cloned();
            match fetch_public_image_bytes(&url, page_url.as_deref()).await {
                Ok(bytes) => {
                    let mime = sniff_image_mime(&bytes, &url);
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, mime)
                        .header(header::CACHE_CONTROL, "private, max-age=86400")
                        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                        .header(
                            header::CONTENT_SECURITY_POLICY,
                            "default-src 'none'; sandbox",
                        )
                        .body(Full::new(Bytes::from(bytes)))
                        .unwrap()
                }
                Err(_) => text_resp(StatusCode::BAD_GATEWAY, "text/plain", "Image fetch failed"),
            }
        }

        // ── AI dedup (LAN): start / status / cancel ──
        (Method::POST, "/api/dedup/start") => {
            #[derive(Deserialize)]
            struct Body {
                kind: Option<String>,
                value: Option<i64>,
                #[serde(default)]
                consent: bool,
            }
            match read_json_body::<Body>(req).await {
                Ok(b) => match dedup_start(&app, b.kind.as_deref(), b.value, b.consent).await {
                    Ok(run_id) => json_resp(StatusCode::OK, &json!({ "runId": run_id })),
                    Err(e) => dedup_err_resp(e),
                },
                Err(e) => err_resp(e),
            }
        }
        (Method::GET, "/api/dedup/status") => {
            let Some(run_id) = params.get("runId").filter(|s| !s.is_empty()) else {
                return Ok(json_resp(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "missing runId" }),
                ));
            };
            match dedup_status(&app, run_id) {
                Some(v) => json_resp(StatusCode::OK, &v),
                None => json_resp(StatusCode::NOT_FOUND, &json!({ "error": "unknown runId" })),
            }
        }
        (Method::POST, "/api/dedup/cancel") => {
            #[derive(Deserialize)]
            struct Body {
                #[serde(rename = "runId")]
                run_id: String,
            }
            match read_json_body::<Body>(req).await {
                Ok(b) => {
                    let state = app.state::<AppState>();
                    let cancel = {
                        let job = state
                            .dedup_web_job
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        job.as_ref()
                            .filter(|j| j.run_id == b.run_id)
                            .map(|j| Arc::clone(&j.cancel))
                    };
                    match cancel {
                        Some(sig) => {
                            sig.cancel();
                            json_resp(StatusCode::OK, &json!({ "ok": true }))
                        }
                        None => {
                            json_resp(StatusCode::NOT_FOUND, &json!({ "error": "unknown runId" }))
                        }
                    }
                }
                Err(e) => err_resp(e),
            }
        }

        // ── AI briefings (history + generate + schedules/gaps/backfill) ──
        (Method::GET, "/api/briefings") => match api_list_briefings(&app).await {
            Ok(list) => json_resp(StatusCode::OK, &list),
            Err(e) => err_resp(e),
        },
        (Method::GET, "/api/briefings/schedules") => {
            let state = app.state::<AppState>();
            match state.db.read(db::list_briefing_schedules).await {
                Ok(schedules) => json_resp(StatusCode::OK, &schedules),
                Err(e) => err_resp(e),
            }
        }
        (Method::GET, "/api/briefings/gaps") => {
            match crate::briefing_scheduler::list_missed_gaps(&app).await {
                Ok(gaps) => json_resp(StatusCode::OK, &gaps),
                Err(e) => err_resp(e),
            }
        }
        (Method::POST, "/api/briefings/backfill-gaps") => {
            #[derive(Deserialize, Default)]
            struct Body {
                #[serde(rename = "scheduleId")]
                schedule_id: Option<i64>,
            }
            let schedule_id = read_json_body::<Body>(req)
                .await
                .ok()
                .and_then(|b| b.schedule_id);
            match crate::briefing_scheduler::run_manual_backfill(&app, schedule_id).await {
                Ok(runs) => json_resp(StatusCode::OK, &json!({ "runs": runs })),
                Err(e) => err_resp(e),
            }
        }
        (Method::POST, "/api/briefings/generate") => {
            #[derive(Deserialize)]
            struct Body {
                #[serde(default)]
                days: Option<i64>,
                kind: Option<String>,
                value: Option<i64>,
                #[serde(rename = "scopeLabel")]
                scope_label: Option<String>,
            }
            match read_json_body::<Body>(req).await {
                Ok(b) => match api_generate_briefing(
                    &app,
                    b.days.unwrap_or(1),
                    b.kind.as_deref(),
                    b.value,
                    b.scope_label.as_deref(),
                )
                .await
                {
                    Ok(saved) => json_resp(StatusCode::OK, &json!({ "briefing": saved })),
                    Err(e) => err_resp(e),
                },
                Err(e) => err_resp(e),
            }
        }

        // ── Highlights (read-only) ──
        (Method::GET, "/api/highlights") => {
            let state = app.state::<AppState>();
            serve_highlights(&state.db, &params).await
        }

        // ── Dynamic /api/articles/:id... routes ──
        _ if path.starts_with("/api/articles/") => {
            handle_article_route(app, method, &path, req).await
        }

        _ => text_resp(StatusCode::NOT_FOUND, "text/plain", "Not Found"),
    };

    Ok(resp)
}

async fn handle_article_route(
    app: AppHandle,
    method: Method,
    path: &str,
    req: Request<Incoming>,
) -> Resp {
    let rest = &path["/api/articles/".len()..];
    let mut parts = rest.splitn(2, '/');
    let Ok(id) = parts.next().unwrap_or("").parse::<i64>() else {
        return text_resp(StatusCode::BAD_REQUEST, "text/plain", "invalid article id");
    };
    let action = parts.next();

    match (method, action) {
        (Method::GET, None) => {
            let state = app.state::<AppState>();
            match state
                .db
                .read(move |conn| -> AppResult<_> {
                    let detail = db::get_article(conn, id)?;
                    let summary: Option<String> = conn
                        .query_row("SELECT summary FROM articles WHERE id = ?1", [id], |r| {
                            r.get(0)
                        })
                        .ok()
                        .flatten();
                    Ok((detail, summary))
                })
                .await
            {
                Ok((detail, summary)) => {
                    let mut val = serde_json::to_value(&detail).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = val.as_object_mut() {
                        obj.insert("summary".to_string(), json!(summary));
                    }
                    json_resp(StatusCode::OK, &val)
                }
                Err(e) => err_resp(e),
            }
        }
        (Method::GET, Some("highlights")) => {
            let state = app.state::<AppState>();
            serve_article_highlights(&state.db, id).await
        }
        (m @ (Method::GET | Method::HEAD), Some("audio")) => {
            let range = req
                .headers()
                .get(header::RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            serve_podcast_media_by_article_id(&app, id, range.as_deref(), m == Method::HEAD).await
        }
        (Method::GET, Some("playback-position")) => {
            let state = app.state::<AppState>();
            serve_get_playback_position(&state.db, id).await
        }
        (Method::PUT, Some("playback-position")) => {
            match read_json_body::<PutPlaybackPositionBody>(req).await {
                Ok(b) => {
                    let state = app.state::<AppState>();
                    let (ok, resp) = serve_put_playback_position(&state.db, id, b).await;
                    if ok {
                        let _ = app.emit("mobile-sync", ());
                    }
                    resp
                }
                Err(e) => err_resp(e),
            }
        }
        (Method::POST, Some("read")) => {
            #[derive(Deserialize)]
            struct Body {
                read: bool,
            }
            match read_json_body::<Body>(req).await {
                Ok(b) => match mark_read(app.clone(), id, b.read).await {
                    Ok(()) => {
                        let _ = app.emit("mobile-sync", ());
                        json_resp(StatusCode::OK, &json!({ "ok": true }))
                    }
                    Err(e) => err_resp(e),
                },
                Err(e) => err_resp(e),
            }
        }
        (Method::POST, Some("starred")) => {
            #[derive(Deserialize)]
            struct Body {
                starred: bool,
            }
            match read_json_body::<Body>(req).await {
                Ok(b) => match mark_starred(app.clone(), id, b.starred).await {
                    Ok(()) => {
                        let _ = app.emit("mobile-sync", ());
                        json_resp(StatusCode::OK, &json!({ "ok": true }))
                    }
                    Err(e) => err_resp(e),
                },
                Err(e) => err_resp(e),
            }
        }
        (Method::POST, Some("read-later")) => {
            #[derive(Deserialize)]
            struct Body {
                value: bool,
            }
            match read_json_body::<Body>(req).await {
                Ok(b) => {
                    let state = app.state::<AppState>();
                    let value = b.value;
                    match state
                        .db
                        .write(move |conn| db::set_read_later(conn, id, value))
                        .await
                    {
                        Ok(()) => {
                            let _ = app.emit("mobile-sync", ());
                            json_resp(StatusCode::OK, &json!({ "ok": true }))
                        }
                        Err(e) => err_resp(e),
                    }
                }
                Err(e) => err_resp(e),
            }
        }
        (Method::POST, Some("fulltext")) => {
            if let Err(e) = read_json_body::<Value>(req).await {
                return err_resp(e);
            }
            let state = app.state::<AppState>();
            match extract_fulltext_with_state(&state, id).await {
                Ok(html) => {
                    let _ = app.emit("mobile-sync", ());
                    json_resp(StatusCode::OK, &json!({ "html": html }))
                }
                Err(e) => err_resp(e),
            }
        }
        (Method::POST, Some("summarize")) => {
            if let Err(e) = read_json_body::<Value>(req).await {
                return err_resp(e);
            }
            match api_summarize(&app, id).await {
                Ok(summary) => {
                    let _ = app.emit("mobile-sync", ());
                    json_resp(StatusCode::OK, &json!({ "summary": summary }))
                }
                Err(e) => err_resp(e),
            }
        }
        (Method::POST, Some("translate")) => {
            #[derive(Deserialize, Default)]
            struct Body {
                lang: Option<String>,
                engine: Option<String>,
                force: Option<bool>,
            }
            match read_json_body::<Body>(req).await {
                Ok(body) => match api_translate(
                    &app,
                    id,
                    body.lang,
                    body.engine,
                    body.force.unwrap_or(false),
                )
                .await
                {
                    Ok(v) => {
                        let _ = app.emit("mobile-sync", ());
                        json_resp(StatusCode::OK, &v)
                    }
                    Err(e) => err_resp(e),
                },
                Err(e) => err_resp(e),
            }
        }
        (Method::POST, Some("integration")) => {
            #[derive(Deserialize)]
            struct Body {
                id: String,
            }
            match read_json_body::<Body>(req).await {
                Ok(b) => match api_run_integration(&app, id, &b.id).await {
                    Ok(v) => json_resp(StatusCode::OK, &v),
                    Err(e) => err_resp(e),
                },
                Err(e) => err_resp(e),
            }
        }
        _ => text_resp(StatusCode::NOT_FOUND, "text/plain", "Not Found"),
    }
}

// ─────────────────────── Offline Podcast Media (HTTP Range) ───────────────────────

/// Parse a single HTTP `Range: bytes=...` header against a file of `total_len` bytes.
/// Returns `Some((start, end_inclusive))` on a valid satisfiable range, or `None`
/// if malformed or unsatisfiable.
pub(crate) fn parse_byte_range(header_val: &str, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = header_val.trim().strip_prefix("bytes=")?.trim();
    // Only single-range requests are needed for HTMLAudioElement seeking.
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();

    if start_s.is_empty() {
        // Suffix range: `bytes=-N`
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }

    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total_len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

/// Read the requested byte range (or full file) from disk and build an HTTP
/// response with `Accept-Ranges: bytes`, `Content-Range` (for 206), `Content-Length`,
/// and CORS headers so Tauri's webview `<audio>` element can seek freely.
pub(crate) async fn serve_cached_audio_file(
    path: &std::path::Path,
    mime_type: &str,
    range_header: Option<&str>,
    head_only: bool,
) -> Resp {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let meta = match tokio::fs::metadata(path).await {
        Ok(m) if m.is_file() => m,
        _ => return text_resp(StatusCode::NOT_FOUND, "text/plain", "Audio file not found"),
    };
    let total_len = meta.len();

    let (status, start, end) = match range_header {
        Some(raw) => match parse_byte_range(raw, total_len) {
            Some((s, e)) => (StatusCode::PARTIAL_CONTENT, s, e),
            None => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(Full::new(Bytes::new()))
                    .unwrap();
            }
        },
        None => {
            if total_len == 0 {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, mime_type)
                    .header(header::CONTENT_LENGTH, "0")
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(Full::new(Bytes::new()))
                    .unwrap();
            }
            (StatusCode::OK, 0, total_len - 1)
        }
    };

    let content_len = end - start + 1;
    let body_bytes = if head_only {
        Bytes::new()
    } else {
        let mut file = match tokio::fs::File::open(path).await {
            Ok(f) => f,
            Err(_) => {
                return text_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "text/plain",
                    "Failed to open cached audio",
                )
            }
        };
        if start > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
            return text_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain",
                "Failed to seek cached audio",
            );
        }
        let mut buf = vec![0u8; content_len as usize];
        if file.read_exact(&mut buf).await.is_err() {
            return text_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain",
                "Failed to read cached audio",
            );
        }
        Bytes::from(buf)
    };

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime_type)
        .header(header::CONTENT_LENGTH, content_len.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, max-age=3600")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");

    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total_len}"),
        );
    }

    builder.body(Full::new(body_bytes)).unwrap()
}

async fn serve_podcast_media_by_article_id(
    app: &AppHandle,
    article_id: i64,
    range_header: Option<&str>,
    head_only: bool,
) -> Resp {
    let state = app.state::<AppState>();
    let download = match state
        .db
        .read(move |conn| db::get_podcast_download(conn, article_id))
        .await
    {
        Ok(Some(d)) => d,
        _ => return text_resp(StatusCode::NOT_FOUND, "text/plain", "Episode not cached"),
    };

    let Some(valid_path) =
        papr_core::podcast_downloads::verified_cached_file(&download, &state.podcast_cache_dir)
    else {
        return text_resp(StatusCode::NOT_FOUND, "text/plain", "Cached file missing");
    };

    // Touch LRU access timestamp asynchronously without blocking playback.
    let db_pool = state.db.clone();
    tauri::async_runtime::spawn(async move {
        let _ = db_pool
            .write(move |conn| db::touch_podcast_download_access(conn, article_id))
            .await;
    });

    let mime = download.mime_type.as_deref().unwrap_or("audio/mpeg");
    serve_cached_audio_file(&valid_path, mime, range_header, head_only).await
}

/// Ensure the loopback-only local podcast media HTTP server is running and
/// return its `(port, token)` so desktop `PlayerBar` can stream cached audio
/// via `http://127.0.0.1:{port}/media/{token}/{article_id}` with Range support.
pub(crate) async fn ensure_local_media_server(app: &AppHandle) -> AppResult<(u16, String)> {
    let state = app.state::<AppState>();
    {
        let guard = state
            .local_media_server
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref() {
            return Ok((existing.port, existing.token.clone()));
        }
    }

    let _op = state.local_media_lock.lock().await;
    {
        let guard = state
            .local_media_server
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref() {
            return Ok((existing.port, existing.token.clone()));
        }
    }

    let addr: SocketAddr = ([127, 0, 0, 1], 0).into();
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| AppError::other(format!("Failed to bind local media server: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| AppError::other(format!("Local media server addr: {e}")))?
        .port();
    let token = random_code(24);
    let (tx, mut rx) = watch::channel(false);
    let app_clone = app.clone();
    let token_clone = token.clone();

    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                _ = rx.changed() => {
                    if *rx.borrow() {
                        break;
                    }
                }
                accept = listener.accept() => {
                    let Ok((stream, _)) = accept else { continue };
                    let app_req = app_clone.clone();
                    let tok_req = token_clone.clone();
                    tauri::async_runtime::spawn(async move {
                        let io = TokioIo::new(stream);
                        let service = service_fn(move |req| {
                            handle_local_media_request(app_req.clone(), tok_req.clone(), req)
                        });
                        let _ = http1::Builder::new()
                            .header_read_timeout(HEADER_READ_TIMEOUT)
                            .serve_connection(io, service)
                            .await;
                    });
                }
            }
        }
    });

    let mut guard = state
        .local_media_server
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *guard = Some(LocalMediaServerHandle {
        port,
        token: token.clone(),
        _shutdown: tx,
    });
    Ok((port, token))
}

async fn handle_local_media_request(
    app: AppHandle,
    expected_token: String,
    req: Request<Incoming>,
) -> Result<Resp, hyper::Error> {
    let method = req.method().clone();
    if method == Method::OPTIONS {
        return Ok(Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
            .body(Full::new(Bytes::new()))
            .unwrap());
    }
    if method != Method::GET && method != Method::HEAD {
        return Ok(text_resp(
            StatusCode::METHOD_NOT_ALLOWED,
            "text/plain",
            "Method Not Allowed",
        ));
    }

    let path = req.uri().path();
    let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    let [prefix, tok, id_str] = segments.as_slice() else {
        return Ok(text_resp(StatusCode::NOT_FOUND, "text/plain", "Not Found"));
    };
    if *prefix != "media" || *tok != expected_token {
        return Ok(text_resp(
            StatusCode::UNAUTHORIZED,
            "text/plain",
            "Unauthorized",
        ));
    }
    let Ok(article_id) = id_str.parse::<i64>() else {
        return Ok(text_resp(
            StatusCode::BAD_REQUEST,
            "text/plain",
            "Invalid article id",
        ));
    };

    let range = req
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    Ok(serve_podcast_media_by_article_id(
        &app,
        article_id,
        range.as_deref(),
        method == Method::HEAD,
    )
    .await)
}

// ─────────────────────────── Integration helpers ───────────────────────────

const BUILTIN_KEYS: [&str; 10] = [
    "cubox",
    "readwise",
    "instapaper",
    "outline",
    "readeck",
    "zotero",
    "obsidian",
    "notion",
    "siyuan",
    "eagle",
];

fn clean_opt(v: Option<&Value>) -> Option<String> {
    v.and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn builtin_ready(key: &str, cfg: &Value) -> bool {
    if cfg.get("enabled").and_then(|v| v.as_bool()) != Some(true) {
        return false;
    }
    match key {
        "cubox" => clean_opt(cfg.get("apiUrl")).is_some(),
        "readwise" => clean_opt(cfg.get("token")).is_some(),
        "instapaper" => {
            clean_opt(cfg.get("username")).is_some() && clean_opt(cfg.get("password")).is_some()
        }
        "outline" => {
            clean_opt(cfg.get("endpoint")).is_some()
                && clean_opt(cfg.get("token")).is_some()
                && clean_opt(cfg.get("collection")).is_some()
        }
        "readeck" => {
            clean_opt(cfg.get("endpoint")).is_some() && clean_opt(cfg.get("token")).is_some()
        }
        "zotero" => clean_opt(cfg.get("userId")).is_some() && clean_opt(cfg.get("token")).is_some(),
        "obsidian" => clean_opt(cfg.get("vaultPath")).is_some(),
        "notion" => {
            clean_opt(cfg.get("token")).is_some() && clean_opt(cfg.get("databaseId")).is_some()
        }
        "siyuan" => {
            clean_opt(cfg.get("token")).is_some() && clean_opt(cfg.get("notebookId")).is_some()
        }
        // Eagle is zero-config: the default localhost endpoint is always valid;
        // an optional endpoint override is validated by the Rust dispatcher.
        "eagle" => true,
        _ => false,
    }
}

fn safe_integration_list(raw: Option<&str>) -> Value {
    let Some(parsed) = raw.and_then(|s| serde_json::from_str::<Value>(s).ok()) else {
        return json!({ "useAiSummary": false, "items": [] });
    };
    let use_ai_summary = parsed
        .get("useAiSummary")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut items = Vec::new();
    if let Some(builtins) = parsed.get("builtins") {
        for key in BUILTIN_KEYS {
            if let Some(cfg) = builtins.get(key) {
                if builtin_ready(key, cfg) {
                    items.push(json!({ "id": key, "kind": key, "name": key }));
                }
            }
        }
    }
    if let Some(customs) = parsed.get("customs").and_then(|v| v.as_array()) {
        for c in customs {
            if c.get("enabled").and_then(|v| v.as_bool()) != Some(true) {
                continue;
            }
            let Some(id) = clean_opt(c.get("id")) else {
                continue;
            };
            let kind = match c.get("kind").and_then(|v| v.as_str()) {
                Some("urlScheme") => "urlScheme",
                _ => "webhook",
            };
            let ready = if kind == "webhook" {
                clean_opt(c.get("method")).is_some() && clean_opt(c.get("url")).is_some()
            } else {
                clean_opt(c.get("scheme")).is_some()
            };
            if ready {
                let name = clean_opt(c.get("name")).unwrap_or_else(|| kind.to_string());
                items.push(json!({ "id": id, "kind": kind, "name": name }));
            }
        }
    }
    json!({ "useAiSummary": use_ai_summary, "items": items })
}

async fn api_run_integration(
    app: &AppHandle,
    article_id: i64,
    target_id: &str,
) -> AppResult<Value> {
    let state = app.state::<AppState>();
    let target_id = target_id.to_string();
    let (kind, use_ai_summary, config) = state
        .db
        .read(move |conn| -> AppResult<_> {
            let raw = db::get_setting(conn, "integrations")?
                .ok_or_else(|| AppError::code("integrationUnknown"))?;
            let parsed: Value =
                serde_json::from_str(&raw).map_err(|_| AppError::code("integrationUnknown"))?;
            let use_ai_summary = parsed
                .get("useAiSummary")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            if BUILTIN_KEYS.contains(&target_id.as_str()) {
                let cfg_val = parsed
                    .get("builtins")
                    .and_then(|b| b.get(target_id.as_str()))
                    .ok_or_else(|| AppError::code("integrationUnknown"))?;
                if !builtin_ready(&target_id, cfg_val) {
                    return Err(AppError::code("integrationUnknown"));
                }
                let cfg: IntegrationConfig = serde_json::from_value(cfg_val.clone())
                    .map_err(|_| AppError::code("integrationUnknown"))?;
                Ok((target_id, use_ai_summary, cfg))
            } else {
                let custom = parsed
                    .get("customs")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| {
                        arr.iter().find(|c| {
                            c.get("id").and_then(|x| x.as_str()) == Some(target_id.as_str())
                                && c.get("enabled").and_then(|x| x.as_bool()) == Some(true)
                        })
                    })
                    .ok_or_else(|| AppError::code("integrationUnknown"))?;
                let kind = match custom.get("kind").and_then(|v| v.as_str()) {
                    Some("urlScheme") => "urlScheme",
                    _ => "webhook",
                };
                let cfg: IntegrationConfig = serde_json::from_value(custom.clone())
                    .map_err(|_| AppError::code("integrationUnknown"))?;
                Ok((kind.to_string(), use_ai_summary, cfg))
            }
        })
        .await?;

    let outcome = run_integration_with_state(
        app,
        &state,
        kind.clone(),
        use_ai_summary,
        config,
        article_id,
        false,
    )
    .await?;

    Ok(json!({
        "url": outcome.url,
        "clientOpen": kind == "urlScheme",
    }))
}

fn reader_typography_setting(conn: &rusqlite::Connection) -> Value {
    let raw = db::get_setting(conn, "reader_typography").ok().flatten();
    let parsed: Option<Value> = raw.as_deref().and_then(|s| serde_json::from_str(s).ok());
    let obj = parsed.as_ref().and_then(|v| v.as_object());

    let reader_font = obj
        .and_then(|o| o.get("readerFont"))
        .and_then(|v| v.as_str())
        .filter(|f| {
            matches!(
                *f,
                "serif"
                    | "sans"
                    | "hyperlegible"
                    | "mono"
                    | "system-serif"
                    | "system-sans"
                    | "custom"
            )
        })
        .unwrap_or("serif");
    let reader_custom_font: String = obj
        .and_then(|o| o.get("readerCustomFont"))
        .and_then(|v| v.as_str())
        .map(papr_core::fonts::sanitize_font_name)
        .unwrap_or_default();
    let reader_size = obj
        .and_then(|o| o.get("readerSize"))
        .and_then(|v| v.as_i64())
        .map(|n| n.clamp(14, 24))
        .unwrap_or(17);
    let reader_leading = obj
        .and_then(|o| o.get("readerLeading"))
        .and_then(|v| v.as_i64())
        .map(|n| n.clamp(130, 200))
        .unwrap_or(165);
    let reader_width = obj
        .and_then(|o| o.get("readerWidth"))
        .and_then(|v| v.as_i64())
        .map(|n| n.clamp(520, 840))
        .unwrap_or(680);
    let reader_paragraph_gap = obj
        .and_then(|o| o.get("readerParagraphGap"))
        .and_then(|v| v.as_i64())
        .map(|n| n.clamp(60, 200))
        .unwrap_or(105);
    let reader_letter_spacing = obj
        .and_then(|o| o.get("readerLetterSpacing"))
        .and_then(|v| v.as_i64())
        .map(|n| n.clamp(-20, 80))
        .unwrap_or(3);
    let reader_align = obj
        .and_then(|o| o.get("readerAlign"))
        .and_then(|v| v.as_str())
        .filter(|a| *a == "justify")
        .unwrap_or("left");

    json!({
        "readerFont": reader_font,
        "readerCustomFont": reader_custom_font,
        "readerSize": reader_size,
        "readerLeading": reader_leading,
        "readerWidth": reader_width,
        "readerParagraphGap": reader_paragraph_gap,
        "readerLetterSpacing": reader_letter_spacing,
        "readerAlign": reader_align,
    })
}

async fn api_bootstrap_from_pool(db: &db::DbPool) -> AppResult<Value> {
    db.read(|conn| -> AppResult<Value> {
        let folders = db::list_folders(conn)?;
        let feeds = db::list_feeds(conn)?;
        let (unread, starred, read_later, ai_dedup, highlights) = db::smart_counts(conn)?;
        let language = db::get_setting(conn, "language")
            .ok()
            .flatten()
            .unwrap_or_else(|| "zh".to_string());
        let translate_engine = db::get_setting(conn, "translate_engine")
            .ok()
            .flatten()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "llm".to_string());
        let translate_target_lang = translate_target_lang(conn);
        let integrations_raw = db::get_setting(conn, "integrations").ok().flatten();
        let integrations = safe_integration_list(integrations_raw.as_deref());
        let reader_typography = reader_typography_setting(conn);

        Ok(json!({
            "folders": folders,
            "feeds": feeds,
            "counts": {
                "unread": unread,
                "starred": starred,
                "readLater": read_later,
                "aiDedup": ai_dedup,
                "highlights": highlights,
            },
            "language": language,
            "translateEngine": translate_engine,
            "translateTargetLang": translate_target_lang,
            "integrations": integrations,
            "readerTypography": reader_typography,
            // The SPA hides the dedup button unless the desktop owner opted in.
            "dedupEnabled": db::get_setting(conn, "lan_dedup_enabled")
                .ok()
                .flatten()
                .is_some_and(|v| v == "1"),
        }))
    })
    .await
}

async fn api_summarize(app: &AppHandle, article_id: i64) -> AppResult<String> {
    let state = app.state::<AppState>();
    let prep = state
        .db
        .read(move |conn| -> AppResult<_> {
            let detail = db::get_article(conn, article_id)?;
            if let Some(s) = detail.ai_summary.filter(|s| !s.trim().is_empty()) {
                return Ok(Err(s));
            }
            let (title, body) = db::article_text(conn, article_id)?;
            Ok(Ok((
                title,
                body,
                load_ai_config(conn)?,
                summary_system_prompt(conn),
            )))
        })
        .await?;
    let (title, body, cfg, system) = match prep {
        Err(cached) => return Ok(cached),
        Ok(data) => data,
    };
    if body.trim().is_empty() {
        return Err(AppError::code("noArticleBody"));
    }
    let user = summary_user_turn(&title, &body);
    let http = state.http();
    let text = ai::complete_chat(&http, &cfg, &system, &user, ai::MAX_TOKENS).await?;
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err(AppError::code("aiEmptyResponse"));
    }
    let text_for_db = text.clone();
    state
        .db
        .write(move |conn| db::set_ai_summary(conn, article_id, &text_for_db))
        .await?;
    Ok(text)
}

async fn api_translate(
    app: &AppHandle,
    article_id: i64,
    lang: Option<String>,
    engine: Option<String>,
    force: bool,
) -> AppResult<Value> {
    let outcome = ai_pipelines::run_translation(
        app,
        TranslateRequest {
            article_id,
            lang,
            engine,
            force,
            use_cached_article: true,
            use_indexed_blocks: true,
            budget: TranslateBudgetPolicy::Bypassed,
            on_event: None,
        },
    )
    .await?;
    match outcome {
        TranslateOutcome::Cached {
            translated_html,
            translated_title,
            translated_lang,
            translated_blocks,
        } => Ok(json!({
            "translatedHtml": translated_html,
            "translatedTitle": translated_title,
            "translatedLang": translated_lang,
            "translatedBlocks": translated_blocks,
        })),
        TranslateOutcome::Completed {
            translated_html,
            translated_title,
            translated_lang,
            translated_blocks,
            saved,
        } => {
            if !saved {
                return Err(AppError::code("articleChanged"));
            }
            Ok(json!({
                "translatedHtml": translated_html,
                "translatedTitle": translated_title,
                "translatedLang": translated_lang,
                "translatedBlocks": translated_blocks,
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dedup;

    #[test]
    fn detect_lan_ips_returns_non_empty() {
        let ips = detect_lan_ips();
        println!("detected LAN IPs: {:?}", ips);
        assert!(!ips.is_empty());
    }

    #[test]
    fn dedup_query_mirrors_article_params() {
        assert!(matches!(dedup_query(None, None), ArticleQuery::Unread));
        assert!(matches!(dedup_query(Some("all"), None), ArticleQuery::All));
        assert!(matches!(
            dedup_query(Some("folder"), Some(7)),
            ArticleQuery::Folder(7)
        ));
        assert!(matches!(
            dedup_query(Some("feed"), Some(3)),
            ArticleQuery::Feed(3)
        ));
        assert!(matches!(
            dedup_query(Some("tag"), Some(9)),
            ArticleQuery::Tag(9)
        ));
        assert!(matches!(
            dedup_query(Some("starred"), None),
            ArticleQuery::Starred
        ));
        assert!(matches!(
            dedup_query(Some("readLater"), None),
            ArticleQuery::ReadLater
        ));
        // The cap setting is shared with the desktop path.
        assert_eq!(dedup::candidate_cap(None), 100);
        assert_eq!(dedup::candidate_cap(Some("5")), 10);
        assert_eq!(dedup::candidate_cap(Some("9999")), 1000);
    }

    #[test]
    fn dedup_scope_rejection_is_a_coded_400() {
        // Same stable code as the desktop command (not English prose), so both
        // frontends localise it; only "already running" is a 409.
        let err = AppError::code("dedupUnsupportedScope");
        assert_eq!(err.code_str(), "dedupUnsupportedScope");
        assert_eq!(
            dedup_err_resp(err).status(),
            StatusCode::BAD_REQUEST,
            "unsupported scope is a bad request, not a conflict"
        );
    }

    #[test]
    fn briefing_scope_follows_the_view_filter() {
        assert_eq!(
            briefing_scope(&ArticleQuery::Folder(4)),
            (Some(4), None, false, false)
        );
        assert_eq!(
            briefing_scope(&ArticleQuery::Feed(9)),
            (None, Some(9), false, false)
        );
        assert_eq!(
            briefing_scope(&ArticleQuery::Unread),
            (None, None, true, false)
        );
        assert_eq!(
            briefing_scope(&ArticleQuery::Starred),
            (None, None, false, true)
        );
        // A tag/topic/dedup view has no briefing scope of its own: All.
        assert_eq!(
            briefing_scope(&ArticleQuery::Tag(3)),
            (None, None, false, false)
        );
        assert_eq!(
            briefing_scope(&ArticleQuery::AiDedup),
            (None, None, false, false)
        );
    }

    #[test]
    fn briefing_scope_label_is_bounded() {
        assert_eq!(clamp_scope_label(None), "All");
        assert_eq!(clamp_scope_label(Some("   ")), "All");
        assert_eq!(clamp_scope_label(Some(" Tech ")), "Tech");
        let long = "x".repeat(200);
        assert_eq!(clamp_scope_label(Some(long.as_str())).chars().count(), 80);
    }

    #[test]
    fn lan_dedup_requires_the_desktop_opt_in() {
        // The token holder's consent flag is not enough on its own: without the
        // desktop setting, the run is refused before any article is read.
        let err = AppError::code("dedupDisabledOnLan");
        assert_eq!(err.code_str(), "dedupDisabledOnLan");
        assert_eq!(dedup_err_resp(err).status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn pair_code_ttl_and_refresh_helpers_work_without_restarting_server() {
        let now = Instant::now();
        let mut slot: Option<(String, Instant)> = None;

        // Consumed / empty slot yields None.
        assert_eq!(active_pair_code(&slot, now), None);

        // Minting produces a 12-char code with full 600s TTL.
        let (code1, secs1) = mint_pair_code(&mut slot, now);
        assert_eq!(code1.len(), 12);
        assert_eq!(secs1, PAIR_CODE_TTL.as_secs());

        // Active check halfway through reports remaining seconds.
        let half = now + Duration::from_secs(240);
        let active = active_pair_code(&slot, half).expect("code should still be active");
        assert_eq!(active.0, code1);
        assert_eq!(active.1, 360);

        // Once expired, active_pair_code returns None.
        let expired = now + PAIR_CODE_TTL + Duration::from_secs(1);
        assert_eq!(active_pair_code(&slot, expired), None);

        // Refreshing mints a fresh code with full TTL while keeping the same status token.
        let (code2, secs2) = mint_pair_code(&mut slot, expired);
        assert_eq!(code2.len(), 12);
        assert_eq!(secs2, PAIR_CODE_TTL.as_secs());

        let status = build_status(
            true,
            DEFAULT_PORT,
            Some("stable-token-12345678".into()),
            Some((code2.clone(), secs2)),
        );
        assert!(status.running);
        assert_eq!(status.token.as_deref(), Some("stable-token-12345678"));
        assert_eq!(
            status.pair_code_expires_in_secs,
            Some(PAIR_CODE_TTL.as_secs())
        );
        assert!(status
            .url
            .as_deref()
            .unwrap()
            .contains(&format!("?pair={code2}")));

        let consumed_status = build_status(
            true,
            DEFAULT_PORT,
            Some("stable-token-12345678".into()),
            None,
        );
        assert_eq!(consumed_status.pair_code_expires_in_secs, None);
        assert!(!consumed_status.url.as_deref().unwrap().contains("?pair="));

        let stopped_status = build_status(false, DEFAULT_PORT, None, None);
        assert_eq!(stopped_status.pair_code_expires_in_secs, None);
        assert!(stopped_status.url.is_none());
    }

    #[test]
    fn etag_weak_matching_handles_lists_and_wildcard() {
        let tag = "W/\"b-42\"";
        assert!(etag_matches(Some("W/\"b-42\""), tag));
        assert!(etag_matches(Some("\"b-42\""), tag));
        assert!(etag_matches(Some("W/\"b-1\", W/\"b-42\""), tag));
        assert!(etag_matches(Some("*"), tag));
        assert!(!etag_matches(Some("W/\"b-41\""), tag));
        assert!(!etag_matches(None, tag));
    }

    #[tokio::test]
    async fn bootstrap_and_articles_support_etag_and_304_invalidation() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let db_path =
            std::env::temp_dir().join(format!("papr-web-etag-{}-{nanos}.db", std::process::id()));
        let pool = db::DbPool::open_with_readers(&db_path, 2).unwrap();

        // 1. Initial GET /api/bootstrap -> 200 OK with weak ETag and Cache-Control: no-cache.
        let r1 = serve_bootstrap(&pool, None).await;
        assert_eq!(r1.status(), StatusCode::OK);
        assert_eq!(
            r1.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-cache")
        );
        let etag1 = r1
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .expect("bootstrap must include ETag")
            .to_string();
        assert!(etag1.starts_with("W/\"b-"));

        // 2. Repeating with matching If-None-Match -> 304 Not Modified, empty body, same ETag.
        let r2 = serve_bootstrap(&pool, Some(&etag1)).await;
        assert_eq!(r2.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            r2.headers().get(header::ETAG).and_then(|v| v.to_str().ok()),
            Some(etag1.as_str())
        );
        assert_eq!(
            r2.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-cache")
        );
        let r2_body = http_body_util::BodyExt::collect(r2.into_body())
            .await
            .unwrap()
            .to_bytes();
        assert!(r2_body.is_empty());

        // 3. Initial GET /api/articles -> 200 OK with weak ETag; matching If-None-Match -> 304.
        let mut params_a = HashMap::new();
        params_a.insert("kind".to_string(), "unread".to_string());
        params_a.insert("limit".to_string(), "40".to_string());
        params_a.insert("offset".to_string(), "0".to_string());
        let a1 = serve_articles(&pool, &params_a, None).await;
        assert_eq!(a1.status(), StatusCode::OK);
        let a_etag1 = a1
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .expect("articles must include ETag")
            .to_string();
        assert!(a_etag1.starts_with("W/\"a-"));

        let a2 = serve_articles(&pool, &params_a, Some(&a_etag1)).await;
        assert_eq!(a2.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            a2.headers().get(header::ETAG).and_then(|v| v.to_str().ok()),
            Some(a_etag1.as_str())
        );

        // Different query params must produce a different ETag and return 200 OK.
        let mut params_b = params_a.clone();
        params_b.insert("offset".to_string(), "40".to_string());
        let b1 = serve_articles(&pool, &params_b, Some(&a_etag1)).await;
        assert_eq!(b1.status(), StatusCode::OK);
        let b_etag1 = b1
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .unwrap()
            .to_string();
        assert_ne!(b_etag1, a_etag1);

        // 4. Write to DB -> both /api/bootstrap and /api/articles return 200 OK with new ETags.
        pool.write_mut(|conn| {
            db::create_folder(conn, "News").unwrap();
        })
        .await;

        let r3 = serve_bootstrap(&pool, Some(&etag1)).await;
        assert_eq!(r3.status(), StatusCode::OK);
        let etag3 = r3
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .unwrap()
            .to_string();
        assert_ne!(etag3, etag1);
        let r3_bytes = http_body_util::BodyExt::collect(r3.into_body())
            .await
            .unwrap()
            .to_bytes();
        let r3_json: Value = serde_json::from_slice(&r3_bytes).unwrap();
        assert_eq!(r3_json["folders"].as_array().unwrap().len(), 1);

        let a3 = serve_articles(&pool, &params_a, Some(&a_etag1)).await;
        assert_eq!(a3.status(), StatusCode::OK);
        let a_etag3 = a3
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .unwrap()
            .to_string();
        assert_ne!(a_etag3, a_etag1);

        drop(pool);
        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(format!("{}-wal", db_path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", db_path.display()));
    }

    #[tokio::test]
    async fn highlights_endpoints_return_all_and_per_article_highlights() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let db_path = std::env::temp_dir().join(format!(
            "papr-web-highlights-{}-{nanos}.db",
            std::process::id()
        ));
        let pool = db::DbPool::open_with_readers(&db_path, 2).unwrap();

        let (art1_id, art2_id) = pool
            .write_mut(|conn| {
                conn.execute(
                    "INSERT INTO feeds (feed_url, title, site_url) VALUES (?1, ?2, ?3)",
                    rusqlite::params![
                        "https://example.com/feed.xml",
                        "Example Feed",
                        "https://example.com"
                    ],
                )
                .unwrap();
                let feed_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO articles (feed_id, guid, title, url, author, summary, content_html, published_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    rusqlite::params![
                        feed_id,
                        "guid-1",
                        "First Article",
                        "https://example.com/1",
                        "Alice",
                        "Summary 1",
                        "<p>Partitioned logs decouple producers from consumers.</p>",
                        "2026-01-01T00:00:00Z"
                    ],
                )
                .unwrap();
                let a1 = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO articles (feed_id, guid, title, url, author, summary, content_html, published_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    rusqlite::params![
                        feed_id,
                        "guid-2",
                        "Second Article",
                        "https://example.com/2",
                        "Bob",
                        "Summary 2",
                        "<p>Backpressure prevents broker exhaustion.</p>",
                        "2026-01-02T00:00:00Z"
                    ],
                )
                .unwrap();
                let a2 = conn.last_insert_rowid();
                db::insert_highlight(
                    conn,
                    &db::NewHighlight {
                        article_id: a1,
                        quote: "Partitioned logs decouple producers from consumers.",
                        prefix: "",
                        suffix: "",
                        text_offset: 0,
                        color: "yellow",
                        note: "Great queue insight",
                    },
                )
                .unwrap();
                db::insert_highlight(
                    conn,
                    &db::NewHighlight {
                        article_id: a2,
                        quote: "Backpressure prevents broker exhaustion.",
                        prefix: "",
                        suffix: "",
                        text_offset: 0,
                        color: "green",
                        note: "",
                    },
                )
                .unwrap();
                (a1, a2)
            })
            .await;

        // Bootstrap reports exact highlight count.
        let boot = api_bootstrap_from_pool(&pool).await.unwrap();
        assert_eq!(boot["counts"]["highlights"].as_i64(), Some(2));

        // GET /api/highlights returns both highlights with article metadata.
        let all_resp = serve_highlights(&pool, &HashMap::new()).await;
        assert_eq!(all_resp.status(), StatusCode::OK);
        let all_bytes = http_body_util::BodyExt::collect(all_resp.into_body())
            .await
            .unwrap()
            .to_bytes();
        let all_json: Value = serde_json::from_slice(&all_bytes).unwrap();
        let all_arr = all_json.as_array().unwrap();
        assert_eq!(all_arr.len(), 2);
        assert!(all_arr.iter().any(|h| {
            h["articleId"].as_i64() == Some(art1_id)
                && h["articleTitle"].as_str() == Some("First Article")
                && h["note"].as_str() == Some("Great queue insight")
        }));

        // The endpoint is bounded: limit/offset return one page of the list.
        let mut page_params = HashMap::new();
        page_params.insert("limit".to_string(), "1".to_string());
        page_params.insert("offset".to_string(), "1".to_string());
        let page_resp = serve_highlights(&pool, &page_params).await;
        assert_eq!(page_resp.status(), StatusCode::OK);
        let page_bytes = http_body_util::BodyExt::collect(page_resp.into_body())
            .await
            .unwrap()
            .to_bytes();
        let page_json: Value = serde_json::from_slice(&page_bytes).unwrap();
        assert_eq!(page_json.as_array().map(Vec::len), Some(1));

        // Cursor pagination: the next page starts strictly after the row the
        // previous page ended on (stable even if that row is later deleted).
        let first = &all_arr[0];
        let mut cursor_params = HashMap::new();
        cursor_params.insert("limit".to_string(), "1".to_string());
        cursor_params.insert(
            "cursor".to_string(),
            format!(
                "{}|{}",
                first["createdAt"].as_str().unwrap(),
                first["id"].as_i64().unwrap()
            ),
        );
        let cursor_resp = serve_highlights(&pool, &cursor_params).await;
        assert_eq!(cursor_resp.status(), StatusCode::OK);
        let cursor_bytes = http_body_util::BodyExt::collect(cursor_resp.into_body())
            .await
            .unwrap()
            .to_bytes();
        let cursor_json: Value = serde_json::from_slice(&cursor_bytes).unwrap();
        let cursor_arr = cursor_json.as_array().unwrap();
        assert_eq!(cursor_arr.len(), 1);
        assert_ne!(cursor_arr[0]["id"].as_i64(), first["id"].as_i64());

        // GET /api/articles/:id/highlights returns only highlights for that article.
        let one_resp = serve_article_highlights(&pool, art2_id).await;
        assert_eq!(one_resp.status(), StatusCode::OK);
        let one_bytes = http_body_util::BodyExt::collect(one_resp.into_body())
            .await
            .unwrap()
            .to_bytes();
        let one_json: Value = serde_json::from_slice(&one_bytes).unwrap();
        let one_arr = one_json.as_array().unwrap();
        assert_eq!(one_arr.len(), 1);
        assert_eq!(one_arr[0]["articleId"].as_i64(), Some(art2_id));
        assert_eq!(
            one_arr[0]["quote"].as_str(),
            Some("Backpressure prevents broker exhaustion.")
        );

        // A non-existent article is a 404, not an empty success payload.
        let missing = serve_article_highlights(&pool, 99_999_999).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        drop(pool);
        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(format!("{}-wal", db_path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", db_path.display()));
    }

    #[tokio::test]
    async fn cached_audio_range_requests_return_200_206_and_416() {
        assert_eq!(parse_byte_range("bytes=0-9", 100), Some((0, 9)));
        assert_eq!(parse_byte_range("bytes=50-", 100), Some((50, 99)));
        assert_eq!(parse_byte_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_byte_range("bytes=100-120", 100), None);
        assert_eq!(parse_byte_range("bytes=20-10", 100), None);

        let path = std::env::temp_dir().join(format!("papr-range-test-{}.mp3", std::process::id()));
        let payload = b"0123456789abcdefghij";
        std::fs::write(&path, payload).unwrap();

        // Full 200 OK
        let full = serve_cached_audio_file(&path, "audio/mpeg", None, false).await;
        assert_eq!(full.status(), StatusCode::OK);
        assert_eq!(full.headers().get(header::ACCEPT_RANGES).unwrap(), "bytes");
        let full_bytes = http_body_util::BodyExt::collect(full.into_body())
            .await
            .unwrap()
            .to_bytes();
        assert_eq!(full_bytes.as_ref(), payload);

        // Partial 206
        let partial = serve_cached_audio_file(&path, "audio/mpeg", Some("bytes=5-14"), false).await;
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            partial.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 5-14/20"
        );
        let partial_bytes = http_body_util::BodyExt::collect(partial.into_body())
            .await
            .unwrap()
            .to_bytes();
        assert_eq!(partial_bytes.as_ref(), b"56789abcde");

        // Unsatisfiable 416
        let oob = serve_cached_audio_file(&path, "audio/mpeg", Some("bytes=99-120"), false).await;
        assert_eq!(oob.status(), StatusCode::RANGE_NOT_SATISFIABLE);

        let _ = std::fs::remove_file(&path);
    }

    #[tokio::test]
    async fn playback_position_endpoints_round_trip_and_reconcile() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let db_path = std::env::temp_dir().join(format!(
            "papr-web-playback-{}-{nanos}.db",
            std::process::id()
        ));
        let pool = db::DbPool::open_with_readers(&db_path, 2).unwrap();

        let article_id = pool
            .write(|conn| {
                let feed_id = db::insert_feed(
                    conn,
                    "https://example.com/pod.xml",
                    None,
                    "Acquired",
                    None,
                    crate::models::SourceType::Podcast,
                    None,
                )?;
                conn.execute(
                    "INSERT INTO articles (feed_id, guid, title, content_html) VALUES (?1, 'g1', 'TSMC', '<p>notes</p>')",
                    rusqlite::params![feed_id],
                )?;
                Ok::<_, AppError>(conn.last_insert_rowid())
            })
            .await
            .unwrap();

        // 1. Initial GET returns { position: null }.
        let r0 = serve_get_playback_position(&pool, article_id).await;
        assert_eq!(r0.status(), StatusCode::OK);
        let b0 = http_body_util::BodyExt::collect(r0.into_body())
            .await
            .unwrap()
            .to_bytes();
        let j0: Value = serde_json::from_slice(&b0).unwrap();
        assert!(j0["position"].is_null());

        // 2. PUT saves position.
        let (ok1, r1) = serve_put_playback_position(
            &pool,
            article_id,
            PutPlaybackPositionBody {
                position_secs: 245.5,
                duration_secs: Some(3600.0),
                updated_at: Some(10_000),
            },
        )
        .await;
        assert!(ok1);
        assert_eq!(r1.status(), StatusCode::OK);
        let b1 = http_body_util::BodyExt::collect(r1.into_body())
            .await
            .unwrap()
            .to_bytes();
        let j1: Value = serde_json::from_slice(&b1).unwrap();
        assert_eq!(j1["position"]["positionSecs"].as_f64(), Some(245.5));
        assert_eq!(j1["position"]["updatedAt"].as_i64(), Some(10_000));

        // 3. Stale PUT does not rewind newer progress.
        let (ok2, r2) = serve_put_playback_position(
            &pool,
            article_id,
            PutPlaybackPositionBody {
                position_secs: 30.0,
                duration_secs: Some(3600.0),
                updated_at: Some(9_000),
            },
        )
        .await;
        assert!(ok2);
        assert_eq!(r2.status(), StatusCode::OK);
        let b2 = http_body_util::BodyExt::collect(r2.into_body())
            .await
            .unwrap()
            .to_bytes();
        let j2: Value = serde_json::from_slice(&b2).unwrap();
        assert_eq!(j2["position"]["positionSecs"].as_f64(), Some(245.5));

        // 4. Near-end PUT clears saved position.
        let (ok3, r3) = serve_put_playback_position(
            &pool,
            article_id,
            PutPlaybackPositionBody {
                position_secs: 3590.0,
                duration_secs: Some(3600.0),
                updated_at: Some(20_000),
            },
        )
        .await;
        assert!(ok3);
        assert_eq!(r3.status(), StatusCode::OK);
        let b3 = http_body_util::BodyExt::collect(r3.into_body())
            .await
            .unwrap()
            .to_bytes();
        let j3: Value = serde_json::from_slice(&b3).unwrap();
        assert!(j3["position"].is_null());

        // 5. Invalid position returns 400 and missing article returns 404.
        let (ok4, r4) = serve_put_playback_position(
            &pool,
            article_id,
            PutPlaybackPositionBody {
                position_secs: -5.0,
                duration_secs: None,
                updated_at: None,
            },
        )
        .await;
        assert!(!ok4);
        assert_eq!(r4.status(), StatusCode::BAD_REQUEST);

        let missing = serve_get_playback_position(&pool, 99_999_999).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        drop(pool);
        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(format!("{}-wal", db_path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", db_path.display()));
    }

    #[test]
    fn safe_integration_list_includes_ready_notion_and_siyuan() {
        let raw = json!({
            "useAiSummary": true,
            "builtins": {
                "notion": { "enabled": true, "token": "ntn_secret", "databaseId": "db-1" },
                "siyuan": { "enabled": true, "token": "sy_secret", "notebookId": "nb-1" },
                "obsidian": { "enabled": true }
            },
            "customs": []
        })
        .to_string();
        let list = safe_integration_list(Some(&raw));
        let ids: Vec<&str> = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(ids, vec!["notion", "siyuan"]);
        // Incomplete configs are excluded.
        assert!(!builtin_ready(
            "notion",
            &json!({ "enabled": true, "token": "t" })
        ));
        assert!(!builtin_ready(
            "siyuan",
            &json!({ "enabled": true, "token": "t" })
        ));
    }

    #[test]
    fn validate_public_url_blocks_ssrf_targets() {
        let blocked = [
            "http://localhost/img.png",
            "https://LOCALHOST./img.png",
            "http://sub.localhost/img.png",
            "http://printer.local/img.png",
            "http://127.0.0.1/img.png",
            "http://10.0.0.1/img.png",
            "http://172.16.0.1/img.png",
            "http://192.168.1.1/img.png",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/img.png",
            "http://0.0.0.0/img.png",
            "http://[::1]/img.png",
            "http://[fe80::1]/img.png",
            "http://[fc00::1]/img.png",
            "http://[::ffff:127.0.0.1]/img.png",
            "http://[::ffff:10.0.0.1]/img.png",
            "http://[::ffff:100.64.0.1]/img.png",
            "file:///etc/passwd",
            "ftp://example.com/img.png",
        ];
        for raw in blocked {
            assert!(
                validate_public_url(raw).is_err(),
                "expected SSRF target to be blocked: {raw}"
            );
        }

        let allowed = [
            "https://example.com/a.png",
            "http://1.1.1.1/a.png",
            "https://[2606:4700:4700::1111]/a.png",
        ];
        for raw in allowed {
            assert!(
                validate_public_url(raw).is_ok(),
                "expected public URL to be allowed: {raw}"
            );
        }
    }

    #[tokio::test]
    async fn public_dns_resolver_rejects_empty_and_non_global_ips() {
        use std::net::Ipv6Addr;

        // Empty answer must be rejected.
        assert!(validate_resolved_addrs(&[]).is_err());

        // Mixed public + private/loopback/CGNAT/IPv4-mapped-IPv6 answers must fail the whole lookup.
        let public = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 0);
        let non_globals = [
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)), 0),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)), 0),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)), 0),
            SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 0),
            SocketAddr::new(IpAddr::V6(Ipv4Addr::LOCALHOST.to_ipv6_mapped()), 0),
        ];
        for bad in non_globals {
            assert!(
                validate_resolved_addrs(&[public, bad]).is_err(),
                "expected mixed answer containing {bad} to fail"
            );
        }
        assert!(validate_resolved_addrs(&[public]).is_ok());

        // End-to-end PublicDnsResolver check via reqwest::dns::Resolve on `localhost`.
        let resolver = PublicDnsResolver;
        let name: reqwest::dns::Name = "localhost".parse().unwrap();
        let res = reqwest::dns::Resolve::resolve(&resolver, name).await;
        assert!(res.is_err(), "PublicDnsResolver must reject localhost");
    }

    struct LoopbackTestResolver {
        addr: SocketAddr,
    }

    impl reqwest::dns::Resolve for LoopbackTestResolver {
        fn resolve(&self, _name: reqwest::dns::Name) -> reqwest::dns::Resolving {
            let addr = self.addr;
            Box::pin(async move {
                let iter: reqwest::dns::Addrs = Box::new(std::iter::once(addr));
                Ok(iter)
            })
        }
    }

    #[tokio::test]
    async fn fetch_public_image_bytes_blocks_redirect_to_private_ip() {
        use std::sync::atomic::AtomicUsize;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let secret_hits = Arc::new(AtomicUsize::new(0));
        let secret_hits_srv = Arc::clone(&secret_hits);

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let io = TokioIo::new(stream);
            let hits = Arc::clone(&secret_hits_srv);
            let svc = service_fn(move |req: Request<Incoming>| {
                let hits = Arc::clone(&hits);
                async move {
                    if req.uri().path() == "/secret" {
                        hits.fetch_add(1, Ordering::SeqCst);
                        return Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .body(Full::new(Bytes::from_static(b"secret")))
                                .unwrap(),
                        );
                    }
                    Ok::<_, hyper::Error>(
                        Response::builder()
                            .status(StatusCode::FOUND)
                            .header(header::LOCATION, format!("http://{addr}/secret"))
                            .body(Full::new(Bytes::new()))
                            .unwrap(),
                    )
                }
            });
            let _ = http1::Builder::new().serve_connection(io, svc).await;
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .cookie_store(false)
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();

        let url = format!("http://img.example.test:{}/redirect", addr.port());
        let err = fetch_public_image_bytes_with_client(&client, &url, None)
            .await
            .expect_err("redirect to loopback IP must be blocked");
        assert!(
            err.to_string().contains("Private IP"),
            "unexpected error: {err}"
        );
        assert_eq!(secret_hits.load(Ordering::SeqCst), 0);
        server.abort();
    }

    #[tokio::test]
    async fn fetch_public_image_bytes_reuses_tcp_connection_across_20_requests() {
        use std::sync::atomic::AtomicUsize;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accept_count = Arc::new(AtomicUsize::new(0));
        let accept_count_srv = Arc::clone(&accept_count);
        let png_bytes: &'static [u8] = b"\x89PNG\r\n\x1a\nfake-image-payload";

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                accept_count_srv.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |_req: Request<Incoming>| async move {
                        Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .header(header::CONTENT_TYPE, "image/png")
                                .header(header::CONNECTION, "keep-alive")
                                .body(Full::new(Bytes::from_static(png_bytes)))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .keep_alive(true)
                        .serve_connection(io, svc)
                        .await;
                });
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .cookie_store(false)
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();

        for i in 0..20 {
            let url = format!("http://img.example.test:{}/img-{i}.png", addr.port());
            let body = fetch_public_image_bytes_with_client(&client, &url, None)
                .await
                .unwrap();
            assert_eq!(body.as_slice(), png_bytes);
        }

        assert_eq!(
            accept_count.load(Ordering::SeqCst),
            1,
            "expected all 20 sequential image fetches to reuse 1 TCP connection"
        );
        server.abort();
    }
}

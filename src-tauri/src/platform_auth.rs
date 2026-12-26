//! Unified persistent-cookie in-app sign-in, verification, and circuit-breaker
//! management for anti-bot / authenticated platforms (Xiaohongshu, YouTube,
//! and future cookie-backed sources).
//!
//! All sign-in/verification windows (`xhs-signin`, `yt-signin`) share Tauri's
//! default persistent WebView cookie store, use a standard desktop browser
//! User-Agent, and are omitted from `capabilities/default.json` (which is
//! scoped strictly to `webviews: ["main"]`) so remote pages have zero Tauri
//! IPC access.
//!
//! Cookie inspection always reads `webview.cookies()` and matches by domain
//! suffix rather than `cookies_for_url`, avoiding `wry`'s macOS `WKWebView`
//! exact-domain comparison bug on leading-dot cookies (`.xiaohongshu.com`,
//! `.youtube.com`, `.google.com`).

use crate::db;
use crate::error::{AppError, AppResult};
use crate::ingestion::parsers;
use crate::ingestion::parsers::xiaohongshu::XhsState;
use crate::state::AppState;
use papr_core::youtube::YoutubeAuthContext;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WindowEvent};
use tauri_plugin_opener::OpenerExt;

/// Label of the dedicated Xiaohongshu sign-in / captcha verification window.
/// Omitted from `capabilities/default.json`, so remote content has zero IPC.
const XHS_SIGNIN_WINDOW_LABEL: &str = "xhs-signin";
const XHS_DEFAULT_SIGNIN_URL: &str = "https://www.xiaohongshu.com/explore";
const YT_WEBVIEW_LABEL: &str = "yt-player";

/// Unified Tauri event emitted whenever any platform's auth or circuit-breaker
/// state changes.
pub const PLATFORM_AUTH_CHANGED_EVENT: &str = "platform-auth-changed";
/// Platform-specific event mirroring `youtube-auth-changed`.
pub const XHS_AUTH_CHANGED_EVENT: &str = "xiaohongshu-auth-changed";

/// Serializes check-and-build for the fixed-label `xhs-signin` window.
static XHS_SIGNIN_OPEN_LOCK: Mutex<()> = Mutex::new(());

/// Supported platforms managed by the unified in-app auth architecture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlatformId {
    Xiaohongshu,
    Youtube,
}

/// Public, secret-safe auth and risk-control status snapshot for a platform.
/// Never contains raw cookie values or tokens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformAuthStatus {
    pub platform: PlatformId,
    pub signed_in: bool,
    pub circuit_open: bool,
    pub needs_reauth: bool,
    pub error_code: Option<String>,
    pub reason: Option<String>,
    pub tripped_at: Option<String>,
    pub cookie_updated_at: Option<String>,
    /// True for platforms (like Xiaohongshu) where using a dedicated/alt
    /// account is strongly recommended to isolate risk-control impact.
    pub recommend_alt_account: bool,
}

/// Payload emitted on [`PLATFORM_AUTH_CHANGED_EVENT`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformAuthChangedPayload {
    #[serde(flatten)]
    pub status: PlatformAuthStatus,
}

/// Payload emitted on [`XHS_AUTH_CHANGED_EVENT`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XiaohongshuAuthChangedPayload {
    pub signed_in: bool,
    pub circuit_open: bool,
}

/// Persisted YouTube re-auth state (`platform.youtube.auth_state`), used to
/// track when an authenticated YouTube session was rejected by bot-check /
/// `LOGIN_REQUIRED` so we surface `needs_reauth` instead of retrying endlessly.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeAuthState {
    pub needs_reauth: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

impl YoutubeAuthState {
    const SETTING_KEY: &'static str = "platform.youtube.auth_state";

    pub fn load(conn: &Connection) -> Self {
        db::get_setting(conn, Self::SETTING_KEY)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, conn: &Connection) {
        if let Ok(json) = serde_json::to_string(self) {
            let _ = db::set_setting(conn, Self::SETTING_KEY, &json);
        }
    }

    pub fn mark_reauth(&mut self, code: &str, reason: impl Into<String>) {
        self.needs_reauth = true;
        self.error_code = Some(code.to_string());
        self.reason = Some(reason.into());
        self.updated_at = Some(chrono::Utc::now().to_rfc3339());
    }

    pub fn clear_reauth(&mut self) -> bool {
        let was_needed = self.needs_reauth;
        self.needs_reauth = false;
        self.error_code = None;
        self.reason = None;
        self.updated_at = Some(chrono::Utc::now().to_rfc3339());
        was_needed
    }
}

/// Standard desktop browser User-Agent shared across in-app sign-in windows
/// (`xhs-signin`, `yt-signin`, `yt-player`) and headless browser contexts.
pub fn desktop_browser_user_agent() -> &'static str {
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

/* ── Xiaohongshu cookie & URL helpers ────────────────────────────────── */

/// Check whether a cookie domain belongs to Xiaohongshu (`xiaohongshu.com` or
/// any subdomain like `.xiaohongshu.com` / `www.xiaohongshu.com`).
pub fn is_xiaohongshu_cookie_domain(domain: Option<&str>) -> bool {
    let Some(raw) = domain else {
        return false;
    };
    let normalized = raw.trim().trim_start_matches('.').to_ascii_lowercase();
    normalized == "xiaohongshu.com" || normalized.ends_with(".xiaohongshu.com")
}

/// Check whether a list of `(domain, name, value)` cookie entries contains an
/// authenticated Xiaohongshu web session (`web_session` or `a1` + `webId`).
pub fn has_xiaohongshu_auth_cookie_entries<'a>(
    cookies: impl IntoIterator<Item = (Option<&'a str>, &'a str, &'a str)>,
) -> bool {
    cookies.into_iter().any(|(domain, name, value)| {
        is_xiaohongshu_cookie_domain(domain)
            && name.trim() == "web_session"
            && !value.trim().is_empty()
    })
}

/// Build a canonical `Cookie` header from `(domain, name, value)` entries for
/// Xiaohongshu, retaining only `.xiaohongshu.com` cookies and skipping empty
/// or malformed entries. Returns `None` if no Xiaohongshu cookies are present.
pub fn build_xiaohongshu_cookie_header<'a>(
    cookies: impl IntoIterator<Item = (Option<&'a str>, &'a str, &'a str)>,
) -> Option<String> {
    let mut selected: BTreeMap<String, String> = BTreeMap::new();
    for (domain, name, value) in cookies {
        if !is_xiaohongshu_cookie_domain(domain) {
            continue;
        }
        let name = name.trim();
        let value = value.trim();
        if name.is_empty()
            || value.is_empty()
            || name.contains(';')
            || name.contains('=')
            || name.contains('\r')
            || name.contains('\n')
            || value.contains(';')
            || value.contains('\r')
            || value.contains('\n')
        {
            continue;
        }
        selected.insert(name.to_string(), value.to_string());
    }
    if selected.is_empty() {
        return None;
    }
    Some(
        selected
            .into_iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("; "),
    )
}

/// Whether `url` is allowed as an initial URL for the `xhs-signin` window.
pub fn is_allowed_xhs_signin_url(url: &url::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let h = host.to_ascii_lowercase();
    h == "xiaohongshu.com" || h.ends_with(".xiaohongshu.com") || h == "xhslink.com"
}

/// Resolve the starting URL for `xhs-signin`, falling back to
/// `https://www.xiaohongshu.com/explore` when absent or disallowed.
pub fn resolve_xhs_signin_url(target: Option<&str>) -> url::Url {
    if let Some(raw) = target {
        if let Ok(parsed) = url::Url::parse(raw.trim()) {
            if is_allowed_xhs_signin_url(&parsed) {
                return parsed;
            }
        }
    }
    url::Url::parse(XHS_DEFAULT_SIGNIN_URL).expect("valid static Xiaohongshu sign-in URL")
}

/// Whether `url` is a Xiaohongshu login or captcha challenge page.
pub fn is_xhs_challenge_or_login_url(url: &url::Url) -> bool {
    let path = url.path().to_ascii_lowercase();
    path.contains("/website-login/")
        || path.contains("/captcha")
        || path.contains("/login")
        || path.contains("/verify")
        || url
            .query()
            .is_some_and(|q| q.to_ascii_lowercase().contains("captcha"))
}

/// Whether `url` is a post-login / post-verification Xiaohongshu destination
/// (normal Xiaohongshu HTTPS page, not a login/captcha challenge).
pub fn is_xhs_post_verify_url(url: &url::Url) -> bool {
    is_allowed_xhs_signin_url(url) && !is_xhs_challenge_or_login_url(url)
}

/* ── Shared WebView cookie inspection ────────────────────────────────── */

/// Read the Xiaohongshu cookie header and whether `web_session` is present
/// from the shared persistent WebView cookie store.
fn read_xhs_cookies_from_webview(app: &AppHandle) -> (Option<String>, bool) {
    let webview = app
        .get_webview(XHS_SIGNIN_WINDOW_LABEL)
        .or_else(|| app.get_webview("main"));
    let Some(view) = webview else {
        return (None, false);
    };
    match view.cookies() {
        Ok(cookies) => {
            let entries: Vec<(Option<&str>, &str, &str)> = cookies
                .iter()
                .map(|c| (c.domain(), c.name(), c.value()))
                .collect();
            let signed_in = has_xiaohongshu_auth_cookie_entries(entries.iter().copied());
            let header = build_xiaohongshu_cookie_header(entries);
            (header, signed_in)
        }
        Err(err) => {
            log::debug!("Failed to inspect Xiaohongshu cookies from WebView: {err}");
            (None, false)
        }
    }
}

/// Extract a secret-safe [`YoutubeAuthContext`] from Papr's shared persistent
/// WebView cookie store (`yt-player` or `main`). Returns `None` when no
/// YouTube/Google session cookies are present.
pub fn extract_youtube_auth_context(app: &AppHandle) -> Option<YoutubeAuthContext> {
    let webview = app
        .get_webview(YT_WEBVIEW_LABEL)
        .or_else(|| app.get_webview("main"))?;
    let cookies = match webview.cookies() {
        Ok(c) => c,
        Err(err) => {
            log::debug!("Failed to inspect YouTube cookies from WebView: {err}");
            return None;
        }
    };
    YoutubeAuthContext::from_cookie_entries(
        cookies.iter().map(|c| (c.domain(), c.name(), c.value())),
        Some(desktop_browser_user_agent().to_string()),
    )
}

/* ── Status builders & event emission ────────────────────────────────── */

fn build_xhs_status(conn: &Connection, webview_signed_in: bool) -> PlatformAuthStatus {
    let stored_cookie = parsers::cookie_credentials(conn, parsers::XIAOHONGSHU);
    let stored_has_session = stored_cookie
        .as_deref()
        .is_some_and(|raw| raw.contains("web_session="));
    let state = XhsState::load(conn);
    let cb = state.circuit_breaker.as_ref().filter(|c| c.tripped);
    let circuit_open = cb.is_some();
    PlatformAuthStatus {
        platform: PlatformId::Xiaohongshu,
        signed_in: stored_has_session || webview_signed_in || stored_cookie.is_some(),
        circuit_open,
        needs_reauth: circuit_open,
        error_code: cb.map(|c| c.code.clone()),
        reason: cb.map(|c| c.reason.clone()),
        tripped_at: cb.map(|c| c.tripped_at.clone()),
        cookie_updated_at: state.cookie_updated_at,
        recommend_alt_account: true,
    }
}

fn build_youtube_status(conn: &Connection, signed_in: bool) -> PlatformAuthStatus {
    let yt_state = YoutubeAuthState::load(conn);
    PlatformAuthStatus {
        platform: PlatformId::Youtube,
        signed_in,
        circuit_open: false,
        needs_reauth: yt_state.needs_reauth,
        error_code: yt_state.error_code,
        reason: yt_state.reason,
        tripped_at: if yt_state.needs_reauth {
            yt_state.updated_at.clone()
        } else {
            None
        },
        cookie_updated_at: yt_state.updated_at,
        recommend_alt_account: false,
    }
}

pub fn emit_platform_auth_changed(app: &AppHandle, status: PlatformAuthStatus) {
    if status.platform == PlatformId::Xiaohongshu {
        let _ = app.emit(
            XHS_AUTH_CHANGED_EVENT,
            XiaohongshuAuthChangedPayload {
                signed_in: status.signed_in,
                circuit_open: status.circuit_open,
            },
        );
    }
    let _ = app.emit(
        PLATFORM_AUTH_CHANGED_EVENT,
        PlatformAuthChangedPayload { status },
    );
}

/// Sync Xiaohongshu cookies from a cookie header string into SQLite parser
/// config, clear the circuit breaker when valid session cookies are present,
/// and emit `platform-auth-changed` / `xiaohongshu-auth-changed`.
async fn persist_xhs_cookie_sync(
    app: &AppHandle,
    state: &AppState,
    cookie_header: Option<String>,
    webview_signed_in: bool,
    clear_breaker_on_sync: bool,
) -> AppResult<PlatformAuthStatus> {
    let status = state
        .db
        .write(move |conn| -> AppResult<PlatformAuthStatus> {
            if let Some(header) = cookie_header.as_deref() {
                parsers::set_parser_cookie(conn, parsers::XIAOHONGSHU, Some(header))?;
                let mut xhs_state = XhsState::load(conn);
                xhs_state.mark_cookie_updated();
                if clear_breaker_on_sync && xhs_state.clear_circuit_breaker() {
                    // The breaker just closed: a feed the trip left in backoff
                    // or auto-paused must be pollable again right away.
                    let _ = db::recover_xiaohongshu_feeds(conn);
                }
                xhs_state.save(conn);
            }
            Ok(build_xhs_status(conn, webview_signed_in))
        })
        .await?;
    emit_platform_auth_changed(app, status.clone());
    Ok(status)
}

/// Record a Xiaohongshu risk-control / auth failure into `XhsState` and emit
/// `platform-auth-changed` so the UI can immediately prompt in-app verification.
pub async fn record_xhs_circuit_trip(
    app: &AppHandle,
    state: &AppState,
    code: &str,
    reason: String,
) {
    let code_owned = code.to_string();
    let (_, webview_signed_in) = read_xhs_cookies_from_webview(app);
    let status = state
        .db
        .write(move |conn| {
            let mut xhs_state = XhsState::load(conn);
            xhs_state.trip_circuit_breaker(&code_owned, reason);
            xhs_state.save(conn);
            build_xhs_status(conn, webview_signed_in)
        })
        .await;
    emit_platform_auth_changed(app, status);
}

/// Whether a background refresh needs the (blocking) webview cookie read to
/// report the Xiaohongshu breaker: only when it was closed before the cycle
/// and is open now. A closed breaker never touches the webview.
fn xhs_status_needs_webview_read(was_open_before: bool, circuit_open_now: bool) -> bool {
    !was_open_before && circuit_open_now
}

/// Emit `platform-auth-changed` if a background refresh tripped the
/// Xiaohongshu circuit breaker.
pub async fn emit_xhs_status_if_newly_tripped(
    app: &AppHandle,
    state: &AppState,
    was_open_before: bool,
) {
    if was_open_before {
        return;
    }
    // Cheap DB check first: the webview cookie read blocks the main thread,
    // so it is only worth its cost when the breaker really tripped.
    let circuit_open_now = state
        .db
        .read(|conn| XhsState::load(conn).is_circuit_open())
        .await;
    if !xhs_status_needs_webview_read(was_open_before, circuit_open_now) {
        return;
    }
    let (_, webview_signed_in) = read_xhs_cookies_from_webview(app);
    let status = state
        .db
        .read(move |conn| build_xhs_status(conn, webview_signed_in))
        .await;
    emit_platform_auth_changed(app, status);
}

/// Mark YouTube as needing re-authentication (e.g. after an authenticated
/// transcript extraction was rejected with `youtubeAuthInvalid`) and emit
/// `platform-auth-changed`.
pub async fn mark_youtube_reauth_required(
    app: &AppHandle,
    state: &AppState,
    code: &str,
    reason: &str,
) {
    let code_owned = code.to_string();
    let reason_owned = reason.to_string();
    let signed_in = crate::yt_embed::check_youtube_signed_in(app);
    let status = state
        .db
        .write(move |conn| {
            let mut yt_state = YoutubeAuthState::load(conn);
            yt_state.mark_reauth(&code_owned, reason_owned);
            yt_state.save(conn);
            build_youtube_status(conn, signed_in)
        })
        .await;
    emit_platform_auth_changed(app, status);
}

/// Clear YouTube's `needs_reauth` flag after an authenticated request or
/// sign-in succeeds, emitting `platform-auth-changed` if the state changed.
pub async fn clear_youtube_reauth_required(app: &AppHandle, state: &AppState) {
    let signed_in = crate::yt_embed::check_youtube_signed_in(app);
    let changed_status = state
        .db
        .write(move |conn| {
            let mut yt_state = YoutubeAuthState::load(conn);
            if yt_state.clear_reauth() {
                yt_state.save(conn);
                Some(build_youtube_status(conn, signed_in))
            } else {
                None
            }
        })
        .await;
    if let Some(status) = changed_status {
        emit_platform_auth_changed(app, status);
    }
}

/// Whether a `youtube-auth-changed` event may clear `needs_reauth`: only the
/// completed-sign-in path proves the session, never a plain window close
/// (which only sees that auth cookie *names* exist).
fn youtube_auth_event_clears_reauth(signed_in: bool, session_verified: bool) -> bool {
    signed_in && session_verified
}

/// Hook invoked by `yt_embed` whenever `youtube-auth-changed` is emitted so
/// the unified platform auth state stays synchronized. `session_verified` is
/// `true` only for the completed-sign-in path (see
/// [`youtube_auth_event_clears_reauth`]).
pub fn on_youtube_auth_changed(app: &AppHandle, signed_in: bool, session_verified: bool) {
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app_handle.state::<AppState>();
        let status = state
            .db
            .write(move |conn| {
                let mut yt_state = YoutubeAuthState::load(conn);
                if youtube_auth_event_clears_reauth(signed_in, session_verified) {
                    yt_state.clear_reauth();
                    yt_state.save(conn);
                }
                build_youtube_status(conn, signed_in)
            })
            .await;
        emit_platform_auth_changed(&app_handle, status);
    });
}

/* ── Shared in-app sign-in / verification WebView orchestration ────────── */

/// Configuration for an in-app sign-in or verification WebView window that
/// shares Papr's persistent WebView cookie store with zero Tauri IPC access.
pub(crate) struct SigninWebviewConfig<'a> {
    pub open_lock: &'a Mutex<()>,
    pub label: &'static str,
    pub title: &'static str,
    pub inner_size: (f64, f64),
    pub min_inner_size: (f64, f64),
    pub existing_nav_url: Option<url::Url>,
    pub error_context: &'static str,
}

/// Open (or focus and optionally navigate) a singleton in-app sign-in WebView
/// window with unified desktop User-Agent, HTTPS-only navigation guard,
/// external popup forwarding, and `Arc<AtomicBool>` close-race protection.
///
/// `prepare` runs under `open_lock` only when no existing window is found,
/// avoiding unnecessary cookie IPC checks when re-focusing an open window.
pub(crate) fn open_or_focus_signin_webview<FPrepare, FPage, FClose>(
    app: &AppHandle,
    config: SigninWebviewConfig<'_>,
    prepare: FPrepare,
    on_page_finished: FPage,
    on_destroyed: FClose,
) -> AppResult<()>
where
    FPrepare: FnOnce() -> (url::Url, bool),
    FPage: Fn(tauri::WebviewWindow, &url::Url, Arc<AtomicBool>, bool) + Send + Sync + 'static,
    FClose: Fn() + Send + 'static,
{
    let _open_guard = config.open_lock.lock().unwrap_or_else(|e| e.into_inner());

    if let Some(existing) = app.get_webview_window(config.label) {
        if let Some(nav_url) = config.existing_nav_url {
            let _ = existing.navigate(nav_url);
        }
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let (url, already_signed_in) = prepare();
    let handled = Arc::new(AtomicBool::new(false));
    let handled_page = Arc::clone(&handled);
    let app_popup = app.clone();

    let win = WebviewWindowBuilder::new(app, config.label, WebviewUrl::External(url))
        .title(config.title)
        .inner_size(config.inner_size.0, config.inner_size.1)
        .min_inner_size(config.min_inner_size.0, config.min_inner_size.1)
        .center()
        .user_agent(desktop_browser_user_agent())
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
            on_page_finished(
                window,
                payload.url(),
                Arc::clone(&handled_page),
                already_signed_in,
            );
        })
        .build()
        .map_err(|e| AppError::other(format!("{}: {e}", config.error_context)))?;

    let handled_close = Arc::clone(&handled);
    win.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) && !handled_close.swap(true, Ordering::SeqCst) {
            on_destroyed();
        }
    });

    Ok(())
}

/* ── Xiaohongshu in-app sign-in / verification window ────────────────── */

/// Decide which Xiaohongshu cookie header a sign-in-window close persists.
/// A window closed without a session only holds an anonymous jar (`a1`,
/// `webId`): it must never replace a stored `web_session`. An explicit
/// [`sync_platform_cookies`] bypasses this and always takes the webview jar.
fn cookie_header_after_window_close(
    stored: Option<&str>,
    webview: Option<&str>,
    signed_in: bool,
) -> Option<String> {
    let webview = webview.map(str::trim).filter(|c| !c.is_empty())?;
    if signed_in || !stored.is_some_and(|c| c.contains("web_session=")) {
        Some(webview.to_string())
    } else {
        None
    }
}

/// Open (or focus) the dedicated in-app Xiaohongshu sign-in / captcha
/// verification window sharing Papr's persistent WebView cookie store.
#[tauri::command]
pub async fn open_xiaohongshu_signin(
    app: AppHandle,
    state: State<'_, AppState>,
    target_url: Option<String>,
) -> AppResult<()> {
    let was_circuit_open = state
        .db
        .read(|conn| XhsState::load(conn).is_circuit_open())
        .await;

    let url = resolve_xhs_signin_url(target_url.as_deref());
    let existing_nav_url = target_url
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
        .then(|| url.clone());
    let saw_challenge = Arc::new(AtomicBool::new(is_xhs_challenge_or_login_url(&url)));

    let app_prepare = app.clone();
    let app_page = app.clone();
    let app_close = app.clone();

    open_or_focus_signin_webview(
        &app,
        SigninWebviewConfig {
            open_lock: &XHS_SIGNIN_OPEN_LOCK,
            label: XHS_SIGNIN_WINDOW_LABEL,
            title: "Xiaohongshu Verification",
            inner_size: (540.0, 720.0),
            min_inner_size: (420.0, 540.0),
            existing_nav_url,
            error_context: "Failed to open Xiaohongshu window",
        },
        move || {
            let (_, already_signed_in) = read_xhs_cookies_from_webview(&app_prepare);
            (url, already_signed_in)
        },
        move |window, loaded_url, handled, already_signed_in| {
            if is_xhs_challenge_or_login_url(loaded_url) {
                saw_challenge.store(true, Ordering::SeqCst);
                return;
            }
            if !is_xhs_post_verify_url(loaded_url) {
                return;
            }

            // Auto-close only when the user completed a fresh sign-in or
            // transitioned out of a challenge/login page. If they already had
            // a session cookie and opened `/explore` directly to re-verify,
            // leave the window open until they finish and close it (which
            // triggers `WindowEvent::Destroyed` cookie sync + breaker reset).
            let should_auto_close = !already_signed_in || saw_challenge.load(Ordering::SeqCst);
            if !should_auto_close {
                return;
            }

            let app_task = app_page.clone();
            tauri::async_runtime::spawn(async move {
                let (cookie_header, signed_in) = match window.cookies() {
                    Ok(cookies) => {
                        let entries: Vec<(Option<&str>, &str, &str)> = cookies
                            .iter()
                            .map(|c| (c.domain(), c.name(), c.value()))
                            .collect();
                        let has_auth = has_xiaohongshu_auth_cookie_entries(entries.iter().copied());
                        let header = build_xiaohongshu_cookie_header(entries);
                        (header, has_auth)
                    }
                    Err(_) => (None, false),
                };

                if signed_in && !handled.swap(true, Ordering::SeqCst) {
                    let state = app_task.state::<AppState>();
                    let _ =
                        persist_xhs_cookie_sync(&app_task, &state, cookie_header, true, true).await;
                    let _ = window.close();
                }
            });
        },
        move || {
            let app_task = app_close.clone();
            tauri::async_runtime::spawn(async move {
                let (webview_cookie, signed_in) = read_xhs_cookies_from_webview(&app_task);
                let state = app_task.state::<AppState>();
                let stored = state
                    .db
                    .read(|conn| parsers::cookie_credentials(conn, parsers::XIAOHONGSHU))
                    .await;
                let cookie_header = cookie_header_after_window_close(
                    stored.as_deref(),
                    webview_cookie.as_deref(),
                    signed_in,
                );
                // Clear the breaker on window close if we have a session cookie
                // OR if the user explicitly opened the window while tripped.
                let clear_breaker = signed_in || was_circuit_open;
                let _ = persist_xhs_cookie_sync(
                    &app_task,
                    &state,
                    cookie_header,
                    signed_in,
                    clear_breaker,
                )
                .await;
            });
        },
    )
}

/* ── Unified platform auth Tauri commands ────────────────────────────── */

/// Query the current auth and circuit-breaker status for one platform.
#[tauri::command]
pub async fn get_platform_auth_status(
    app: AppHandle,
    state: State<'_, AppState>,
    platform: PlatformId,
) -> AppResult<PlatformAuthStatus> {
    match platform {
        PlatformId::Xiaohongshu => {
            let (_, webview_signed_in) = read_xhs_cookies_from_webview(&app);
            Ok(state
                .db
                .read(move |conn| build_xhs_status(conn, webview_signed_in))
                .await)
        }
        PlatformId::Youtube => {
            let signed_in = crate::yt_embed::check_youtube_signed_in(&app);
            Ok(state
                .db
                .read(move |conn| build_youtube_status(conn, signed_in))
                .await)
        }
    }
}

/// Query auth and circuit-breaker statuses for all managed platforms.
#[tauri::command]
pub async fn list_platform_auth_statuses(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<Vec<PlatformAuthStatus>> {
    let (_, xhs_webview_signed_in) = read_xhs_cookies_from_webview(&app);
    let yt_signed_in = crate::yt_embed::check_youtube_signed_in(&app);
    Ok(state
        .db
        .read(move |conn| {
            vec![
                build_xhs_status(conn, xhs_webview_signed_in),
                build_youtube_status(conn, yt_signed_in),
            ]
        })
        .await)
}

/// Clear stored platform auth credentials / re-auth flags and emit
/// `platform-auth-changed`.
#[tauri::command]
pub async fn clear_platform_auth(
    app: AppHandle,
    state: State<'_, AppState>,
    platform: PlatformId,
) -> AppResult<PlatformAuthStatus> {
    let status = match platform {
        PlatformId::Xiaohongshu => {
            state
                .db
                .write(|conn| -> AppResult<PlatformAuthStatus> {
                    parsers::set_parser_cookie(conn, parsers::XIAOHONGSHU, None)?;
                    let mut xhs_state = XhsState::load(conn);
                    if xhs_state.clear_circuit_breaker() {
                        let _ = db::recover_xiaohongshu_feeds(conn);
                    }
                    xhs_state.cookie_updated_at = None;
                    xhs_state.save(conn);
                    Ok(build_xhs_status(conn, false))
                })
                .await?
        }
        PlatformId::Youtube => {
            let signed_in = crate::yt_embed::check_youtube_signed_in(&app);
            state
                .db
                .write(move |conn| {
                    let mut yt_state = YoutubeAuthState::load(conn);
                    yt_state.clear_reauth();
                    yt_state.updated_at = None;
                    yt_state.save(conn);
                    build_youtube_status(conn, signed_in)
                })
                .await
        }
    };
    emit_platform_auth_changed(&app, status.clone());
    Ok(status)
}

/// Manually reset a platform's circuit breaker / re-auth pause state so
/// background polling can resume.
#[tauri::command]
pub async fn reset_platform_circuit_breaker(
    app: AppHandle,
    state: State<'_, AppState>,
    platform: PlatformId,
) -> AppResult<PlatformAuthStatus> {
    let status = match platform {
        PlatformId::Xiaohongshu => {
            let (_, webview_signed_in) = read_xhs_cookies_from_webview(&app);
            state
                .db
                .write(move |conn| {
                    let mut xhs_state = XhsState::load(conn);
                    // A reset is meant to resume polling: the breaker closes
                    // and a feed the trip left in backoff or auto-paused is
                    // due again right away.
                    if xhs_state.clear_circuit_breaker() {
                        let _ = db::recover_xiaohongshu_feeds(conn);
                    }
                    xhs_state.save(conn);
                    build_xhs_status(conn, webview_signed_in)
                })
                .await
        }
        PlatformId::Youtube => {
            let signed_in = crate::yt_embed::check_youtube_signed_in(&app);
            state
                .db
                .write(move |conn| {
                    let mut yt_state = YoutubeAuthState::load(conn);
                    yt_state.clear_reauth();
                    yt_state.save(conn);
                    build_youtube_status(conn, signed_in)
                })
                .await
        }
    };
    emit_platform_auth_changed(&app, status.clone());
    Ok(status)
}

/// Explicitly sync cookies from Papr's shared WebView cookie store for the
/// given platform, clearing the circuit breaker / re-auth state when a valid
/// session is detected.
#[tauri::command]
pub async fn sync_platform_cookies(
    app: AppHandle,
    state: State<'_, AppState>,
    platform: PlatformId,
) -> AppResult<PlatformAuthStatus> {
    match platform {
        PlatformId::Xiaohongshu => {
            let (cookie_header, signed_in) = read_xhs_cookies_from_webview(&app);
            persist_xhs_cookie_sync(&app, &state, cookie_header, signed_in, signed_in).await
        }
        PlatformId::Youtube => {
            let signed_in = crate::yt_embed::check_youtube_signed_in(&app);
            let status = state
                .db
                .write(move |conn| {
                    let mut yt_state = YoutubeAuthState::load(conn);
                    if signed_in {
                        yt_state.clear_reauth();
                        yt_state.save(conn);
                    }
                    build_youtube_status(conn, signed_in)
                })
                .await;
            emit_platform_auth_changed(&app, status.clone());
            Ok(status)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xhs_cookie_domain_suffix_matching() {
        assert!(is_xiaohongshu_cookie_domain(Some(".xiaohongshu.com")));
        assert!(is_xiaohongshu_cookie_domain(Some("xiaohongshu.com")));
        assert!(is_xiaohongshu_cookie_domain(Some("www.xiaohongshu.com")));
        assert!(is_xiaohongshu_cookie_domain(Some("edith.xiaohongshu.com")));
        assert!(!is_xiaohongshu_cookie_domain(Some("evilxiaohongshu.com")));
        assert!(!is_xiaohongshu_cookie_domain(Some("example.com")));
        assert!(!is_xiaohongshu_cookie_domain(None));
    }

    #[test]
    fn xhs_auth_cookie_detection_and_header_building() {
        let entries = vec![
            (Some(".xiaohongshu.com"), "a1", "abc123"),
            (Some(".xiaohongshu.com"), "web_session", "sess_xyz"),
            (Some(".google.com"), "SID", "should_not_leak"),
            (Some(".xiaohongshu.com"), "empty", "   "),
            (Some(".xiaohongshu.com"), "bad;name", "val"),
        ];
        assert!(has_xiaohongshu_auth_cookie_entries(entries.iter().copied()));
        let header = build_xiaohongshu_cookie_header(entries).unwrap();
        assert_eq!(header, "a1=abc123; web_session=sess_xyz");
        assert!(!header.contains("should_not_leak"));
    }

    #[test]
    fn xhs_signin_url_validation_and_classification() {
        assert!(is_allowed_xhs_signin_url(
            &url::Url::parse("https://www.xiaohongshu.com/explore").unwrap()
        ));
        assert!(is_allowed_xhs_signin_url(
            &url::Url::parse("https://xiaohongshu.com/website-login/captcha").unwrap()
        ));
        assert!(!is_allowed_xhs_signin_url(
            &url::Url::parse("http://www.xiaohongshu.com/explore").unwrap()
        ));
        assert!(!is_allowed_xhs_signin_url(
            &url::Url::parse("https://evil.example/explore").unwrap()
        ));

        assert_eq!(
            resolve_xhs_signin_url(Some("https://evil.example")).as_str(),
            XHS_DEFAULT_SIGNIN_URL
        );
        assert_eq!(
            resolve_xhs_signin_url(Some("https://www.xiaohongshu.com/user/profile/123")).as_str(),
            "https://www.xiaohongshu.com/user/profile/123"
        );

        let captcha_url =
            url::Url::parse("https://www.xiaohongshu.com/website-login/captcha").unwrap();
        assert!(is_xhs_challenge_or_login_url(&captcha_url));
        assert!(!is_xhs_post_verify_url(&captcha_url));

        let explore_url = url::Url::parse("https://www.xiaohongshu.com/explore").unwrap();
        assert!(!is_xhs_challenge_or_login_url(&explore_url));
        assert!(is_xhs_post_verify_url(&explore_url));
    }

    #[test]
    fn youtube_auth_state_persists_and_clears() {
        let conn = db::open(std::path::Path::new(":memory:")).unwrap();
        let initial = YoutubeAuthState::load(&conn);
        assert!(!initial.needs_reauth);

        let mut st = initial;
        st.mark_reauth("youtubeAuthInvalid", "bot check");
        st.save(&conn);

        let reloaded = YoutubeAuthState::load(&conn);
        assert!(reloaded.needs_reauth);
        assert_eq!(reloaded.error_code.as_deref(), Some("youtubeAuthInvalid"));

        let mut cleared = reloaded;
        assert!(cleared.clear_reauth());
        cleared.save(&conn);
        let final_state = YoutubeAuthState::load(&conn);
        assert!(!final_state.needs_reauth);
        assert!(final_state.error_code.is_none());
    }

    #[test]
    fn youtube_auth_event_clears_reauth_only_for_a_completed_sign_in() {
        // Closing the sign-in window only proves auth cookie names exist.
        assert!(!youtube_auth_event_clears_reauth(true, false));
        assert!(!youtube_auth_event_clears_reauth(false, false));
        assert!(!youtube_auth_event_clears_reauth(false, true));
        assert!(youtube_auth_event_clears_reauth(true, true));
    }

    #[test]
    fn xhs_status_reads_the_webview_only_for_a_new_trip() {
        assert!(!xhs_status_needs_webview_read(false, false));
        assert!(!xhs_status_needs_webview_read(true, true));
        assert!(!xhs_status_needs_webview_read(true, false));
        assert!(xhs_status_needs_webview_read(false, true));
    }

    #[test]
    fn xhs_window_close_never_replaces_a_stored_session_with_an_anonymous_jar() {
        let stored = "a1=old; webId=old; web_session=valid";
        // Closed without signing in: the anonymous jar must not win.
        assert_eq!(
            cookie_header_after_window_close(Some(stored), Some("a1=x; webId=y"), false),
            None
        );
        // Signed in: the webview session replaces the stored cookie.
        assert_eq!(
            cookie_header_after_window_close(Some(stored), Some("a1=x; web_session=fresh"), true)
                .as_deref(),
            Some("a1=x; web_session=fresh")
        );
        // Nothing to read from the webview: keep whatever is stored.
        assert_eq!(
            cookie_header_after_window_close(Some(stored), None, true),
            None
        );
        // Anonymous user (no stored session): anonymous cookies are still kept.
        assert_eq!(
            cookie_header_after_window_close(None, Some(" a1=x; webId=y "), false).as_deref(),
            Some("a1=x; webId=y")
        );
    }
}

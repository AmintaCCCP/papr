//! Diagnostic event ring buffer, strict secret redaction engine, and
//! dual-format (JSON / plain text) diagnostic report generation.
//!
//! Designed to be completely UI-free so both the Tauri desktop app and headless
//! CLI can record structured fetch/pipeline/runtime diagnostics and export
//! thoroughly redacted support bundles with zero plaintext credential leakage.

use crate::db;
use crate::error::{AppError, AppResult};
use chrono::{SecondsFormat, Utc};
use regex::Regex;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

/// Current schema version for [`DiagnosticReport`].
pub const DIAGNOSTIC_SCHEMA_VERSION: u32 = 1;

/// Default bounded capacity of the in-memory diagnostic ring buffer.
pub const DEFAULT_DIAGNOSTIC_BUFFER_CAPACITY: usize = 800;

/// Maximum retained byte length for any individual text field in a diagnostic
/// event or failed feed entry (UTF-8 char-boundary safe truncation).
pub const MAX_DIAGNOSTIC_FIELD_BYTES: usize = 4096;

/// Pre-redaction safety cap applied before running redaction regexes so a
/// multi-megabyte HTML dump cannot stall logging while still redacting secrets
/// that start inside the retained prefix.
const PRE_REDACT_CAP_BYTES: usize = 64 * 1024;

/// Default total byte ceiling for all buffered events in [`DiagnosticBuffer`].
pub const MAX_DIAGNOSTIC_BUFFER_BYTES: usize = 512 * 1024;

/// Suffix appended when a diagnostic text field exceeds [`MAX_DIAGNOSTIC_FIELD_BYTES`].
pub const TRUNCATED_SUFFIX: &str = "…[truncated]";

/// Redaction placeholder used throughout logs, URLs, and exported reports.
pub const REDACTED_PLACEHOLDER: &str = "[REDACTED]";

/// Truncate `s` to at most `max_bytes` UTF-8 bytes without splitting a
/// multi-byte character. Appends [`TRUNCATED_SUFFIX`] when truncated and space
/// permits.
pub fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    if max_bytes <= TRUNCATED_SUFFIX.len() {
        let mut end = max_bytes;
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        return s[..end].to_string();
    }
    let budget = max_bytes - TRUNCATED_SUFFIX.len();
    let mut end = budget;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + TRUNCATED_SUFFIX.len());
    out.push_str(&s[..end]);
    out.push_str(TRUNCATED_SUFFIX);
    out
}

fn cap_before_redact(s: &str) -> &str {
    if s.len() <= PRE_REDACT_CAP_BYTES {
        return s;
    }
    let mut end = PRE_REDACT_CAP_BYTES;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn redact_and_cap_text(s: &str) -> String {
    let redacted = redact_text(cap_before_redact(s));
    truncate_utf8_bytes(&redacted, MAX_DIAGNOSTIC_FIELD_BYTES)
}

fn redact_and_cap_url(s: &str) -> String {
    let redacted = redact_url(cap_before_redact(s));
    truncate_utf8_bytes(&redacted, MAX_DIAGNOSTIC_FIELD_BYTES)
}

/// Severity level of a structured diagnostic event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticLevel {
    Info,
    Warn,
    Error,
}

impl DiagnosticLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            DiagnosticLevel::Info => "info",
            DiagnosticLevel::Warn => "warn",
            DiagnosticLevel::Error => "error",
        }
    }
}

/// Functional category of a structured diagnostic event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticCategory {
    Runtime,
    FeedFetch,
    Redirect,
    Ssrf,
    Proxy,
    AiPipeline,
    Dedup,
    Fulltext,
}

impl DiagnosticCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            DiagnosticCategory::Runtime => "runtime",
            DiagnosticCategory::FeedFetch => "feed_fetch",
            DiagnosticCategory::Redirect => "redirect",
            DiagnosticCategory::Ssrf => "ssrf",
            DiagnosticCategory::Proxy => "proxy",
            DiagnosticCategory::AiPipeline => "ai_pipeline",
            DiagnosticCategory::Dedup => "dedup",
            DiagnosticCategory::Fulltext => "fulltext",
        }
    }
}

/// One HTTP redirect hop captured during feed or page fetching.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RedirectHop {
    pub status: u16,
    pub from_url: String,
    pub to_url: String,
}

impl RedirectHop {
    pub fn new(status: u16, from_url: &str, to_url: &str) -> Self {
        Self {
            status,
            from_url: redact_and_cap_url(from_url),
            to_url: redact_and_cap_url(to_url),
        }
    }

    pub fn redact_in_place(&mut self) {
        self.from_url = redact_and_cap_url(&self.from_url);
        self.to_url = redact_and_cap_url(&self.to_url);
    }

    fn estimated_bytes(&self) -> usize {
        std::mem::size_of::<u16>() + self.from_url.len() + self.to_url.len()
    }
}

/// Optional structured details attached to a [`DiagnosticEvent`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticEventDetails {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_class: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub redirect_chain: Vec<RedirectHop>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, String>,
}

impl DiagnosticEventDetails {
    pub fn is_empty(&self) -> bool {
        self.url.is_none()
            && self.http_status.is_none()
            && self.error_class.is_none()
            && self.redirect_chain.is_empty()
            && self.target.is_none()
            && self.extra.is_empty()
    }

    pub fn redact_in_place(&mut self) {
        if let Some(url) = self.url.as_mut() {
            *url = redact_and_cap_url(url);
        }
        if let Some(cls) = self.error_class.as_mut() {
            *cls = redact_and_cap_text(cls);
        }
        for hop in &mut self.redirect_chain {
            hop.redact_in_place();
        }
        if let Some(target) = self.target.as_mut() {
            *target = redact_and_cap_text(target);
        }
        for (k, v) in self.extra.iter_mut() {
            if is_sensitive_key(k) {
                *v = REDACTED_PLACEHOLDER.to_string();
            } else {
                *v = redact_and_cap_text(v);
            }
        }
    }

    fn estimated_bytes(&self) -> usize {
        self.url.as_deref().map_or(0, str::len)
            + self.error_class.as_deref().map_or(0, str::len)
            + self.target.as_deref().map_or(0, str::len)
            + self
                .redirect_chain
                .iter()
                .map(RedirectHop::estimated_bytes)
                .sum::<usize>()
            + self
                .extra
                .iter()
                .map(|(k, v)| k.len() + v.len())
                .sum::<usize>()
    }
}

/// One structured diagnostic event stored in the ring buffer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticEvent {
    /// RFC 3339 UTC timestamp.
    pub timestamp: String,
    pub level: DiagnosticLevel,
    pub category: DiagnosticCategory,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feed_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub article_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<DiagnosticEventDetails>,
}

impl DiagnosticEvent {
    /// Create a new diagnostic event stamped with the current UTC time and
    /// immediately redacted and capped.
    pub fn new(
        level: DiagnosticLevel,
        category: DiagnosticCategory,
        message: impl AsRef<str>,
    ) -> Self {
        Self {
            timestamp: now_rfc3339(),
            level,
            category,
            message: redact_and_cap_text(message.as_ref()),
            feed_id: None,
            article_id: None,
            details: None,
        }
    }

    /// Construct an event whose strings have already been redacted and capped.
    fn from_redacted(
        level: DiagnosticLevel,
        category: DiagnosticCategory,
        message: String,
        feed_id: Option<i64>,
        details: Option<DiagnosticEventDetails>,
    ) -> Self {
        Self {
            timestamp: now_rfc3339(),
            level,
            category,
            message,
            feed_id,
            article_id: None,
            details: details.filter(|d| !d.is_empty()),
        }
    }

    pub fn with_feed_id(mut self, feed_id: Option<i64>) -> Self {
        self.feed_id = feed_id;
        self
    }

    pub fn with_article_id(mut self, article_id: Option<i64>) -> Self {
        self.article_id = article_id;
        self
    }

    pub fn with_details(mut self, mut details: DiagnosticEventDetails) -> Self {
        details.redact_in_place();
        if !details.is_empty() {
            self.details = Some(details);
        }
        self
    }

    pub fn redact_in_place(&mut self) {
        self.message = redact_and_cap_text(&self.message);
        if let Some(details) = self.details.as_mut() {
            details.redact_in_place();
        }
    }

    /// Approximate heap byte footprint of this event's string content.
    pub fn estimated_bytes(&self) -> usize {
        self.timestamp.len()
            + self.message.len()
            + self
                .details
                .as_ref()
                .map_or(0, DiagnosticEventDetails::estimated_bytes)
    }
}

struct BufferState {
    events: VecDeque<DiagnosticEvent>,
    total_bytes: usize,
}

/// Thread-safe, count- and byte-bounded ring buffer for diagnostic events.
pub struct DiagnosticBuffer {
    capacity: usize,
    max_bytes: usize,
    state: Mutex<BufferState>,
    dropped_events: AtomicU64,
}

impl DiagnosticBuffer {
    /// Create a ring buffer holding at most `capacity` (minimum 1) recent events
    /// and at most [`MAX_DIAGNOSTIC_BUFFER_BYTES`] total estimated bytes.
    pub fn with_capacity(capacity: usize) -> Self {
        Self::with_limits(capacity, MAX_DIAGNOSTIC_BUFFER_BYTES)
    }

    /// Create a ring buffer with explicit event count and total byte limits.
    pub fn with_limits(capacity: usize, max_bytes: usize) -> Self {
        let cap = capacity.max(1);
        let byte_cap = max_bytes.max(1);
        Self {
            capacity: cap,
            max_bytes: byte_cap,
            state: Mutex::new(BufferState {
                events: VecDeque::with_capacity(cap.min(1024)),
                total_bytes: 0,
            }),
            dropped_events: AtomicU64::new(0),
        }
    }

    /// Maximum number of events retained in memory.
    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// Maximum total estimated bytes retained in memory.
    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    /// Current total estimated bytes of buffered events.
    pub fn total_bytes(&self) -> usize {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.total_bytes
    }

    /// Push an event into the ring buffer, redacting and capping it in place,
    /// and evicting oldest events until both count and byte limits are met.
    pub fn push(&self, mut event: DiagnosticEvent) {
        event.redact_in_place();
        self.push_already_redacted(event);
    }

    /// Push an event that was already redacted and capped once at construction.
    fn push_already_redacted(&self, event: DiagnosticEvent) {
        let ev_bytes = event.estimated_bytes();
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !guard.events.is_empty()
            && (guard.events.len() >= self.capacity
                || guard.total_bytes.saturating_add(ev_bytes) > self.max_bytes)
        {
            if let Some(old) = guard.events.pop_front() {
                guard.total_bytes = guard.total_bytes.saturating_sub(old.estimated_bytes());
                self.dropped_events.fetch_add(1, Ordering::Relaxed);
            }
        }
        guard.total_bytes = guard.total_bytes.saturating_add(ev_bytes);
        guard.events.push_back(event);
    }

    /// Return a cloned snapshot of all buffered events in chronological order.
    pub fn snapshot(&self) -> Vec<DiagnosticEvent> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.events.iter().cloned().collect()
    }

    /// Number of currently buffered events.
    pub fn len(&self) -> usize {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.events.len()
    }

    /// Returns `true` when no events are currently buffered.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Total number of older events evicted since the buffer was created.
    pub fn dropped_count(&self) -> u64 {
        self.dropped_events.load(Ordering::Relaxed)
    }

    /// Clear all buffered events and reset the dropped counter and byte total.
    pub fn clear(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.events.clear();
        guard.total_bytes = 0;
        self.dropped_events.store(0, Ordering::Relaxed);
    }
}

impl Default for DiagnosticBuffer {
    fn default() -> Self {
        Self::with_capacity(DEFAULT_DIAGNOSTIC_BUFFER_CAPACITY)
    }
}

/// Process-wide diagnostic event ring buffer shared by `papr-core` and
/// `src-tauri`.
pub fn global_buffer() -> &'static DiagnosticBuffer {
    static GLOBAL: OnceLock<DiagnosticBuffer> = OnceLock::new();
    GLOBAL.get_or_init(DiagnosticBuffer::default)
}

/// Record a structured diagnostic event into the process-wide ring buffer.
pub fn record_event(event: DiagnosticEvent) {
    global_buffer().push(event);
}

/// Record a runtime log message into the process-wide ring buffer with a
/// single redaction pass, returning the redacted/capped message so callers
/// (such as stderr mirroring) never emit plaintext secrets.
pub fn record_runtime_log(
    level: DiagnosticLevel,
    category: DiagnosticCategory,
    target: &str,
    message: &str,
) -> String {
    let redacted_msg = redact_and_cap_text(message);
    let details = DiagnosticEventDetails {
        target: if target.is_empty() {
            None
        } else {
            Some(redact_and_cap_text(target))
        },
        ..Default::default()
    };
    global_buffer().push_already_redacted(DiagnosticEvent::from_redacted(
        level,
        category,
        redacted_msg.clone(),
        None,
        Some(details),
    ));
    redacted_msg
}

/// Record a structured fetch/redirect/SSRF/proxy failure into the process-wide
/// ring buffer with a single redaction pass per field.
#[allow(clippy::too_many_arguments)]
pub fn record_fetch_failure(
    level: DiagnosticLevel,
    category: DiagnosticCategory,
    message: impl AsRef<str>,
    url: Option<&str>,
    http_status: Option<u16>,
    error_class: Option<&str>,
    mut redirect_chain: Vec<RedirectHop>,
    feed_id: Option<i64>,
) {
    let redacted_msg = redact_and_cap_text(message.as_ref());
    for hop in &mut redirect_chain {
        hop.from_url = truncate_utf8_bytes(&hop.from_url, MAX_DIAGNOSTIC_FIELD_BYTES);
        hop.to_url = truncate_utf8_bytes(&hop.to_url, MAX_DIAGNOSTIC_FIELD_BYTES);
    }
    let details = DiagnosticEventDetails {
        url: url.map(redact_and_cap_url),
        http_status,
        error_class: error_class.map(redact_and_cap_text),
        redirect_chain,
        target: None,
        extra: BTreeMap::new(),
    };
    global_buffer().push_already_redacted(DiagnosticEvent::from_redacted(
        level,
        category,
        redacted_msg,
        feed_id,
        Some(details),
    ));
}

/// Format current UTC timestamp as RFC 3339 with millisecond precision.
pub fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

// ── Strict Redaction Engine ──────────────────────────────────────────────────

/// Sensitive query parameter / key names that must always be redacted.
const SENSITIVE_KEY_EXACT: &[&str] = &[
    "key",
    "api_key",
    "apikey",
    "api-key",
    "x-api-key",
    "x_api_key",
    "x-goog-api-key",
    "anthropic-api-key",
    "private-token",
    "x-amz-security-token",
    "aws_secret_access_key",
    "cf_access_client_secret",
    "token",
    "access_token",
    "access-token",
    "refresh_token",
    "refresh-token",
    "auth_token",
    "auth-token",
    "id_token",
    "id-token",
    "xsec_token",
    "xsec-token",
    "secret",
    "client_secret",
    "client-secret",
    "api_secret",
    "api-secret",
    "password",
    "passwd",
    "pwd",
    "pass",
    "auth",
    "authorization",
    "proxy-authorization",
    "proxy_authorization",
    "cookie",
    "set-cookie",
    "set_cookie",
    "session",
    "session_id",
    "session-id",
    "web_session",
    "a1",
    "webid",
    "sapisid",
    "apisid",
    "hsid",
    "ssid",
    "sidcc",
    "__secure-1psid",
    "__secure-3psid",
    "__secure-1papisid",
    "__secure-3papisid",
    "login_info",
    "visitor_info1_live",
    "ysc",
    "sid",
    "sig",
    "signature",
    "credential",
    "credentials",
    "private_key",
    "private-key",
];

/// Sensitive HTTP header names (case-insensitive).
const SENSITIVE_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-goog-api-key",
    "anthropic-api-key",
    "x-amz-security-token",
    "private-token",
    "api-key",
];

/// Returns `true` if `key` names a sensitive credential, token, cookie, or
/// secret parameter.
pub fn is_sensitive_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if SENSITIVE_KEY_EXACT.contains(&lower.as_str()) {
        return true;
    }
    lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("apikey")
        || lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("access_key")
        || lower.contains("access-key")
        || lower.contains("cookie")
        || lower.contains("private_key")
        || lower.contains("private-key")
        || lower.contains("credential")
        || lower.contains("web_session")
        || lower.contains("sapisid")
        || lower.contains("apisid")
        || lower.contains("sidcc")
        || lower.contains("1psid")
        || lower.contains("3psid")
        || lower.contains("1papisid")
        || lower.contains("3papisid")
        || lower.contains("login_info")
        || lower.contains("visitor_info1_live")
        || lower.contains("session_id")
        || lower.contains("session-id")
}

/// Redact an HTTP header value based on its header name.
pub fn redact_header(name: &str, value: &str) -> String {
    let lower = name.trim().to_ascii_lowercase();
    if SENSITIVE_HEADERS.contains(&lower.as_str()) || is_sensitive_key(&lower) {
        REDACTED_PLACEHOLDER.to_string()
    } else {
        redact_text(value)
    }
}

/// Redact credentials, sensitive path segments, sensitive query parameters, and
/// fragments from a URL string.
///
/// - Userinfo (`http://user:pass@host`) becomes `http://***@host`.
/// - Path segments are scrubbed with [`redact_text`].
/// - Sensitive query parameters (`key`, `api_key`, `token`, `xsec_token`, etc.)
///   have their values replaced with `[REDACTED]`.
/// - Other query values are scrubbed with [`redact_text`] and properly
///   percent-encoded while preserving literal `[REDACTED]` placeholders.
/// - Fragments are scrubbed with [`redact_text`].
/// - Non-URL or malformed strings fall back to [`redact_text`].
pub fn redact_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let Ok(mut parsed) = url::Url::parse(trimmed) else {
        return redact_raw_userinfo_and_text(trimmed);
    };

    let had_credentials = !parsed.username().is_empty() || parsed.password().is_some();
    if had_credentials {
        let _ = parsed.set_username("***");
        let _ = parsed.set_password(None);
    }

    let orig_path = parsed.path().to_string();
    if !orig_path.is_empty() {
        let scrubbed_path = redact_text(&orig_path);
        if scrubbed_path != orig_path {
            parsed.set_path(&scrubbed_path);
        }
    }

    if parsed.query().is_some() {
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| {
                let k_str = k.into_owned();
                let enc_k: String =
                    url::form_urlencoded::byte_serialize(k_str.as_bytes()).collect();
                let enc_v = if is_sensitive_key(&k_str) {
                    REDACTED_PLACEHOLDER.to_string()
                } else {
                    let clean = redact_text(&v);
                    let encoded: String =
                        url::form_urlencoded::byte_serialize(clean.as_bytes()).collect();
                    encoded.replace("%5BREDACTED%5D", REDACTED_PLACEHOLDER)
                };
                (enc_k, enc_v)
            })
            .collect();
        if !pairs.is_empty() {
            let rebuilt = pairs
                .into_iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("&");
            parsed.set_query(Some(&rebuilt));
        }
    }

    if let Some(frag) = parsed.fragment().map(str::to_string) {
        let clean = redact_text(&frag);
        parsed.set_fragment(Some(&clean));
    }

    parsed.to_string()
}

/// Redact a proxy URL setting, preserving protocol and loopback locality while
/// scrubbing credentials and masking non-loopback hostnames/IPs.
pub fn redact_proxy_url(raw: &str) -> String {
    let trimmed = raw.trim();
    match trimmed {
        "" | "system" => return "system".to_string(),
        "none" => return "none".to_string(),
        _ => {}
    }

    // Preserve already-redacted proxy URLs (`[redacted-host]` is not RFC-3986
    // host syntax and would be rejected by `url::Url::parse`).
    static ALREADY_REDACTED_PROXY_RE: OnceLock<Regex> = OnceLock::new();
    let already_re = ALREADY_REDACTED_PROXY_RE.get_or_init(|| {
        Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://(?:\*\*\*@)?\[redacted-host\](?::\d+)?$")
            .expect("valid redacted proxy regex")
    });
    if already_re.is_match(trimmed) {
        return trimmed.to_string();
    }

    let Ok(parsed) = url::Url::parse(trimmed) else {
        return REDACTED_PLACEHOLDER.to_string();
    };

    let scheme = parsed.scheme();
    let has_auth = !parsed.username().is_empty() || parsed.password().is_some();
    let auth_prefix = if has_auth { "***@" } else { "" };

    let masked_host = match parsed.host_str() {
        Some(host) => {
            let lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
            if lower == "localhost" || lower == "127.0.0.1" || lower == "::1" {
                host.to_string()
            } else {
                "[redacted-host]".to_string()
            }
        }
        None => "[redacted-host]".to_string(),
    };

    match parsed.port() {
        Some(port) => format!("{scheme}://{auth_prefix}{masked_host}:{port}"),
        None => format!("{scheme}://{auth_prefix}{masked_host}"),
    }
}

fn redact_raw_userinfo_and_text(input: &str) -> String {
    static RAW_USERINFO_RE: OnceLock<Regex> = OnceLock::new();
    let re = RAW_USERINFO_RE.get_or_init(|| {
        Regex::new(r"(?i)\b([a-z][a-z0-9+.-]*://)([^\s/@]+)@").expect("valid raw userinfo regex")
    });
    let scrubbed = re.replace_all(input, "${1}***@");
    redact_text(&scrubbed)
}

fn is_ascii_alnum_before(s: &str, pos: usize) -> bool {
    pos > 0 && s.as_bytes()[pos - 1].is_ascii_alphanumeric()
}

fn is_encoded_delim_before(s: &str, pos: usize) -> bool {
    if pos < 3 || s.as_bytes()[pos - 3] != b'%' {
        return false;
    }
    let hex = &s.as_bytes()[pos - 2..pos];
    matches!(
        [hex[0].to_ascii_lowercase(), hex[1].to_ascii_lowercase()],
        [b'3', b'f']
            | [b'2', b'6']
            | [b'3', b'b']
            | [b'2', b'0']
            | [b'2', b'2']
            | [b'2', b'7']
            | [b'2', b'f']
            | [b'3', b'a']
            | [b'0', b'a']
            | [b'0', b'd']
            | [b'7', b'b']
            | [b'5', b'b']
    )
}

fn find_encoded_value_end(s: &str, start: usize) -> usize {
    let bytes = s.as_bytes();
    let mut i = start;
    // Consume an existing `[REDACTED]` placeholder whole so re-running redaction
    // never splits its closing `]` and produces `[REDACTED]]`.
    if s[start..].starts_with(REDACTED_PLACEHOLDER) {
        i += REDACTED_PLACEHOLDER.len();
    }
    while i < bytes.len() {
        let b = bytes[i];
        if matches!(
            b,
            b' ' | b'\t'
                | b'\r'
                | b'\n'
                | b','
                | b'&'
                | b';'
                | b'}'
                | b']'
                | b'"'
                | b'\''
                | b'<'
                | b'>'
                | b')'
        ) {
            break;
        }
        if b == b'%' && i + 2 < bytes.len() {
            let h1 = bytes[i + 1].to_ascii_lowercase();
            let h2 = bytes[i + 2].to_ascii_lowercase();
            if matches!(
                [h1, h2],
                [b'2', b'6']
                    | [b'3', b'b']
                    | [b'2', b'2']
                    | [b'2', b'7']
                    | [b'0', b'a']
                    | [b'0', b'd']
                    | [b'2', b'0']
                    | [b'7', b'd']
                    | [b'5', b'd']
                    | [b'3', b'e']
                    | [b'2', b'9']
                    | [b'2', b'c']
            ) {
                break;
            }
        }
        i += 1;
    }
    i
}

fn redact_encoded_headers(input: &str) -> String {
    static ENC_HEADER_RE: OnceLock<Regex> = OnceLock::new();
    let re = ENC_HEADER_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(Authorization|Proxy-Authorization|Set-Cookie|Cookie|X-Api-Key|X-Auth-Token|X-Goog-Api-Key|Anthropic-Api-Key|X-Amz-Security-Token|Private-Token|Api-Key)(%3[Aa])(?:%20|\s)*",
        )
        .expect("valid encoded header regex")
    });
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    for m in re.find_iter(input) {
        if m.start() < cursor {
            continue;
        }
        let val_start = m.end();
        let after = &input[val_start..];
        let token_start = if after.len() >= 9 && after[..9].eq_ignore_ascii_case("bearer%20") {
            val_start + 9
        } else if after.len() >= 8 && after[..8].eq_ignore_ascii_case("basic%20") {
            val_start + 8
        } else {
            val_start
        };
        let val_end = find_encoded_value_end(input, token_start);
        if val_end == val_start {
            continue;
        }
        out.push_str(&input[cursor..val_start]);
        out.push_str(REDACTED_PLACEHOLDER);
        cursor = val_end;
    }
    out.push_str(&input[cursor..]);
    out
}

fn find_ci_subslice(haystack: &str, needle_lower: &[u8]) -> Option<usize> {
    let hb = haystack.as_bytes();
    if needle_lower.is_empty() || hb.len() < needle_lower.len() {
        return None;
    }
    (0..=hb.len() - needle_lower.len())
        .find(|&i| hb[i..i + needle_lower.len()].eq_ignore_ascii_case(needle_lower))
}

fn rfind_ci_subslice(haystack: &str, needle_lower: &[u8]) -> Option<usize> {
    let hb = haystack.as_bytes();
    if needle_lower.is_empty() || hb.len() < needle_lower.len() {
        return None;
    }
    (0..=hb.len() - needle_lower.len())
        .rev()
        .find(|&i| hb[i..i + needle_lower.len()].eq_ignore_ascii_case(needle_lower))
}

fn redact_encoded_urls(input: &str) -> String {
    static ENC_URL_RE: OnceLock<Regex> = OnceLock::new();
    let re = ENC_URL_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b((?:https?|socks5h?|socks4a?|ftp|imaps?|smtps?|postgres(?:ql)?|redis(?:s)?)%3A%2F%2F)((?:\[redacted-host\]|\[REDACTED\]|[^\s"'<>)\]])+)"#,
        )
        .expect("valid encoded url regex")
    });
    re.replace_all(input, |caps: &regex::Captures<'_>| {
        let prefix = caps.get(1).map_or("", |m| m.as_str());
        let rest = caps.get(2).map_or("", |m| m.as_str());
        let auth_end = [
            find_ci_subslice(rest, b"%2f"),
            find_ci_subslice(rest, b"%3f"),
            rest.find('&'),
            rest.find(';'),
        ]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(rest.len());
        let authority = &rest[..auth_end];
        if let Some(at_pos) = rfind_ci_subslice(authority, b"%40") {
            format!("{prefix}***{}", &rest[at_pos..])
        } else {
            format!("{prefix}{rest}")
        }
    })
    .into_owned()
}

/// Scan the end of a quoted value starting right after its opening delimiter
/// (`quote_char` preceded by `open_bs` backslashes, where `open_bs == 0` for
/// normal JSON strings and `open_bs >= 1` for JSON-escaped strings like `\"...\"`).
/// Returns `(value_end_byte_offset, closing_delim_end_byte_offset)`.
fn scan_quoted_value_end(s: &str, start: usize, quote_char: u8, open_bs: usize) -> (usize, usize) {
    let bytes = s.as_bytes();
    let mut i = start;
    while i < bytes.len() {
        if bytes[i] == quote_char {
            let mut bs = 0;
            let mut k = i;
            while k > start && bytes[k - 1] == b'\\' {
                bs += 1;
                k -= 1;
            }
            let is_closing = if open_bs == 0 {
                bs % 2 == 0
            } else if open_bs == 1 {
                bs < open_bs || bs % 4 == 1
            } else {
                bs <= open_bs
            };
            if is_closing {
                let delim_start = i - bs.min(open_bs);
                return (delim_start, i + 1);
            }
        }
        i += 1;
    }
    (bytes.len(), bytes.len())
}

fn scan_unquoted_value_end(s: &str, start: usize) -> usize {
    let bytes = s.as_bytes();
    let mut i = start;
    // Consume an existing `[REDACTED]` placeholder whole so re-running redaction
    // never stops before its closing `]` and produces `[REDACTED]]`.
    if s[start..].starts_with(REDACTED_PLACEHOLDER) {
        i += REDACTED_PLACEHOLDER.len();
    }
    while i < bytes.len() {
        if matches!(
            bytes[i],
            b' ' | b'\t'
                | b'\r'
                | b'\n'
                | b','
                | b'&'
                | b';'
                | b'}'
                | b']'
                | b'"'
                | b'\''
                | b'<'
                | b'>'
                | b')'
        ) {
            break;
        }
        i += 1;
    }
    i
}

fn redact_kv_secrets(input: &str) -> String {
    static KV_KEY_RE: OnceLock<Regex> = OnceLock::new();
    let re = KV_KEY_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)(?P<oq>\\+["']|["'])?(?P<k>[A-Za-z0-9_-]*(?:api[_-]?key|apikey|token|secret|password|passwd|pwd|cookie|private[_-]?key|credentials?|session[_-]?id|web[_-]?session|sapisid|apisid|sidcc|1psid|3psid|1papisid|3papisid|login[_-]?info|visitor[_-]?info1[_-]?live|access[_-]?key)|key|auth|authorization|proxy[_-]authorization|set[_-]cookie|x[_-]api[_-]key|x[_-]auth[_-]token|sid|pass|session|sig|signature|a1|webid|hsid|ssid|ysc)(?P<cq>\\+["']|["'])?(?P<sep>\s*[=:]\s*)"#,
        )
        .expect("valid kv secret key regex")
    });

    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;

    for caps in re.captures_iter(input) {
        let Some(full) = caps.get(0) else {
            continue;
        };
        if full.start() < cursor {
            continue;
        }
        let oq = caps.name("oq").map_or("", |m| m.as_str());
        let cq = caps.name("cq").map_or("", |m| m.as_str());
        if oq != cq {
            continue;
        }
        if oq.is_empty() && is_ascii_alnum_before(input, full.start()) {
            continue;
        }

        let val_start = full.end();
        if val_start >= input.len() {
            continue;
        }

        let rest = &input[val_start..];
        let rest_bytes = rest.as_bytes();

        // Check for optional backslash-escaped or plain opening quote on value.
        let mut bs = 0;
        while bs < rest_bytes.len() && rest_bytes[bs] == b'\\' {
            bs += 1;
        }
        if bs < rest_bytes.len() && (rest_bytes[bs] == b'"' || rest_bytes[bs] == b'\'') {
            let quote_char = rest_bytes[bs];
            let open_delim_end = val_start + bs + 1;
            let (val_end, close_delim_end) =
                scan_quoted_value_end(input, open_delim_end, quote_char, bs);
            out.push_str(&input[cursor..open_delim_end]);
            out.push_str(REDACTED_PLACEHOLDER);
            out.push_str(&input[val_end..close_delim_end]);
            cursor = close_delim_end;
        } else {
            let val_end = scan_unquoted_value_end(input, val_start);
            if val_end == val_start {
                continue;
            }
            out.push_str(&input[cursor..val_start]);
            out.push_str(REDACTED_PLACEHOLDER);
            cursor = val_end;
        }
    }

    out.push_str(&input[cursor..]);
    out
}

fn redact_encoded_kv_secrets(input: &str) -> String {
    static ENC_KV_RE: OnceLock<Regex> = OnceLock::new();
    let re = ENC_KV_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)(?P<k>[A-Za-z0-9_-]*(?:api[_-]?key|apikey|token|secret|password|passwd|pwd|cookie|private[_-]?key|credentials?|session[_-]?id|web[_-]?session|sapisid|apisid|sidcc|1psid|3psid|1papisid|3papisid|login[_-]?info|visitor[_-]?info1[_-]?live|access[_-]?key)|key|auth|authorization|proxy[_-]authorization|set[_-]cookie|x[_-]api[_-]key|x[_-]auth[_-]token|sid|pass|session|sig|signature|a1|webid|hsid|ssid|ysc)(?:%3[Dd]|%3[Aa])"#,
        )
        .expect("valid encoded kv secret regex")
    });

    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;

    for m in re.find_iter(input) {
        if m.start() < cursor {
            continue;
        }
        if is_ascii_alnum_before(input, m.start()) && !is_encoded_delim_before(input, m.start()) {
            continue;
        }
        let val_start = m.end();
        let after = &input[val_start..];
        let token_start = if after.len() >= 9 && after[..9].eq_ignore_ascii_case("bearer%20") {
            val_start + 9
        } else if after.len() >= 8 && after[..8].eq_ignore_ascii_case("basic%20") {
            val_start + 8
        } else {
            val_start
        };
        let val_end = find_encoded_value_end(input, token_start);
        if val_end == val_start {
            continue;
        }
        out.push_str(&input[cursor..val_start]);
        out.push_str(REDACTED_PLACEHOLDER);
        cursor = val_end;
    }

    out.push_str(&input[cursor..]);
    out
}

/// Thoroughly redact all sensitive tokens, API keys, credentials, headers,
/// URLs, proxy passwords, URL-encoded secrets, local home paths, and email
/// addresses from arbitrary text.
///
/// Idempotent: calling `redact_text(&redact_text(s))` yields the same output.
pub fn redact_text(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }

    // 1. Sensitive HTTP headers (line-oriented).
    static HEADER_RE: OnceLock<Regex> = OnceLock::new();
    let header_re = HEADER_RE.get_or_init(|| {
        Regex::new(
            r"(?im)\b(Authorization|Proxy-Authorization|Set-Cookie|Cookie|X-Api-Key|X-Auth-Token|X-Goog-Api-Key|Anthropic-Api-Key|X-Amz-Security-Token|Private-Token|Api-Key)\s*:\s*[^\r\n]+",
        )
        .expect("valid header regex")
    });
    let step1 = header_re.replace_all(input, "$1: [REDACTED]");

    // 2. URL-encoded sensitive headers (e.g. Authorization%3A%20Bearer%20...).
    let step2 = redact_encoded_headers(&step1);

    // 3. Embedded URLs (HTTP, HTTPS, SOCKS4/5, FTP, IMAP, SMTP, Postgres, Redis).
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    let url_re = URL_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(https?|socks5h?|socks4a?|ftp|imaps?|smtps?|postgres(?:ql)?|redis(?:s)?)://(?:\[redacted-host\]|\[REDACTED\]|[^\s"'<>)\]])+"#,
        )
        .expect("valid url regex")
    });
    let step3 = url_re.replace_all(&step2, |caps: &regex::Captures<'_>| {
        let raw_match = caps.get(0).map(|m| m.as_str()).unwrap_or_default();
        // Trim trailing punctuation that commonly terminates a URL in prose.
        let trimmed = raw_match.trim_end_matches(['.', ',', ';', ':']);
        let suffix = &raw_match[trimmed.len()..];
        let scheme = caps
            .get(1)
            .map(|m| m.as_str().to_ascii_lowercase())
            .unwrap_or_default();
        let redacted = matches!(scheme.as_str(), "socks5" | "socks5h" | "socks4" | "socks4a")
            .then(|| redact_proxy_url(trimmed))
            .unwrap_or_else(|| redact_url(trimmed));
        format!("{redacted}{suffix}")
    });

    // 4. URL-encoded URLs with embedded userinfo credentials.
    let step4 = redact_encoded_urls(&step3);

    // 5. Bearer & Basic auth schemes anywhere in text (including %20-separated).
    static AUTH_SCHEME_RE: OnceLock<Regex> = OnceLock::new();
    let auth_scheme_re = AUTH_SCHEME_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(Bearer|Basic)(\s+|%20)(?:\[REDACTED\]|[A-Za-z0-9._~+/=-]{4,}(?:%[0-9A-Fa-f]{2}[A-Za-z0-9._~+/=-]*)*)",
        )
        .expect("valid auth scheme regex")
    });
    let step5 = auth_scheme_re.replace_all(&step4, "${1}${2}[REDACTED]");

    // 6. Known API key prefixes & standalone JWTs.
    static API_KEY_RE: OnceLock<Regex> = OnceLock::new();
    let api_key_re = API_KEY_RE.get_or_init(|| {
        Regex::new(
            r"(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|hf_[A-Za-z0-9]{16,}|gsk_[A-Za-z0-9]{16,}|pplx-[A-Za-z0-9]{16,}|ntn_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,})",
        )
        .expect("valid api key regex")
    });
    let mut step6 = String::with_capacity(step5.len());
    let mut cursor = 0;
    for m in api_key_re.find_iter(&step5) {
        if is_ascii_alnum_before(&step5, m.start()) {
            continue;
        }
        step6.push_str(&step5[cursor..m.start()]);
        step6.push_str(REDACTED_PLACEHOLDER);
        cursor = m.end();
    }
    step6.push_str(&step5[cursor..]);

    // 7. Compound, JSON-quoted, JSON-escaped, and cookie key=value secrets.
    let step7 = redact_kv_secrets(&step6);

    // 8. URL-encoded key%3Dvalue / key%3Avalue secrets.
    let step8 = redact_encoded_kv_secrets(&step7);

    // 9. PII: Local home directory paths (macOS, Linux, Windows including JSON-escaped).
    static UNIX_HOME_RE: OnceLock<Regex> = OnceLock::new();
    let unix_home_re = UNIX_HOME_RE.get_or_init(|| {
        Regex::new(r#"(/(?:Users|home)/)[^/\s"'<>:;|?*\\]+"#).expect("valid unix home regex")
    });
    let step9a = unix_home_re.replace_all(&step8, "${1}[REDACTED]");

    static WIN_HOME_RE: OnceLock<Regex> = OnceLock::new();
    let win_home_re = WIN_HOME_RE.get_or_init(|| {
        Regex::new(r#"(?i)([A-Za-z]:[/\\]+Users[/\\]+)[^\\/\s"'<>:;|?*]+"#)
            .expect("valid windows home regex")
    });
    let step9b = win_home_re.replace_all(&step9a, "${1}[REDACTED]");

    // 10. PII: Email addresses.
    static EMAIL_RE: OnceLock<Regex> = OnceLock::new();
    let email_re = EMAIL_RE.get_or_init(|| {
        Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
            .expect("valid email regex")
    });
    email_re
        .replace_all(&step9b, REDACTED_PLACEHOLDER)
        .into_owned()
}

// ── Diagnostic Report & Summary Models ───────────────────────────────────────

/// Application and runtime environment metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticAppInfo {
    pub name: String,
    pub version: String,
    pub os: String,
    pub arch: String,
    pub target_family: String,
    pub build_mode: String,
}

impl DiagnosticAppInfo {
    pub fn current(version: impl Into<String>) -> Self {
        Self {
            name: "Papr".to_string(),
            version: version.into(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            target_family: std::env::consts::FAMILY.to_string(),
            build_mode: if cfg!(debug_assertions) {
                "debug".to_string()
            } else {
                "release".to_string()
            },
        }
    }
}

/// Strictly non-sensitive configuration summary included in diagnostic reports.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticConfigSummary {
    pub ai_provider: Option<String>,
    pub ai_model: Option<String>,
    pub ai_api_key_configured: bool,
    pub ai_base_url_configured: bool,
    pub ai_fast_enabled: bool,
    pub proxy_mode: String,
    pub proxy_protocol: Option<String>,
    pub proxy_configured: bool,
    pub proxy_auth_configured: bool,
    pub net_timeout_sec: u64,
    pub net_concurrency: usize,
    pub refresh_interval_min: i64,
    pub dedup_enabled: bool,
    pub auto_extract_fulltext: bool,
    pub webxtract_enabled: bool,
    pub rsshub_installed: bool,
    pub rsshub_running: bool,
    pub rsshub_route_count: usize,
    pub custom_scripts_enabled: bool,
    pub freshrss_configured: bool,
    pub cloud_sync_enabled: bool,
    pub language: Option<String>,
}

/// One failing feed entry inside [`DiagnosticFeedHealth`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticFailedFeed {
    pub feed_id: i64,
    pub title: String,
    pub url: String,
    pub source_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_fetched_at: Option<String>,
    pub consecutive_failures: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_class: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_paused_at: Option<String>,
}

impl DiagnosticFailedFeed {
    pub fn redact_in_place(&mut self) {
        self.title = redact_and_cap_text(&self.title);
        self.url = redact_and_cap_url(&self.url);
        if let Some(err) = self.last_error.as_mut() {
            *err = redact_and_cap_text(err);
        }
    }
}

/// Aggregated feed health status for the diagnostic report.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticFeedHealth {
    pub total_feeds: usize,
    pub failing_feeds: usize,
    pub auto_paused_feeds: usize,
    pub error_class_counts: BTreeMap<String, usize>,
    pub failed_feeds: Vec<DiagnosticFailedFeed>,
}

/// Ring buffer accounting metadata.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticBufferStats {
    pub capacity: usize,
    pub recorded_events: usize,
    pub dropped_events: u64,
}

/// Complete, redacted diagnostic report exportable as JSON or plain text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticReport {
    pub schema_version: u32,
    pub generated_at: String,
    pub app: DiagnosticAppInfo,
    pub config_summary: DiagnosticConfigSummary,
    pub feed_health: DiagnosticFeedHealth,
    pub fetch_failures: Vec<DiagnosticEvent>,
    pub pipeline_errors: Vec<DiagnosticEvent>,
    pub runtime_logs: Vec<DiagnosticEvent>,
    pub buffer_stats: DiagnosticBufferStats,
}

/// Lightweight diagnostic overview returned to the frontend UI before export.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticSummary {
    pub schema_version: u32,
    pub generated_at: String,
    pub app: DiagnosticAppInfo,
    pub total_feeds: usize,
    pub failing_feeds: usize,
    pub auto_paused_feeds: usize,
    pub error_class_counts: BTreeMap<String, usize>,
    pub recent_fetch_failures: usize,
    pub recent_pipeline_errors: usize,
    pub recent_runtime_warnings: usize,
    pub recent_runtime_errors: usize,
    pub buffered_events: usize,
    pub dropped_events: u64,
}

/// Supported export formats for [`DiagnosticReport`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiagnosticExportFormat {
    Json,
    Txt,
}

impl DiagnosticExportFormat {
    pub fn parse(raw: &str) -> AppResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "json" => Ok(DiagnosticExportFormat::Json),
            "txt" | "text" => Ok(DiagnosticExportFormat::Txt),
            other => Err(AppError::other(format!(
                "Unsupported diagnostic export format: {other} (expected 'json' or 'txt')"
            ))),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            DiagnosticExportFormat::Json => "json",
            DiagnosticExportFormat::Txt => "txt",
        }
    }

    pub fn extension(self) -> &'static str {
        self.as_str()
    }
}

/// Result returned by the `export_diagnostic_report` Tauri command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticExportResult {
    pub format: String,
    pub suggested_filename: String,
    pub content: String,
    pub byte_len: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub written_path: Option<String>,
}

/// Build a suggested timestamped export filename (e.g.
/// `papr-diagnostics-20261225-203005.json`).
pub fn suggested_export_filename(format: DiagnosticExportFormat) -> String {
    let stamp = Utc::now().format("%Y%m%d-%H%M%S");
    format!("papr-diagnostics-{stamp}.{}", format.extension())
}

/// Collect strictly non-sensitive configuration summary from SQLite settings.
pub fn build_config_summary(
    conn: &Connection,
    rsshub_installed: bool,
    rsshub_running: bool,
) -> DiagnosticConfigSummary {
    let get_non_empty = |key: &str| -> Option<String> {
        db::get_setting(conn, key)
            .ok()
            .flatten()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };

    let raw_proxy = get_non_empty("net_proxy").unwrap_or_else(|| "system".to_string());
    let (proxy_mode, proxy_protocol, proxy_configured, proxy_auth_configured) =
        match raw_proxy.as_str() {
            "system" => ("system".to_string(), None, false, false),
            "none" => ("none".to_string(), None, false, false),
            custom => match url::Url::parse(custom) {
                Ok(parsed) => {
                    let has_auth = !parsed.username().is_empty() || parsed.password().is_some();
                    (
                        "custom".to_string(),
                        Some(parsed.scheme().to_string()),
                        true,
                        has_auth,
                    )
                }
                Err(_) => ("custom_invalid".to_string(), None, true, false),
            },
        };

    let rsshub_route_count = conn
        .query_row(
            "SELECT COUNT(*) FROM feeds WHERE source_type = 'rsshub'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        .max(0) as usize;

    DiagnosticConfigSummary {
        ai_provider: get_non_empty("ai_provider").map(|s| redact_text(&s)),
        ai_model: get_non_empty("ai_model").map(|s| redact_text(&s)),
        ai_api_key_configured: get_non_empty("ai_api_key").is_some(),
        ai_base_url_configured: get_non_empty("ai_base_url").is_some(),
        ai_fast_enabled: db::setting_flag(conn, "ai_fast_enabled", false),
        proxy_mode,
        proxy_protocol,
        proxy_configured,
        proxy_auth_configured,
        net_timeout_sec: db::setting_parsed::<u64>(conn, "net_timeout_sec", 30).clamp(5, 300),
        net_concurrency: db::setting_parsed::<i64>(conn, "net_concurrency", 6).clamp(1, 16)
            as usize,
        refresh_interval_min: db::setting_parsed::<i64>(conn, "refresh_interval_min", 30),
        dedup_enabled: db::setting_flag(conn, "dedup_enabled", false),
        auto_extract_fulltext: db::setting_flag(
            conn,
            crate::media_cache::PREFETCH_FULLTEXT_ENABLED_KEY,
            true,
        ),
        webxtract_enabled: db::setting_flag(conn, "webxtract_enabled", false),
        rsshub_installed,
        rsshub_running,
        rsshub_route_count,
        custom_scripts_enabled: db::setting_flag(conn, "custom_scripts_enabled", false),
        freshrss_configured: get_non_empty("freshrss_url").is_some(),
        cloud_sync_enabled: crate::cloud_sync::CloudSyncProvider::from_setting(
            get_non_empty("cloud_sync_provider").as_deref(),
        ) != crate::cloud_sync::CloudSyncProvider::None,
        language: get_non_empty("language"),
    }
}

/// Collect redacted feed health telemetry from SQLite.
pub fn build_feed_health(conn: &Connection) -> AppResult<DiagnosticFeedHealth> {
    let summary = db::get_feed_health_summary(conn, 30, 7, 20)?;
    let mut error_class_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut failed_feeds = Vec::new();

    for item in summary.items {
        let is_failing = item.consecutive_failures > 0
            || item.auto_paused_at.is_some()
            || item.fetch_error.is_some();
        if !is_failing {
            continue;
        }
        let class_key = item
            .last_error_class
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "unknown".to_string());
        *error_class_counts.entry(class_key).or_insert(0) += 1;

        let mut failed = DiagnosticFailedFeed {
            feed_id: item.id,
            title: item.title,
            url: item.feed_url,
            source_type: item.source_type,
            last_fetched_at: item.last_fetched_at,
            consecutive_failures: item.consecutive_failures,
            error_class: item.last_error_class,
            last_error: item.fetch_error,
            auto_paused_at: item.auto_paused_at,
        };
        failed.redact_in_place();
        failed_feeds.push(failed);
    }

    Ok(DiagnosticFeedHealth {
        total_feeds: summary.total_feeds,
        failing_feeds: failed_feeds.len(),
        auto_paused_feeds: summary.counts.auto_paused,
        error_class_counts,
        failed_feeds,
    })
}

impl DiagnosticReport {
    /// Assemble a complete diagnostic report from pre-collected sections and
    /// a diagnostic buffer, applying a final defense-in-depth redaction pass.
    pub fn assemble(
        app: DiagnosticAppInfo,
        config_summary: DiagnosticConfigSummary,
        feed_health: DiagnosticFeedHealth,
        buffer: &DiagnosticBuffer,
    ) -> Self {
        let events = buffer.snapshot();
        let buffer_stats = DiagnosticBufferStats {
            capacity: buffer.capacity(),
            recorded_events: events.len(),
            dropped_events: buffer.dropped_count(),
        };

        let mut fetch_failures = Vec::new();
        let mut pipeline_errors = Vec::new();
        let mut runtime_logs = Vec::new();

        for ev in events {
            match ev.category {
                DiagnosticCategory::FeedFetch
                | DiagnosticCategory::Redirect
                | DiagnosticCategory::Ssrf
                | DiagnosticCategory::Proxy => fetch_failures.push(ev),
                DiagnosticCategory::AiPipeline
                | DiagnosticCategory::Dedup
                | DiagnosticCategory::Fulltext => pipeline_errors.push(ev),
                DiagnosticCategory::Runtime => runtime_logs.push(ev),
            }
        }

        Self {
            schema_version: DIAGNOSTIC_SCHEMA_VERSION,
            generated_at: now_rfc3339(),
            app,
            config_summary,
            feed_health,
            fetch_failures,
            pipeline_errors,
            runtime_logs,
            buffer_stats,
        }
    }

    /// Defense-in-depth redaction across every string field in the report.
    pub fn redact_in_place(&mut self) {
        if let Some(p) = self.config_summary.ai_provider.as_mut() {
            *p = redact_text(p);
        }
        if let Some(m) = self.config_summary.ai_model.as_mut() {
            *m = redact_text(m);
        }
        for feed in &mut self.feed_health.failed_feeds {
            feed.redact_in_place();
        }
        for ev in &mut self.fetch_failures {
            ev.redact_in_place();
        }
        for ev in &mut self.pipeline_errors {
            ev.redact_in_place();
        }
        for ev in &mut self.runtime_logs {
            ev.redact_in_place();
        }
    }

    /// Derive a lightweight [`DiagnosticSummary`] from this full report.
    pub fn to_summary(&self) -> DiagnosticSummary {
        let recent_runtime_warnings = self
            .runtime_logs
            .iter()
            .filter(|e| e.level == DiagnosticLevel::Warn)
            .count();
        let recent_runtime_errors = self
            .runtime_logs
            .iter()
            .filter(|e| e.level == DiagnosticLevel::Error)
            .count();

        DiagnosticSummary {
            schema_version: self.schema_version,
            generated_at: self.generated_at.clone(),
            app: self.app.clone(),
            total_feeds: self.feed_health.total_feeds,
            failing_feeds: self.feed_health.failing_feeds,
            auto_paused_feeds: self.feed_health.auto_paused_feeds,
            error_class_counts: self.feed_health.error_class_counts.clone(),
            recent_fetch_failures: self.fetch_failures.len(),
            recent_pipeline_errors: self.pipeline_errors.len(),
            recent_runtime_warnings,
            recent_runtime_errors,
            buffered_events: self.buffer_stats.recorded_events,
            dropped_events: self.buffer_stats.dropped_events,
        }
    }

    /// Serialize this report to pretty-printed JSON.
    ///
    /// Events, feed health entries, and config summary fields are already
    /// redacted on collection; callers mutating a report externally should call
    /// [`Self::redact_in_place`] before serializing.
    pub fn to_json_pretty(&self) -> AppResult<String> {
        serde_json::to_string_pretty(self)
            .map_err(|e| AppError::other(format!("serialize diagnostic report json: {e}")))
    }

    /// Format this report as a clean, sectioned, human-readable plain text
    /// document suitable for sharing in bug reports.
    pub fn to_plain_text(&self) -> String {
        let copy = self;

        let mut out = String::with_capacity(4096);
        let _ = writeln!(
            out,
            "============================================================"
        );
        let _ = writeln!(
            out,
            "Papr Diagnostic Report (Schema v{})",
            copy.schema_version
        );
        let _ = writeln!(out, "Generated At: {}", copy.generated_at);
        let _ = writeln!(
            out,
            "============================================================"
        );
        let _ = writeln!(out);

        let _ = writeln!(out, "[1. Application & Environment]");
        let _ = writeln!(out, "  Name:          {}", copy.app.name);
        let _ = writeln!(out, "  Version:       {}", copy.app.version);
        let _ = writeln!(out, "  OS / Arch:     {} / {}", copy.app.os, copy.app.arch);
        let _ = writeln!(out, "  Target Family: {}", copy.app.target_family);
        let _ = writeln!(out, "  Build Mode:    {}", copy.app.build_mode);
        let _ = writeln!(
            out,
            "  Event Buffer:  {}/{} (dropped: {})",
            copy.buffer_stats.recorded_events,
            copy.buffer_stats.capacity,
            copy.buffer_stats.dropped_events
        );
        let _ = writeln!(out);

        let cfg = &copy.config_summary;
        let _ = writeln!(out, "[2. Configuration Summary (Redacted / Non-Sensitive)]");
        let _ = writeln!(
            out,
            "  AI Provider:          {}",
            cfg.ai_provider.as_deref().unwrap_or("(unset)")
        );
        let _ = writeln!(
            out,
            "  AI Model:             {}",
            cfg.ai_model.as_deref().unwrap_or("(unset)")
        );
        let _ = writeln!(out, "  AI Key Configured:    {}", cfg.ai_api_key_configured);
        let _ = writeln!(
            out,
            "  AI Custom Base URL:   {}",
            cfg.ai_base_url_configured
        );
        let _ = writeln!(out, "  AI Fast Tier Enabled: {}", cfg.ai_fast_enabled);
        let _ = writeln!(
            out,
            "  Proxy:                mode={}, protocol={}, configured={}, auth={}",
            cfg.proxy_mode,
            cfg.proxy_protocol.as_deref().unwrap_or("none"),
            cfg.proxy_configured,
            cfg.proxy_auth_configured
        );
        let _ = writeln!(
            out,
            "  Network:              timeout={}s, concurrency={}, refresh_interval={}m",
            cfg.net_timeout_sec, cfg.net_concurrency, cfg.refresh_interval_min
        );
        let _ = writeln!(
            out,
            "  Features:             dedup={}, auto_fulltext={}, webxtract={}, custom_scripts={}",
            cfg.dedup_enabled,
            cfg.auto_extract_fulltext,
            cfg.webxtract_enabled,
            cfg.custom_scripts_enabled
        );
        let _ = writeln!(
            out,
            "  RSSHub:               installed={}, running={}, routes={}",
            cfg.rsshub_installed, cfg.rsshub_running, cfg.rsshub_route_count
        );
        let _ = writeln!(
            out,
            "  Sync:                 freshrss={}, cloud_sync={}",
            cfg.freshrss_configured, cfg.cloud_sync_enabled
        );
        if let Some(lang) = cfg.language.as_deref() {
            let _ = writeln!(out, "  Language:             {lang}");
        }
        let _ = writeln!(out);

        let fh = &copy.feed_health;
        let _ = writeln!(out, "[3. Feed Health]");
        let _ = writeln!(
            out,
            "  Total Feeds: {}, Failing: {}, Auto-Paused: {}",
            fh.total_feeds, fh.failing_feeds, fh.auto_paused_feeds
        );
        if !fh.error_class_counts.is_empty() {
            let classes = fh
                .error_class_counts
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join(", ");
            let _ = writeln!(out, "  Error Breakdown: {classes}");
        }
        if fh.failed_feeds.is_empty() {
            let _ = writeln!(out, "  (no failing feeds)");
        } else {
            for f in &fh.failed_feeds {
                let _ = writeln!(
                    out,
                    "  - [feed#{}] {} ({}) | url={} | failures={} | class={} | last_fetched={} | error={}",
                    f.feed_id,
                    f.title,
                    f.source_type,
                    f.url,
                    f.consecutive_failures,
                    f.error_class.as_deref().unwrap_or("unknown"),
                    f.last_fetched_at.as_deref().unwrap_or("never"),
                    f.last_error.as_deref().unwrap_or("(none)")
                );
            }
        }
        let _ = writeln!(out);

        write_event_section(
            &mut out,
            "[4. Recent Fetch / Redirect / SSRF / Proxy Failures]",
            &copy.fetch_failures,
        );
        write_event_section(
            &mut out,
            "[5. Pipeline Errors (AI / Dedup / Fulltext)]",
            &copy.pipeline_errors,
        );
        write_event_section(&mut out, "[6. Runtime Logs]", &copy.runtime_logs);

        out
    }

    /// Format this report in the requested [`DiagnosticExportFormat`].
    pub fn render(&self, format: DiagnosticExportFormat) -> AppResult<String> {
        match format {
            DiagnosticExportFormat::Json => self.to_json_pretty(),
            DiagnosticExportFormat::Txt => Ok(self.to_plain_text()),
        }
    }
}

fn write_event_section(out: &mut String, header: &str, events: &[DiagnosticEvent]) {
    let _ = writeln!(out, "{header} ({})", events.len());
    if events.is_empty() {
        let _ = writeln!(out, "  (none)");
        let _ = writeln!(out);
        return;
    }
    for ev in events {
        let mut meta = Vec::new();
        if let Some(fid) = ev.feed_id {
            meta.push(format!("feed={fid}"));
        }
        if let Some(aid) = ev.article_id {
            meta.push(format!("article={aid}"));
        }
        if let Some(details) = &ev.details {
            if let Some(status) = details.http_status {
                meta.push(format!("status={status}"));
            }
            if let Some(cls) = details.error_class.as_deref() {
                meta.push(format!("class={cls}"));
            }
            if let Some(target) = details.target.as_deref() {
                meta.push(format!("target={target}"));
            }
            if let Some(url) = details.url.as_deref() {
                meta.push(format!("url={url}"));
            }
        }
        let meta_str = if meta.is_empty() {
            String::new()
        } else {
            format!(" | {}", meta.join(", "))
        };
        let _ = writeln!(
            out,
            "  {} [{}][{}] {}{}",
            ev.timestamp,
            ev.level.as_str().to_ascii_uppercase(),
            ev.category.as_str(),
            ev.message,
            meta_str
        );
        if let Some(details) = &ev.details {
            if !details.redirect_chain.is_empty() {
                for (idx, hop) in details.redirect_chain.iter().enumerate() {
                    let _ = writeln!(
                        out,
                        "      hop {}: {} {} -> {}",
                        idx + 1,
                        hop.status,
                        hop.from_url,
                        hop.to_url
                    );
                }
            }
            if !details.extra.is_empty() {
                let extra_str = details
                    .extra
                    .iter()
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let _ = writeln!(out, "      extra: {extra_str}");
            }
        }
    }
    let _ = writeln!(out);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    #[test]
    fn ring_buffer_enforces_capacity_and_evicts_oldest() {
        let buf = DiagnosticBuffer::with_capacity(3);
        for i in 0..5 {
            buf.push(DiagnosticEvent::new(
                DiagnosticLevel::Warn,
                DiagnosticCategory::Runtime,
                format!("msg-{i}"),
            ));
        }

        let snap = buf.snapshot();
        assert_eq!(snap.len(), 3);
        assert_eq!(buf.dropped_count(), 2);
        assert_eq!(snap[0].message, "msg-2");
        assert_eq!(snap[1].message, "msg-3");
        assert_eq!(snap[2].message, "msg-4");
    }

    #[test]
    fn ring_buffer_is_safe_under_concurrent_writes() {
        let buf = Arc::new(DiagnosticBuffer::with_capacity(50));
        let mut handles = Vec::new();

        for t in 0..8 {
            let b = Arc::clone(&buf);
            handles.push(thread::spawn(move || {
                for i in 0..40 {
                    b.push(DiagnosticEvent::new(
                        DiagnosticLevel::Error,
                        DiagnosticCategory::FeedFetch,
                        format!("thread-{t}-event-{i} api_key=sk-1234567890abcdef"),
                    ));
                }
            }));
        }

        for h in handles {
            h.join().expect("worker thread panicked");
        }

        let snap = buf.snapshot();
        assert_eq!(snap.len(), 50);
        assert_eq!(buf.dropped_count(), 8 * 40 - 50);
        for ev in &snap {
            assert!(!ev.message.contains("sk-1234567890abcdef"));
            assert!(ev.message.contains(REDACTED_PLACEHOLDER));
        }
    }

    #[test]
    fn redactor_scrubs_all_api_keys_tokens_and_kv_secrets() {
        let raw = concat!(
            "openai=sk-1234567890abcdefghij ",
            "anthropic=sk-ant-api03-secretvalue12345 ",
            "google=AIzaSyA1234567890abcdefg12345 ",
            "gh1=ghp_1234567890abcdef123456 ",
            "gh2=gho_abcdef1234567890abcdef ",
            "auth1=Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig ",
            "auth2=Basic dXNlcjpwYXNzMTIz ",
            "api_key=my_raw_secret_key ",
            "token=tok_super_secret ",
            "secret=shh_dont_tell ",
            "password=hunter2 ",
            "cookie=session_abc=999"
        );

        let redacted = redact_text(raw);
        for leaked in [
            "sk-1234567890abcdefghij",
            "sk-ant-api03-secretvalue12345",
            "AIzaSyA1234567890abcdefg12345",
            "ghp_1234567890abcdef123456",
            "gho_abcdef1234567890abcdef",
            "eyJhbGciOiJIUzI1NiJ9",
            "dXNlcjpwYXNzMTIz",
            "my_raw_secret_key",
            "tok_super_secret",
            "shh_dont_tell",
            "hunter2",
            "session_abc=999",
        ] {
            assert!(
                !redacted.contains(leaked),
                "expected secret `{leaked}` to be redacted, got: {redacted}"
            );
        }

        // Idempotency check
        assert_eq!(redact_text(&redacted), redacted);
    }

    #[test]
    fn redactor_scrubs_urls_credentials_and_sensitive_query_params() {
        let raw = "https://alice:s3cr3tPass@example.com/feed.xml?key=k1&api_key=k2&apikey=k3&token=t1&access_token=t2&secret=s1&password=p1&auth=a1&cookie=c1&session=ses1&sig=sig1&xsec_token=xhs999&page=2&format=rss";
        let redacted = redact_url(raw);

        assert!(redacted.starts_with("https://***@example.com/feed.xml?"));
        assert!(redacted.contains("page=2"));
        assert!(redacted.contains("format=rss"));

        for leaked in [
            "alice",
            "s3cr3tPass",
            "k1",
            "k2",
            "k3",
            "t1",
            "t2",
            "s1",
            "p1",
            "a1",
            "c1",
            "ses1",
            "sig1",
            "xhs999",
        ] {
            assert!(
                !redacted.contains(leaked),
                "expected `{leaked}` to be redacted in URL, got: {redacted}"
            );
        }
    }

    #[test]
    fn redactor_scrubs_http_headers_and_proxy_urls() {
        let headers = concat!(
            "Authorization: Bearer top-secret-jwt\n",
            "Proxy-Authorization: Basic cHJveHk6cGFzcw==\n",
            "Cookie: a1=secret1; web_session=secret2\n",
            "Set-Cookie: sid=secret3; HttpOnly\n",
            "X-Api-Key: sk-live-9876543210abcdef\n",
            "User-Agent: Papr/0.21"
        );
        let redacted = redact_text(headers);
        for leaked in [
            "top-secret-jwt",
            "cHJveHk6cGFzcw==",
            "secret1",
            "secret2",
            "secret3",
            "sk-live-9876543210abcdef",
        ] {
            assert!(
                !redacted.contains(leaked),
                "expected header secret `{leaked}` redacted, got: {redacted}"
            );
        }
        assert!(redacted.contains("User-Agent: Papr/0.21"));

        assert_eq!(
            redact_header("Authorization", "Bearer abc123"),
            REDACTED_PLACEHOLDER
        );
        assert_eq!(
            redact_header("Content-Type", "application/xml"),
            "application/xml"
        );

        // Proxy URL redaction
        assert_eq!(
            redact_proxy_url("http://bob:myPass@proxy.corp.internal:8080"),
            "http://***@[redacted-host]:8080"
        );
        assert_eq!(
            redact_proxy_url("socks5h://user:pw@127.0.0.1:7890"),
            "socks5h://***@127.0.0.1:7890"
        );
        assert_eq!(redact_proxy_url("system"), "system");
        assert_eq!(redact_proxy_url("none"), "none");
    }

    #[test]
    fn report_json_and_txt_are_complete_and_leak_zero_secrets() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let conn = db::open(&dir.path().join("papr.db")).expect("open test db");
        db::set_setting(&conn, "ai_provider", "openai").unwrap();
        db::set_setting(&conn, "ai_model", "gpt-4o-mini").unwrap();
        db::set_setting(&conn, "ai_api_key", "sk-super-secret-live-key-99999").unwrap();
        db::set_setting(
            &conn,
            "net_proxy",
            "http://proxyuser:proxypass99@proxy.internal:8080",
        )
        .unwrap();
        db::set_setting(&conn, "dedup_enabled", "1").unwrap();

        conn.execute(
            "INSERT INTO feeds (feed_url, title, fetch_error, last_error_class, consecutive_failures)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "https://u1:p1@feeds.example.com/rss?token=feedsecret77&ok=1",
                "Secret Feed",
                "HTTP 401 Authorization: Bearer feedjwt888",
                "network_error",
                3
            ],
        )
        .unwrap();

        let buf = DiagnosticBuffer::with_capacity(32);
        buf.push(
            DiagnosticEvent::new(
                DiagnosticLevel::Error,
                DiagnosticCategory::Redirect,
                "Too many redirects with Cookie: sid=cookiesecret55",
            )
            .with_feed_id(Some(1))
            .with_details(DiagnosticEventDetails {
                url: Some("https://feeds.example.com/start?api_key=hopsecret11".to_string()),
                http_status: Some(302),
                error_class: Some("network_error".to_string()),
                redirect_chain: vec![RedirectHop::new(
                    302,
                    "https://feeds.example.com/start?api_key=hopsecret11",
                    "https://feeds.example.com/next?xsec_token=hopsecret22",
                )],
                target: None,
                extra: BTreeMap::new(),
            }),
        );
        buf.push(DiagnosticEvent::new(
            DiagnosticLevel::Error,
            DiagnosticCategory::AiPipeline,
            "OpenAI call failed with sk-ant-secret99999999",
        ));
        buf.push(DiagnosticEvent::new(
            DiagnosticLevel::Warn,
            DiagnosticCategory::Runtime,
            "Proxy auth failed: socks5://admin:sockspass33@corp.proxy:1080",
        ));

        let cfg = build_config_summary(&conn, true, false);
        assert!(cfg.ai_api_key_configured);
        assert_eq!(cfg.proxy_mode, "custom");
        assert_eq!(cfg.proxy_protocol.as_deref(), Some("http"));
        assert!(cfg.proxy_auth_configured);
        assert!(cfg.dedup_enabled);
        assert!(cfg.rsshub_installed);
        assert!(!cfg.rsshub_running);

        let health = build_feed_health(&conn).unwrap();
        assert_eq!(health.total_feeds, 1);
        assert_eq!(health.failing_feeds, 1);
        assert_eq!(health.error_class_counts.get("network_error"), Some(&1));

        let report =
            DiagnosticReport::assemble(DiagnosticAppInfo::current("0.21.0"), cfg, health, &buf);

        let json = report.to_json_pretty().unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["schema_version"], DIAGNOSTIC_SCHEMA_VERSION);
        assert_eq!(parsed["app"]["version"], "0.21.0");
        assert_eq!(parsed["feed_health"]["failing_feeds"], 1);
        assert_eq!(parsed["fetch_failures"].as_array().unwrap().len(), 1);
        assert_eq!(parsed["pipeline_errors"].as_array().unwrap().len(), 1);
        assert_eq!(parsed["runtime_logs"].as_array().unwrap().len(), 1);

        let txt = report.to_plain_text();
        assert!(txt.contains("Papr Diagnostic Report (Schema v1)"));
        assert!(txt.contains("[1. Application & Environment]"));
        assert!(txt.contains("[2. Configuration Summary (Redacted / Non-Sensitive)]"));
        assert!(txt.contains("[3. Feed Health]"));
        assert!(txt.contains("[4. Recent Fetch / Redirect / SSRF / Proxy Failures]"));
        assert!(txt.contains("[5. Pipeline Errors (AI / Dedup / Fulltext)]"));
        assert!(txt.contains("[6. Runtime Logs]"));
        assert!(txt.contains("hop 1: 302"));

        // Zero plaintext leakage in BOTH JSON and TXT
        for secret in [
            "sk-super-secret-live-key-99999",
            "proxyuser",
            "proxypass99",
            "proxy.internal",
            "u1:p1",
            "feedsecret77",
            "feedjwt888",
            "cookiesecret55",
            "hopsecret11",
            "hopsecret22",
            "sk-ant-secret99999999",
            "sockspass33",
            "corp.proxy",
        ] {
            assert!(
                !json.contains(secret),
                "JSON report leaked `{secret}`:\n{json}"
            );
            assert!(
                !txt.contains(secret),
                "TXT report leaked `{secret}`:\n{txt}"
            );
        }

        let summary = report.to_summary();
        assert_eq!(summary.failing_feeds, 1);
        assert_eq!(summary.recent_fetch_failures, 1);
        assert_eq!(summary.recent_pipeline_errors, 1);
        assert_eq!(summary.recent_runtime_warnings, 1);
        assert_eq!(summary.recent_runtime_errors, 0);
    }

    #[test]
    fn redactor_scrubs_compound_keys_json_escaped_and_headers() {
        let compound = concat!(
            "imap_password=imappw1 ",
            "webdav_password=wdpw2 ",
            "freshrss_password=frpw3 ",
            "smtp_password=smtppw4 ",
            "openai_api_key=oai5 ",
            "tts_api_key=tts6 ",
            "folo_token=folo7 ",
            "web_server_token=wst8 ",
            "notion_token=nt9 ",
            "readwise_token=rw10 ",
            "cubox_token=cb11 ",
            "siyuan_token=sy12 ",
            "aws_secret_access_key=aws13 ",
            "x_api_key=xak14 ",
            "cf_access_client_secret=cf15 ",
            "credential=cred16 ",
            "credentials=cred17 ",
            "sid=sid18 ",
            "key=rawkey19 ",
            "auth=rawauth20"
        );
        let redacted = redact_text(compound);
        for leaked in [
            "imappw1",
            "wdpw2",
            "frpw3",
            "smtppw4",
            "oai5",
            "tts6",
            "folo7",
            "wst8",
            "nt9",
            "rw10",
            "cb11",
            "sy12",
            "aws13",
            "xak14",
            "cf15",
            "cred16",
            "cred17",
            "sid18",
            "rawkey19",
            "rawauth20",
        ] {
            assert!(
                !redacted.contains(leaked),
                "compound secret `{leaked}` leaked in: {redacted}"
            );
        }
        assert_eq!(redact_text(&redacted), redacted);

        // Non-sensitive config flags & ordinary words must not be redacted
        let safe = "ai_api_key_configured: true, proxy_auth_configured: false, author=alice, keyword=rust, monkey=1, sha1=deadbeef, page=2";
        assert_eq!(redact_text(safe), safe);

        // JSON-quoted and JSON-escaped keys & values (including escaped inner quotes)
        let json_plain = r#"{"api_key":"jsonsecret1","password":"p\"inner","ok":"yes"}"#;
        let red_plain = redact_text(json_plain);
        assert!(!red_plain.contains("jsonsecret1"), "got: {red_plain}");
        assert!(!red_plain.contains("inner"), "got: {red_plain}");
        assert!(red_plain.contains(r#""ok":"yes""#), "got: {red_plain}");
        assert_eq!(redact_text(&red_plain), red_plain);

        let json_escaped = r#"{\"password\":\"a\\\"b\",\"api_key\":\"escsecret2\",\"safe\":\"v\"}"#;
        let red_esc = redact_text(json_escaped);
        assert!(!red_esc.contains("a\\\\"), "got: {red_esc}");
        assert!(!red_esc.contains("\\\"b"), "got: {red_esc}");
        assert!(!red_esc.contains("escsecret2"), "got: {red_esc}");
        assert!(red_esc.contains(r#"\"safe\":\"v\""#), "got: {red_esc}");
        assert_eq!(redact_text(&red_esc), red_esc);

        // Missing headers
        let extra_headers = concat!(
            "x-goog-api-key: googsecret1\n",
            "anthropic-api-key: antsecret2\n",
            "x-amz-security-token: amzsecret3\n",
            "private-token: privsecret4\n",
            "api-key: apiksecret5\n",
            "Content-Type: application/json"
        );
        let red_headers = redact_text(extra_headers);
        for leaked in [
            "googsecret1",
            "antsecret2",
            "amzsecret3",
            "privsecret4",
            "apiksecret5",
        ] {
            assert!(
                !red_headers.contains(leaked),
                "header secret `{leaked}` leaked in: {red_headers}"
            );
        }
        assert!(red_headers.contains("Content-Type: application/json"));
        assert_eq!(redact_text(&red_headers), red_headers);
    }

    #[test]
    fn redactor_scrubs_xhs_youtube_cookies_aws_keys_and_jwts() {
        let cookies = concat!(
            "a1=xhs_a1_val; web_session=xhs_ws_val; webId=xhs_wid_val; ",
            "SAPISID=yt_sapi; APISID=yt_api; HSID=yt_hsid; SSID=yt_ssid; SIDCC=yt_sidcc; ",
            "__Secure-1PSID=yt_1p; __Secure-3PSID=yt_3p; ",
            "__Secure-1PAPISID=yt_1pa; __Secure-3PAPISID=yt_3pa; ",
            "LOGIN_INFO=yt_login; VISITOR_INFO1_LIVE=yt_visitor; YSC=yt_ysc"
        );
        let red_cookies = redact_text(cookies);
        for leaked in [
            "xhs_a1_val",
            "xhs_ws_val",
            "xhs_wid_val",
            "yt_sapi",
            "yt_api",
            "yt_hsid",
            "yt_ssid",
            "yt_sidcc",
            "yt_1p",
            "yt_3p",
            "yt_1pa",
            "yt_3pa",
            "yt_login",
            "yt_visitor",
            "yt_ysc",
        ] {
            assert!(
                !red_cookies.contains(leaked),
                "cookie `{leaked}` leaked in: {red_cookies}"
            );
        }
        assert_eq!(redact_text(&red_cookies), red_cookies);

        let keys = concat!(
            "AKIA1234567890ABCDEF ",
            "ASIA0987654321FEDCBA ",
            "hf_AbCdEfGhIjKlMnOpQrSt ",
            "gsk_1234567890abcdefghij ",
            "pplx-1234567890abcdefghij ",
            "ntn_1234567890abcdefghij ",
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
        );
        let red_keys = redact_text(keys);
        for leaked in [
            "AKIA1234567890ABCDEF",
            "ASIA0987654321FEDCBA",
            "hf_AbCdEfGhIjKlMnOpQrSt",
            "gsk_1234567890abcdefghij",
            "pplx-1234567890abcdefghij",
            "ntn_1234567890abcdefghij",
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
            "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
        ] {
            assert!(
                !red_keys.contains(leaked),
                "token `{leaked}` leaked in: {red_keys}"
            );
        }
        assert_eq!(redact_text(&red_keys), red_keys);
    }

    #[test]
    fn redactor_scrubs_non_http_urls_encoded_secrets_paths_and_pii() {
        let urls = concat!(
            "imap://alice:imappass@imap.example.com:993/INBOX ",
            "imaps://bob:imapspass@imap.example.com/INBOX ",
            "ftp://u:ftppass@files.example.com/pub ",
            "socks4://su:s4pass@proxy.example.com:1080 ",
            "socks4a://su2:s4apass@proxy.example.com:1080 ",
            "smtp://mu:smtppass@mail.example.com:587 ",
            "postgres://pg:pgpass@db.example.com:5432/papr ",
            "postgresql://pg2:pg2pass@db.example.com:5432/papr ",
            "redis://rd:rdpass@cache.example.com:6379/0"
        );
        let red_urls = redact_text(urls);
        for leaked in [
            "imappass",
            "imapspass",
            "ftppass",
            "s4pass",
            "s4apass",
            "smtppass",
            "pgpass",
            "pg2pass",
            "rdpass",
            "proxy.example.com",
        ] {
            assert!(
                !red_urls.contains(leaked),
                "url secret `{leaked}` leaked in: {red_urls}"
            );
        }
        assert_eq!(redact_text(&red_urls), red_urls);

        // URL-encoded secrets
        let encoded = "api_key%3Dencsecret1 Authorization%3A%20Bearer%20encjwt2 https%3A%2F%2Fuser%3Aencpass3%40example.com%2Ffeed%3Ftoken%3Dencsecret4%26page%3D2";
        let red_enc = redact_text(encoded);
        for leaked in ["encsecret1", "encjwt2", "encpass3", "encsecret4"] {
            assert!(
                !red_enc.contains(leaked),
                "encoded secret `{leaked}` leaked in: {red_enc}"
            );
        }
        assert!(red_enc.contains("page%3D2"), "got: {red_enc}");
        assert_eq!(redact_text(&red_enc), red_enc);

        // URL path secrets + nested query percent-encoding + idempotency
        let nested = "https://example.com/hook/sk-pathsecret123456/end?next=https%3A%2F%2Fother.com%2F%3Fapi_key%3Dnestedsecret%26foo%3Dbar&api_key=outersecret&page=3";
        let red_nested = redact_url(nested);
        assert!(
            !red_nested.contains("sk-pathsecret123456"),
            "got: {red_nested}"
        );
        assert!(!red_nested.contains("nestedsecret"), "got: {red_nested}");
        assert!(!red_nested.contains("outersecret"), "got: {red_nested}");
        // Nested '&' and '=' must remain percent-encoded inside `next` value
        assert!(
            red_nested.contains("next=https%3A%2F%2Fother.com%2F"),
            "got: {red_nested}"
        );
        assert!(red_nested.contains("%26foo%3Dbar"), "got: {red_nested}");
        assert!(
            red_nested.contains("api_key=[REDACTED]"),
            "got: {red_nested}"
        );
        assert!(red_nested.contains("page=3"), "got: {red_nested}");
        assert_eq!(redact_url(&red_nested), red_nested);

        // Home dir paths & emails
        let pii = r#"mac=/Users/tamina/Library/papr.db linux=/home/alice/.config/papr win=C:\Users\Bob\AppData\papr win_json="C:\\Users\\Carol\\AppData" email=alice.smith@corp.example.com"#;
        let red_pii = redact_text(pii);
        for leaked in [
            "tamina",
            "alice",
            "Bob",
            "Carol",
            "alice.smith@corp.example.com",
        ] {
            assert!(
                !red_pii.contains(leaked),
                "PII `{leaked}` leaked in: {red_pii}"
            );
        }
        assert!(
            red_pii.contains("/Users/[REDACTED]/Library/papr.db"),
            "got: {red_pii}"
        );
        assert!(
            red_pii.contains("/home/[REDACTED]/.config/papr"),
            "got: {red_pii}"
        );
        assert!(
            red_pii.contains(r"C:\Users\[REDACTED]\AppData\papr"),
            "got: {red_pii}"
        );
        assert!(
            red_pii.contains(r"C:\\Users\\[REDACTED]\\AppData"),
            "got: {red_pii}"
        );
        assert_eq!(redact_text(&red_pii), red_pii);
    }

    #[test]
    fn truncate_utf8_bytes_preserves_multibyte_boundaries_and_buffer_caps_total_bytes() {
        let cjk = "你好世界测试诊断日志".repeat(20);
        let truncated = truncate_utf8_bytes(&cjk, 35);
        assert!(truncated.len() <= 35, "len={} > 35", truncated.len());
        assert!(truncated.ends_with(TRUNCATED_SUFFIX));
        assert!(std::str::from_utf8(truncated.as_bytes()).is_ok());

        // Tiny budget smaller than suffix
        let tiny = truncate_utf8_bytes("你好世界", 5);
        assert_eq!(tiny, "你");

        // Total byte cap evicts oldest entries even below event count limit
        let buf = DiagnosticBuffer::with_limits(100, 120);
        for i in 0..5 {
            buf.push(DiagnosticEvent::new(
                DiagnosticLevel::Warn,
                DiagnosticCategory::Runtime,
                format!("ev-{i}-{}", "x".repeat(30)),
            ));
        }
        assert!(
            buf.total_bytes() <= 120,
            "total_bytes={}",
            buf.total_bytes()
        );
        assert!(buf.dropped_count() > 0);
        assert!(buf.len() < 5);

        // Single huge event gets field-capped
        let big_buf = DiagnosticBuffer::default();
        big_buf.push(DiagnosticEvent::new(
            DiagnosticLevel::Error,
            DiagnosticCategory::FeedFetch,
            format!("{} api_key=sk-secret1234567890", "中".repeat(5000)),
        ));
        let snap = big_buf.snapshot();
        assert_eq!(snap.len(), 1);
        assert!(snap[0].message.len() <= MAX_DIAGNOSTIC_FIELD_BYTES);
        assert!(snap[0].message.ends_with(TRUNCATED_SUFFIX));
        assert!(!snap[0].message.contains("sk-secret1234567890"));
    }

    #[test]
    fn build_config_summary_reads_real_setting_keys() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let conn = db::open(&dir.path().join("papr.db")).expect("open test db");

        // Default: prefetch_fulltext_enabled defaults to true, cloud_sync_provider to none
        let cfg_default = build_config_summary(&conn, false, false);
        assert!(cfg_default.auto_extract_fulltext);
        assert!(!cfg_default.cloud_sync_enabled);

        db::set_setting(&conn, "prefetch_fulltext_enabled", "0").unwrap();
        db::set_setting(&conn, "cloud_sync_provider", "webdav").unwrap();
        let cfg_updated = build_config_summary(&conn, false, false);
        assert!(!cfg_updated.auto_extract_fulltext);
        assert!(cfg_updated.cloud_sync_enabled);

        db::set_setting(&conn, "cloud_sync_provider", "none").unwrap();
        let cfg_disabled = build_config_summary(&conn, false, false);
        assert!(!cfg_disabled.cloud_sync_enabled);
    }
}

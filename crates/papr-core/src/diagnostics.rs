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

/// Redaction placeholder used throughout logs, URLs, and exported reports.
pub const REDACTED_PLACEHOLDER: &str = "[REDACTED]";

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
            from_url: redact_url(from_url),
            to_url: redact_url(to_url),
        }
    }

    pub fn redact_in_place(&mut self) {
        self.from_url = redact_url(&self.from_url);
        self.to_url = redact_url(&self.to_url);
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
            *url = redact_url(url);
        }
        if let Some(cls) = self.error_class.as_mut() {
            *cls = redact_text(cls);
        }
        for hop in &mut self.redirect_chain {
            hop.redact_in_place();
        }
        if let Some(target) = self.target.as_mut() {
            *target = redact_text(target);
        }
        for (k, v) in self.extra.iter_mut() {
            if is_sensitive_key(k) {
                *v = REDACTED_PLACEHOLDER.to_string();
            } else {
                *v = redact_text(v);
            }
        }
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
    /// immediately redacted.
    pub fn new(
        level: DiagnosticLevel,
        category: DiagnosticCategory,
        message: impl AsRef<str>,
    ) -> Self {
        Self {
            timestamp: now_rfc3339(),
            level,
            category,
            message: redact_text(message.as_ref()),
            feed_id: None,
            article_id: None,
            details: None,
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
        self.message = redact_text(&self.message);
        if let Some(details) = self.details.as_mut() {
            details.redact_in_place();
        }
    }
}

/// Thread-safe, fixed-capacity ring buffer for diagnostic events.
pub struct DiagnosticBuffer {
    capacity: usize,
    events: Mutex<VecDeque<DiagnosticEvent>>,
    dropped_events: AtomicU64,
}

impl DiagnosticBuffer {
    /// Create a ring buffer holding at most `capacity` (minimum 1) recent events.
    pub fn with_capacity(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            capacity: cap,
            events: Mutex::new(VecDeque::with_capacity(cap.min(1024))),
            dropped_events: AtomicU64::new(0),
        }
    }

    /// Maximum number of events retained in memory.
    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// Push an event into the ring buffer, redacting it in place and evicting
    /// the oldest event if the buffer is at capacity.
    pub fn push(&self, mut event: DiagnosticEvent) {
        event.redact_in_place();
        let mut guard = self.events.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= self.capacity {
            guard.pop_front();
            self.dropped_events.fetch_add(1, Ordering::Relaxed);
        }
        guard.push_back(event);
    }

    /// Return a cloned snapshot of all buffered events in chronological order.
    pub fn snapshot(&self) -> Vec<DiagnosticEvent> {
        let guard = self.events.lock().unwrap_or_else(|e| e.into_inner());
        guard.iter().cloned().collect()
    }

    /// Number of currently buffered events.
    pub fn len(&self) -> usize {
        let guard = self.events.lock().unwrap_or_else(|e| e.into_inner());
        guard.len()
    }

    /// Returns `true` when no events are currently buffered.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Total number of older events evicted since the buffer was created.
    pub fn dropped_count(&self) -> u64 {
        self.dropped_events.load(Ordering::Relaxed)
    }

    /// Clear all buffered events and reset the dropped counter.
    pub fn clear(&self) {
        let mut guard = self.events.lock().unwrap_or_else(|e| e.into_inner());
        guard.clear();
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

/// Record a runtime log message into the process-wide ring buffer.
pub fn record_runtime_log(
    level: DiagnosticLevel,
    category: DiagnosticCategory,
    target: &str,
    message: &str,
) {
    let details = DiagnosticEventDetails {
        target: if target.is_empty() {
            None
        } else {
            Some(target.to_string())
        },
        ..Default::default()
    };
    record_event(DiagnosticEvent::new(level, category, message).with_details(details));
}

/// Record a structured fetch/redirect/SSRF/proxy failure into the process-wide
/// ring buffer.
#[allow(clippy::too_many_arguments)]
pub fn record_fetch_failure(
    level: DiagnosticLevel,
    category: DiagnosticCategory,
    message: impl AsRef<str>,
    url: Option<&str>,
    http_status: Option<u16>,
    error_class: Option<&str>,
    redirect_chain: Vec<RedirectHop>,
    feed_id: Option<i64>,
) {
    let details = DiagnosticEventDetails {
        url: url.map(redact_url),
        http_status,
        error_class: error_class.map(str::to_string),
        redirect_chain,
        target: None,
        extra: BTreeMap::new(),
    };
    record_event(
        DiagnosticEvent::new(level, category, message)
            .with_feed_id(feed_id)
            .with_details(details),
    );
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
        || lower.contains("cookie")
        || lower.contains("private_key")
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

/// Redact credentials and sensitive query parameters from a URL string.
///
/// - Userinfo (`http://user:pass@host`) becomes `http://***@host`.
/// - Sensitive query parameters (`key`, `api_key`, `token`, `xsec_token`, etc.)
///   have their values replaced with `[REDACTED]`.
/// - Other query values and fragments are scrubbed with [`redact_text`].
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

    if parsed.query().is_some() {
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| {
                let k_str = k.into_owned();
                let v_str = if is_sensitive_key(&k_str) {
                    REDACTED_PLACEHOLDER.to_string()
                } else {
                    redact_text(&v)
                };
                (k_str, v_str)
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

/// Thoroughly redact all sensitive tokens, API keys, credentials, headers,
/// URLs, and proxy passwords from arbitrary text.
///
/// Idempotent: calling `redact_text(&redact_text(s))` yields the same output.
pub fn redact_text(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }

    // 1. Sensitive HTTP headers (line-oriented or semicolon-terminated inline).
    static HEADER_RE: OnceLock<Regex> = OnceLock::new();
    let header_re = HEADER_RE.get_or_init(|| {
        Regex::new(
            r"(?im)\b(Authorization|Proxy-Authorization|Set-Cookie|Cookie|X-Api-Key|X-Auth-Token)\s*:\s*[^\r\n]+",
        )
        .expect("valid header regex")
    });
    let step1 = header_re.replace_all(input, "$1: [REDACTED]");

    // 2. Embedded URLs (http/https/socks5/socks5h).
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    let url_re = URL_RE.get_or_init(|| {
        Regex::new(r#"(?i)\b(https?|socks5h?)://[^\s"'<>)\]]+"#).expect("valid url regex")
    });
    let step2 = url_re.replace_all(&step1, |caps: &regex::Captures<'_>| {
        let raw_match = caps.get(0).map(|m| m.as_str()).unwrap_or_default();
        // Trim trailing punctuation that commonly terminates a URL in prose.
        let trimmed = raw_match.trim_end_matches(['.', ',', ';', ':']);
        let suffix = &raw_match[trimmed.len()..];
        let scheme = caps
            .get(1)
            .map(|m| m.as_str().to_ascii_lowercase())
            .unwrap_or_default();
        let redacted = if scheme == "socks5" || scheme == "socks5h" {
            redact_proxy_url(trimmed)
        } else {
            redact_url(trimmed)
        };
        format!("{redacted}{suffix}")
    });

    // 3. Bearer & Basic auth schemes anywhere in text.
    static AUTH_SCHEME_RE: OnceLock<Regex> = OnceLock::new();
    let auth_scheme_re = AUTH_SCHEME_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(Bearer|Basic)\s+(?:\[REDACTED\]|[A-Za-z0-9._~+/=-]{4,})")
            .expect("valid auth scheme regex")
    });
    let step3 = auth_scheme_re.replace_all(&step2, "$1 [REDACTED]");

    // 4. Known API key & token prefixes.
    static API_KEY_RE: OnceLock<Regex> = OnceLock::new();
    let api_key_re = API_KEY_RE.get_or_init(|| {
        Regex::new(
            r"\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})",
        )
        .expect("valid api key regex")
    });
    let step4 = api_key_re.replace_all(&step3, REDACTED_PLACEHOLDER);

    // 5. Generic key=value / key: value secret patterns.
    static KV_SECRET_RE: OnceLock<Regex> = OnceLock::new();
    let kv_secret_re = KV_SECRET_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|xsec[_-]?token|token|client[_-]?secret|api[_-]?secret|secret|password|passwd|pwd|cookie|session[_-]?id|session|sig|signature|private[_-]?key)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|\[REDACTED\]|[^\s,&;}\]]+)"#,
        )
        .expect("valid kv secret regex")
    });
    let step5 = kv_secret_re.replace_all(&step4, "${1}${2}[REDACTED]");

    step5.into_owned()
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
        self.title = redact_text(&self.title);
        self.url = redact_url(&self.url);
        if let Some(err) = self.last_error.as_mut() {
            *err = redact_text(err);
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
        auto_extract_fulltext: db::setting_flag(conn, "auto_extract_fulltext", false),
        webxtract_enabled: db::setting_flag(conn, "webxtract_enabled", false),
        rsshub_installed,
        rsshub_running,
        rsshub_route_count,
        custom_scripts_enabled: db::setting_flag(conn, "custom_scripts_enabled", false),
        freshrss_configured: get_non_empty("freshrss_url").is_some(),
        cloud_sync_enabled: db::setting_flag(conn, "cloud_sync_enabled", false),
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

        let mut report = Self {
            schema_version: DIAGNOSTIC_SCHEMA_VERSION,
            generated_at: now_rfc3339(),
            app,
            config_summary,
            feed_health,
            fetch_failures,
            pipeline_errors,
            runtime_logs,
            buffer_stats,
        };
        report.redact_in_place();
        report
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
    pub fn to_json_pretty(&self) -> AppResult<String> {
        let mut copy = self.clone();
        copy.redact_in_place();
        serde_json::to_string_pretty(&copy)
            .map_err(|e| AppError::other(format!("serialize diagnostic report json: {e}")))
    }

    /// Format this report as a clean, sectioned, human-readable plain text
    /// document suitable for sharing in bug reports.
    pub fn to_plain_text(&self) -> String {
        let mut copy = self.clone();
        copy.redact_in_place();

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
}

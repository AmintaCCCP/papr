//! Unified application error type. All Tauri commands return `Result<T, AppError>`.
//!
//! `AppError` serializes to `{ code, detail }` so the frontend can localise the
//! message: `code` is a stable identifier mapped to a translation key, and
//! `detail` carries any inner error text shown verbatim.

use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),

    #[error("migration error: {0}")]
    Migration(#[from] rusqlite_migration::Error),

    #[error("network error: {}", format_error_chain(.0))]
    Http(#[from] reqwest::Error),

    #[error("feed parse error: {0}")]
    FeedParse(#[from] feed_rs::parser::ParseFeedError),

    #[error("OPML error: {0}")]
    Opml(String),

    /// A known failure identified by a stable code the frontend localises.
    #[error("{0}")]
    Coded(&'static str),

    /// A known failure with a stable localisation code plus an actionable detail
    /// string interpolated via `{{detail}}` on the frontend.
    #[error("{0}: {1}")]
    CodedDetail(&'static str, String),

    /// A free-form failure; its text is shown to the user verbatim.
    #[error("{0}")]
    Other(String),
}

impl AppError {
    pub fn other(msg: impl Into<String>) -> Self {
        AppError::Other(msg.into())
    }

    /// A localisable error — `code` maps to the frontend `error.<code>` key.
    pub fn code(code: &'static str) -> Self {
        AppError::Coded(code)
    }

    /// A localisable error with an actionable detail string (`{{detail}}`).
    pub fn coded_detail(code: &'static str, detail: impl Into<String>) -> Self {
        AppError::CodedDetail(code, detail.into())
    }

    /// Stable error code consumed by the frontend i18n layer.
    pub fn code_str(&self) -> &str {
        match self {
            AppError::Db(_) => "db",
            AppError::Migration(_) => "migration",
            AppError::Http(_) => "network",
            AppError::FeedParse(_) => "feedParse",
            AppError::Opml(_) => "opml",
            AppError::Coded(c) | AppError::CodedDetail(c, _) => c,
            AppError::Other(_) => "other",
        }
    }

    /// Inner error text, when there is any worth surfacing.
    fn detail(&self) -> Option<String> {
        match self {
            AppError::Db(e) => Some(e.to_string()),
            AppError::Migration(e) => Some(e.to_string()),
            AppError::Http(e) => Some(format_error_chain(e)),
            AppError::FeedParse(e) => Some(e.to_string()),
            AppError::Opml(s) => Some(s.clone()),
            AppError::CodedDetail(_, s) => Some(s.clone()),
            AppError::Other(s) => Some(s.clone()),
            AppError::Coded(_) => None,
        }
    }
}

/// Maximum number of `Error::source()` links traversed when formatting an HTTP
/// error cause chain.
const MAX_ERROR_CHAIN_DEPTH: usize = 16;

/// Maximum length (in Unicode scalar values) of a formatted HTTP error detail.
const MAX_HTTP_ERROR_CHARS: usize = 400;

/// URL schemes that may appear in HTTP/proxy error messages and could carry
/// embedded credentials (`user:pass@`) or sensitive query parameters (`?token=...`).
const URL_SCHEMES: &[&str] = &[
    "https://",
    "http://",
    "socks5h://",
    "socks5://",
    "socks4a://",
    "socks4://",
];

/// Strip credentials (`username:password@`), query strings (`?...`), and
/// fragments (`#...`) from any HTTP/SOCKS URL embedded in `text`.
fn sanitize_urls_in_message(text: &str) -> String {
    // `to_ascii_lowercase` preserves exact byte length and UTF-8 char
    // boundaries because only ASCII bytes (`A`–`Z`) are modified.
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;

    while cursor < text.len() {
        let rest_lower = &lower[cursor..];
        let next_match = URL_SCHEMES
            .iter()
            .filter_map(|scheme| rest_lower.find(scheme).map(|pos| (pos, *scheme)))
            .min_by_key(|(pos, _)| *pos);

        let Some((rel_pos, scheme)) = next_match else {
            out.push_str(&text[cursor..]);
            break;
        };

        out.push_str(&text[cursor..cursor + rel_pos]);
        let url_start = cursor + rel_pos;
        let tail = &text[url_start..];
        let mut raw_end = tail
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(c, ')' | ']' | '}' | '>' | '"' | '\'' | '`' | ',' | ';')
            })
            .unwrap_or(tail.len());

        // Leave trailing sentence punctuation (`.` or `:`) outside the URL token.
        while raw_end > scheme.len() && matches!(tail.as_bytes()[raw_end - 1], b'.' | b':') {
            raw_end -= 1;
        }

        let raw_url = &tail[..raw_end];
        out.push_str(&sanitize_single_url(raw_url));
        cursor = url_start + raw_end;
    }

    out
}

fn sanitize_single_url(raw_url: &str) -> String {
    if let Ok(mut parsed) = url::Url::parse(raw_url) {
        if !parsed.username().is_empty() || parsed.password().is_some() {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
        }
        parsed.set_query(None);
        parsed.set_fragment(None);
        return parsed.to_string();
    }

    // Fallback for truncated/malformed URLs: strip query/fragment and any
    // `userinfo@` segment in the authority.
    let without_query = raw_url.split(['?', '#']).next().unwrap_or(raw_url);
    if let Some(scheme_end) = without_query.find("://") {
        let after_scheme = &without_query[scheme_end + 3..];
        let authority_end = after_scheme.find('/').unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if let Some(at_pos) = authority.rfind('@') {
            let mut sanitized = String::with_capacity(without_query.len());
            sanitized.push_str(&without_query[..scheme_end + 3]);
            sanitized.push_str(&after_scheme[at_pos + 1..]);
            return sanitized;
        }
    }
    without_query.to_string()
}

fn normalize_segment(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    sanitize_urls_in_message(&collapsed)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Format an error together with its deduplicated `std::error::Error::source()`
/// cause chain so underlying network failures (DNS/SSRF blocks, proxy
/// connection refusals, TLS errors, timeouts) remain visible to users while
/// stripping sensitive URL credentials/query parameters and capping length.
pub(crate) fn format_error_chain(err: &dyn std::error::Error) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut current: Option<&dyn std::error::Error> = Some(err);
    let mut depth = 0;

    while let Some(e) = current {
        if depth >= MAX_ERROR_CHAIN_DEPTH {
            break;
        }
        depth += 1;

        let segment = normalize_segment(&e.to_string());
        if !segment.is_empty()
            && !parts
                .iter()
                .any(|existing| existing == &segment || existing.contains(&segment))
        {
            parts.push(segment);
        }

        current = e.source();
    }

    let mut joined = parts.join(": ");
    if joined.chars().count() > MAX_HTTP_ERROR_CHARS && parts.len() > 1 {
        let first_cap = MAX_HTTP_ERROR_CHARS / 2;
        if parts[0].chars().count() > first_cap {
            parts[0] = truncate_chars(&parts[0], first_cap);
            joined = parts.join(": ");
        }
    }
    truncate_chars(&joined, MAX_HTTP_ERROR_CHARS)
}

impl From<anyhow::Error> for AppError {
    fn from(e: anyhow::Error) -> Self {
        AppError::Other(e.to_string())
    }
}

impl From<url::ParseError> for AppError {
    fn from(e: url::ParseError) -> Self {
        AppError::Other(format!("invalid URL: {e}"))
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut st = serializer.serialize_struct("AppError", 2)?;
        st.serialize_field("code", self.code_str())?;
        st.serialize_field("detail", &self.detail())?;
        st.end()
    }
}

pub type AppResult<T> = Result<T, AppError>;

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt;

    #[derive(Debug)]
    struct TestChainError {
        msg: String,
        source: Option<Box<dyn std::error::Error + Send + Sync>>,
    }

    impl TestChainError {
        fn new(msg: impl Into<String>, source: Option<TestChainError>) -> Self {
            Self {
                msg: msg.into(),
                source: source.map(|s| Box::new(s) as Box<dyn std::error::Error + Send + Sync>),
            }
        }
    }

    impl fmt::Display for TestChainError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(&self.msg)
        }
    }

    impl std::error::Error for TestChainError {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            self.source
                .as_deref()
                .map(|s| s as &(dyn std::error::Error + 'static))
        }
    }

    #[test]
    fn format_error_chain_includes_nested_sources() {
        let err = TestChainError::new(
            "error sending request for url (https://cdn1.telesco.pe/file/v123)",
            Some(TestChainError::new(
                "client error (Connect)",
                Some(TestChainError::new(
                    "dns error: Resolved private IP blocked",
                    None,
                )),
            )),
        );

        assert_eq!(
            format_error_chain(&err),
            "error sending request for url (https://cdn1.telesco.pe/file/v123): client error (Connect): dns error: Resolved private IP blocked"
        );
    }

    #[test]
    fn format_error_chain_deduplicates_identical_and_embedded_sources() {
        let err = TestChainError::new(
            "error sending request for url (https://cdn1.telesco.pe/file/v123)",
            Some(TestChainError::new(
                "error trying to connect: tcp connect error: Connection refused",
                Some(TestChainError::new(
                    "tcp connect error: Connection refused",
                    Some(TestChainError::new(
                        "Connection refused",
                        Some(TestChainError::new("Connection refused", None)),
                    )),
                )),
            )),
        );

        assert_eq!(
            format_error_chain(&err),
            "error sending request for url (https://cdn1.telesco.pe/file/v123): error trying to connect: tcp connect error: Connection refused"
        );
    }

    #[test]
    fn format_error_chain_sanitizes_url_credentials_and_query_params() {
        let err = TestChainError::new(
            "error sending request for url (https://alice:s3cr3t@cdn1.telesco.pe/file/v123?token=xyz&sig=999#frag)",
            Some(TestChainError::new(
                "proxy connect failed via socks5h://bob:p@ss@127.0.0.1:1080?auth=1",
                None,
            )),
        );

        let formatted = format_error_chain(&err);
        assert!(
            !formatted.contains("alice")
                && !formatted.contains("s3cr3t")
                && !formatted.contains("token=xyz")
                && !formatted.contains("sig=999")
                && !formatted.contains("#frag")
                && !formatted.contains("bob")
                && !formatted.contains("p@ss")
                && !formatted.contains("auth=1"),
            "sensitive credentials or query leaked: {formatted}"
        );
        assert!(formatted.contains("https://cdn1.telesco.pe/file/v123"));
        assert!(formatted.contains("socks5h://127.0.0.1:1080"));
    }

    #[test]
    fn format_error_chain_truncates_long_messages_cleanly() {
        let long_leaf = "x".repeat(MAX_HTTP_ERROR_CHARS + 120);
        let err = TestChainError::new(
            "error sending request",
            Some(TestChainError::new(long_leaf, None)),
        );

        let formatted = format_error_chain(&err);
        assert_eq!(formatted.chars().count(), MAX_HTTP_ERROR_CHARS);
        assert!(formatted.ends_with('…'));
    }

    #[test]
    fn format_error_chain_sanitizes_uppercase_and_utf8_surrounded_urls() {
        let err = TestChainError::new(
            "请求失败 HTTPS://alice:secret@host.example/path?token=abc#frag 中文",
            Some(TestChainError::new(
                "代理连接失败 SOCKS5H://bob:secret2@127.0.0.1:1080?auth=1",
                None,
            )),
        );

        let formatted = format_error_chain(&err);
        assert!(
            !formatted.contains("alice")
                && !formatted.contains("secret")
                && !formatted.contains("token=abc")
                && !formatted.contains("#frag")
                && !formatted.contains("bob")
                && !formatted.contains("secret2")
                && !formatted.contains("auth=1"),
            "uppercase URL credentials or query leaked: {formatted}"
        );
        assert!(formatted.contains("https://host.example/path"));
        assert!(formatted.contains("socks5h://127.0.0.1:1080"));
        assert!(formatted.contains("请求失败"));
        assert!(formatted.contains("中文"));
    }

    #[test]
    fn format_error_chain_preserves_root_cause_when_outer_url_is_long() {
        let long_path = "a".repeat(MAX_HTTP_ERROR_CHARS + 50);
        let err = TestChainError::new(
            format!("error sending request for url (https://cdn.example.com/{long_path})"),
            Some(TestChainError::new("dns error: connection refused", None)),
        );

        let formatted = format_error_chain(&err);
        assert!(formatted.chars().count() <= MAX_HTTP_ERROR_CHARS);
        assert!(
            formatted.contains("dns error: connection refused"),
            "root cause must not be crowded out: {formatted}"
        );
    }
}

//! Built-in Xiaohongshu (RED) parser: turns a blogger profile URL into feed
//! data from the profile page's server-rendered state — the site offers no
//! RSS and its JSON APIs require the `x-s`/`x-t` request signatures the web
//! client computes in obfuscated JS, so the SSR document is the one surface a
//! plain HTTP client can read faithfully.
//!
//! Dual mode, cookie optional by design:
//! - **Anonymous (default)**: `GET https://www.xiaohongshu.com/user/profile/<id>`
//!   with the full browser document header group returns the complete SSR
//!   page — `window.__INITIAL_STATE__` carries `user.userPageData.basicInfo`
//!   (nickname / bio / avatar) and up to ~30 note cards (display title, cover,
//!   publish time, author, likes). The SSR state ships *without* note ids,
//!   so articles are card-level and their guids derive from the card itself
//!   (publish time + title hash), never from the array position.
//! - **Cookie (optional upgrade)**: a pasted logged-in `Cookie` header makes
//!   the same page include note ids and per-note `xsecToken`s, which unlocks
//!   the note detail page (`/explore/<id>?xsec_token=…`) — full text, images
//!   and video. Details are fetched only for new notes, throttled and capped
//!   per refresh; a failed detail still ingests its card, and the gap is
//!   retried on a later refresh via the pending list in `parser.xiaohongshu.state`.
//!
//! The SSR state is *not* JSON: it embeds bare `undefined` tokens and empty
//! `new Map([])` literals (Vue reactive serialization), which are normalized
//! to `null` before parsing — the same normalization RSSHub performs.
//!
//! Anti-ban posture: read-only, first page only, strictly serial per feed
//! leg, jittered pacing between detail fetches, hard cap on details per
//! refresh, cookies only in an explicit header, and every response's final
//! URL must still belong to xiaohongshu.com. Anonymous access runs on a
//! per-visitor allowance behind the edge's risk control — the parser client
//! deliberately advertises no `Accept-Encoding` (see `build_parser_client`),
//! and a pasted logged-in cookie is the stable path.

use crate::bun_runtime::{self, EngineProxyMode};
use crate::error::AppError;
use crate::ingestion::rsshub::engine::BrowserRuntimePaths;
use crate::sanitize::escape_html;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use url::Url;

use super::transport::{is_host_or_subdomain, jittered_delay_ms, pace};

/// The site every xiaohongshu request must stay on.
const REGISTRABLE_DOMAIN: &str = "xiaohongshu.com";
/// The host profile / detail documents are requested from.
const WEB_HOST: &str = "www.xiaohongshu.com";
/// The one user-agent every headless Xiaohongshu fetch goes out with.
///
/// The fetches run inside Chromium, so the UA must say Chrome: the WebView UA
/// (Safari on macOS, Edge on Windows) is a mismatch the risk control can
/// fingerprint, and a UA that differs between the poll and the add/test paths
/// makes one signed-in session look like several browsers.
pub const DEFAULT_BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

/// Pause between per-feed profile fetches (the refresh leg adds ±50% jitter,
/// yielding ~2.25s–6.75s between blogger profiles).
pub const FEED_THROTTLE_MS: u64 = 4_500;
/// Pause between note-detail fetches inside one refresh cycle (±50% jitter,
/// yielding ~1.75s–5.25s between note detail pages).
pub const DETAIL_THROTTLE_MS: u64 = 3_500;
/// Default per-refresh cap on note-detail fetches when detail fetching is enabled.
pub const MAX_DETAILS_PER_REFRESH: usize = super::DEFAULT_XHS_MAX_DETAILS_PER_REFRESH;
/// Sentinel prefix printed by the Patchright fetch script before its JSON payload.
const BROWSER_RESULT_PREFIX: &str = "__PAPR_XHS_RESULT__:";
/// Whole-request budget for a single Patchright page load.
const BROWSER_FETCH_TIMEOUT: Duration = Duration::from_secs(45);

/// Coded errors the frontend localises under `error.<code>`.
pub const CODE_AUTH_INVALID: &str = "xiaohongshuAuthInvalid";
pub const CODE_ACCOUNT_UNAVAILABLE: &str = "xiaohongshuAccountUnavailable";
pub const CODE_BLOCKED: &str = "xiaohongshuBlocked";
pub const CODE_HANDLE_INVALID: &str = "xiaohongshuHandleInvalid";
pub const CODE_BROWSER_RUNTIME_MISSING: &str = "xiaohongshuBrowserRuntimeMissing";
pub const CODE_CIRCUIT_OPEN: &str = "xiaohongshuCircuitOpen";

/* ── errors ──────────────────────────────────────────────────────────── */

/// Everything that can go wrong while fetching one profile. The variants
/// that map to a stable, localisable code expose it; everything else is
/// rendered verbatim by the caller.
#[derive(Debug, thiserror::Error)]
pub enum XhsError {
    /// The response was a login wall or the stored cookie is no longer
    /// accepted (landing on `/login`, HTTP 401).
    #[error("auth invalid")]
    Auth,
    /// The profile is gone or gated (404 / 410).
    #[error("account unavailable: {0}")]
    Unavailable(String),
    /// Risk-control challenge page (`fe-verify-box` / captcha), HTTP 403/461.
    #[error("blocked")]
    Blocked,
    /// The Patchright headless Chromium runtime is not installed/usable; we
    /// refuse to fall back to bare HTTP requests that would trip risk control.
    #[error("browser runtime missing")]
    BrowserRuntimeMissing,
    /// The platform-level Xiaohongshu circuit breaker is currently open after
    /// a risk-control or auth failure; background polling is paused until the
    /// user re-verifies or manually resets it.
    #[error("circuit open: {0}")]
    CircuitOpen(String),
    /// Any other non-2xx upstream status.
    #[error("upstream status {0}")]
    Upstream(u16),
    /// Network/browser-layer failure (including a redirect off the allow-list).
    #[error("transport: {0}")]
    Transport(String),
    /// A response whose shape we could not walk.
    #[error("parse: {0}")]
    Parse(String),
}

impl XhsError {
    /// The frontend i18n key for this failure, when one exists.
    pub fn code(&self) -> Option<&'static str> {
        match self {
            XhsError::Auth => Some(CODE_AUTH_INVALID),
            XhsError::Unavailable(_) => Some(CODE_ACCOUNT_UNAVAILABLE),
            XhsError::Blocked => Some(CODE_BLOCKED),
            XhsError::BrowserRuntimeMissing => Some(CODE_BROWSER_RUNTIME_MISSING),
            XhsError::CircuitOpen(_) => Some(CODE_CIRCUIT_OPEN),
            XhsError::Upstream(_) | XhsError::Transport(_) | XhsError::Parse(_) => None,
        }
    }

    /// True when this failure indicates Xiaohongshu risk control or session
    /// invalidation and must immediately trip the platform circuit breaker.
    pub fn is_risk_control(&self) -> bool {
        matches!(self, XhsError::Auth | XhsError::Blocked)
    }

    /// Convert into the shared `AppError`: coded errors keep their code (the
    /// frontend localises the whole sentence), the rest surface verbatim.
    pub fn into_app_error(self) -> AppError {
        match self {
            XhsError::CircuitOpen(reason) if !reason.is_empty() => {
                AppError::coded_detail(CODE_CIRCUIT_OPEN, reason)
            }
            other => match other.code() {
                Some(code) => AppError::code(code),
                None => AppError::other(other.to_string()),
            },
        }
    }
}

impl From<reqwest::Error> for XhsError {
    fn from(e: reqwest::Error) -> Self {
        XhsError::Transport(e.to_string())
    }
}

pub type XhsResult<T> = Result<T, XhsError>;

/* ── URL / profile-id normalisation (pure) ───────────────────────────── */

/// True for a syntactically valid Xiaohongshu profile id: exactly 24
/// lowercase hex characters (the site's own format).
pub fn is_valid_profile_id(id: &str) -> bool {
    id.len() == 24
        && id
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

/// Recognize a pasted profile URL — `https://www.xiaohongshu.com/user/profile/<id>`
/// (with or without `www.`, trailing slash, query junk like `xsec_token` /
/// channel attribution) — and rewrite it to the canonical feed URL
/// `https://www.xiaohongshu.com/user/profile/<id>`. Query parameters are
/// dropped: the anonymous SSR works without `xsec_token`, and one profile
/// must yield exactly one feed row regardless of which tokenized link the
/// user copied. Returns `None` for anything else.
///
/// Pure and unit-tested; the caller decides what to do with the result.
pub fn normalize_xiaohongshu_url(url: &Url) -> Option<String> {
    let host = url.host_str()?.to_lowercase();
    if host != "www.xiaohongshu.com" && host != "xiaohongshu.com" {
        return None;
    }
    let segments: Vec<&str> = url.path().split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() != 3 || segments[0] != "user" || segments[1] != "profile" {
        return None;
    }
    let id = segments[2].to_lowercase();
    if !is_valid_profile_id(&id) {
        return None;
    }
    Some(format!("https://{WEB_HOST}/user/profile/{id}"))
}

/// Recover the profile id from a stored canonical feed URL. The inverse of
/// [`normalize_xiaohongshu_url`] restricted to canonical URLs — used by the
/// refresh leg, which only ever sees what the add flow persisted.
pub fn profile_id_from_feed_url(feed_url: &str) -> Option<String> {
    let url = Url::parse(feed_url).ok()?;
    if url.host_str()?.to_lowercase() != WEB_HOST {
        return None;
    }
    let segments: Vec<&str> = url.path().split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() != 3 || segments[0] != "user" || segments[1] != "profile" {
        return None;
    }
    let id = segments[2];
    (is_valid_profile_id(id) && url.query().is_none()).then(|| id.to_string())
}

/// Accept free-form input from the settings test field: a bare 24-char id
/// (case insensitive — ids are lowercased) or a profile URL (tokenized links
/// tolerated). Returns the profile id.
pub fn sanitize_profile_input(input: &str) -> Option<String> {
    super::sanitize_profile_input_with(
        input,
        is_valid_profile_id,
        normalize_xiaohongshu_url,
        profile_id_from_feed_url,
    )
}

/* ── __INITIAL_STATE__ extraction (pure) ─────────────────────────────── */

/// Extract the `window.__INITIAL_STATE__={…}` object literal from the SSR
/// HTML and normalize it into parseable JSON (pure).
///
/// The literal is *not* JSON: it can embed bare `undefined`, `void 0`, `NaN`,
/// `Infinity`/`-Infinity`, `new Map(...)` / `new Set(...)` / `new Date(...)` /
/// `new RegExp(...)` expressions, and `function(...) { ... }` literals (Vue
/// reactive serialization). The scanner walks the text with string-literal
/// awareness (escapes included), finds the balanced end of the object, and
/// rewrites those non-JSON productions to `null` — but only outside string
/// literals, never inside them.
pub fn extract_initial_state(html: &str) -> Option<String> {
    const MARKER: &str = "window.__INITIAL_STATE__";
    let mut search_from = 0;
    let body = loop {
        let rel = html[search_from..].find(MARKER)?;
        let after_marker = search_from + rel + MARKER.len();
        let rest = html[after_marker..].trim_start();
        if let Some(after_eq) = rest.strip_prefix('=') {
            // Skip equality comparisons (`==` / `===`).
            if !after_eq.starts_with('=') {
                let after_ws = after_eq.trim_start();
                if after_ws.starts_with('{') {
                    break after_ws;
                }
            }
        }
        search_from = after_marker;
    };

    // String- and comment-aware scan: track depth, find the closing brace of
    // the object. ASCII quote/brace/slash/backslash bytes never appear inside
    // multi-byte UTF-8 sequences, so byte scanning is safe for CJK content.
    let bytes = body.as_bytes();
    let mut depth: i32 = 0;
    let mut quote: Option<u8> = None;
    let mut escaped = false;
    let mut end = None;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'/' {
            if let Some(comment_len) = skip_js_comment(&body[i..]) {
                i += comment_len;
                continue;
            }
        }
        match b {
            b'"' | b'\'' | b'`' => quote = Some(b),
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(i + 1);
                    break;
                }
            }
            _ => {}
        }
        i += 1;
    }
    let literal = &body[..end?];
    Some(normalize_state_literal(literal))
}

fn is_ident_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '$'
}

fn is_ident_start(ch: char) -> bool {
    ch.is_alphabetic() || ch == '_' || ch == '$'
}

fn starts_with_keyword(input: &str, keyword: &str) -> bool {
    input
        .strip_prefix(keyword)
        .is_some_and(|after| !after.starts_with(is_ident_char))
}

/// Skip a JS single-line (`//...\n`) or block (`/*...*/`) comment starting at
/// byte 0 of `input`. Unterminated comments consume through EOF so trailing
/// text does not corrupt quote or delimiter tracking.
fn skip_js_comment(input: &str) -> Option<usize> {
    if let Some(rest) = input.strip_prefix("//") {
        let end = rest
            .find(['\n', '\r'])
            .map_or(input.len(), |rel| 2 + rel + 1);
        return Some(end);
    }
    if let Some(rest) = input.strip_prefix("/*") {
        let end = rest.find("*/").map_or(input.len(), |rel| 2 + rel + 2);
        return Some(end);
    }
    None
}

/// Precomputed matching closing-delimiter end byte offsets for `(`, `{`, `[`.
/// Built lazily only when a naive scan hits EOF without closing or cumulative
/// failed-attempt rescanning exceeds `literal.len()`, keeping normal inputs
/// zero-allocation and worst-case malformed inputs strictly O(n).
struct CloseIndex {
    parens: HashMap<usize, usize>,
    braces: HashMap<usize, usize>,
    brackets: HashMap<usize, usize>,
}

impl CloseIndex {
    fn build(literal: &str) -> Self {
        let mut parens = HashMap::new();
        let mut braces = HashMap::new();
        let mut brackets = HashMap::new();
        let mut paren_stack = Vec::new();
        let mut brace_stack = Vec::new();
        let mut bracket_stack = Vec::new();
        let mut quote: Option<char> = None;
        let mut escaped = false;
        let mut idx = 0;

        while idx < literal.len() {
            let rest = &literal[idx..];
            if let Some(q) = quote {
                let ch = rest.chars().next().unwrap();
                idx += ch.len_utf8();
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == q {
                    quote = None;
                }
                continue;
            }
            if let Some(comment_len) = skip_js_comment(rest) {
                idx += comment_len;
                continue;
            }
            let ch = rest.chars().next().unwrap();
            let next_idx = idx + ch.len_utf8();
            match ch {
                '"' | '\'' | '`' => quote = Some(ch),
                '(' => paren_stack.push(idx),
                ')' => {
                    if let Some(open_idx) = paren_stack.pop() {
                        parens.insert(open_idx, next_idx);
                    }
                }
                '{' => brace_stack.push(idx),
                '}' => {
                    if let Some(open_idx) = brace_stack.pop() {
                        braces.insert(open_idx, next_idx);
                    }
                }
                '[' => bracket_stack.push(idx),
                ']' => {
                    if let Some(open_idx) = bracket_stack.pop() {
                        brackets.insert(open_idx, next_idx);
                    }
                }
                _ => {}
            }
            idx = next_idx;
        }

        Self {
            parens,
            braces,
            brackets,
        }
    }

    fn lookup(&self, offset: usize, open: char) -> Option<usize> {
        let map = match open {
            '(' => &self.parens,
            '{' => &self.braces,
            '[' => &self.brackets,
            _ => return None,
        };
        map.get(&offset).map(|&end| end - offset)
    }
}

struct StateScanner<'a> {
    literal: &'a str,
    failed_scan_bytes: usize,
    index: Option<CloseIndex>,
}

impl<'a> StateScanner<'a> {
    fn new(literal: &'a str) -> Self {
        Self {
            literal,
            failed_scan_bytes: 0,
            index: None,
        }
    }

    fn ensure_index(&mut self) {
        if self.index.is_none() {
            self.index = Some(CloseIndex::build(self.literal));
        }
    }

    /// Skip a balanced delimited group (`(...)`, `{...}`, or `[...]`) starting
    /// at `offset` in `self.literal`, ignoring delimiters inside strings and
    /// JS comments. Returns `(Some(len), scanned)` on success or
    /// `(None, scanned)` if unbalanced.
    fn skip_balanced(&mut self, offset: usize, open: char, close: char) -> (Option<usize>, usize) {
        if let Some(index) = &self.index {
            return (index.lookup(offset, open), 0);
        }
        let input = &self.literal[offset..];
        let (result, scanned) = skip_balanced(input, open, close);
        if result.is_none() {
            // Unmatched delimiter scanned to EOF: switch to the O(1) index so
            // subsequent malformed tokens never rescan to EOF again.
            self.ensure_index();
        }
        (result, scanned)
    }

    fn record_failed_attempt(&mut self, scanned: usize) {
        if self.index.is_some() || scanned == 0 {
            return;
        }
        self.failed_scan_bytes = self.failed_scan_bytes.saturating_add(scanned);
        if self.failed_scan_bytes > self.literal.len() {
            self.ensure_index();
        }
    }
}

/// Skip a balanced delimited group (`(...)`, `{...}`, or `[...]`) starting at
/// byte 0 of `input`, ignoring delimiters inside `"..."`, `'...'`, `` `...` ``
/// strings and JS comments. Returns `(Some(byte_len), byte_len)` on success or
/// `(None, scanned_bytes)` on failure.
fn skip_balanced(input: &str, open: char, close: char) -> (Option<usize>, usize) {
    let mut depth: usize = 0;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut idx = 0;
    while idx < input.len() {
        let rest = &input[idx..];
        if let Some(q) = quote {
            let ch = rest.chars().next().unwrap();
            idx += ch.len_utf8();
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == q {
                quote = None;
            }
            continue;
        }
        if let Some(comment_len) = skip_js_comment(rest) {
            idx += comment_len;
            continue;
        }
        let ch = rest.chars().next().unwrap();
        let next_idx = idx + ch.len_utf8();
        if ch == '"' || ch == '\'' || ch == '`' {
            quote = Some(ch);
            idx = next_idx;
            continue;
        }
        if ch == open {
            depth += 1;
        } else if ch == close {
            if depth == 0 {
                return (None, next_idx);
            }
            depth -= 1;
            if depth == 0 {
                return (Some(next_idx), next_idx);
            }
        }
        idx = next_idx;
    }
    (None, input.len())
}

/// Skip a single quoted string literal starting at byte 0 of `input`.
fn skip_quoted(input: &str) -> Option<usize> {
    let mut chars = input.char_indices();
    let (_, quote) = chars.next()?;
    if quote != '"' && quote != '\'' && quote != '`' {
        return None;
    }
    let mut escaped = false;
    for (idx, ch) in chars {
        if escaped {
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == quote {
            return Some(idx + ch.len_utf8());
        }
    }
    None
}

/// Match `new <Constructor>(...)` (or bare `new <Constructor>`), including
/// nested constructor calls such as `new Map([["k", new Map(...)]])`.
fn consume_new_expr(scanner: &mut StateScanner<'_>, offset: usize) -> Option<usize> {
    let input = &scanner.literal[offset..];
    if !starts_with_keyword(input, "new") {
        return None;
    }
    let mut pos = "new".len();
    let ws_len = input[pos..].len() - input[pos..].trim_start().len();
    if ws_len == 0 {
        return None;
    }
    pos += ws_len;

    let ctor_start = input[pos..].chars().next()?;
    if !is_ident_start(ctor_start) {
        return None;
    }
    while let Some(ch) = input[pos..].chars().next() {
        if is_ident_char(ch) || ch == '.' {
            pos += ch.len_utf8();
        } else {
            break;
        }
    }

    let after_ctor_ws = pos + (input[pos..].len() - input[pos..].trim_start().len());
    if input[after_ctor_ws..].starts_with('(') {
        let (group_len, scanned) = scanner.skip_balanced(offset + after_ctor_ws, '(', ')');
        if let Some(len) = group_len {
            return Some(after_ctor_ws + len);
        }
        scanner.record_failed_attempt(scanned);
        return None;
    }
    Some(pos)
}

/// Match `function [name](...) { ... }` or `async function [name](...) { ... }`.
fn consume_function_expr(scanner: &mut StateScanner<'_>, offset: usize) -> Option<usize> {
    let input = &scanner.literal[offset..];
    let mut pos = 0;
    if starts_with_keyword(input, "async") {
        pos += "async".len();
        let ws_len = input[pos..].len() - input[pos..].trim_start().len();
        if ws_len == 0 {
            return None;
        }
        pos += ws_len;
    }
    if !starts_with_keyword(&input[pos..], "function") {
        return None;
    }
    pos += "function".len();
    pos += input[pos..].len() - input[pos..].trim_start().len();

    // Optional generator `*`.
    if input[pos..].starts_with('*') {
        pos += 1;
        pos += input[pos..].len() - input[pos..].trim_start().len();
    }

    // Optional function name.
    if input[pos..].chars().next().is_some_and(is_ident_start) {
        while let Some(ch) = input[pos..].chars().next() {
            if is_ident_char(ch) {
                pos += ch.len_utf8();
            } else {
                break;
            }
        }
        pos += input[pos..].len() - input[pos..].trim_start().len();
    }

    if !input[pos..].starts_with('(') {
        return None;
    }
    let mut scanned_total = 0usize;
    let (paren_len, scanned) = scanner.skip_balanced(offset + pos, '(', ')');
    scanned_total = scanned_total.saturating_add(scanned);
    let Some(len) = paren_len else {
        scanner.record_failed_attempt(scanned_total);
        return None;
    };
    pos += len;
    pos += input[pos..].len() - input[pos..].trim_start().len();

    if !input[pos..].starts_with('{') {
        scanner.record_failed_attempt(scanned_total);
        return None;
    }
    let (brace_len, scanned) = scanner.skip_balanced(offset + pos, '{', '}');
    scanned_total = scanned_total.saturating_add(scanned);
    let Some(len) = brace_len else {
        scanner.record_failed_attempt(scanned_total);
        return None;
    };
    pos += len;
    Some(pos)
}

/// Consume a numeric literal (decimal, fractional, exponent, hex/binary/octal,
/// or BigInt suffix) starting at byte 0 of `input`.
fn consume_number_atom(input: &str) -> Option<usize> {
    let bytes = input.as_bytes();
    let starts_decimal = bytes.first().is_some_and(u8::is_ascii_digit)
        || (bytes.first() == Some(&b'.') && bytes.get(1).is_some_and(u8::is_ascii_digit));
    if !starts_decimal {
        return None;
    }
    let mut pos = 0;
    while pos < bytes.len() && bytes[pos].is_ascii_digit() {
        pos += 1;
    }
    if pos < bytes.len() && bytes[pos] == b'.' {
        pos += 1;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
    }
    if pos < bytes.len() && (bytes[pos] == b'e' || bytes[pos] == b'E') {
        let mut exp_pos = pos + 1;
        if exp_pos < bytes.len() && (bytes[exp_pos] == b'+' || bytes[exp_pos] == b'-') {
            exp_pos += 1;
        }
        let digits_start = exp_pos;
        while exp_pos < bytes.len() && bytes[exp_pos].is_ascii_digit() {
            exp_pos += 1;
        }
        if exp_pos > digits_start {
            pos = exp_pos;
        }
    }
    while let Some(ch) = input[pos..].chars().next() {
        if is_ident_char(ch) {
            pos += ch.len_utf8();
        } else {
            break;
        }
    }
    (pos > 0).then_some(pos)
}

/// Match `void 0`, `void(0)`, `void 0.5`, `void -1`, `void +1`, `void !0`,
/// `void []`, `void {}`, or `void <literal/ident>`.
fn consume_void_expr(scanner: &mut StateScanner<'_>, offset: usize) -> Option<usize> {
    let input = &scanner.literal[offset..];
    if !starts_with_keyword(input, "void") {
        return None;
    }
    let mut pos = "void".len();
    let ws_len = input[pos..].len() - input[pos..].trim_start().len();
    pos += ws_len;

    // Consume optional chained unary operators (`-`, `+`, `!`, `~`).
    let mut had_unary = false;
    while input[pos..].starts_with(['-', '+', '!', '~']) {
        had_unary = true;
        pos += 1;
        pos += input[pos..].len() - input[pos..].trim_start().len();
    }

    if let Some((open, close)) = input[pos..].chars().next().and_then(|ch| match ch {
        '(' => Some(('(', ')')),
        '[' => Some(('[', ']')),
        '{' => Some(('{', '}')),
        _ => None,
    }) {
        let (group_len, scanned) = scanner.skip_balanced(offset + pos, open, close);
        if let Some(len) = group_len {
            return Some(pos + len);
        }
        scanner.record_failed_attempt(scanned);
        return None;
    }
    if input[pos..].starts_with(['"', '\'', '`']) {
        return Some(pos + skip_quoted(&input[pos..])?);
    }
    if ws_len == 0 && !had_unary {
        return None;
    }
    if let Some(num_len) = consume_number_atom(&input[pos..]) {
        return Some(pos + num_len);
    }
    let start = pos;
    if input[pos..].chars().next().is_some_and(is_ident_start) {
        while let Some(ch) = input[pos..].chars().next() {
            if is_ident_char(ch) {
                pos += ch.len_utf8();
            } else {
                break;
            }
        }
    }
    (pos > start).then_some(pos)
}

/// Match `-Infinity` or `+Infinity` (including optional whitespace after the sign).
fn consume_signed_infinity(input: &str) -> Option<usize> {
    let after_sign = input
        .strip_prefix('-')
        .or_else(|| input.strip_prefix('+'))?;
    let ws_len = after_sign.len() - after_sign.trim_start().len();
    let rest = &after_sign[ws_len..];
    starts_with_keyword(rest, "Infinity").then_some(1 + ws_len + "Infinity".len())
}

/// Rewrite non-JSON JS values (`undefined`, `void <expr>`, `NaN`, `Infinity`,
/// `+Infinity`, `-Infinity`, `new Map(...)` / `new Set(...)` / `new Date(...)`
/// / `new RegExp(...)`, and `function(...) { ... }`) to `null`, skipping
/// anything inside string literals (`"`, `'`, `` ` ``) and stripping JS
/// comments outside strings (pure).
fn normalize_state_literal(literal: &str) -> String {
    let mut out = String::with_capacity(literal.len());
    let mut scanner = StateScanner::new(literal);
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut prev_is_ident = false;
    let mut offset = 0;
    while offset < literal.len() {
        let rest = &literal[offset..];
        let c = rest.chars().next().unwrap();
        // Walk by `char`, never by byte — the state carries CJK text whose
        // characters span several bytes, so slicing at +1 would panic (and
        // byte-level scanning would risk splitting inside a code point).
        let advance = c.len_utf8();
        if let Some(q) = quote {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
                prev_is_ident = false;
            }
            offset += advance;
            continue;
        }
        if let Some(comment_len) = skip_js_comment(rest) {
            offset += comment_len;
            prev_is_ident = false;
            continue;
        }
        if c == '"' || c == '\'' || c == '`' {
            quote = Some(c);
            prev_is_ident = false;
            out.push(c);
            offset += advance;
            continue;
        }
        if !prev_is_ident {
            if let Some(len) = starts_with_keyword(rest, "undefined")
                .then_some("undefined".len())
                .or_else(|| starts_with_keyword(rest, "NaN").then_some("NaN".len()))
                .or_else(|| starts_with_keyword(rest, "Infinity").then_some("Infinity".len()))
                .or_else(|| consume_signed_infinity(rest))
                .or_else(|| consume_void_expr(&mut scanner, offset))
                .or_else(|| consume_new_expr(&mut scanner, offset))
                .or_else(|| consume_function_expr(&mut scanner, offset))
            {
                out.push_str("null");
                offset += len;
                prev_is_ident = false;
                continue;
            }
        }
        out.push(c);
        prev_is_ident = is_ident_char(c);
        offset += advance;
    }
    out
}

/* ── parsed shapes ───────────────────────────────────────────────────── */

/// The blogger resolved from `userPageData.basicInfo`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XhsProfileMeta {
    pub nickname: String,
    pub desc: Option<String>,
    /// Avatar URL (the larger `imageb` variant when present).
    pub avatar: Option<String>,
}

/// One note mapped for ingestion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XhsNote {
    /// The 24-hex note id — present only in cookie mode (the anonymous SSR
    /// ships cards without ids). `None` means "card only".
    pub note_id: Option<String>,
    /// Per-note `xsecToken` from the state; required to open the detail page.
    pub xsec_token: Option<String>,
    pub title: String,
    /// `"normal"` (image set) or `"video"`.
    pub kind: Option<String>,
    /// Publish time, epoch milliseconds, from the card.
    pub time_ms: Option<i64>,
    /// Cover image URL (`cover.urlDefault`).
    pub cover: Option<String>,
    /// Author nickname (the followed blogger; kept for completeness).
    pub author: Option<String>,
    /// Like counter as rendered (`"199"`, `"1千+"`).
    pub liked_count: Option<String>,
}

/// The parsed profile page: metadata plus the newest note cards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XhsUserPage {
    pub profile: XhsProfileMeta,
    pub notes: Vec<XhsNote>,
}

/* ── state parsing (pure) ────────────────────────────────────────────── */

/// `userPageData.basicInfo` as the SSR ships it.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct XhsBasicInfo {
    nickname: Option<String>,
    desc: Option<String>,
    imageb: Option<String>,
    images: Option<String>,
}

/// One note card inside `user.notes[*][*]`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsNoteCard {
    note_id: Option<String>,
    display_title: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    time: Option<i64>,
    xsec_token: Option<String>,
    cover: Option<XhsCover>,
    user: Option<XhsCardUser>,
    interact_info: Option<XhsInteractInfo>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsCover {
    #[serde(rename = "urlDefault")]
    url_default: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsCardUser {
    nick_name: Option<String>,
    /// Some payloads ship the lower-case key alongside; either may win.
    nickname: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsInteractInfo {
    #[serde(rename = "likedCount")]
    liked_count: Option<String>,
}

/// One `user.notes[*][*]` item. `id` and `xsecToken` live on the item, the
/// card fields on `noteCard`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsNoteItem {
    id: Option<String>,
    #[serde(rename = "xsecToken")]
    xsec_token: Option<String>,
    #[serde(rename = "noteCard")]
    note_card: Option<XhsNoteCard>,
}

/// Vue reactive wrappers (`_rawValue`) are unwrapped before typed parsing, so
/// the structs below see the plain shapes.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsUserState {
    #[serde(rename = "userPageData")]
    user_page_data: Option<Value>,
    notes: Option<Value>,
}

/// `userPageData` proper: `basicInfo` plus the loose arrays we don't need.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsUserPageData {
    #[serde(rename = "basicInfo")]
    basic_info: Option<XhsBasicInfo>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct XhsInitialState {
    user: Option<XhsUserState>,
}

/// If `value` is an object carrying Vue's `_rawValue` (the serialized shape
/// of a reactive ref), return that inner value; otherwise return `value`.
fn unwrap_raw(value: Value) -> Value {
    match &value {
        Value::Object(map) => map
            .get("_rawValue")
            .filter(|inner| !inner.is_null())
            .cloned()
            .unwrap_or(value),
        _ => value,
    }
}

/// Parse the normalized JSON of one profile page into metadata + notes.
pub fn parse_profile_state(json: &str) -> XhsResult<XhsUserPage> {
    let state: XhsInitialState =
        serde_json::from_str(json).map_err(|e| XhsError::Parse(format!("initial state: {e}")))?;
    let user = state
        .user
        .ok_or_else(|| XhsError::Parse("no `user` node".into()))?;

    let page_data = user
        .user_page_data
        .map(unwrap_raw)
        .map(serde_json::from_value::<XhsUserPageData>)
        .transpose()
        .map_err(|e| XhsError::Parse(format!("userPageData: {e}")))?
        .ok_or_else(|| XhsError::Parse("no `userPageData` node".into()))?;
    let basic = page_data
        .basic_info
        .ok_or_else(|| XhsError::Parse("no `basicInfo` node".into()))?;

    let nickname = basic
        .nickname
        .filter(|n| !n.trim().is_empty())
        .ok_or_else(|| {
            XhsError::Parse("basicInfo has no nickname (cookie expired or gated?)".into())
        })?;
    let profile = XhsProfileMeta {
        nickname,
        desc: basic.desc.filter(|d| !d.trim().is_empty()),
        avatar: basic.imageb.or(basic.images),
    };

    let notes_value = user.notes.map(unwrap_raw).unwrap_or(Value::Null);
    let mut notes = Vec::new();
    collect_notes(&notes_value, &mut notes);
    Ok(XhsUserPage { profile, notes })
}

/// Flatten `user.notes` — an array of pages (arrays of items), sometimes just
/// an array of items — into a typed note list. Items without a card, or with
/// neither a title nor an id, are skipped.
fn collect_notes(value: &Value, out: &mut Vec<XhsNote>) {
    let Value::Array(items) = value else {
        return;
    };
    for item in items {
        if item.is_array() {
            collect_notes(item, out);
            continue;
        }
        let Ok(parsed) = serde_json::from_value::<XhsNoteItem>(item.clone()) else {
            continue;
        };
        let Some(card) = parsed.note_card else {
            continue;
        };
        let note_id = parsed
            .id
            .filter(|s| !s.is_empty())
            .or(card.note_id.filter(|s| !s.is_empty()));
        let xsec_token = parsed
            .xsec_token
            .filter(|s| !s.is_empty())
            .or(card.xsec_token.filter(|s| !s.is_empty()));
        let title = card
            .display_title
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_default();
        let cover = card
            .cover
            .and_then(|c| c.url_default)
            .filter(|s| !s.is_empty());
        if note_id.is_none() && title.is_empty() && cover.is_none() {
            continue;
        }
        out.push(XhsNote {
            note_id,
            xsec_token,
            title,
            kind: card.kind,
            time_ms: card.time,
            cover,
            author: card
                .user
                .and_then(|u| u.nick_name.or(u.nickname))
                .filter(|s| !s.trim().is_empty()),
            liked_count: card.interact_info.and_then(|i| i.liked_count),
        });
    }
}

/* ── note detail state (pure) ────────────────────────────────────────── */

/// The `note` node of a detail page (`noteDetailMap[firstNoteId].note`).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsNoteDetail {
    title: Option<String>,
    desc: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    time: Option<i64>,
    #[serde(rename = "lastUpdateTime")]
    last_update_time: Option<i64>,
    #[serde(rename = "imageList")]
    image_list: Option<Value>,
    video: Option<Value>,
}

/// One image of an image-set note: `urlDefault` is the rendered variant.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsDetailImage {
    #[serde(rename = "urlDefault")]
    url_default: Option<String>,
    url: Option<String>,
}

/// A video stream entry (`media.stream.<codec>[*]`).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct XhsVideoStream {
    #[serde(rename = "masterUrl")]
    master_url: Option<String>,
}

/// Parse the normalized JSON of a note detail page into the full note body.
/// Returns `(title, desc, kind, time_ms, images, video_urls)`.
pub fn parse_note_detail_state(json: &str, expect_note_id: &str) -> XhsResult<XhsNoteDetailParsed> {
    let state: Value =
        serde_json::from_str(json).map_err(|e| XhsError::Parse(format!("detail state: {e}")))?;
    let note_node = state
        .get("note")
        .ok_or_else(|| XhsError::Parse("no `note` node".into()))?;
    let map = note_node
        .get("noteDetailMap")
        .and_then(|m| m.as_object())
        .ok_or_else(|| XhsError::Parse("no `noteDetailMap`".into()))?;
    // `firstNoteId` is the canonical key, but tolerate the id we came with.
    let key = note_node
        .get("firstNoteId")
        .and_then(|v| v.as_str())
        .filter(|s| map.contains_key(*s))
        .or_else(|| note_node.get("currentNoteId").and_then(|v| v.as_str()))
        .unwrap_or(expect_note_id);
    let entry = map
        .get(key)
        .and_then(|e| e.get("note"))
        .ok_or_else(|| XhsError::Parse("noteDetailMap has no entry for this note".into()))?;
    let detail: XhsNoteDetail = serde_json::from_value(entry.clone())
        .map_err(|e| XhsError::Parse(format!("note detail: {e}")))?;

    let mut images = Vec::new();
    if let Some(list) = detail.image_list.as_ref().and_then(|v| v.as_array()) {
        for img in list {
            if let Ok(img) = serde_json::from_value::<XhsDetailImage>(img.clone()) {
                let url = img.url_default.or(img.url).filter(|s| !s.is_empty());
                if let Some(url) = url {
                    images.push(url);
                }
            }
        }
    }

    let mut video_urls = Vec::new();
    if let Some(video) = detail.video.as_ref() {
        // `media.stream.<codec>[*].masterUrl`, codecs tried in the web
        // client's preference order (h264 first — widest player support).
        if let Some(streams) = video.pointer("/media/stream").and_then(|s| s.as_object()) {
            for codec in ["h264", "av1", "h265", "h266"] {
                if let Some(list) = streams.get(codec).and_then(|v| v.as_array()) {
                    for stream in list {
                        if let Ok(s) = serde_json::from_value::<XhsVideoStream>(stream.clone()) {
                            if let Some(url) = s.master_url.filter(|u| !u.is_empty()) {
                                video_urls.push(url);
                            }
                        }
                    }
                }
                if !video_urls.is_empty() {
                    break;
                }
            }
        }
        // Fallback: the original object key builds a direct CDN URL.
        if video_urls.is_empty() {
            if let Some(key) = video
                .pointer("/consumer/originVideoKey")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                video_urls.push(format!("https://sns-video-al.xhscdn.com/{key}"));
            }
        }
    }

    Ok(XhsNoteDetailParsed {
        title: detail.title.filter(|s| !s.trim().is_empty()),
        desc: detail.desc.filter(|s| !s.trim().is_empty()),
        kind: detail.kind,
        time_ms: detail.time.or(detail.last_update_time),
        images,
        video_urls,
    })
}

/// The typed content of one note detail page.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct XhsNoteDetailParsed {
    pub title: Option<String>,
    pub desc: Option<String>,
    pub kind: Option<String>,
    pub time_ms: Option<i64>,
    pub images: Vec<String>,
    pub video_urls: Vec<String>,
}

/* ── dates / guids (pure) ────────────────────────────────────────────── */

/// Epoch milliseconds → RFC 3339.
pub fn ms_to_rfc3339(ms: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms).map(|t| t.to_rfc3339())
}

/// First 8 hex chars of SHA-256 — the disambiguator inside synthetic guids.
fn short_hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest[..4]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>()
}

/// The stable guid for a note card. The anonymous SSR ships no note ids, so
/// the guid derives from what the card itself guarantees: publish time plus
/// a title hash (both stable across refreshes, independent of array
/// position). `xhs-<profile>-<time>-<hash>` — two cards sharing a publish
/// millisecond still separate by title.
pub fn note_guid(profile_id: &str, note: &XhsNote) -> String {
    match note.time_ms {
        Some(ms) => format!("xhs-{profile_id}-{ms}-{}", short_hash(&note.title)),
        None => format!("xhs-{profile_id}-{}", short_hash(&note.title)),
    }
}

/* ── article builders (pure) ─────────────────────────────────────────── */

/// The ready-to-render card: cover image, title, and a light meta line.
pub fn note_card_html(note: &XhsNote, profile_url: &str) -> String {
    let mut html = String::new();
    if let Some(cover) = &note.cover {
        html.push_str(&format!(
            "<p><img src=\"{}\" alt=\"{}\"></p>",
            escape_html(cover),
            escape_html(&note.title)
        ));
    }
    html.push_str(&format!(
        "<div class=\"xhs-card\"><p class=\"x-xhs-card-title\">{}</p>",
        escape_html(&note.title)
    ));
    let mut meta = Vec::new();
    if let Some(rfc3339) = note.time_ms.and_then(ms_to_rfc3339) {
        // Date only — the card's own granularity is the publish moment.
        meta.push(rfc3339[..10.min(rfc3339.len())].to_string());
    }
    if let Some(likes) = &note.liked_count {
        meta.push(format!("♥ {}", escape_html(likes)));
    }
    if note.kind.as_deref() == Some("video") {
        meta.push("▶".into());
    }
    if !meta.is_empty() {
        html.push_str(&format!(
            "<p class=\"x-xhs-card-meta\">{}</p>",
            escape_html(&meta.join(" · "))
        ));
    }
    html.push_str(&format!(
        "<p class=\"x-xhs-card-link\"><a href=\"{}\">{}</a></p></div>",
        escape_html(profile_url),
        escape_html(profile_url)
    ));
    html
}

/// The full note body from a detail page: media first, then the text.
pub fn note_detail_html(detail: &XhsNoteDetailParsed, note_id: &str, token: &str) -> String {
    let mut html = String::new();
    if detail.kind.as_deref() == Some("video") {
        let poster = detail.images.first().map(|u| u.as_str()).unwrap_or("");
        if let Some(video) = detail.video_urls.first() {
            html.push_str(&format!(
                "<p><video controls preload=\"metadata\" poster=\"{}\"><source src=\"{}\" type=\"video/mp4\"></video></p>",
                escape_html(poster),
                escape_html(video)
            ));
        }
    }
    for image in &detail.images {
        html.push_str(&format!("<p><img src=\"{}\"></p>", escape_html(image)));
    }
    if let Some(desc) = &detail.desc {
        // Plain text with newlines → paragraphs; the sanitizer has the final
        // say on every tag before storage.
        let body = escape_html(desc).replace('\n', "<br>");
        html.push_str(&format!("<p>{body}</p>"));
    }
    let _ = (note_id, token);
    html
}

/// Map a note card to the ingestion shape. `detail` upgrades the card to the
/// full body when the detail page was fetched (cookie mode); the card alone
/// remains a complete, presentable article otherwise. `guid_override` pins
/// the guid for a pending-retry article — the retry must land on the exact
/// row the card created, and the detail page's own title/time may differ
/// from the card's, so the guid cannot be recomputed there.
pub fn note_to_article(
    profile_id: &str,
    profile_url: &str,
    note: &XhsNote,
    detail: Option<&XhsNoteDetailParsed>,
    guid_override: Option<&str>,
) -> crate::db::NewArticle {
    // Only notes with a real id get a permalink. Anonymous cards have no id,
    // and pointing every one of them at the profile URL would make the
    // URL-dedup pass (`article_precheck`, dedup_enabled) reject every card
    // after the first — the card HTML keeps the profile link as the way in.
    let url = match (&note.note_id, &note.xsec_token) {
        (Some(id), Some(token)) => {
            format!("https://{WEB_HOST}/explore/{id}?xsec_token={token}&xsec_source=pc_user")
        }
        (Some(id), None) => format!("https://{WEB_HOST}/explore/{id}"),
        _ => String::new(),
    };
    let title = if note.title.trim().is_empty() {
        // Untitled notes exist (pure video drops). A stable, readable title
        // from the date keeps the list row presentable.
        match note.time_ms.and_then(ms_to_rfc3339) {
            Some(ts) => format!("笔记 {}", &ts[..10.min(ts.len())]),
            None => "无标题笔记".into(),
        }
    } else {
        note.title.clone()
    };
    let content_html = match detail {
        Some(parsed) => note_detail_html(parsed, note.note_id.as_deref().unwrap_or(""), ""),
        None => note_card_html(note, profile_url),
    };
    let body_text = match detail.and_then(|d| d.desc.clone()) {
        Some(desc) => desc,
        None => note.title.clone(),
    };
    crate::db::NewArticle {
        guid: guid_override
            .map(String::from)
            .unwrap_or_else(|| note_guid(profile_id, note)),
        url: (!url.is_empty()).then_some(url.clone()),
        title,
        author: note.author.clone(),
        summary: Some(note.title.clone()),
        content_html: Some(crate::sanitize::sanitize_parser(
            &content_html,
            (!url.is_empty()).then_some(url.as_str()),
        )),
        body_text,
        image_url: note.cover.clone(),
        published_at: note.time_ms.and_then(ms_to_rfc3339),
        enclosures: detail
            .and_then(|d| d.video_urls.first().cloned())
            .map(|video| {
                vec![crate::models::Enclosure {
                    url: video,
                    mime_type: Some("video/mp4".into()),
                    length: None,
                }]
            })
            .unwrap_or_default(),
        ..Default::default()
    }
}

/* ── real browser context transport (Patchright via Bun) ─────────────── */

/// One cookie entry passed into Patchright's `BrowserContext.addCookies`.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
}

impl fmt::Debug for BrowserCookie {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BrowserCookie")
            .field("name", &self.name)
            .field("domain", &self.domain)
            .field("path", &self.path)
            .field("value", &"<redacted>")
            .finish()
    }
}

/// Parse a `Cookie` header string (`a=1; b=2`) into Patchright cookies scoped
/// to `.xiaohongshu.com`. Blank/malformed pairs are skipped.
pub fn parse_cookie_header_for_browser(cookie_header: &str) -> Vec<BrowserCookie> {
    let mut cookies = Vec::new();
    for pair in cookie_header.split(';') {
        let trimmed = pair.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((name, value)) = trimmed.split_once('=') else {
            continue;
        };
        let name = name.trim();
        let value = value.trim();
        if name.is_empty() || value.is_empty() {
            continue;
        }
        cookies.push(BrowserCookie {
            name: name.to_string(),
            value: value.to_string(),
            domain: format!(".{REGISTRABLE_DOMAIN}"),
            path: "/".to_string(),
        });
    }
    cookies
}

/// Request payload piped over stdin to the Patchright runner script (never
/// passed via argv or env so cookies cannot leak via process listings).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct XhsBrowserFetchRequest {
    url: String,
    cookies: Vec<BrowserCookie>,
    user_agent: String,
    timeout_ms: u64,
    /// Proxy server for Chromium (`http://host:port`, `socks5://host:port`)
    /// when the app's proxy setting names one. Chromium ignores proxy env
    /// vars on macOS and Windows, so the setting travels in this payload
    /// rather than only in the Bun environment.
    proxy_server: Option<String>,
    /// `true` when Chromium must not use any proxy (`--no-proxy-server`):
    /// the app's proxy setting is `none` or names an unusable server.
    direct: bool,
}

/// Raw document returned by the Patchright browser context.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct XhsBrowserDocument {
    pub status: u16,
    pub final_url: String,
    #[serde(default)]
    pub initial_state_json: Option<String>,
    #[serde(default)]
    pub html: String,
    #[serde(default)]
    pub has_verify_box: bool,
}

/// Patchright ESM runner executed by the bundled Bun binary.
/// Reads one JSON request from stdin, navigates inside a real Chromium
/// context with matching desktop UA/locale/cookies, extracts
/// `window.__INITIAL_STATE__` (and fallback HTML), and prints a single
/// sentinel-prefixed JSON line to stdout.
const XHS_BROWSER_FETCH_SCRIPT: &str = r#"
import { chromium } from 'patchright';

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const timeoutMs = Number(req.timeoutMs) || 35000;

const launchOptions = {
  headless: true,
  args: ['--disable-blink-features=AutomationControlled'],
};
// Chromium ignores HTTP(S)_PROXY on macOS and Windows: the app's proxy
// setting arrives in the request payload instead. Credentials may be
// embedded in the server URL (`http://user:pass@host:port`); Chromium's
// --proxy-server does not read them, so they are handed over separately.
if (typeof req.proxyServer === 'string' && req.proxyServer.length > 0) {
  const parsed = new URL(req.proxyServer);
  launchOptions.proxy = parsed.username || parsed.password
    ? {
        server: `${parsed.protocol}//${parsed.host}`,
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
      }
    : { server: req.proxyServer };
} else if (req.direct === true) {
  launchOptions.args.push('--no-proxy-server');
}
const browser = await chromium.launch(launchOptions);

try {
  const context = await browser.newContext({
    userAgent: req.userAgent,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 1440, height: 900 },
  });
  if (Array.isArray(req.cookies) && req.cookies.length > 0) {
    await context.addCookies(req.cookies);
  }
  const page = await context.newPage();
  const resp = await page.goto(req.url, {
    waitUntil: 'domcontentloaded',
    timeout: timeoutMs,
  });

  // Give Vue SSR hydration / initial state script a short window to settle
  // without waiting for long-polling analytics requests.
  try {
    await page.waitForFunction(
      () => Boolean(window.__INITIAL_STATE__) || Boolean(document.querySelector('.fe-verify-box, #fe-verify-box')),
      { timeout: Math.min(8000, timeoutMs) }
    );
  } catch (_) {}

  const extracted = await page.evaluate(() => {
    const serializeState = (root) => {
      const MAX_DEPTH = 64;
      const MAX_NODES = 50000;
      const MAX_ARRAY_LEN = 10000;
      const ancestors = new WeakSet();
      let nodes = 0;
      let budgetExceeded = false;
      const sanitize = (val, depth) => {
        if (budgetExceeded) return null;
        if (nodes >= MAX_NODES) {
          budgetExceeded = true;
          return null;
        }
        nodes += 1;
        if (val === null) return null;
        if (val === undefined) return undefined;
        const t = typeof val;
        if (t === 'boolean' || t === 'string') return val;
        if (t === 'number') return Number.isFinite(val) ? val : null;
        if (t === 'bigint') return val.toString();
        if (t === 'function' || t === 'symbol') return undefined;
        if (t !== 'object') return null;
        if (depth >= MAX_DEPTH) return null;
        try {
          if (val instanceof Map || val instanceof Set || val instanceof RegExp) return null;
          if (val instanceof Date) {
            return Number.isFinite(val.getTime()) ? val.toISOString() : null;
          }
        } catch (_) {
          return null;
        }
        let isArr = false;
        let arrLen = 0;
        try {
          isArr = Array.isArray(val);
          if (isArr) arrLen = val.length;
        } catch (_) {
          return null;
        }
        if (ancestors.has(val)) return null;
        ancestors.add(val);
        try {
          if (isArr) {
            if (!Number.isFinite(arrLen) || arrLen < 0 || arrLen > MAX_ARRAY_LEN) {
              return null;
            }
            const arr = [];
            for (let i = 0; i < arrLen; i += 1) {
              if (nodes >= MAX_NODES) {
                budgetExceeded = true;
                return null;
              }
              let item;
              try {
                item = val[i];
              } catch (_) {
                item = null;
              }
              const clean = sanitize(item, depth + 1);
              if (budgetExceeded) return null;
              arr.push(clean === undefined ? null : clean);
            }
            return arr;
          }
          let keys;
          try {
            keys = Object.keys(val);
          } catch (_) {
            return null;
          }
          if (keys.length > MAX_NODES) {
            budgetExceeded = true;
            return null;
          }
          const out = Object.create(null);
          for (let i = 0; i < keys.length; i += 1) {
            if (nodes >= MAX_NODES) {
              budgetExceeded = true;
              return null;
            }
            const k = keys[i];
            let prop;
            try {
              prop = val[k];
            } catch (_) {
              continue;
            }
            const clean = sanitize(prop, depth + 1);
            if (budgetExceeded) return null;
            if (clean !== undefined) {
              out[k] = clean;
            }
          }
          return out;
        } finally {
          ancestors.delete(val);
        }
      };
      const cleanRoot = sanitize(root, 0);
      if (budgetExceeded || cleanRoot === undefined) return null;
      try {
        return JSON.stringify(cleanRoot);
      } catch (_) {
        return null;
      }
    };

    let stateJson = null;
    try {
      const raw = window.__INITIAL_STATE__;
      if (raw && typeof raw === 'object') {
        try {
          stateJson = serializeState(raw);
        } catch (_) {
          stateJson = null;
        }
        if (!stateJson || stateJson === 'null') {
          const parts = [];
          for (const key of ['user', 'note']) {
            try {
              const partVal = raw[key];
              if (partVal !== undefined) {
                const partJson = serializeState(partVal);
                if (typeof partJson === 'string') {
                  parts.push(JSON.stringify(key) + ':' + partJson);
                }
              }
            } catch (_) {}
          }
          if (parts.length > 0) {
            stateJson = '{' + parts.join(',') + '}';
          }
        }
      }
    } catch (_) {
      stateJson = null;
    }
    const hasVerifyBox = Boolean(
      document.querySelector('.fe-verify-box, #fe-verify-box, [class*="captcha-container"]')
    );
    return {
      stateJson,
      html: document.documentElement ? document.documentElement.outerHTML : '',
      hasVerifyBox,
      href: window.location ? window.location.href : '',
    };
  });

  const payload = {
    status: resp ? resp.status() : 200,
    finalUrl: extracted.href || page.url() || req.url,
    initialStateJson: extracted.stateJson,
    html: extracted.html || '',
    hasVerifyBox: Boolean(extracted.hasVerifyBox),
  };
  process.stdout.write('__PAPR_XHS_RESULT__:' + JSON.stringify(payload) + '\n');
} finally {
  await browser.close();
}
"#;

/// Parse the sentinel-prefixed JSON line emitted by the Patchright runner.
pub fn parse_browser_runner_stdout(stdout: &str) -> XhsResult<XhsBrowserDocument> {
    let line = stdout
        .lines()
        .rev()
        .find_map(|l| l.trim().strip_prefix(BROWSER_RESULT_PREFIX))
        .ok_or_else(|| {
            XhsError::Transport("browser runner produced no structured result".into())
        })?;
    serde_json::from_str(line).map_err(|e| XhsError::Parse(format!("browser runner json: {e}")))
}

/// Inspect a browser-fetched document's final URL, HTTP status, captcha
/// markers, and extracted state, mapping risk-control / auth failures onto
/// `XhsError` and returning the normalized `__INITIAL_STATE__` JSON string.
pub fn classify_browser_document(doc: &XhsBrowserDocument, has_cookie: bool) -> XhsResult<String> {
    let parsed_url = Url::parse(&doc.final_url)
        .map_err(|e| XhsError::Transport(format!("invalid final URL from browser: {e}")))?;
    if !is_host_or_subdomain(&parsed_url, REGISTRABLE_DOMAIN) {
        return Err(XhsError::Transport(format!(
            "redirect to non-xiaohongshu host blocked: {}",
            parsed_url.host_str().unwrap_or("unknown")
        )));
    }

    let path = parsed_url.path().to_ascii_lowercase();
    let is_captcha_path = path.contains("/captcha")
        || path.contains("/website-login/captcha")
        || path.contains("/verify");
    if is_captcha_path || doc.has_verify_box || doc.html.contains("fe-verify-box") {
        return Err(XhsError::Blocked);
    }

    let is_login_path = path == "/login" || path.starts_with("/login/");
    if is_login_path || doc.status == 401 {
        return Err(if has_cookie {
            XhsError::Auth
        } else {
            XhsError::Blocked
        });
    }

    match doc.status {
        403 | 461 => return Err(XhsError::Blocked),
        404 | 410 => return Err(XhsError::Unavailable(format!("HTTP {}", doc.status))),
        s if !(200..300).contains(&s) => return Err(XhsError::Upstream(s)),
        _ => {}
    }

    if let Some(raw_state) = doc.initial_state_json.as_deref() {
        let trimmed = raw_state.trim();
        if trimmed.starts_with('{') && trimmed != "{}" {
            return Ok(trimmed.to_string());
        }
    }

    extract_initial_state(&doc.html)
        .ok_or_else(|| XhsError::Parse("no __INITIAL_STATE__ in browser document".into()))
}

/// The request for one headless fetch, as a pure function so the wiring can
/// be pinned without a browser runtime.
///
/// - Every fetch carries the same Chromium UA ([`DEFAULT_BROWSER_USER_AGENT`]).
/// - The app's proxy setting travels in the payload: Chromium ignores proxy
///   env vars on macOS and Windows, which is the only channel `bun_command`
///   provides. An explicit server is handed to Chromium as `proxy.server`
///   (`socks5://` included); `none` launches it with `--no-proxy-server`;
///   `system` leaves it on the OS proxy settings. An unusable explicit server
///   behaves like the shared HTTP client's fallback (no proxy).
fn browser_fetch_request(
    url: &str,
    cookie: Option<&str>,
    proxy: &EngineProxyMode,
) -> XhsBrowserFetchRequest {
    let proxy_server = match proxy {
        EngineProxyMode::System | EngineProxyMode::None => None,
        EngineProxyMode::Explicit(raw) => {
            crate::ingestion::fetch::parse_validated_proxy(raw).map(|_| {
                // Chromium resolves names through a SOCKS5 proxy itself, so
                // the "socks5h" spelling of the setting names the same proxy.
                match raw.strip_prefix("socks5h://") {
                    Some(rest) => format!("socks5://{rest}"),
                    None => raw.clone(),
                }
            })
        }
    };
    XhsBrowserFetchRequest {
        url: url.to_string(),
        cookies: cookie
            .map(parse_cookie_header_for_browser)
            .unwrap_or_default(),
        user_agent: DEFAULT_BROWSER_USER_AGENT.to_string(),
        timeout_ms: 35_000,
        // No server to hand over and the setting did not say "system": go
        // to the network directly rather than through the OS proxy.
        direct: proxy_server.is_none() && *proxy != EngineProxyMode::System,
        proxy_server,
    }
}

/// Execute a page fetch inside the real Patchright headless Chromium context.
async fn fetch_document_via_browser(
    runtime: &BrowserRuntimePaths,
    url: &str,
    cookie: Option<&str>,
    proxy: &EngineProxyMode,
) -> XhsResult<XhsBrowserDocument> {
    let req_payload = browser_fetch_request(url, cookie, proxy);
    let req_json = serde_json::to_vec(&req_payload)
        .map_err(|e| XhsError::Transport(format!("serialize browser fetch request: {e}")))?;

    let mut cmd = bun_runtime::bun_command(&runtime.bun_bin, Some(&runtime.app_dir), proxy);
    cmd.env("PLAYWRIGHT_BROWSERS_PATH", &runtime.browser_dir)
        .env("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "1")
        .args(["-e", XHS_BROWSER_FETCH_SCRIPT])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| XhsError::Transport(format!("spawn patchright browser: {e}")))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(&req_json)
            .await
            .map_err(|e| XhsError::Transport(format!("write browser request stdin: {e}")))?;
        let _ = stdin.shutdown().await;
    }

    let output = tokio::time::timeout(BROWSER_FETCH_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| XhsError::Transport("patchright browser fetch timed out".into()))?
        .map_err(|e| XhsError::Transport(format!("wait for patchright browser: {e}")))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let snippet = stderr.trim().chars().take(240).collect::<String>();
        return Err(XhsError::Transport(format!(
            "patchright exited with {}: {}",
            output.status,
            if snippet.is_empty() {
                "unknown error"
            } else {
                &snippet
            }
        )));
    }
    parse_browser_runner_stdout(&stdout)
}

/// Fetch one profile page in a real Patchright browser context and parse it
/// into metadata + note cards.
///
/// Refuses to fall back to bare HTTP requests when the browser runtime is not
/// installed (`Err(XhsError::BrowserRuntimeMissing)`).
pub async fn fetch_user_notes_with_browser(
    runtime: Option<&BrowserRuntimePaths>,
    profile_id: &str,
    cookie: Option<&str>,
    proxy: &EngineProxyMode,
) -> XhsResult<XhsUserPage> {
    let runtime = runtime.ok_or(XhsError::BrowserRuntimeMissing)?;
    let url = format!("https://{WEB_HOST}/user/profile/{profile_id}");
    let doc = fetch_document_via_browser(runtime, &url, cookie, proxy).await?;
    let json = classify_browser_document(&doc, cookie.is_some())?;
    parse_profile_state(&json)
}

/// Fetch one note detail page in a real Patchright browser context and parse
/// the full body.
///
/// Refuses to fall back to bare HTTP requests when the browser runtime is not
/// installed (`Err(XhsError::BrowserRuntimeMissing)`).
pub async fn fetch_note_detail_with_browser(
    runtime: Option<&BrowserRuntimePaths>,
    note_id: &str,
    xsec_token: &str,
    cookie: &str,
    proxy: &EngineProxyMode,
) -> XhsResult<XhsNoteDetailParsed> {
    let runtime = runtime.ok_or(XhsError::BrowserRuntimeMissing)?;
    let url =
        format!("https://{WEB_HOST}/explore/{note_id}?xsec_token={xsec_token}&xsec_source=pc_user");
    let doc = fetch_document_via_browser(runtime, &url, Some(cookie), proxy).await?;
    let json = classify_browser_document(&doc, true)?;
    parse_note_detail_state(&json, note_id)
}

/* ── pending-detail & circuit-breaker state ──────────────────────────── */

/// Platform-level Xiaohongshu risk-control circuit breaker persisted inside
/// [`XhsState`]. When tripped, background polling pauses immediately. It
/// recovers on its own: after a cooldown a single feed is polled as a
/// half-open probe — a clean probe closes it, a failed one backs off
/// exponentially — and the user can still complete in-app verification or
/// reset it sooner.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct XhsCircuitBreaker {
    pub tripped: bool,
    /// Stable error code (`xiaohongshuBlocked` or `xiaohongshuAuthInvalid`).
    pub code: String,
    /// Diagnostic reason (never contains raw cookies).
    pub reason: String,
    /// RFC 3339 UTC timestamp when the breaker tripped.
    pub tripped_at: String,
    /// Consecutive half-open probes that failed; drives the exponential
    /// backoff between probes.
    pub probe_failures: u32,
    /// Earliest instant (RFC 3339 UTC) a half-open probe may run again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_probe_at: Option<String>,
}

/// Wait before the first half-open probe of a tripped breaker.
pub const CIRCUIT_PROBE_COOLDOWN: chrono::TimeDelta = chrono::TimeDelta::minutes(15);
/// Upper bound on the exponential backoff between failed half-open probes.
pub const CIRCUIT_PROBE_MAX_COOLDOWN: chrono::TimeDelta = chrono::TimeDelta::hours(6);

/// Backoff before the next half-open probe: the base cooldown, doubling per
/// failed probe and capped, so a tripped breaker always recovers on its own
/// without hammering a risk-control wall.
pub fn circuit_probe_cooldown(probe_failures: u32) -> chrono::TimeDelta {
    CIRCUIT_PROBE_COOLDOWN
        .checked_mul(1_i32 << probe_failures.min(16))
        .unwrap_or(CIRCUIT_PROBE_MAX_COOLDOWN)
        .min(CIRCUIT_PROBE_MAX_COOLDOWN)
}

fn parse_rfc3339(raw: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|t| t.with_timezone(&chrono::Utc))
}

fn rfc3339_after(now: chrono::DateTime<chrono::Utc>, delay: chrono::TimeDelta) -> String {
    (now + delay).to_rfc3339()
}

/// One note whose card was ingested but whose detail page has not been
/// fetched yet (cookie mode): retried on later refreshes, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct XhsPendingNote {
    pub note_id: String,
    pub xsec_token: Option<String>,
    /// The card-derived guid this note was first ingested under — the retry
    /// must rewrite that exact row, not insert a duplicate.
    pub guid: String,
}

/// Parser runtime state persisted across refreshes under
/// `parser.xiaohongshu.state`: per-feed queues of notes awaiting a detail
/// fetch plus the platform-level risk-control circuit breaker.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct XhsState {
    /// feed_id → notes still awaiting their detail page.
    pub pending: BTreeMap<i64, Vec<XhsPendingNote>>,
    /// Platform-level risk-control circuit breaker (auto-pauses polling).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub circuit_breaker: Option<XhsCircuitBreaker>,
    /// RFC 3339 UTC timestamp of the last in-app WebView cookie sync.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cookie_updated_at: Option<String>,
}

impl XhsState {
    const SETTING_KEY: &'static str = "parser.xiaohongshu.state";

    /// Load persisted state. A missing or malformed blob degrades to a fresh
    /// state — the queue is an accelerator, never correctness-critical.
    pub fn load(conn: &Connection) -> XhsState {
        super::load_json_state(conn, Self::SETTING_KEY)
    }

    /// Persist the state back. Failures are swallowed: a lost queue costs
    /// one extra detail fetch attempt on the next refresh, never data.
    pub fn save(&self, conn: &Connection) {
        super::save_json_state(conn, Self::SETTING_KEY, self);
    }

    /// True when the platform-level circuit breaker is currently open.
    pub fn is_circuit_open(&self) -> bool {
        self.circuit_breaker.as_ref().is_some_and(|cb| cb.tripped)
    }

    /// Trip the platform-level circuit breaker with a structured code and
    /// safe diagnostic reason. A trip while the breaker is already open is a
    /// failed half-open probe: the next probe backs off exponentially.
    pub fn trip_circuit_breaker(&mut self, code: &str, reason: impl Into<String>) {
        let now = chrono::Utc::now();
        let probe_failures = if self.is_circuit_open() {
            self.circuit_breaker
                .as_ref()
                .map_or(0, |cb| cb.probe_failures)
                .saturating_add(1)
        } else {
            0
        };
        self.circuit_breaker = Some(XhsCircuitBreaker {
            tripped: true,
            code: code.to_string(),
            reason: reason.into(),
            tripped_at: now.to_rfc3339(),
            probe_failures,
            next_probe_at: Some(rfc3339_after(now, circuit_probe_cooldown(probe_failures))),
        });
    }

    /// Whether the open breaker has waited out its cooldown, so the next poll
    /// may run a single half-open probe.
    pub fn circuit_probe_due(&self, now: chrono::DateTime<chrono::Utc>) -> bool {
        let Some(cb) = self.circuit_breaker.as_ref().filter(|cb| cb.tripped) else {
            return false;
        };
        // Breakers persisted before probe state existed count from the trip.
        let earliest = cb
            .next_probe_at
            .as_deref()
            .and_then(parse_rfc3339)
            .or_else(|| {
                parse_rfc3339(&cb.tripped_at).map(|t| t + circuit_probe_cooldown(cb.probe_failures))
            });
        earliest.is_some_and(|t| t <= now)
    }

    /// The half-open probe is starting: whatever happens to this process, the
    /// next probe is a full cooldown away, so no trigger (background poll or
    /// manual refresh) can probe twice within one window.
    pub fn begin_circuit_probe(&mut self, now: chrono::DateTime<chrono::Utc>) {
        if let Some(cb) = self.circuit_breaker.as_mut() {
            cb.next_probe_at = Some(rfc3339_after(
                now,
                circuit_probe_cooldown(cb.probe_failures),
            ));
        }
    }

    /// The half-open probe failed for a reason that is not itself a
    /// risk-control trip (e.g. a transport error): stay open and back off.
    pub fn fail_circuit_probe(&mut self, now: chrono::DateTime<chrono::Utc>) {
        if let Some(cb) = self.circuit_breaker.as_mut() {
            cb.probe_failures = cb.probe_failures.saturating_add(1);
            cb.next_probe_at = Some(rfc3339_after(
                now,
                circuit_probe_cooldown(cb.probe_failures),
            ));
        }
    }

    /// Clear the circuit breaker. Returns `true` if it was previously open.
    pub fn clear_circuit_breaker(&mut self) -> bool {
        let was_open = self.is_circuit_open();
        self.circuit_breaker = None;
        was_open
    }

    /// Record that the Xiaohongshu cookie was freshly synced from the in-app
    /// WebView cookie store.
    pub fn mark_cookie_updated(&mut self) {
        self.cookie_updated_at = Some(chrono::Utc::now().to_rfc3339());
    }

    /// Queue a note for detail fetch, dropping the oldest entries when the
    /// per-feed backlog outgrows [`MAX_PENDING_PER_FEED`].
    pub fn enqueue(&mut self, feed_id: i64, note: XhsPendingNote) {
        let queue = self.pending.entry(feed_id).or_default();
        if queue.iter().any(|p| p.note_id == note.note_id) {
            return;
        }
        queue.push(note);
        while queue.len() > MAX_PENDING_PER_FEED {
            queue.remove(0);
        }
    }

    /// Pop up to `limit` notes for one feed.
    pub fn take(&mut self, feed_id: i64, limit: usize) -> Vec<XhsPendingNote> {
        let Some(queue) = self.pending.get_mut(&feed_id) else {
            return Vec::new();
        };
        let take = queue.len().min(limit);
        queue.drain(..take).collect()
    }
}

/// Per-feed backlog bound so a profile whose details never resolve cannot
/// grow the setting blob forever.
pub const MAX_PENDING_PER_FEED: usize = 30;

/// Compute a low-frequency jittered delay around `base_ms` (±50%).
pub fn xhs_jittered_delay_ms(base_ms: u64) -> u64 {
    jittered_delay_ms(base_ms)
}

/// Sleep between two detail fetches, with low-frequency jitter.
pub async fn pace_details() {
    pace(xhs_jittered_delay_ms(DETAIL_THROTTLE_MS)).await;
}

/// True when the note itself has the fields required for a detail fetch in
/// cookie mode (real note id + xsec_token).
pub fn detail_fetchable(note: &XhsNote, cookie: Option<&str>) -> bool {
    cookie.is_some() && note.note_id.is_some() && note.xsec_token.is_some()
}

/// True when detail fetching is both enabled by configuration and possible for
/// this note.
pub fn detail_fetch_allowed(note: &XhsNote, cookie: Option<&str>, fetch_details: bool) -> bool {
    fetch_details && detail_fetchable(note, cookie)
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── URL normalisation ─────────────────────────────────────────── */

    fn parse(url: &str) -> Url {
        Url::parse(&crate::ingestion::discovery::normalize_query_url(url)).unwrap()
    }

    #[test]
    fn normalizes_plain_profile_urls() {
        let url = parse("https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895");
        assert_eq!(
            normalize_xiaohongshu_url(&url).as_deref(),
            Some("https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895")
        );
    }

    #[test]
    fn normalizes_tokenized_and_attributed_urls_to_canonical() {
        let url = parse(
            "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895/?xsec_token=ABhu_Cqz8_LewlXka4tu0shciSGEjMub3BwfnAS75ovs0=&xsec_source=pc_feed",
        );
        assert_eq!(
            normalize_xiaohongshu_url(&url).as_deref(),
            Some("https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895")
        );
        let bare = parse("xiaohongshu.com/user/profile/5e47b1ed0000000001006895");
        assert!(normalize_xiaohongshu_url(&bare).is_some());
    }

    #[test]
    fn rejects_other_pages_and_bad_ids() {
        for url in [
            "https://www.xiaohongshu.com/explore/abc",
            "https://www.xiaohongshu.com/user/profile/short",
            "https://www.xiaohongshu.com/user/profile/5e47b1ed000000000100zzzz",
            "https://evil.com/user/profile/5e47b1ed0000000001006895",
            "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895/extra",
        ] {
            assert!(normalize_xiaohongshu_url(&parse(url)).is_none(), "{url}");
        }
        // Uppercase ids normalize (lowercased) rather than reject.
        let upper = parse("https://www.xiaohongshu.com/user/profile/5E47B1ED0000000001006895");
        assert_eq!(
            normalize_xiaohongshu_url(&upper).as_deref(),
            Some("https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895")
        );
    }

    #[test]
    fn profile_id_round_trip() {
        let feed_url = "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895";
        assert_eq!(
            profile_id_from_feed_url(feed_url).as_deref(),
            Some("5e47b1ed0000000001006895")
        );
        // A tokenized URL is never stored, so the refresh-side parser must
        // reject it rather than silently accept a divergent feed row.
        assert!(profile_id_from_feed_url(
            "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895?xsec_token=x"
        )
        .is_none());
        assert!(profile_id_from_feed_url("https://www.xiaohongshu.com/explore/x").is_none());
    }

    #[test]
    fn sanitize_accepts_bare_id_and_url() {
        assert_eq!(
            sanitize_profile_input("5E47B1ED0000000001006895"),
            Some("5e47b1ed0000000001006895".to_string())
        );
        assert_eq!(
            sanitize_profile_input(
                "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895?xsec_token=AB&xsec_source=pc_feed"
            ),
            Some("5e47b1ed0000000001006895".to_string())
        );
        assert_eq!(sanitize_profile_input("not an id"), None);
    }

    /* ── INITIAL_STATE extraction ──────────────────────────────────── */

    #[test]
    fn extracts_and_normalizes_state_literal() {
        let html = r#"<html><script>window.__INITIAL_STATE__={"a":1,"b":undefined,"c":new Map([]),"d":{"e":"has } brace and \"quote\"","f":undefined}};(function(){var x="};"});()</script></html>"#;
        let json = extract_initial_state(html).unwrap();
        let v: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["a"], 1);
        assert!(v["b"].is_null());
        assert!(v["c"].is_null());
        // The string containing `}` and escapes must survive untouched.
        assert_eq!(v["d"]["e"], "has } brace and \"quote\"");
        assert!(v["d"]["f"].is_null());
        // The trailing IIFE must not leak into the literal.
        assert!(v.get("x").is_none());
    }

    #[test]
    fn undefined_inside_strings_survives() {
        let html = r#"<script>window.__INITIAL_STATE__={"t":"the word undefined stays","u":undefined}</script>"#;
        let v: Value = serde_json::from_str(&extract_initial_state(html).unwrap()).unwrap();
        assert_eq!(v["t"], "the word undefined stays");
        assert!(v["u"].is_null());
    }

    #[test]
    fn missing_state_returns_none() {
        assert!(extract_initial_state("<html>nothing here</html>").is_none());
    }

    #[test]
    fn cjk_text_survives_the_normalizer() {
        // Real SSR pages are full of Chinese text; the scanner must walk by
        // `char`, not by byte (a +1 slice inside a CJK code point panics).
        let html = "<script>window.__INITIAL_STATE__={\"a\":\"今天去一家新店\",\"b\":undefined,\"c\":\"undefined未定义\"}</script>";
        let v: Value = serde_json::from_str(&extract_initial_state(html).unwrap()).unwrap();
        assert_eq!(v["a"], "今天去一家新店");
        assert!(v["b"].is_null());
        // `undefined` inside a CJK string stays a literal.
        assert_eq!(v["c"], "undefined未定义");
    }

    #[test]
    fn normalizes_non_json_js_constructors_functions_and_special_values() {
        let html = r#"<script>window.__INITIAL_STATE__ = {
            "emptyMap": new Map(),
            "nonEmptyMap": new Map([["k", "v"], ["k2", "has ) paren"]]),
            "nestedMap": new Map([["outer", new Map([["inner", "val"]])]]),
            "setVal": new Set([1, 2, "three"]),
            "dateVal": new Date("2026-12-25T00:00:00Z"),
            "regexVal": new RegExp("foo\\)bar", "gi"),
            "fnAnon": function() { return 1; },
            "fnNamed": function helper(a, b) { const s = "}"; return a + b; },
            "fnAsync": async function(x) { return x; },
            "voidZero": void 0,
            "voidParen": void(0),
            "nanVal": NaN,
            "infVal": Infinity,
            "negInfVal": -Infinity,
            "undefVal": undefined,
            "negNum": -42,
            "ok": "kept"
        }</script>"#;
        let json = extract_initial_state(html).unwrap();
        let v: Value = serde_json::from_str(&json).unwrap();
        for key in [
            "emptyMap",
            "nonEmptyMap",
            "nestedMap",
            "setVal",
            "dateVal",
            "regexVal",
            "fnAnon",
            "fnNamed",
            "fnAsync",
            "voidZero",
            "voidParen",
            "nanVal",
            "infVal",
            "negInfVal",
            "undefVal",
        ] {
            assert!(v[key].is_null(), "expected {key} to normalize to null");
        }
        assert_eq!(v["negNum"], -42);
        assert_eq!(v["ok"], "kept");
    }

    #[test]
    fn normalizer_preserves_strings_and_identifier_boundaries() {
        let html = r#"<script>if (window.__INITIAL_STATE__) { console.log("skip"); }
        window.__INITIAL_STATE__ = {
            "s1": "new Map([[\"k\", \"v\"]]) and undefined and function() { return 1; }",
            "s2": "中文字符串包含 } 和 \"转义引号\" 以及 NaN Infinity -Infinity void 0",
            "undefined": undefined,
            "Infinity": Infinity,
            "fnWithSingleQuote": function() { return '}'; }
        };</script>"#;
        let json = extract_initial_state(html).unwrap();
        let v: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(
            v["s1"],
            r#"new Map([["k", "v"]]) and undefined and function() { return 1; }"#
        );
        assert_eq!(
            v["s2"],
            "中文字符串包含 } 和 \"转义引号\" 以及 NaN Infinity -Infinity void 0"
        );
        assert!(v["undefined"].is_null());
        assert!(v["Infinity"].is_null());
        assert!(v["fnWithSingleQuote"].is_null());

        // Identifier boundary: `myundefined` must not be partially rewritten.
        assert_eq!(
            normalize_state_literal(r#"{"a":myundefined,"b":undefined}"#),
            r#"{"a":myundefined,"b":null}"#
        );
    }

    #[test]
    fn end_to_end_profile_and_detail_html_with_non_json_state() {
        let profile_html = r#"<html><script>window.__INITIAL_STATE__ = {
            "global": {
                "cache": new Map([["k", "v"], ["nested", new Map([["a", "b"]])]]),
                "tags": new Set(["t1", "t2"]),
                "updatedAt": new Date(1794462771000),
                "matcher": new RegExp("abc", "i"),
                "hook": function() { return 1; },
                "empty": void 0,
                "score": NaN,
                "max": Infinity,
                "min": -Infinity,
                "missing": undefined
            },
            "user": {
                "userPageData": {
                    "_rawValue": {
                        "basicInfo": {
                            "nickname": "小红书测试博主",
                            "desc": "包含 new Map([[\"a\",\"b\"]]) 与 undefined 的简介",
                            "imageb": "https://sns-avatar-qc.xhscdn.com/avatar/test"
                        }
                    }
                },
                "notes": {
                    "_rawValue": [[{
                        "id": "66f00a22000000001e01c0e4",
                        "xsecToken": "tok123",
                        "noteCard": {
                            "displayTitle": "笔记标题含 function() 和 }",
                            "type": "normal",
                            "time": 1794462771000,
                            "cover": {"urlDefault": "https://sns-webpic-qc.xhscdn.com/c1"},
                            "user": {"nickname": "小红书测试博主"},
                            "interactInfo": {"likedCount": "88"}
                        }
                    }]]
                }
            }
        };</script></html>"#;
        let profile_json = extract_initial_state(profile_html).unwrap();
        let page = parse_profile_state(&profile_json).unwrap();
        assert_eq!(page.profile.nickname, "小红书测试博主");
        assert_eq!(
            page.profile.desc.as_deref(),
            Some("包含 new Map([[\"a\",\"b\"]]) 与 undefined 的简介")
        );
        assert_eq!(page.notes.len(), 1);
        assert_eq!(page.notes[0].title, "笔记标题含 function() 和 }");

        let detail_html = r#"<html><script>window.__INITIAL_STATE__ = {
            "runtime": {
                "map": new Map([["id", "66f00a22000000001e01c0e4"]]),
                "set": new Set([1, 2]),
                "ts": new Date("2026-12-25"),
                "cb": function() { return 1; },
                "v": void 0,
                "n": NaN,
                "inf": Infinity,
                "ninf": -Infinity,
                "u": undefined
            },
            "note": {
                "firstNoteId": "66f00a22000000001e01c0e4",
                "noteDetailMap": {
                    "66f00a22000000001e01c0e4": {
                        "note": {
                            "title": "详情页测试",
                            "desc": "正文含 undefined 和 new Map([])",
                            "type": "normal",
                            "time": 1794111111000,
                            "imageList": [{"urlDefault": "https://sns-webpic-qc.xhscdn.com/img1"}]
                        }
                    }
                }
            }
        }</script></html>"#;
        let detail_json = extract_initial_state(detail_html).unwrap();
        let detail = parse_note_detail_state(&detail_json, "66f00a22000000001e01c0e4").unwrap();
        assert_eq!(detail.title.as_deref(), Some("详情页测试"));
        assert_eq!(
            detail.desc.as_deref(),
            Some("正文含 undefined 和 new Map([])")
        );
        assert_eq!(detail.images, vec!["https://sns-webpic-qc.xhscdn.com/img1"]);
    }

    #[test]
    fn normalizer_handles_comments_quotes_void_forms_and_malformed_linearly() {
        // Comments containing quotes/braces must not break extraction or normalization.
        let commented_html = r#"<script>window.__INITIAL_STATE__ = {
            // don't close } here
            "a": /* 'still' } comment */ undefined,
            "b": void 0.5,
            "c": void .5,
            "d": void -1,
            "e": void +1,
            "f": void !0,
            "g": void [],
            "h": void {},
            "i": +Infinity,
            "j": void 1e-3,
            "url": "https://example.com//not-a-comment"
        };</script>"#;
        let json = extract_initial_state(commented_html).unwrap();
        let v: Value = serde_json::from_str(&json).unwrap();
        for key in ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"] {
            assert!(v[key].is_null(), "expected {key} to normalize to null");
        }
        assert_eq!(v["url"], "https://example.com//not-a-comment");

        // Single-quoted and backtick strings containing `"` and keywords must stay intact.
        assert_eq!(
            normalize_state_literal(r#"{"a": 'x "undefined" NaN', "b": `y "Infinity" undefined`}"#),
            r#"{"a": 'x "undefined" NaN', "b": `y "Infinity" undefined`}"#
        );

        // Unmatched `(` followed by a valid `new Map(...)` must still normalize the valid
        // call, and repeated unmatched opens must not degrade into O(n^2) rescanning.
        let mixed = r#"{"bad":new Foo(,"good":new Map([["k",1]])}"#;
        assert_eq!(
            normalize_state_literal(mixed),
            r#"{"bad":new Foo(,"good":null}"#
        );

        let many_unmatched_new = format!("{{{}}}", "new A(".repeat(5_000));
        let normalized_new = normalize_state_literal(&many_unmatched_new);
        assert_eq!(normalized_new, many_unmatched_new);

        let many_unmatched_void = format!("{{{}}}", "void(".repeat(5_000));
        let normalized_void = normalize_state_literal(&many_unmatched_void);
        assert_eq!(normalized_void, many_unmatched_void);

        let many_nested_fn_no_brace = format!("{}{}", "function(".repeat(2_000), ")".repeat(2_000));
        let normalized_fn = normalize_state_literal(&many_nested_fn_no_brace);
        assert_eq!(normalized_fn, many_nested_fn_no_brace);
    }

    #[test]
    fn browser_fetch_script_uses_cycle_safe_state_serializer() {
        let script = XHS_BROWSER_FETCH_SCRIPT;
        assert!(script.contains("new WeakSet()"));
        assert!(script.contains("ancestors.delete(val)"));
        assert!(script.contains("MAX_NODES = 50000"));
        assert!(script.contains("MAX_ARRAY_LEN = 10000"));
        assert!(script.contains("Object.create(null)"));
        assert!(script.contains("t === 'bigint'"));
        assert!(script.contains("val instanceof Set"));
        assert!(script.contains("val instanceof Map"));
        assert!(script.contains("const partJson = serializeState(partVal);"));
    }

    /* ── profile state parsing ─────────────────────────────────────── */

    fn profile_fixture() -> String {
        // Modelled on the real anonymous SSR of
        // https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895
        // (2026-11): Vue reactive wrappers, camelCase note fields, no ids.
        r#"{
          "user": {
            "userPageData": {
              "_rawValue": {
                "basicInfo": {
                  "nickname": "给我开饭",
                  "desc": "穿搭｜探店｜旅行",
                  "imageb": "https://sns-avatar-qc.xhscdn.com/avatar/1040g2jo31tq0?imageView2/2/w/540/format/webp",
                  "images": "https://sns-avatar-qc.xhscdn.com/avatar/1040g2jo31tq0?imageView2/2/w/360/format/webp"
                },
                "interactions": [{"name": "粉丝", "count": "1万+"}]
              }
            },
            "notes": {
              "_rawValue": [
                [
                  {
                    "id": "",
                    "xsecToken": "ABhu_Cqz8_LewlXka4tu0shciSGEjMub3BwfnAS75ovs0=",
                    "noteCard": {
                      "noteId": "",
                      "displayTitle": "这期偏韩系",
                      "type": "normal",
                      "time": 1794462771000,
                      "cover": {"urlDefault": "http://sns-webpic-qc.xhscdn.com/202611142016/abc/1040g2sg327f8mdbj70fg5ni7m7mg8q4l2nne4i8!nc_n_nwebp_mw_1"},
                      "user": {"nickname": "给我开饭", "nickName": "给我开饭"},
                      "interactInfo": {"liked": false, "likedCount": "199"}
                    }
                  },
                  {
                    "id": "",
                    "noteCard": {
                      "displayTitle": "视频笔记",
                      "type": "video",
                      "time": 1794364119000,
                      "cover": {"urlDefault": "http://sns-webpic-qc.xhscdn.com/cover2"},
                      "user": {"nickname": "给我开饭"},
                      "interactInfo": {"likedCount": "1千+"}
                    }
                  }
                ],
                [
                  {"id": "66f00a22000000001e01c0e4", "xsecToken": "ABz9token=", "noteCard": {
                    "noteId": "66f00a22000000001e01c0e4",
                    "displayTitle": "带 id 的卡片(cookie 模式)",
                    "type": "normal",
                    "time": 1794111111000
                  }}
                ]
              ]
            }
          }
        }"#.to_string()
    }

    #[test]
    fn parses_anonymous_profile_with_raw_value_wrappers() {
        let page = parse_profile_state(&profile_fixture()).unwrap();
        assert_eq!(page.profile.nickname, "给我开饭");
        assert_eq!(page.profile.desc.as_deref(), Some("穿搭｜探店｜旅行"));
        assert!(page.profile.avatar.unwrap().contains("w/540"));
        assert_eq!(page.notes.len(), 3);
        // The anonymous cards carry no ids — the guid must not need one.
        assert!(page.notes[0].note_id.is_none());
        assert_eq!(page.notes[0].title, "这期偏韩系");
        assert_eq!(page.notes[0].time_ms, Some(1794462771000));
        assert_eq!(page.notes[0].liked_count.as_deref(), Some("199"));
        // Token surfaces on the item even when the card omits it.
        assert!(page.notes[0].xsec_token.is_some());
        // Cookie-mode card with a real id still parses.
        assert_eq!(
            page.notes[2].note_id.as_deref(),
            Some("66f00a22000000001e01c0e4")
        );
    }

    #[test]
    fn missing_nickname_is_a_parse_error() {
        let json = r#"{"user":{"userPageData":{"basicInfo":{}},"notes":[]}}"#;
        assert!(parse_profile_state(json).is_err());
        let json = r#"{}"#;
        assert!(parse_profile_state(json).is_err());
    }

    /* ── detail state parsing ──────────────────────────────────────── */

    fn detail_fixture() -> String {
        r#"{
          "note": {
            "firstNoteId": "66f00a22000000001e01c0e4",
            "noteDetailMap": {
              "66f00a22000000001e01c0e4": {
                "note": {
                  "title": "秋天的第一顿火锅",
                  "desc": "今天去了一家新店\n锅底很香\n推荐毛肚",
                  "type": "video",
                  "time": 1794111111000,
                  "lastUpdateTime": 1794112222000,
                  "imageList": [{"urlDefault": "https://sns-webpic-qc.xhscdn.com/img1"}],
                  "video": {
                    "consumer": {"originVideoKey": "1000g00000abc"},
                    "media": {"stream": {"h264": [{"masterUrl": "https://sns-video-hw.xhscdn.com/stream/66.mp4"}]}}
                  }
                }
              }
            }
          }
        }"#.to_string()
    }

    #[test]
    fn parses_note_detail_with_video_and_images() {
        let d = parse_note_detail_state(&detail_fixture(), "66f00a22000000001e01c0e4").unwrap();
        assert_eq!(d.title.as_deref(), Some("秋天的第一顿火锅"));
        assert_eq!(d.kind.as_deref(), Some("video"));
        assert_eq!(d.images, vec!["https://sns-webpic-qc.xhscdn.com/img1"]);
        // h264 masterUrl wins over the consumer-key fallback.
        assert_eq!(
            d.video_urls,
            vec!["https://sns-video-hw.xhscdn.com/stream/66.mp4"]
        );
        assert_eq!(d.time_ms, Some(1794111111000));
    }

    #[test]
    fn video_falls_back_to_origin_key() {
        let json = r#"{"note":{"firstNoteId":"a1","noteDetailMap":{"a1":{"note":{"type":"video","video":{"consumer":{"originVideoKey":"key123"}}}}}}}"#;
        let d = parse_note_detail_state(json, "a1").unwrap();
        assert_eq!(d.video_urls, vec!["https://sns-video-al.xhscdn.com/key123"]);
    }

    #[test]
    fn detail_parse_tolerates_missing_entries() {
        let json = r#"{"note":{"firstNoteId":"zz","noteDetailMap":{"a1":{"note":{"title":"t"}}}}}"#;
        assert!(parse_note_detail_state(json, "zz").is_err());
    }

    /* ── guids & articles ──────────────────────────────────────────── */

    #[test]
    fn guids_are_stable_and_position_independent() {
        let note = XhsNote {
            note_id: None,
            xsec_token: None,
            title: "这期偏韩系".into(),
            kind: Some("normal".into()),
            time_ms: Some(1794462771000),
            cover: None,
            author: None,
            liked_count: None,
        };
        let g1 = note_guid("5e47b1ed0000000001006895", &note);
        let g2 = note_guid("5e47b1ed0000000001006895", &note);
        assert_eq!(g1, g2);
        assert!(g1.starts_with("xhs-5e47b1ed0000000001006895-1794462771000-"));
        // Same millisecond, different title → different guid.
        let mut other = note.clone();
        other.title = "另一条".into();
        assert_ne!(g1, note_guid("5e47b1ed0000000001006895", &other));
        // No time at all still yields a deterministic guid.
        other.time_ms = None;
        assert!(
            note_guid("5e47b1ed0000000001006895", &other).contains("xhs-5e47b1ed0000000001006895-")
        );
    }

    #[test]
    fn card_article_carries_cover_title_and_profile_link() {
        let note = XhsNote {
            note_id: None,
            xsec_token: Some("ABx".into()),
            title: "这期偏韩系".into(),
            kind: Some("normal".into()),
            time_ms: Some(1794462771000),
            cover: Some("http://sns-webpic-qc.xhscdn.com/cover".into()),
            author: Some("给我开饭".into()),
            liked_count: Some("199".into()),
        };
        let article = note_to_article(
            "5e47b1ed0000000001006895",
            "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895",
            &note,
            None,
            None,
        );
        assert!(article.title == "这期偏韩系");
        // Anonymous cards carry no permalink URL (URL-dedup would collapse
        // them onto one row); the profile link lives in the card HTML.
        assert!(article.url.is_none());
        assert!(article
            .content_html
            .as_deref()
            .unwrap()
            .contains("/user/profile/"));
        let html = article.content_html.unwrap();
        assert!(html.contains("sns-webpic-qc.xhscdn.com/cover"));
        assert!(html.contains("x-xhs-card"));
        assert!(html.contains("♥ 199"));
        assert_eq!(
            article.image_url.as_deref(),
            Some("http://sns-webpic-qc.xhscdn.com/cover")
        );
        assert!(article.published_at.is_some());
    }

    #[test]
    fn detail_article_upgrades_body_and_enclosure() {
        let note = XhsNote {
            note_id: Some("66f00a22000000001e01c0e4".into()),
            xsec_token: Some("ABz9token=".into()),
            title: "秋天的第一顿火锅".into(),
            kind: Some("video".into()),
            time_ms: Some(1794111111000),
            cover: Some("http://sns-webpic-qc.xhscdn.com/cover".into()),
            author: None,
            liked_count: None,
        };
        let detail = XhsNoteDetailParsed {
            title: Some("秋天的第一顿火锅".into()),
            desc: Some("今天去了一家新店\n锅底很香".into()),
            kind: Some("video".into()),
            time_ms: Some(1794111111000),
            images: vec!["https://sns-webpic-qc.xhscdn.com/img1".into()],
            video_urls: vec!["https://sns-video-hw.xhscdn.com/stream/66.mp4".into()],
        };
        let article = note_to_article(
            "5e47b1ed0000000001006895",
            "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895",
            &note,
            Some(&detail),
            None,
        );
        // Permalink with the token, per the detail-page contract.
        assert!(article.url.as_deref().unwrap().starts_with(
            "https://www.xiaohongshu.com/explore/66f00a22000000001e01c0e4?xsec_token="
        ));
        let html = article.content_html.unwrap();

        assert!(html.contains("<video"));
        assert!(html.contains("stream/66.mp4"));
        assert!(html.contains("今天去了一家新店<br>锅底很香"));
        assert_eq!(
            article.enclosures.first().map(|e| e.url.as_str()),
            Some("https://sns-video-hw.xhscdn.com/stream/66.mp4")
        );
    }

    #[test]
    fn untitled_notes_get_a_readable_fallback_title() {
        let note = XhsNote {
            note_id: None,
            xsec_token: None,
            title: String::new(),
            kind: Some("video".into()),
            time_ms: Some(1794462771000),
            cover: None,
            author: None,
            liked_count: None,
        };
        let article = note_to_article(
            "5e47b1ed0000000001006895",
            "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895",
            &note,
            None,
            None,
        );
        assert!(article.title.starts_with("笔记 20"));
    }

    /* ── pending state ─────────────────────────────────────────────── */

    #[test]
    fn pending_queue_round_trips_and_bounds() {
        let conn = crate::db::test_conn();
        let mut state = XhsState::load(&conn);
        for i in 0..40 {
            state.enqueue(
                1,
                XhsPendingNote {
                    note_id: format!("note{i:024}"),
                    xsec_token: None,
                    guid: format!("g{i}"),
                },
            );
        }
        assert_eq!(state.pending.get(&1).unwrap().len(), MAX_PENDING_PER_FEED);
        state.save(&conn);
        let mut loaded = XhsState::load(&conn);
        assert_eq!(loaded.pending.get(&1).unwrap().len(), MAX_PENDING_PER_FEED);
        let taken = loaded.take(1, 10);
        assert_eq!(taken.len(), 10);
        assert_eq!(
            taken[0].note_id,
            format!("note{:024}", 40 - MAX_PENDING_PER_FEED)
        );
    }

    #[test]
    fn detail_fetchable_requires_cookie_and_ids() {
        let with_id = XhsNote {
            note_id: Some("a".into()),
            xsec_token: Some("t".into()),
            title: "t".into(),
            kind: None,
            time_ms: None,
            cover: None,
            author: None,
            liked_count: None,
        };
        assert!(detail_fetchable(&with_id, Some("cookie")));
        assert!(!detail_fetchable(&with_id, None));
        let no_id = XhsNote {
            note_id: None,
            ..with_id.clone()
        };
        assert!(!detail_fetchable(&no_id, Some("cookie")));
        assert!(detail_fetch_allowed(&with_id, Some("cookie"), true));
        assert!(!detail_fetch_allowed(&with_id, Some("cookie"), false));
    }

    /* ── circuit breaker, jitter & browser transport ──────────────── */

    #[test]
    fn circuit_breaker_trips_persists_and_recovers() {
        let conn = crate::db::test_conn();
        // Legacy state without circuitBreaker field loads cleanly.
        crate::db::set_setting(&conn, XhsState::SETTING_KEY, r#"{"pending":{}}"#).unwrap();
        let mut st = XhsState::load(&conn);
        assert!(!st.is_circuit_open());

        st.trip_circuit_breaker(CODE_BLOCKED, "captcha challenge detected");
        assert!(st.is_circuit_open());
        st.save(&conn);

        let mut reloaded = XhsState::load(&conn);
        assert!(reloaded.is_circuit_open());
        let cb = reloaded.circuit_breaker.as_ref().unwrap();
        assert_eq!(cb.code, CODE_BLOCKED);
        assert_eq!(cb.reason, "captcha challenge detected");
        assert!(!cb.tripped_at.is_empty());

        assert!(reloaded.clear_circuit_breaker());
        assert!(!reloaded.is_circuit_open());
        assert!(!reloaded.clear_circuit_breaker());
        reloaded.mark_cookie_updated();
        reloaded.save(&conn);

        let cleared = XhsState::load(&conn);
        assert!(!cleared.is_circuit_open());
        assert!(cleared.cookie_updated_at.is_some());
    }

    #[test]
    fn jitter_and_low_frequency_throttles_stay_in_expected_bounds() {
        const { assert!(FEED_THROTTLE_MS >= 4_000) };
        const { assert!(DETAIL_THROTTLE_MS >= 3_000) };
        for _ in 0..50 {
            let d = xhs_jittered_delay_ms(FEED_THROTTLE_MS);
            assert!(
                (FEED_THROTTLE_MS / 2..=FEED_THROTTLE_MS + FEED_THROTTLE_MS / 2).contains(&d),
                "unexpected jittered delay: {d}"
            );
        }
    }

    #[test]
    fn browser_cookie_header_parser_scopes_and_redacts() {
        let cookies = parse_cookie_header_for_browser(
            "web_session=secret123; a1=abc=def; invalid_no_eq; empty=; =noval",
        );
        assert_eq!(cookies.len(), 2);
        assert_eq!(cookies[0].name, "web_session");
        assert_eq!(cookies[0].value, "secret123");
        assert_eq!(cookies[0].domain, ".xiaohongshu.com");
        assert_eq!(cookies[1].name, "a1");
        assert_eq!(cookies[1].value, "abc=def");
        let dbg = format!("{:?}", cookies[0]);
        assert!(!dbg.contains("secret123"));
        assert!(dbg.contains("<redacted>"));
    }

    #[test]
    fn classify_browser_document_extracts_state_and_detects_risk_control() {
        let ok_doc = XhsBrowserDocument {
            status: 200,
            final_url: "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895".into(),
            initial_state_json: Some(profile_fixture()),
            html: String::new(),
            has_verify_box: false,
        };
        let state_json = classify_browser_document(&ok_doc, true).unwrap();
        let page = parse_profile_state(&state_json).unwrap();
        assert_eq!(page.profile.nickname, "给我开饭");
        assert_eq!(
            page.notes[0].xsec_token.as_deref(),
            Some("ABhu_Cqz8_LewlXka4tu0shciSGEjMub3BwfnAS75ovs0=")
        );

        // Falls back to HTML __INITIAL_STATE__ when initial_state_json is None.
        let html_fallback_doc = XhsBrowserDocument {
            status: 200,
            final_url: "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895".into(),
            initial_state_json: None,
            html: format!(
                "<script>window.__INITIAL_STATE__={}</script>",
                profile_fixture()
            ),
            has_verify_box: false,
        };
        assert!(classify_browser_document(&html_fallback_doc, false).is_ok());

        // Verify box / captcha / 461 -> Blocked.
        let verify_doc = XhsBrowserDocument {
            has_verify_box: true,
            ..ok_doc.clone()
        };
        assert!(matches!(
            classify_browser_document(&verify_doc, true),
            Err(XhsError::Blocked)
        ));
        let captcha_url_doc = XhsBrowserDocument {
            final_url: "https://www.xiaohongshu.com/website-login/captcha?redirectPath=x".into(),
            ..ok_doc.clone()
        };
        assert!(matches!(
            classify_browser_document(&captcha_url_doc, true),
            Err(XhsError::Blocked)
        ));
        let status_461_doc = XhsBrowserDocument {
            status: 461,
            ..ok_doc.clone()
        };
        assert!(matches!(
            classify_browser_document(&status_461_doc, true),
            Err(XhsError::Blocked)
        ));

        // /login with cookie -> Auth; without cookie -> Blocked.
        let login_doc = XhsBrowserDocument {
            final_url: "https://www.xiaohongshu.com/login".into(),
            ..ok_doc.clone()
        };
        assert!(matches!(
            classify_browser_document(&login_doc, true),
            Err(XhsError::Auth)
        ));
        assert!(matches!(
            classify_browser_document(&login_doc, false),
            Err(XhsError::Blocked)
        ));

        // Foreign host redirect blocked.
        let evil_doc = XhsBrowserDocument {
            final_url: "https://evil.example.com/user/profile/123".into(),
            ..ok_doc
        };
        assert!(matches!(
            classify_browser_document(&evil_doc, true),
            Err(XhsError::Transport(_))
        ));
    }

    #[tokio::test]
    async fn missing_browser_runtime_returns_structured_error_without_http_fallback() {
        let err = fetch_user_notes_with_browser(
            None,
            "5e47b1ed0000000001006895",
            Some("web_session=abc"),
            &EngineProxyMode::None,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, XhsError::BrowserRuntimeMissing));
        assert_eq!(err.code(), Some(CODE_BROWSER_RUNTIME_MISSING));
        assert_eq!(
            err.into_app_error().code_str(),
            CODE_BROWSER_RUNTIME_MISSING
        );
    }

    #[test]
    fn browser_fetch_request_carries_one_chromium_user_agent_and_the_proxy_setting() {
        const PROFILE: &str = "https://www.xiaohongshu.com/user/profile/5e47b1ed0000000001006895";
        let payload = |proxy: &EngineProxyMode| {
            serde_json::to_value(browser_fetch_request(PROFILE, None, proxy)).unwrap()
        };

        // Every headless fetch — poll, add, test, detail — claims to be the
        // same Chromium; no call site can pass a WebView UA any more.
        for proxy in [
            EngineProxyMode::System,
            EngineProxyMode::None,
            EngineProxyMode::Explicit("http://127.0.0.1:7890".into()),
        ] {
            let json = payload(&proxy);
            assert_eq!(json["userAgent"], DEFAULT_BROWSER_USER_AGENT);
            assert!(DEFAULT_BROWSER_USER_AGENT.contains("Chrome/"));
        }

        // `system`: Chromium inherits the OS proxy settings — neither the
        // server nor the direct flag is set.
        let system = payload(&EngineProxyMode::System);
        assert_eq!(system["proxyServer"], Value::Null);
        assert_eq!(system["direct"], false);

        // `none`: Chromium is told to bypass the OS proxy.
        let direct = payload(&EngineProxyMode::None);
        assert_eq!(direct["proxyServer"], Value::Null);
        assert_eq!(direct["direct"], true);

        // An explicit HTTP or SOCKS server reaches Chromium as `proxy.server`.
        for server in [
            "http://127.0.0.1:7890",
            "socks5://127.0.0.1:1080",
            "http://user:secret@proxy.example.com:3128",
        ] {
            let json = payload(&EngineProxyMode::Explicit(server.to_string()));
            assert_eq!(json["proxyServer"], server);
            assert_eq!(json["direct"], false);
        }
        // `socks5h://` is the same proxy to Chromium.
        let socks5h = payload(&EngineProxyMode::Explicit(
            "socks5h://127.0.0.1:1080".into(),
        ));
        assert_eq!(socks5h["proxyServer"], "socks5://127.0.0.1:1080");

        // An unusable server behaves like the shared HTTP client's fallback:
        // no proxy at all, and not the OS one.
        let unusable = payload(&EngineProxyMode::Explicit("not a proxy".into()));
        assert_eq!(unusable["proxyServer"], Value::Null);
        assert_eq!(unusable["direct"], true);

        // The runner wires both fields into the Chromium launch.
        let script = XHS_BROWSER_FETCH_SCRIPT;
        assert!(script.contains("launchOptions.proxy = "));
        assert!(script.contains("'--no-proxy-server'"));
        assert!(script.contains("chromium.launch(launchOptions)"));
        assert!(script.contains("userAgent: req.userAgent"));
    }

    #[test]
    fn parse_browser_runner_stdout_ignores_prefixed_logs() {
        let raw = "some chromium stderr/stdout noise\n__PAPR_XHS_RESULT__:{\"status\":200,\"finalUrl\":\"https://www.xiaohongshu.com/explore\",\"initialStateJson\":\"{}\",\"html\":\"\",\"hasVerifyBox\":false}\n";
        let doc = parse_browser_runner_stdout(raw).unwrap();
        assert_eq!(doc.status, 200);
        assert_eq!(doc.final_url, "https://www.xiaohongshu.com/explore");
    }

    #[test]
    fn circuit_breaker_recovers_via_cooldown_half_open_probe_and_backoff() {
        use chrono::TimeDelta;
        let now = chrono::Utc::now();
        let mut st = XhsState::default();
        assert!(!st.circuit_probe_due(now));

        st.trip_circuit_breaker(CODE_BLOCKED, "slider captcha");
        assert!(st.is_circuit_open());
        // Not before the cooldown has elapsed, due right after it.
        assert!(!st.circuit_probe_due(now + TimeDelta::minutes(14)));
        assert!(st.circuit_probe_due(now + TimeDelta::minutes(16)));

        // Starting the probe reserves the whole window: whatever happens to
        // the process, no second probe follows within one cooldown.
        let probe_at = now + TimeDelta::minutes(16);
        st.begin_circuit_probe(probe_at);
        assert!(!st.circuit_probe_due(probe_at + TimeDelta::minutes(14)));
        assert!(st.circuit_probe_due(probe_at + TimeDelta::minutes(16)));

        // A failed probe (non risk-control) doubles the wait.
        let failed_at = probe_at + TimeDelta::minutes(16);
        st.fail_circuit_probe(failed_at);
        assert!(!st.circuit_probe_due(failed_at + TimeDelta::minutes(29)));
        assert!(st.circuit_probe_due(failed_at + TimeDelta::minutes(31)));

        // A risk-control trip while already open is a failed probe as well.
        st.trip_circuit_breaker(CODE_BLOCKED, "captcha again");
        assert_eq!(
            st.circuit_breaker.as_ref().map(|cb| cb.probe_failures),
            Some(2)
        );
        assert!(!st.circuit_probe_due(chrono::Utc::now() + TimeDelta::minutes(59)));
        assert!(st.circuit_probe_due(chrono::Utc::now() + TimeDelta::minutes(61)));

        // The backoff is capped.
        assert_eq!(circuit_probe_cooldown(40), CIRCUIT_PROBE_MAX_COOLDOWN);

        // Breakers persisted before probe state existed count from the trip.
        let legacy = XhsState {
            circuit_breaker: Some(XhsCircuitBreaker {
                tripped: true,
                code: CODE_BLOCKED.into(),
                reason: "old trip".into(),
                tripped_at: (chrono::Utc::now() - TimeDelta::hours(2)).to_rfc3339(),
                probe_failures: 0,
                next_probe_at: None,
            }),
            ..Default::default()
        };
        assert!(legacy.circuit_probe_due(chrono::Utc::now()));

        // Closed: never due again.
        assert!(st.clear_circuit_breaker());
        assert!(!st.circuit_probe_due(now + TimeDelta::days(30)));
    }
}

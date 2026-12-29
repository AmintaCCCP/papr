//! HTTP fetching with conditional GET (ETag / If-Modified-Since) so unchanged
//! feeds cost a single 304 round-trip.

use crate::db;
use crate::diagnostics::{record_fetch_failure, DiagnosticCategory, DiagnosticLevel, RedirectHop};
use crate::error::{AppError, AppResult};
use crate::models::{FeedErrorClass, FeedHttpFetchOptions, FeedProxyMode};
use crate::net_guard::{
    is_same_origin, validate_and_resolve_public_url, validate_public_url, UserEndpointDnsResolver,
};
use reqwest::header::{CONTENT_TYPE, ETAG, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED};
use reqwest::{Client, StatusCode};
use rusqlite::Connection;
use std::error::Error as StdError;
use std::sync::Arc;
use std::time::Duration;

/// Maximum number of HTTP redirects followed manually per request.
const MAX_REDIRECTS: usize = 10;

/// Returns `true` only for HTTP redirect status codes that carry a target
/// `Location` header and should be followed automatically (`301`, `302`,
/// `303`, `307`, `308`).
///
/// `StatusCode::is_redirection()` matches the entire `300..=399` range,
/// including `304 Not Modified` (conditional GET cache hit with no `Location`
/// header) and `300 Multiple Choices` / `305 Use Proxy` / `306` which are not
/// automatic redirects.
pub(crate) fn is_redirect_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    )
}

/// Extract and sanitize a redirect `Location` header value.
///
/// Header lookup is case-insensitive (`HeaderMap` normalizes header names).
/// Leading/trailing whitespace is trimmed; empty values and values containing
/// control characters (such as CR/LF) are rejected.
pub(crate) fn extract_redirect_location(headers: &reqwest::header::HeaderMap) -> Option<&str> {
    headers
        .get(reqwest::header::LOCATION)
        .and_then(|v| std::str::from_utf8(v.as_bytes()).ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
}

/// Build the redirect policy used by Papr's feed HTTP client.
///
/// Always disables automatic redirects so every hop is manually validated
/// against [`crate::net_guard`] before connecting.
pub fn redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::none()
}

/// Classify an HTTP status code into a structured [`FeedErrorClass`].
pub fn classify_status(status: StatusCode) -> Option<FeedErrorClass> {
    match status {
        StatusCode::NOT_FOUND => Some(FeedErrorClass::NotFound),
        StatusCode::GONE => Some(FeedErrorClass::Gone),
        StatusCode::TOO_MANY_REQUESTS => Some(FeedErrorClass::RateLimited),
        StatusCode::REQUEST_TIMEOUT | StatusCode::GATEWAY_TIMEOUT => Some(FeedErrorClass::Timeout),
        s if s.is_server_error() => Some(FeedErrorClass::ServerError),
        s if s.is_client_error() => Some(FeedErrorClass::NetworkError),
        _ => None,
    }
}

fn looks_like_tls_error(err: &(dyn StdError + 'static)) -> bool {
    let mut current: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(e) = current {
        let lower = e.to_string().to_ascii_lowercase();
        if lower.contains("tls")
            || lower.contains("ssl")
            || lower.contains("certificate")
            || lower.contains("handshake")
            || lower.contains("rustls")
            || lower.contains("webpki")
            || lower.contains("unknown issuer")
        {
            return true;
        }
        current = e.source();
    }
    false
}

/// Classify a `reqwest::Error` into a structured [`FeedErrorClass`].
pub fn classify_reqwest_error(err: &reqwest::Error) -> FeedErrorClass {
    if let Some(status) = err.status() {
        if let Some(class) = classify_status(status) {
            return class;
        }
    }
    if err.is_timeout() {
        return FeedErrorClass::Timeout;
    }
    if looks_like_tls_error(err) {
        return FeedErrorClass::TlsError;
    }
    FeedErrorClass::NetworkError
}

/// Classify any [`AppError`] from feed fetching or parsing into a structured
/// [`FeedErrorClass`].
pub fn classify_app_error(err: &AppError) -> FeedErrorClass {
    match err {
        AppError::Http(e) => classify_reqwest_error(e),
        AppError::FeedParse(_) => FeedErrorClass::ParseError,
        AppError::Coded("htmlNoItemsMatched") => FeedErrorClass::ParseError,
        _ => {
            let lower = err.to_string().to_ascii_lowercase();
            if lower.contains("timed out") || lower.contains("timeout") {
                FeedErrorClass::Timeout
            } else if lower.contains("tls")
                || lower.contains("ssl")
                || lower.contains("certificate")
                || lower.contains("handshake")
            {
                FeedErrorClass::TlsError
            } else if lower.contains("404") || lower.contains("not found") {
                FeedErrorClass::NotFound
            } else if lower.contains("410") || lower.contains("gone") {
                FeedErrorClass::Gone
            } else if lower.contains("429") || lower.contains("rate limit") {
                FeedErrorClass::RateLimited
            } else if lower.contains("parse") {
                FeedErrorClass::ParseError
            } else {
                FeedErrorClass::NetworkError
            }
        }
    }
}

/// The feed client's User-Agent. A plain browser string, deliberately:
/// several feed hosts gate automated clients on the UA alone — Tengine CDN
/// edge rules blacklist product-name UAs (`Papr/0.1 …` was denied outright by
/// feed.xyzfm.space's `denied by UA ACL = blacklist`) and Cloudflare serves
/// "Just a moment…" 403s to them (`macked.app`). A recognizable browser UA
/// passes both without touching their challenge flows. Mirrors what the
/// built-in X parser already sends (see `parsers::x::X_USER_AGENT`).
pub const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// Hard cap on a fetched body. Feeds and article pages are text — a few
/// hundred KB at most — so 16 MiB is generous while still stopping a
/// hostile or misconfigured server from exhausting memory.
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

/// Read a response body, aborting if it exceeds `MAX_BODY_BYTES`. Streams in
/// chunks so an unbounded (or lying-`Content-Length`) response can't first be
/// buffered whole.
pub(crate) async fn read_capped(mut resp: reqwest::Response) -> AppResult<Vec<u8>> {
    if resp
        .content_length()
        .is_some_and(|n| n > MAX_BODY_BYTES as u64)
    {
        return Err(AppError::code("responseTooLarge"));
    }
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if buf.len() + chunk.len() > MAX_BODY_BYTES {
            return Err(AppError::code("responseTooLarge"));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// Parse a proxy URL, permitting `http`, `https`, `socks5`, and `socks5h`
/// schemes.
///
/// Checking the scheme explicitly prevents `reqwest::Proxy::all` from silently
/// accepting unsupported schemes (such as `ftp://`, `file://`, `socks4://`, or
/// `socks4a://`), which would otherwise skip DNS pinning and fail later at
/// request time.
pub fn parse_validated_proxy(raw: &str) -> Option<reqwest::Proxy> {
    let parsed = url::Url::parse(raw).ok()?;
    if !matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h") {
        return None;
    }
    parsed.host_str()?;
    reqwest::Proxy::all(raw).ok()
}

/// Build the shared HTTP client (connection pooling, gzip/brotli, redirects).
///
/// `timeout_secs` bounds the whole request. `proxy` is one of `"system"`
/// (honour `HTTP(S)_PROXY` env vars), `"none"` (bypass all proxies), or an
/// explicit proxy URL.
pub fn build_client(timeout_secs: u64, proxy: &str) -> Client {
    build_client_inner(timeout_secs.clamp(5, 300), proxy, true)
}

/// Build an HTTP client with the same proxy, TLS, redirect, and timeout
/// settings as [`build_client`], but with **no cookie jar**.
///
/// Use this for authenticated requests (e.g. YouTube session fetches) so
/// response `Set-Cookie` headers are never persisted into the shared client's
/// jar and replayed on later anonymous requests.
pub fn build_client_no_cookies(timeout_secs: u64, proxy: &str) -> Client {
    build_client_inner(timeout_secs.clamp(5, 300), proxy, false)
}

fn build_client_inner(timeout_secs: u64, proxy: &str, cookie_store: bool) -> Client {
    let mut builder = Client::builder()
        .user_agent(USER_AGENT)
        .cookie_store(cookie_store)
        .redirect(reqwest::redirect::Policy::none())
        // rustls, not the platform TLS stack (native-tls → Security.framework
        // on macOS): several feed hosts drop or reject Security.framework's
        // handshake while every other client connects — sindresorhus.com
        // (Vercel) fails with a native-tls `bad protocol version` and
        // www.torrentmac.net times out mid-handshake. rustls negotiates
        // cleanly with both (verified live 2026-11). `rustls-tls-native-roots`
        // keeps system-trusted CAs — a local MITM proxy's root (e.g. Surge's
        // generated CA, installed into the macOS keychain) still verifies.
        .use_rustls_tls()
        .timeout(Duration::from_secs(timeout_secs))
        .connect_timeout(Duration::from_secs(10));

    // This is the shared application client: besides untrusted fetches (which
    // validate every URL through `validate_fetch_url` / `get_public` before
    // sending), it also carries user-configured endpoints such as local
    // Ollama/LM Studio servers and self-hosted integrations, where `localhost`
    // is a legitimate target. `UserEndpointDnsResolver` still blocks all other
    // local names and non-loopback answers.
    match proxy.trim() {
        "system" | "" => {
            builder = builder.dns_resolver(Arc::new(UserEndpointDnsResolver));
        }
        "none" => {
            builder = builder
                .no_proxy()
                .dns_resolver(Arc::new(UserEndpointDnsResolver));
        }
        custom => {
            if let Some(p) = parse_validated_proxy(custom) {
                builder = builder.proxy(p);
            } else {
                builder = builder
                    .no_proxy()
                    .dns_resolver(Arc::new(UserEndpointDnsResolver));
            }
        }
    }
    builder.build().expect("failed to build reqwest client")
}

/// Build a dedicated jar-less HTTP client honouring one feed's per-feed
/// fetch overrides (custom User-Agent, per-feed proxy mode/URL, and isolated
/// cookie handling). Does not impose SSRF IP/hostname blocks so LAN,
/// loopback (`127.0.0.1`/`localhost`), and local proxy endpoints remain
/// accessible.
pub fn build_client_for_feed_options(
    timeout_secs: u64,
    global_proxy: &str,
    options: &FeedHttpFetchOptions,
) -> AppResult<Client> {
    let ua = options
        .user_agent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(USER_AGENT);
    let mut builder = Client::builder()
        .user_agent(ua)
        .cookie_store(false)
        .redirect(reqwest::redirect::Policy::none())
        .use_rustls_tls()
        .timeout(Duration::from_secs(timeout_secs.clamp(5, 300)))
        .connect_timeout(Duration::from_secs(10));

    match options.proxy_mode {
        FeedProxyMode::Direct => {
            builder = builder.no_proxy();
        }
        FeedProxyMode::Custom => {
            let raw = options
                .proxy_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::other("Custom proxy URL is required"))?;
            let proxy = parse_validated_proxy(raw).ok_or_else(|| {
                AppError::other(
                    "Invalid proxy URL (expected http://, https://, socks5://, or socks5h://)",
                )
            })?;
            builder = builder.proxy(proxy);
        }
        FeedProxyMode::FollowGlobal => match global_proxy.trim() {
            "system" | "" => {}
            "none" => {
                builder = builder.no_proxy();
            }
            custom => {
                if let Some(p) = parse_validated_proxy(custom) {
                    builder = builder.proxy(p);
                } else {
                    builder = builder.no_proxy();
                }
            }
        },
    }

    builder
        .build()
        .map_err(|_| AppError::other("Failed to build per-feed HTTP client"))
}

/// Build the HTTP client from the persisted network settings.
pub fn build_client_from_settings(conn: &Connection) -> Client {
    let timeout = db::setting_parsed::<u64>(conn, "net_timeout_sec", 30);
    let proxy = db::get_setting(conn, "net_proxy")
        .ok()
        .flatten()
        .unwrap_or_else(|| "system".to_string());
    build_client(timeout, &proxy)
}

/// Build a jar-less HTTP client from the persisted network settings (matching
/// proxy, TLS, redirect, and timeout configuration of
/// [`build_client_from_settings`]).
pub fn build_client_no_cookies_from_settings(conn: &Connection) -> Client {
    let timeout = db::setting_parsed::<u64>(conn, "net_timeout_sec", 30);
    let proxy = db::get_setting(conn, "net_proxy")
        .ok()
        .flatten()
        .unwrap_or_else(|| "system".to_string());
    build_client_no_cookies(timeout, &proxy)
}

/// Build the client for large engine downloads: the user's proxy settings
/// (a release archive may well be behind the same network that needs the
/// proxy), but a far longer whole-request budget than the feed client's
/// default 30 s — a full engine archive is >100 MB and the download would
/// otherwise die mid-transfer. The transfer is still bounded by the
/// extractor's archive-size cap.
pub fn build_download_client(conn: &Connection) -> Client {
    let proxy = db::get_setting(conn, "net_proxy")
        .ok()
        .flatten()
        .unwrap_or_else(|| "system".to_string());
    build_client_inner(30 * 60, &proxy, true)
}

/// Build the client the browser-flavor built-in parsers (xiaohongshu,
/// kuaishou) talk through: the user's proxy settings, but **no cookie jar and
/// no redirect following**. Both properties are load-bearing:
/// - reqwest's jar would `insert` a `Cookie` header over the parser's
///   explicitly-built one whenever the jar holds cookies for the target host
///   (upstream responses set `acw_tc`-style cookies on every hit), silently
///   replacing the configured session — the jar must be off.
/// - Redirects are inspected instead of followed: the xiaohongshu edge
///   answers throttled visitors with a 302 onto its login page, which is a
///   coded error, not a document to read; and a redirect must never be
///   followed off-site with session cookies attached.
/// - No `Accept-Encoding` is advertised: reqwest's automatic `gzip, br` lands
///   the request inside xiaohongshu's bot heuristics — the same request
///   without the header is served (verified live 2026-11; responses then
///   arrive uncompressed, so nothing needs decoding either).
pub fn build_parser_client(conn: &Connection) -> Client {
    let timeout = db::setting_parsed::<u64>(conn, "net_timeout_sec", 30);
    let proxy = db::get_setting(conn, "net_proxy")
        .ok()
        .flatten()
        .unwrap_or_else(|| "system".to_string());
    let mut builder = Client::builder()
        .cookie_store(false)
        .redirect(reqwest::redirect::Policy::none())
        .gzip(false)
        .brotli(false)
        .timeout(Duration::from_secs(timeout.clamp(5, 300)))
        .connect_timeout(Duration::from_secs(10));
    match proxy.trim() {
        "system" | "" => {}
        "none" => builder = builder.no_proxy(),
        custom => {
            if let Some(p) = parse_validated_proxy(custom) {
                builder = builder.proxy(p);
            } else {
                builder = builder.no_proxy();
            }
        }
    }
    builder.build().expect("failed to build reqwest client")
}

/// Result of a conditional GET against a feed URL.
pub enum Fetched {
    /// Server returned 304 — the stored copy is still current.
    NotModified {
        /// New target URL when the server answered with a permanent `301`/`308`
        /// redirect before returning 304.
        permanent_redirect: Option<String>,
    },
    /// Fresh content, along with revalidation headers to store.
    Body {
        bytes: Vec<u8>,
        /// The URL the document actually came from — after HTTP redirects and
        /// an anti-bot challenge hop this can differ from the request URL,
        /// and it (not the request URL) is the base relative links inside the
        /// document resolve against.
        doc_url: String,
        /// New target URL when the server answered with a permanent `301`/`308`
        /// redirect (excluding temporary `302`/`303`/`307` and JS challenge hops).
        permanent_redirect: Option<String>,
        etag: Option<String>,
        last_modified: Option<String>,
    },
}

/// A detected anti-bot challenge and what a browser would do about it: the
/// URL to fetch next, plus any cookies the page's script computes before
/// navigating (`document.cookie="name="+<computed value>`).
#[derive(Debug, PartialEq)]
pub struct ChallengeHop {
    /// Where the browser would navigate. For the self-reload shape
    /// (`location.replace(location.href)`) this is the original request URL.
    pub target: String,
    /// `name → value` cookies the page's script computes before navigating,
    /// in assignment order — ready for a `Cookie` header on the follow-up.
    pub cookies: Vec<(String, String)>,
}

/// Detect a JavaScript-redirect anti-bot challenge in a fetched body and
/// return what a browser would do next.
///
/// Some hosts (openresty-style WAFs) answer automated clients with a tiny HTML
/// page whose only content is `location.replace(…)` — a browser follows it
/// and gets the real document. A plain HTTP client stops there and reports
/// "could not parse the feed" on what is actually a block page.
///
/// Two challenge shapes are recognised:
///
/// * A **token redirect**: `location.replace("/path?token=…")` — the target
///   is the argument, resolved against the document URL. The real page is
///   served to a client that simply follows it.
/// * A **cookie reload** (freedidi.com's openresty WAF, 2026-11): the script
///   computes a pass cookie from string pieces (`var p=[…];
///   v=p[1].split("").reverse().join("")+…; document.cookie="hg_pass="+v;`)
///   and then navigates to `location.replace(location.href)` — the *same*
///   URL, now expected to carry the computed cookie. The assignments are
///   evaluated (see [`cookie_assignments`]) and returned so the follow-up
///   request can present them.
///
/// The recognisable shape is deliberately narrow, on two axes: the document
/// must be small (challenges are a few hundred bytes; a real feed or article
/// is kilobytes), and the `location.replace` call must live inside a
/// `<script>` element on a page that carries no visible story beyond it
/// (empty body, at most a short title). The DOM-level checks keep page
/// content from impersonating a challenge — a feed-discovery page that quotes
/// the call in a `<pre>` code sample keeps its prose visible and is rejected,
/// so following it never fetches the quoted example URL.
///
/// A self-reload with no computable cookie is rejected too: following it
/// would just fetch the same challenge page again, forever.
///
/// `None` for anything else.
pub fn js_redirect_target(bytes: &[u8], base_url: &str) -> Option<ChallengeHop> {
    // A challenge page is minimal HTML — anything large is real content.
    if bytes.len() > 2048 {
        return None;
    }
    let text = String::from_utf8_lossy(bytes);
    // Byte-sliced prefix checks (`get`, so a multibyte lead can't panic): a
    // doctype or `<html>` opener, any case.
    let head = text.trim_start();
    let looks_like_html = head
        .get(..9)
        .is_some_and(|s| s.eq_ignore_ascii_case("<!doctype"))
        || head
            .get(..5)
            .is_some_and(|s| s.eq_ignore_ascii_case("<html"));
    if !looks_like_html {
        return None;
    }
    let dom = scraper::Html::parse_fragment(&text);
    let mut script_call: Option<String> = None;
    let mut scripts: Vec<&str> = Vec::new();
    let mut visible_chars = 0usize;
    for node in dom.tree.nodes() {
        let scraper::Node::Text(t) = node.value() else {
            continue;
        };
        let in_script = node
            .ancestors()
            .any(|a| a.value().as_element().is_some_and(|e| e.name() == "script"));
        if in_script {
            scripts.push(t);
            if script_call.is_none() {
                // Only a call the browser would actually run counts: a
                // `location.replace` mentioned inside a JS string literal or
                // comment is sample content, not a redirect. Scan forward
                // through the candidates, skipping the ones the tiny lexer
                // below puts inside a string or comment.
                let mut from = 0;
                while let Some(rel) = t[from..].find("location.replace(") {
                    let idx = from + rel;
                    if !inside_js_string_or_comment(t, idx) {
                        script_call = Some(t[idx..].to_string());
                        break;
                    }
                    from = idx + "location.replace(".len();
                }
            }
        } else {
            visible_chars += t.trim().chars().count();
        }
    }
    // Visible text beyond the script means page content, not a challenge.
    if visible_chars > 32 {
        return None;
    }
    let call = script_call?;
    let rest = call["location.replace(".len()..].trim_start();
    let base = reqwest::Url::parse(base_url).ok()?;
    if rest.starts_with('"') || rest.starts_with('\'') {
        // Token redirect: the argument is a quoted string; take up to the
        // matching quote (the pages we target never nest quotes inside). The
        // path comes back in a JS string literal, so `/` is escaped as `\/`.
        let arg = &rest[1..];
        let end = arg.find(rest[..1].chars().next()?)?;
        let raw = &arg[..end];
        if raw.is_empty() {
            return None;
        }
        let target = base.join(&raw.replace("\\/", "/")).ok()?;
        // WAF pass-throughs hand back the real document from the same site:
        // bound the hop to the challenge's own origin so a hostile page
        // cannot point the follow-up fetch anywhere else.
        let same_origin = target.scheme() == base.scheme()
            && target.host_str() == base.host_str()
            && target.port_or_known_default() == base.port_or_known_default();
        if !same_origin {
            return None;
        }
        return Some(ChallengeHop {
            target: target.into(),
            cookies: Vec::new(),
        });
    }
    // The call's argument must end at the identifier: after optional
    // whitespace the closing `)` has to follow. `location.hrefs`,
    // `location.href.split('?')[0]`, `location.href + "?x"` and friends are
    // expressions the evaluator does not model — navigating to the bare URL
    // on their behalf would request an address the browser never visits.
    if let Some(tail) = rest.strip_prefix("location.href") {
        let ends_the_call = tail.trim_start().starts_with(')');
        if ends_the_call {
            // Cookie reload: the browser re-fetches the same URL, now
            // carrying the cookie the script computed. Without a computable
            // cookie the reload is a loop — reject.
            let https = base.scheme() == "https";
            let cookies = cookie_assignments(&scripts, https);
            if cookies.is_empty() {
                return None;
            }
            return Some(ChallengeHop {
                target: base_url.to_string(),
                cookies,
            });
        }
    }
    None
}

/// One JS value the challenge evaluator understands: a string (a literal or
/// a computed `var`) or a string array (the `var p=["…","…"]` pieces).
#[derive(Clone)]
enum JsVal {
    Str(String),
    Arr(Vec<String>),
}

/// Evaluate the `document.cookie=…` assignments (and the `var` declarations
/// they read) in the challenge page's scripts — outside JS strings and
/// comments — and return the `(name, value)` cookies they set.
///
/// Each assignment's RHS is a cookie *string* — `name=value; attributes` —
/// built by concatenating string literals, pieces looked up from `var`
/// declarations (with the `.split("").reverse().join("")` character-reversal
/// chain the WAF pages use to obfuscate), and the
/// `(location.protocol==="https:"?"A":"B")` scheme ternary. See
/// [`eval_cookie_expr`] for the exact grammar; anything the evaluator cannot
/// read makes that assignment (and with it, for the reload shape, the whole
/// challenge) fail safe.
fn cookie_assignments(scripts: &[&str], scheme_https: bool) -> Vec<(String, String)> {
    let mut vars: std::collections::HashMap<String, JsVal> = std::collections::HashMap::new();
    let mut cookies = Vec::new();
    for script in scripts {
        // Declarations and assignments are evaluated in document order, so
        // `var v=p[1].…` sees `p`'s elements and the cookie assignment sees
        // `v`.
        let mut statements: Vec<(usize, bool)> = Vec::new(); // (offset, is_cookie)
        for keyword in ["var ", "let ", "const "] {
            let mut from = 0;
            while let Some(rel) = script[from..].find(keyword) {
                let idx = from + rel;
                from = idx + keyword.len();
                statements.push((idx, false));
            }
        }
        let mut from = 0;
        while let Some(rel) = script[from..].find("document.cookie") {
            let idx = from + rel;
            from = idx + "document.cookie".len();
            statements.push((idx, true));
        }
        statements.sort_unstable();
        for (idx, is_cookie) in statements {
            // A mention inside a string literal or comment is sample content,
            // not a run statement.
            if inside_js_string_or_comment(script, idx) {
                continue;
            }
            if is_cookie {
                let rest = script[idx + "document.cookie".len()..].trim_start();
                let Some(assign) = rest.strip_prefix('=') else {
                    continue;
                };
                let Some(cookie_string) = eval_cookie_expr(assign, &vars, scheme_https) else {
                    continue;
                };
                // `name=value; attributes` — the pair ends at the first `;`
                // (a page may set bare `name=value` with no attributes), the
                // `=` inside it names it.
                let pair = cookie_string.split(';').next().unwrap_or(&cookie_string);
                let Some((name, value)) = pair.split_once('=') else {
                    continue;
                };
                let (name, value) = (name.trim(), value.trim());
                // Cookie values travel in a header: only printable ASCII is
                // sendable — a decoded `\n`/`\t` escape would be rejected by
                // reqwest at send time and fail the whole fetch.
                let printable =
                    |s: &str| s.chars().all(|c| (' '..='~').contains(&c)) && !s.is_empty();
                if !printable(name) || !printable(value) {
                    continue;
                }
                // A browser keeps the last value set for a name; the follow-up
                // header must too, so a re-set name replaces its earlier pair.
                match cookies.iter_mut().find(|(n, _)| n == name) {
                    Some(slot) => slot.1 = value.to_string(),
                    None => cookies.push((name.to_string(), value.to_string())),
                }
                continue;
            }
            // A `var/let/const NAME = …` declaration. The array shape holds
            // the string pieces; a string expression holds a computed value.
            let rest = &script[idx..];
            let keyword_len = rest.find(char::is_whitespace).unwrap_or(0);
            let after_kw = rest[keyword_len..].trim_start();
            let name: String = after_kw
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if name.is_empty() {
                continue;
            }
            let Some(after) = after_kw[name.len()..].trim_start().strip_prefix('=') else {
                continue;
            };
            if let Some(close) = after
                .trim_start()
                .strip_prefix('[')
                .and_then(|b| b.find(']'))
            {
                // `NAME=["str","str",…]` — comma-separated string literals
                // only; one non-literal fails the whole array.
                let body = &after.trim_start()[1..1 + close];
                let mut elements = Vec::new();
                let mut ok = true;
                for part in body.split(',') {
                    match js_string_literal(part.trim()) {
                        Some(s) => elements.push(s),
                        None => {
                            ok = false;
                            break;
                        }
                    }
                }
                if ok && !elements.is_empty() {
                    vars.insert(name, JsVal::Arr(elements));
                } else {
                    // A failed array re-declaration invalidates the previous
                    // binding, same as the computed-string path below: the
                    // browser's throwing statement aborts the script, so a
                    // stale element can never feed a later cookie assignment.
                    vars.remove(&name);
                }
                continue;
            }
            // A computed string: evaluate and remember, so a later
            // `document.cookie="x="+NAME` reads the final value. A failed
            // re-declaration invalidates the previous binding, matching the
            // browser where the throwing statement aborts the script and
            // leaves nothing for later assignments to read.
            match eval_cookie_expr(after, &vars, scheme_https) {
                Some(value) => {
                    vars.insert(name, JsVal::Str(value));
                }
                None => {
                    vars.remove(&name);
                }
            }
        }
    }
    cookies
}

/// Length ceiling for any string the challenge evaluator produces or caches:
/// the real pass cookies are tens of bytes, so 4 KiB is generous, while a
/// doubling chain (`var v="x";var v=v+v;…` ×32) inside a 2 KiB page would
/// otherwise build multi-GiB intermediates from tiny input.
const MAX_EVALUATED_STRING_BYTES: usize = 4 * 1024;

/// Evaluate a JS string-valued *concatenation expression* — the RHS of a
/// `document.cookie=` assignment or a computed `var` declaration, starting
/// right after its `=`. Terms:
///
/// * a string literal (`"…"`, `'…'`, `\`-escapes),
/// * `NAME[n]` — an element of a `var NAME=[…]` string array, optionally
///   followed by `.split("")` / `.reverse()` / `.join("")` postfixes in the
///   challenge pages' order (split into characters, reverse, re-join),
/// * a bare `NAME` naming a previously computed string `var`,
/// * `(location.protocol==="https:"?"A":"B")` — the scheme ternary, honoured
///   only in that exact shape; the branch is chosen by the fetch's scheme.
///
/// Terms are joined with `+`. The expression ends at a top-level `;` (a `;`
/// inside a string literal is part of the value, not a terminator) or at the
/// end of the scanned text. Returns the concatenated value; `None` for
/// anything outside the grammar — the statement is then skipped, which is
/// the pre-existing fail-safe behaviour for unreadable pages.
fn eval_cookie_expr(
    expr: &str,
    vars: &std::collections::HashMap<String, JsVal>,
    scheme_https: bool,
) -> Option<String> {
    let mut out = String::new();
    let mut rest = expr.trim_start();
    loop {
        let b = rest.as_bytes();
        let (value, len) = match b.first() {
            Some(b'"' | b'\'') => {
                let (v, l) = js_string_literal_span(rest)?;
                (v, l)
            }
            Some(b'(') => {
                let (v, l) = scheme_ternary(rest, scheme_https)?;
                (v, l)
            }
            Some(c) if c.is_ascii_alphabetic() || *c == b'_' => {
                let (v, l) = var_term(rest, vars)?;
                (v, l)
            }
            _ => return None,
        };
        // The doubling-chain budget: refuse the expression before building a
        // string that would blow memory (see [`MAX_EVALUATED_STRING_BYTES`]).
        if out.len() + value.len() > MAX_EVALUATED_STRING_BYTES {
            return None;
        }
        out.push_str(&value);
        rest = rest[len..].trim_start();
        match rest.chars().next() {
            // `;` closes the statement; `}` closes the enclosing IIFE when a
            // page omits the final semicolon.
            Some(';') | Some('}') | None => return Some(out),
            Some('+') => rest = rest[1..].trim_start(),
            _ => return None,
        }
    }
}

/// One `NAME[n]` term with its optional `.split("")/.reverse()/.join("")`
/// postfix chain. Returns the term's value and the bytes consumed.
fn var_term(
    expr: &str,
    vars: &std::collections::HashMap<String, JsVal>,
) -> Option<(String, usize)> {
    let name: String = expr
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    let mut rest = &expr[name.len()..];
    // `NAME[n]` indexes a string array; a bare `NAME` reads a computed string.
    let mut value = match vars.get(&name)? {
        JsVal::Str(s) => {
            if rest.trim_start().starts_with('[') {
                return None;
            }
            s.clone()
        }
        JsVal::Arr(elements) => {
            let after = rest.trim_start().strip_prefix('[')?;
            let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
            if digits.is_empty() {
                return None;
            }
            let closing = after[digits.len()..].trim_start().strip_prefix(']')?;
            rest = closing;
            elements.get(digits.parse::<usize>().ok()?)?.clone()
        }
    };
    // Postfix chain, in the order the challenge pages write it. `.split("")`
    // and `.join("")` are identity operations once the value is a `String`
    // whose characters are what `split` would produce; only `.reverse()`
    // changes the value.
    loop {
        if take_postfix(&mut rest, ".split(\"\")") || take_postfix(&mut rest, ".split('')") {
            continue;
        }
        if take_postfix(&mut rest, ".reverse()") {
            value = value.chars().rev().collect();
            continue;
        }
        if take_postfix(&mut rest, ".join(\"\")") || take_postfix(&mut rest, ".join('')") {
            continue;
        }
        break;
    }
    Some((value, expr.len() - rest.len()))
}

/// If `rest` starts with `postfix`, consume it (plus surrounding whitespace
/// before it) and return `true`.
fn take_postfix(rest: &mut &str, postfix: &str) -> bool {
    match rest.trim_start().strip_prefix(postfix) {
        Some(after) => {
            *rest = after;
            true
        }
        None => false,
    }
}

/// Parse `(location.protocol==="https:"?"A":"B")` starting at the `(`, in
/// the exact shape these challenge pages write. Returns the branch chosen by
/// `scheme_https` and the bytes consumed through the closing `)`.
fn scheme_ternary(expr: &str, scheme_https: bool) -> Option<(String, usize)> {
    let rest = expr
        .trim_start()
        .strip_prefix('(')?
        .trim_start()
        .strip_prefix("location.protocol")?
        .trim_start()
        .strip_prefix("===")?
        .trim_start()
        .strip_prefix("\"https:\"")?
        .trim_start()
        .strip_prefix('?')?
        .trim_start();
    let (when_https, used) = js_string_literal_span(rest)?;
    let rest = rest[used..].trim_start().strip_prefix(':')?.trim_start();
    let (other, used) = js_string_literal_span(rest)?;
    let rest = rest[used..].trim_start().strip_prefix(')')?;
    Some((
        if scheme_https { when_https } else { other },
        expr.len() - rest.len(),
    ))
}

/// A whole JS string literal (single or double quoted, `\`-escapes) at the
/// start of `s`: returns its decoded value and the bytes it occupies
/// (quotes included).
fn js_string_literal_span(s: &str) -> Option<(String, usize)> {
    let quote = s.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let mut out = String::new();
    let mut end = 1;
    let bytes = s.as_bytes();
    while end < bytes.len() {
        match bytes[end] {
            b'\\' => {
                let esc = *bytes.get(end + 1)?;
                match esc {
                    b'n' => out.push('\n'),
                    b't' => out.push('\t'),
                    b'/' => out.push('/'),
                    b'\\' => out.push('\\'),
                    e if e == quote as u8 => out.push(e as char),
                    // The challenge pages never use other escapes; bail.
                    _ => return None,
                }
                end += 2;
            }
            b if b == quote as u8 => {
                return Some((out, end + 1));
            }
            _ => {
                let ch = s[end..].chars().next()?;
                out.push(ch);
                end += ch.len_utf8();
            }
        }
    }
    None
}

/// A whole JS string literal occupying all of `s` (used for array elements).
fn js_string_literal(s: &str) -> Option<String> {
    let (value, end) = js_string_literal_span(s)?;
    s[end..].trim().is_empty().then_some(value)
}

/// Is `idx` — the byte offset of a `location.replace(` / `document.cookie` /
/// `var` candidate inside the script source `script` — inside a JS string
/// literal or comment? A tiny lexer tracks line/block comments and the three
/// quote styles (with `\` escapes, backticks included) from the start of the
/// script: a call mentioned inside `"…"` or `// …` is sample content, not a
/// redirect the browser would run. JS regex literals are not modelled — at
/// worst a regex containing `//` hides a real call, which fails safe (the
/// page is simply not followed, as before the challenge handling existed).
/// An unterminated string or comment fails safe the same way.
fn inside_js_string_or_comment(script: &str, idx: usize) -> bool {
    #[derive(PartialEq)]
    enum Js {
        Code,
        LineComment,
        BlockComment,
        Str(u8),
    }
    let bytes = script.as_bytes();
    let mut state = Js::Code;
    let mut i = 0;
    while i < idx && i < bytes.len() {
        let c = bytes[i];
        match state {
            Js::Code => {
                if c == b'/' && bytes.get(i + 1) == Some(&b'/') {
                    state = Js::LineComment;
                    i += 2;
                    continue;
                }
                if c == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    state = Js::BlockComment;
                    i += 2;
                    continue;
                }
                if c == b'"' || c == b'\'' || c == b'`' {
                    state = Js::Str(c);
                }
                i += 1;
            }
            Js::LineComment => {
                if c == b'\n' {
                    state = Js::Code;
                }
                i += 1;
            }
            Js::BlockComment => {
                if c == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    state = Js::Code;
                    i += 2;
                    continue;
                }
                i += 1;
            }
            Js::Str(q) => {
                if c == b'\\' {
                    i += 2;
                    continue;
                }
                if c == q {
                    state = Js::Code;
                }
                i += 1;
            }
        }
    }
    state != Js::Code
}

static TEST_LOOPBACK_ADDRS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashSet<std::net::SocketAddr>>,
> = std::sync::OnceLock::new();

/// RAII guard that permits `fetch::get` / `fetch::conditional_get` to connect
/// to a single ephemeral `127.0.0.1:<port>` mock server socket in tests.
/// Production code never calls [`allow_test_loopback_addr`], so the set is
/// permanently empty outside tests.
#[doc(hidden)]
pub struct LoopbackTestGuard(std::net::SocketAddr);

impl Drop for LoopbackTestGuard {
    fn drop(&mut self) {
        if let Some(set) = TEST_LOOPBACK_ADDRS.get() {
            if let Ok(mut guard) = set.lock() {
                guard.remove(&self.0);
            }
        }
    }
}

/// Register a single ephemeral loopback `SocketAddr` for local mock HTTP tests.
#[doc(hidden)]
pub fn allow_test_loopback_addr(addr: std::net::SocketAddr) -> LoopbackTestGuard {
    let set =
        TEST_LOOPBACK_ADDRS.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    if let Ok(mut guard) = set.lock() {
        guard.insert(addr);
    }
    LoopbackTestGuard(addr)
}

fn is_allowed_test_loopback(parsed: &url::Url) -> bool {
    let Some(set) = TEST_LOOPBACK_ADDRS.get() else {
        return false;
    };
    if parsed.scheme() != "http" {
        return false;
    }
    let Some(url::Host::Ipv4(v4)) = parsed.host() else {
        return false;
    };
    if !v4.is_loopback() {
        return false;
    }
    let Some(port) = parsed.port() else {
        return false;
    };
    let addr = std::net::SocketAddr::new(std::net::IpAddr::V4(v4), port);
    set.lock().map(|g| g.contains(&addr)).unwrap_or(false)
}

/// Validate an untrusted fetch target (SSRF guard). Crate-visible so the
/// authenticated YouTube redirect walker can validate every hop the same way.
pub(crate) fn validate_fetch_url(raw: &str) -> AppResult<url::Url> {
    if let Ok(parsed) = url::Url::parse(raw) {
        if is_allowed_test_loopback(&parsed) {
            return Ok(parsed);
        }
    }
    validate_public_url(raw)
}

/// Record a diagnostic event when a response carries a non-2xx HTTP error
/// status before propagating `resp.error_for_status()`.
fn record_non_2xx_if_error(resp: &reqwest::Response, url: &str, redirect_chain: &[RedirectHop]) {
    let status = resp.status();
    if status.is_client_error() || status.is_server_error() {
        let class = classify_status(status).map(|c| c.as_str());
        record_fetch_failure(
            DiagnosticLevel::Warn,
            DiagnosticCategory::FeedFetch,
            format!("HTTP {} for fetch request", status.as_u16()),
            Some(url),
            Some(status.as_u16()),
            class,
            redirect_chain.to_vec(),
            None,
        );
    }
}

/// Manually follow HTTP redirects (up to [`MAX_REDIRECTS`] hops), validating
/// every hop via [`validate_public_url`] before sending. Preserves conditional
/// and cookie headers on same-origin redirects and strips them on cross-origin
/// redirects. Tracks contiguous permanent (`301`/`308`) redirects.
async fn send_public_get_with_redirects(
    client: &Client,
    initial_url: &str,
    etag: Option<&str>,
    last_modified: Option<&str>,
    cookies: &[(String, String)],
) -> AppResult<(reqwest::Response, String, Option<String>, Vec<RedirectHop>)> {
    let origin_parsed = match validate_fetch_url(initial_url) {
        Ok(u) => u,
        Err(e) => {
            record_fetch_failure(
                DiagnosticLevel::Warn,
                DiagnosticCategory::Ssrf,
                format!("URL blocked by SSRF guard: {e}"),
                Some(initial_url),
                None,
                Some("ssrf_blocked"),
                Vec::new(),
                None,
            );
            return Err(e);
        }
    };
    let initial_canonical = origin_parsed.to_string();
    let mut current_parsed = origin_parsed.clone();
    let mut send_conditional = true;
    let mut send_cookies = true;
    let mut permanent_redirect: Option<String> = None;
    let mut prefix_permanent = true;
    let mut redirect_chain: Vec<RedirectHop> = Vec::new();

    for _hop in 0..=MAX_REDIRECTS {
        let mut req = client.get(current_parsed.as_str());
        if send_conditional {
            if let Some(e) = etag {
                req = req.header(IF_NONE_MATCH, e);
            }
            if let Some(lm) = last_modified {
                req = req.header(IF_MODIFIED_SINCE, lm);
            }
        }
        if send_cookies && !cookies.is_empty() {
            let header = cookies
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("; ");
            req = req.header(reqwest::header::COOKIE, header);
        }

        let resp = match req.send().await {
            Ok(resp) => resp,
            Err(e) => {
                let class = classify_reqwest_error(&e);
                let category = if e.to_string().to_ascii_lowercase().contains("proxy") {
                    DiagnosticCategory::Proxy
                } else {
                    DiagnosticCategory::FeedFetch
                };
                record_fetch_failure(
                    DiagnosticLevel::Warn,
                    category,
                    format!("HTTP request failed: {e}"),
                    Some(current_parsed.as_str()),
                    e.status().map(|s| s.as_u16()),
                    Some(class.as_str()),
                    redirect_chain,
                    None,
                );
                return Err(e.into());
            }
        };
        if is_redirect_status(resp.status()) {
            let status = resp.status();
            let loc = match extract_redirect_location(resp.headers()) {
                Some(loc) => loc,
                None => {
                    record_fetch_failure(
                        DiagnosticLevel::Warn,
                        DiagnosticCategory::Redirect,
                        "Redirect missing Location header",
                        Some(current_parsed.as_str()),
                        Some(status.as_u16()),
                        Some("redirect_error"),
                        redirect_chain,
                        None,
                    );
                    return Err(AppError::other("Redirect missing Location header"));
                }
            };
            let next_raw = match current_parsed.join(loc) {
                Ok(u) => u,
                Err(_) => {
                    record_fetch_failure(
                        DiagnosticLevel::Warn,
                        DiagnosticCategory::Redirect,
                        "Invalid redirect URL",
                        Some(current_parsed.as_str()),
                        Some(status.as_u16()),
                        Some("redirect_error"),
                        redirect_chain,
                        None,
                    );
                    return Err(AppError::other("Invalid redirect URL"));
                }
            };
            let next_parsed = match validate_fetch_url(next_raw.as_str()) {
                Ok(u) => u,
                Err(e) => {
                    redirect_chain.push(RedirectHop::new(
                        status.as_u16(),
                        current_parsed.as_str(),
                        next_raw.as_str(),
                    ));
                    record_fetch_failure(
                        DiagnosticLevel::Warn,
                        DiagnosticCategory::Ssrf,
                        format!("Redirect target blocked by SSRF guard: {e}"),
                        Some(next_raw.as_str()),
                        Some(status.as_u16()),
                        Some("ssrf_blocked"),
                        redirect_chain,
                        None,
                    );
                    return Err(e);
                }
            };

            redirect_chain.push(RedirectHop::new(
                status.as_u16(),
                current_parsed.as_str(),
                next_parsed.as_str(),
            ));

            let is_permanent =
                status == StatusCode::MOVED_PERMANENTLY || status == StatusCode::PERMANENT_REDIRECT;
            if prefix_permanent && is_permanent {
                permanent_redirect = Some(next_parsed.to_string());
            } else {
                prefix_permanent = false;
            }

            if !is_same_origin(&origin_parsed, &next_parsed) {
                send_conditional = false;
                send_cookies = false;
            }
            current_parsed = next_parsed;
            continue;
        }

        let final_url = current_parsed.to_string();
        let healed = permanent_redirect.filter(|t| t != &initial_canonical && t != initial_url);
        return Ok((resp, final_url, healed, redirect_chain));
    }

    record_fetch_failure(
        DiagnosticLevel::Warn,
        DiagnosticCategory::Redirect,
        format!("Too many redirects (exceeded {MAX_REDIRECTS} hops)"),
        Some(current_parsed.as_str()),
        None,
        Some("redirect_limit"),
        redirect_chain,
        None,
    );
    Err(AppError::other("Too many redirects"))
}

/// Returns `true` if `parsed` matches a comma-separated `NO_PROXY` rule list.
fn matches_no_proxy(parsed: &url::Url, no_proxy: &str) -> bool {
    let Some(raw_host) = parsed.host_str() else {
        return false;
    };
    let host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let port = parsed.port_or_known_default();

    for entry in no_proxy.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if entry == "*" {
            return true;
        }
        let (rule_host, rule_port) = if let Some(rest) = entry.strip_prefix('[') {
            match rest.split_once(']') {
                Some((h, after)) => {
                    let p = after.strip_prefix(':').and_then(|s| s.parse::<u16>().ok());
                    (h, p)
                }
                None => (entry, None),
            }
        } else if entry.matches(':').count() == 1 {
            match entry.split_once(':') {
                Some((h, p_str)) => match p_str.parse::<u16>() {
                    Ok(p) => (h, Some(p)),
                    Err(_) => (entry, None),
                },
                None => (entry, None),
            }
        } else {
            (entry, None)
        };

        if let Some(rp) = rule_port {
            if port != Some(rp) {
                continue;
            }
        }

        let norm_rule = rule_host
            .trim_start_matches('.')
            .trim_end_matches('.')
            .to_ascii_lowercase();
        if norm_rule.is_empty() {
            continue;
        }
        if host == norm_rule || host.ends_with(&format!(".{norm_rule}")) {
            return true;
        }
    }
    false
}

/// Resolve the effective proxy URL for `parsed` given a `net_proxy` setting
/// (`"system"`, `"none"`, or an explicit proxy URL) and an environment variable
/// lookup function. Returns `None` when the request should connect directly.
fn effective_proxy_url_with_env(
    parsed: &url::Url,
    proxy_setting: &str,
    get_env: impl Fn(&str) -> Option<String>,
) -> Option<String> {
    let setting = proxy_setting.trim();
    match setting {
        "none" => None,
        "system" | "" => {
            if let Some(no_proxy) = get_env("NO_PROXY")
                .filter(|s| !s.trim().is_empty())
                .or_else(|| get_env("no_proxy").filter(|s| !s.trim().is_empty()))
            {
                if matches_no_proxy(parsed, &no_proxy) {
                    return None;
                }
            }
            let keys: &[&str] = match parsed.scheme() {
                "https" => &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"],
                "http" => &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"],
                _ => return None,
            };
            for key in keys {
                if let Some(val) = get_env(key) {
                    let trimmed = val.trim();
                    if !trimmed.is_empty() && parse_validated_proxy(trimmed).is_some() {
                        return Some(trimmed.to_string());
                    }
                }
            }
            None
        }
        custom => {
            if parse_validated_proxy(custom).is_some() {
                Some(custom.to_string())
            } else {
                None
            }
        }
    }
}

fn effective_proxy_url(parsed: &url::Url, proxy_setting: &str) -> Option<String> {
    effective_proxy_url_with_env(parsed, proxy_setting, |k| std::env::var(k).ok())
}

fn build_proxied_public_client(proxy_url: &str) -> AppResult<Client> {
    let p = parse_validated_proxy(proxy_url).ok_or_else(|| AppError::other("Invalid proxy URL"))?;
    Client::builder()
        .user_agent(USER_AGENT)
        .redirect(reqwest::redirect::Policy::none())
        .cookie_store(false)
        .use_rustls_tls()
        .timeout(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(10))
        .proxy(p)
        .build()
        .map_err(|_| AppError::other("Failed to build proxied HTTP client"))
}

/// Send an SSRF-hardened GET request, manually following up to
/// [`MAX_REDIRECTS`] hops and validating every hop with [`validate_public_url`].
///
/// # SSRF trust boundary
/// - When an explicit/system proxy applies to a hop (and `parsed` has already
///   passed [`validate_public_url`], blocking all literal private/metadata/
///   Fake-IP addresses as well as local, internal, metadata, and single-label
///   hostnames), the hop is forwarded through the proxy without local DNS
///   resolution so poisoned local DNS cannot false-positive block public
///   domains such as `t.me`. In this mode, the configured proxy is trusted to
///   perform DNS resolution and enforce any private-IP egress blocking.
/// - When connecting directly (`proxy == "none"`, no system proxy, or matched
///   by `NO_PROXY`), every hop is resolved and DNS-pinned via
///   [`validate_and_resolve_public_url`] + `.no_proxy()` + `.resolve_to_addrs`.
///   Transparent OS-level TUN Fake-IP ranges (`198.18.0.0/15`, `fc00::/18`)
///   remain permitted for resolved public domains (see
///   [`crate::net_guard::is_tun_fake_ip`]).
async fn send_public_get_with_proxy(
    initial_url: &str,
    cookies: &[(String, String)],
    proxy: &str,
) -> AppResult<(reqwest::Response, String, Vec<RedirectHop>)> {
    let origin_parsed = match validate_public_url(initial_url) {
        Ok(u) => u,
        Err(e) => {
            record_fetch_failure(
                DiagnosticLevel::Warn,
                DiagnosticCategory::Ssrf,
                format!("Public URL blocked by SSRF guard: {e}"),
                Some(initial_url),
                None,
                Some("ssrf_blocked"),
                Vec::new(),
                None,
            );
            return Err(e);
        }
    };
    let mut current_parsed = origin_parsed.clone();
    let mut send_cookies = true;
    let mut cached_proxied: Option<(String, Client)> = None;
    let mut redirect_chain: Vec<RedirectHop> = Vec::new();

    for _hop in 0..=MAX_REDIRECTS {
        let mut used_proxy = false;
        let hop_client = if let Some(proxy_url) = effective_proxy_url(&current_parsed, proxy) {
            used_proxy = true;
            match &cached_proxied {
                Some((cached_url, cached_client)) if cached_url == &proxy_url => {
                    cached_client.clone()
                }
                _ => {
                    let client = match build_proxied_public_client(&proxy_url) {
                        Ok(c) => c,
                        Err(e) => {
                            record_fetch_failure(
                                DiagnosticLevel::Error,
                                DiagnosticCategory::Proxy,
                                format!("Failed to build proxied client: {e}"),
                                Some(current_parsed.as_str()),
                                None,
                                Some("proxy_error"),
                                redirect_chain,
                                None,
                            );
                            return Err(e);
                        }
                    };
                    cached_proxied = Some((proxy_url, client.clone()));
                    client
                }
            }
        } else {
            let (_, host, addrs) = match validate_and_resolve_public_url(current_parsed.as_str())
                .await
            {
                Ok(v) => v,
                Err(e) => {
                    let msg = e.to_string();
                    let msg_lower = msg.to_ascii_lowercase();
                    let cat = if msg_lower.contains("blocked") || msg_lower.contains("missing host")
                    {
                        DiagnosticCategory::Ssrf
                    } else {
                        DiagnosticCategory::FeedFetch
                    };
                    record_fetch_failure(
                        DiagnosticLevel::Warn,
                        cat,
                        format!("Direct DNS/SSRF validation failed: {msg}"),
                        Some(current_parsed.as_str()),
                        None,
                        Some(if cat == DiagnosticCategory::Ssrf {
                            "ssrf_blocked"
                        } else {
                            "network_error"
                        }),
                        redirect_chain,
                        None,
                    );
                    return Err(e);
                }
            };
            Client::builder()
                .user_agent(USER_AGENT)
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .cookie_store(false)
                .use_rustls_tls()
                .timeout(Duration::from_secs(30))
                .connect_timeout(Duration::from_secs(10))
                .resolve_to_addrs(&host, &addrs)
                .build()
                .map_err(|_| AppError::other("Failed to build pinned HTTP client"))?
        };

        let mut req = hop_client.get(current_parsed.as_str());
        if send_cookies && !cookies.is_empty() {
            let header = cookies
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("; ");
            req = req.header(reqwest::header::COOKIE, header);
        }

        let resp = match req.send().await {
            Ok(resp) => resp,
            Err(e) => {
                let class = classify_reqwest_error(&e);
                let cat = if used_proxy {
                    DiagnosticCategory::Proxy
                } else {
                    DiagnosticCategory::FeedFetch
                };
                record_fetch_failure(
                    DiagnosticLevel::Warn,
                    cat,
                    format!("Public HTTP request failed: {e}"),
                    Some(current_parsed.as_str()),
                    e.status().map(|s| s.as_u16()),
                    Some(class.as_str()),
                    redirect_chain,
                    None,
                );
                return Err(e.into());
            }
        };
        if is_redirect_status(resp.status()) {
            let status = resp.status();
            let loc = match extract_redirect_location(resp.headers()) {
                Some(loc) => loc,
                None => {
                    record_fetch_failure(
                        DiagnosticLevel::Warn,
                        DiagnosticCategory::Redirect,
                        "Redirect missing Location header",
                        Some(current_parsed.as_str()),
                        Some(status.as_u16()),
                        Some("redirect_error"),
                        redirect_chain,
                        None,
                    );
                    return Err(AppError::other("Redirect missing Location header"));
                }
            };
            let next_raw = match current_parsed.join(loc) {
                Ok(u) => u,
                Err(_) => {
                    record_fetch_failure(
                        DiagnosticLevel::Warn,
                        DiagnosticCategory::Redirect,
                        "Invalid redirect URL",
                        Some(current_parsed.as_str()),
                        Some(status.as_u16()),
                        Some("redirect_error"),
                        redirect_chain,
                        None,
                    );
                    return Err(AppError::other("Invalid redirect URL"));
                }
            };
            let next_parsed = match validate_public_url(next_raw.as_str()) {
                Ok(u) => u,
                Err(e) => {
                    redirect_chain.push(RedirectHop::new(
                        status.as_u16(),
                        current_parsed.as_str(),
                        next_raw.as_str(),
                    ));
                    record_fetch_failure(
                        DiagnosticLevel::Warn,
                        DiagnosticCategory::Ssrf,
                        format!("Public redirect target blocked by SSRF guard: {e}"),
                        Some(next_raw.as_str()),
                        Some(status.as_u16()),
                        Some("ssrf_blocked"),
                        redirect_chain,
                        None,
                    );
                    return Err(e);
                }
            };
            redirect_chain.push(RedirectHop::new(
                status.as_u16(),
                current_parsed.as_str(),
                next_parsed.as_str(),
            ));
            if !is_same_origin(&origin_parsed, &next_parsed) {
                send_cookies = false;
            }
            current_parsed = next_parsed;
            continue;
        }
        return Ok((resp, current_parsed.to_string(), redirect_chain));
    }

    record_fetch_failure(
        DiagnosticLevel::Warn,
        DiagnosticCategory::Redirect,
        format!("Too many redirects (exceeded {MAX_REDIRECTS} hops)"),
        Some(current_parsed.as_str()),
        None,
        Some("redirect_limit"),
        redirect_chain,
        None,
    );
    Err(AppError::other("Too many redirects"))
}

/// Follow one anti-bot challenge redirect: re-GET the target URL with the
/// same client (its cookie jar carries whatever the challenge response set)
/// and any cookies the challenge's script computes, and return the second
/// response untouched. Every hop is validated via [`validate_public_url`].
async fn follow_challenge(
    client: &Client,
    target: &str,
    cookies: &[(String, String)],
) -> AppResult<(reqwest::Response, String)> {
    let (resp, final_url, _, redirect_chain) =
        send_public_get_with_redirects(client, target, None, None, cookies).await?;
    record_non_2xx_if_error(&resp, &final_url, &redirect_chain);
    Ok((resp.error_for_status()?, final_url))
}

/// Conditional GET. Sends `If-None-Match`/`If-Modified-Since` when we have them.
pub async fn conditional_get(
    client: &Client,
    url: &str,
    etag: Option<&str>,
    last_modified: Option<&str>,
) -> AppResult<Fetched> {
    let (resp, final_url, permanent_redirect, redirect_chain) =
        send_public_get_with_redirects(client, url, etag, last_modified, &[]).await?;
    if resp.status() == StatusCode::NOT_MODIFIED {
        return Ok(Fetched::NotModified { permanent_redirect });
    }
    record_non_2xx_if_error(&resp, &final_url, &redirect_chain);
    let resp = resp.error_for_status()?;
    let header = |name: reqwest::header::HeaderName| {
        resp.headers()
            .get(&name)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
    };
    let etag = header(ETAG);
    let last_modified = header(LAST_MODIFIED);
    let bytes = read_capped(resp).await?;
    // An anti-bot challenge in place of the feed document: follow its JS
    // redirect once (presenting any cookie the challenge's script computes)
    // and serve whatever comes back (with the second response's revalidation
    // headers).
    if let Some(hop) = js_redirect_target(&bytes, &final_url) {
        let (resp, doc_url) = follow_challenge(client, &hop.target, &hop.cookies).await?;
        let read_header = |name: reqwest::header::HeaderName| {
            resp.headers()
                .get(&name)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string())
        };
        let etag = read_header(ETAG);
        let last_modified = read_header(LAST_MODIFIED);
        return Ok(Fetched::Body {
            bytes: read_capped(resp).await?,
            doc_url,
            permanent_redirect,
            etag,
            last_modified,
        });
    }
    Ok(Fetched::Body {
        bytes,
        doc_url: final_url,
        permanent_redirect,
        etag,
        last_modified,
    })
}

/// Conditional GET with optional per-feed HTTP fetch overrides.
///
/// When `options` is `None` or empty, delegates directly to [`conditional_get`]
/// with zero overhead. When overrides are present, applies per-feed User-Agent,
/// Cookie, and custom headers, omits `If-None-Match` / `If-Modified-Since` when
/// `ignore_http_cache` is enabled, strips sensitive `Cookie`/`Authorization`
/// headers on cross-origin redirects, and never logs secret header values.
pub async fn conditional_get_with_options(
    client: &Client,
    url: &str,
    etag: Option<&str>,
    last_modified: Option<&str>,
    options: Option<&FeedHttpFetchOptions>,
) -> AppResult<Fetched> {
    let Some(opts) = options.filter(|o| !o.is_empty()) else {
        return conditional_get(client, url, etag, last_modified).await;
    };

    let origin_parsed = url::Url::parse(url).map_err(|_| AppError::other("Invalid feed URL"))?;
    if !matches!(origin_parsed.scheme(), "http" | "https") {
        return Err(AppError::other("Feed URL must use http or https"));
    }

    let mut current_parsed = origin_parsed.clone();
    let mut send_conditional = !opts.ignore_http_cache;
    let mut send_sensitive = true;
    let mut permanent_redirect: Option<String> = None;
    let mut prefix_permanent = true;
    let mut redirect_chain: Vec<RedirectHop> = Vec::new();

    for _hop in 0..=MAX_REDIRECTS {
        let mut req = client.get(current_parsed.as_str());
        if send_conditional {
            if let Some(e) = etag {
                req = req.header(IF_NONE_MATCH, e);
            }
            if let Some(lm) = last_modified {
                req = req.header(IF_MODIFIED_SINCE, lm);
            }
        }
        if let Some(ua) = opts
            .user_agent
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Ok(val) = reqwest::header::HeaderValue::from_str(ua) {
                req = req.header(reqwest::header::USER_AGENT, val);
            }
        }
        if send_sensitive {
            if let Some(cookie) = opts
                .cookie
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Ok(val) = reqwest::header::HeaderValue::from_str(cookie) {
                    req = req.header(reqwest::header::COOKIE, val);
                }
            }
        }
        for header in &opts.headers {
            let name_str = header.name.trim();
            if name_str.is_empty() {
                continue;
            }
            if !send_sensitive
                && (name_str.eq_ignore_ascii_case("cookie")
                    || name_str.eq_ignore_ascii_case("authorization"))
            {
                continue;
            }
            if let (Ok(name), Ok(val)) = (
                reqwest::header::HeaderName::from_bytes(name_str.as_bytes()),
                reqwest::header::HeaderValue::from_str(header.value.trim()),
            ) {
                req = req.header(name, val);
            }
        }

        let resp = match req.send().await {
            Ok(resp) => resp,
            Err(e) => {
                let class = classify_reqwest_error(&e);
                let category = if e.to_string().to_ascii_lowercase().contains("proxy") {
                    DiagnosticCategory::Proxy
                } else {
                    DiagnosticCategory::FeedFetch
                };
                record_fetch_failure(
                    DiagnosticLevel::Warn,
                    category,
                    format!("HTTP request failed: {e}"),
                    Some(current_parsed.as_str()),
                    e.status().map(|s| s.as_u16()),
                    Some(class.as_str()),
                    redirect_chain,
                    None,
                );
                return Err(e.into());
            }
        };

        if is_redirect_status(resp.status()) {
            let status = resp.status();
            let loc = extract_redirect_location(resp.headers())
                .ok_or_else(|| AppError::other("Redirect missing Location header"))?;
            let next_parsed = current_parsed
                .join(loc)
                .map_err(|_| AppError::other("Invalid redirect URL"))?;
            if !matches!(next_parsed.scheme(), "http" | "https") {
                return Err(AppError::other("Redirect target must use http or https"));
            }
            redirect_chain.push(RedirectHop::new(
                status.as_u16(),
                current_parsed.as_str(),
                next_parsed.as_str(),
            ));
            let is_permanent =
                status == StatusCode::MOVED_PERMANENTLY || status == StatusCode::PERMANENT_REDIRECT;
            if prefix_permanent && is_permanent {
                permanent_redirect = Some(next_parsed.to_string());
            } else {
                prefix_permanent = false;
            }
            if !is_same_origin(&origin_parsed, &next_parsed) {
                send_conditional = false;
                send_sensitive = false;
            }
            current_parsed = next_parsed;
            continue;
        }

        if resp.status() == StatusCode::NOT_MODIFIED {
            return Ok(Fetched::NotModified { permanent_redirect });
        }
        let final_url = current_parsed.to_string();
        record_non_2xx_if_error(&resp, &final_url, &redirect_chain);
        let resp = resp.error_for_status()?;
        let read_header = |name: reqwest::header::HeaderName| {
            resp.headers()
                .get(&name)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string())
        };
        let resp_etag = read_header(ETAG);
        let resp_last_modified = read_header(LAST_MODIFIED);
        let bytes = read_capped(resp).await?;
        return Ok(Fetched::Body {
            bytes,
            doc_url: final_url,
            permanent_redirect,
            etag: resp_etag,
            last_modified: resp_last_modified,
        });
    }

    Err(AppError::other("Too many redirects"))
}

/// Ensure a loopback engine URL strictly targets `http://127.0.0.1:<port>/...`.
fn validate_loopback_engine_url(raw: &str) -> AppResult<url::Url> {
    let parsed = url::Url::parse(raw).map_err(|_| AppError::other("Invalid loopback URL"))?;
    if parsed.scheme() != "http" {
        return Err(AppError::other("Loopback engine URL must use http"));
    }
    match parsed.host() {
        Some(url::Host::Ipv4(v4)) if v4.is_loopback() => Ok(parsed),
        _ => Err(AppError::other("Loopback engine URL must target 127.0.0.1")),
    }
}

/// Conditional GET exclusively for the trusted local RSSHub Bun engine on
/// `127.0.0.1`. Kept strictly isolated from public feed fetching.
pub async fn conditional_get_loopback(
    client: &Client,
    url: &str,
    etag: Option<&str>,
    last_modified: Option<&str>,
) -> AppResult<Fetched> {
    let parsed = validate_loopback_engine_url(url)?;
    let mut req = client.get(parsed.as_str());
    if let Some(e) = etag {
        req = req.header(IF_NONE_MATCH, e);
    }
    if let Some(lm) = last_modified {
        req = req.header(IF_MODIFIED_SINCE, lm);
    }
    let resp = req.send().await?;
    if resp.status() == StatusCode::NOT_MODIFIED {
        return Ok(Fetched::NotModified {
            permanent_redirect: None,
        });
    }
    if is_redirect_status(resp.status()) {
        record_fetch_failure(
            DiagnosticLevel::Warn,
            DiagnosticCategory::Redirect,
            "Loopback fetch refused redirect",
            Some(url),
            Some(resp.status().as_u16()),
            Some("redirect_refused"),
            Vec::new(),
            None,
        );
        return Err(AppError::other("Loopback fetch refused redirect"));
    }
    record_non_2xx_if_error(&resp, url, &[]);
    let resp = resp.error_for_status()?;
    let final_url = resp.url().to_string();
    let header = |name: reqwest::header::HeaderName| {
        resp.headers()
            .get(&name)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
    };
    let etag = header(ETAG);
    let last_modified = header(LAST_MODIFIED);
    let bytes = read_capped(resp).await?;
    Ok(Fetched::Body {
        bytes,
        doc_url: final_url,
        permanent_redirect: None,
        etag,
        last_modified,
    })
}

/// Plain GET exclusively for the trusted local RSSHub Bun engine on `127.0.0.1`.
pub async fn get_loopback(
    client: &Client,
    url: &str,
) -> AppResult<(Vec<u8>, Option<String>, String)> {
    let parsed = validate_loopback_engine_url(url)?;
    let resp = client.get(parsed.as_str()).send().await?;
    if is_redirect_status(resp.status()) {
        record_fetch_failure(
            DiagnosticLevel::Warn,
            DiagnosticCategory::Redirect,
            "Loopback fetch refused redirect",
            Some(url),
            Some(resp.status().as_u16()),
            Some("redirect_refused"),
            Vec::new(),
            None,
        );
        return Err(AppError::other("Loopback fetch refused redirect"));
    }
    record_non_2xx_if_error(&resp, url, &[]);
    let resp = resp.error_for_status()?;
    let final_url = resp.url().to_string();
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let bytes = read_capped(resp).await?;
    Ok((bytes, content_type, final_url))
}

/// Pull the `charset` parameter out of a `Content-Type` header value, e.g.
/// `text/html; charset=Shift_JIS` → `Some("shift_jis")`. Case-insensitive,
/// tolerant of surrounding quotes and whitespace.
fn charset_from_content_type(content_type: &str) -> Option<String> {
    content_type
        .split(';')
        .filter_map(|p| p.split_once('='))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("charset"))
        .map(|(_, v)| v.trim().trim_matches('"').trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty())
}

/// Read a charset label that begins at `tail` — the text right after a
/// `charset` keyword. Skips an optional `=` and surrounding quotes, then takes
/// the run of label characters.
fn parse_charset_value(tail: &str) -> Option<String> {
    let tail = tail.trim_start().strip_prefix('=').unwrap_or(tail);
    let value: String = tail
        .trim_start()
        .trim_start_matches(['"', '\''])
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    (!value.is_empty()).then_some(value)
}

/// Sniff a charset from an HTML document's own `<meta>` declaration —
/// `<meta charset=...>` or `<meta http-equiv="Content-Type" content="...">`.
/// Only the first 2 KiB are scanned (the `<head>` is required to declare the
/// charset early); the bytes are read as ASCII, which is safe because every
/// supported encoding is ASCII-compatible for the markup itself.
///
/// The keyword is only honoured when it sits *inside* a `<meta …>` tag. A bare
/// substring search would be derailed by an earlier, unrelated `charset`: a
/// CSS `@charset "utf-8";` rule in an inline `<style>`, the word in an early
/// `<title>` or comment, or `charset` in a `<script>` blob — any of which can
/// precede the real `<meta charset>` and would otherwise be picked instead,
/// mis-decoding the page.
fn charset_from_html(bytes: &[u8]) -> Option<String> {
    let head = &bytes[..bytes.len().min(2048)];
    let text = String::from_utf8_lossy(head).to_ascii_lowercase();
    let mut search = 0;
    // Walk each `<meta …>` tag and look for `charset` within its bounds only.
    while let Some(rel) = text[search..].find("<meta") {
        let tag_start = search + rel;
        // The tag runs to the next '>' (or, in truncated HTML, the buffer end).
        let tag_end = text[tag_start..]
            .find('>')
            .map(|i| tag_start + i)
            .unwrap_or(text.len());
        let tag = &text[tag_start..tag_end];
        if let Some(i) = tag.find("charset") {
            if let Some(value) = parse_charset_value(&tag[i + "charset".len()..]) {
                return Some(value);
            }
        }
        search = tag_end;
    }
    None
}

/// Decode fetched HTML/text bytes into a `String` using the page's declared
/// character encoding rather than blindly assuming UTF-8. Many non-English
/// sites still serve Shift-JIS, GBK, EUC-KR or ISO-8859-1; decoding those as
/// UTF-8 produces mojibake that breaks full-text extraction, feed discovery
/// and YouTube channel-id resolution.
///
/// Encoding is resolved in priority order: the HTTP `Content-Type` charset,
/// then the document's own `<meta charset>`, then UTF-8 as the default.
/// Unknown labels fall back to UTF-8. Mirrors the WHATWG resource-decoding
/// order browsers use.
pub fn decode_html(bytes: &[u8], content_type: Option<&str>) -> String {
    let label = content_type
        .and_then(charset_from_content_type)
        .or_else(|| charset_from_html(bytes));
    let encoding = label
        .as_deref()
        .and_then(|l| encoding_rs::Encoding::for_label(l.as_bytes()))
        .unwrap_or(encoding_rs::UTF_8);
    let (text, _, _) = encoding.decode(bytes);
    text.into_owned()
}

/// Plain GET returning `(body, content_type, final_url)` — used for feed
/// auto-discovery and full-text article extraction. Validates every hop via
/// [`validate_public_url`] and follows redirects manually.
pub async fn get(client: &Client, url: &str) -> AppResult<(Vec<u8>, Option<String>, String)> {
    let (resp, final_url, _, redirect_chain) =
        send_public_get_with_redirects(client, url, None, None, &[]).await?;
    record_non_2xx_if_error(&resp, &final_url, &redirect_chain);
    let resp = resp.error_for_status()?;
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let bytes = read_capped(resp).await?;
    // An anti-bot challenge in place of the document: follow its JS redirect
    // once (with the challenge's computed cookies, if any) and surface the
    // second response's body, type and final URL.
    if let Some(hop) = js_redirect_target(&bytes, &final_url) {
        let (resp, final_url) = follow_challenge(client, &hop.target, &hop.cookies).await?;
        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        return Ok((read_capped(resp).await?, content_type, final_url));
    }
    Ok((bytes, content_type, final_url))
}

/// Strictly SSRF-hardened GET for untrusted article / discovery URLs.
///
/// Honours environment proxies (`HTTP(S)_PROXY`/`ALL_PROXY`, respecting
/// `NO_PROXY`) for validated public URLs so poisoned local DNS does not block
/// proxied public domains (such as `t.me`), while pinning DNS on every direct
/// hop via [`validate_and_resolve_public_url`] + `.no_proxy()` +
/// `.resolve_to_addrs(...)` + `Policy::none()`. Every initial URL, redirect
/// hop, and JS challenge target is validated with [`validate_public_url`].
pub async fn get_public(url: &str) -> AppResult<(Vec<u8>, Option<String>, String)> {
    get_public_with_proxy(url, "system").await
}

/// Same as [`get_public`] using an explicit `net_proxy` setting (`"system"`,
/// `"none"`, or a proxy URL such as `"http://127.0.0.1:7890"`).
pub async fn get_public_with_proxy(
    url: &str,
    proxy: &str,
) -> AppResult<(Vec<u8>, Option<String>, String)> {
    let (resp, final_url, redirect_chain) = send_public_get_with_proxy(url, &[], proxy).await?;
    record_non_2xx_if_error(&resp, &final_url, &redirect_chain);
    let resp = resp.error_for_status()?;
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let mut challenge_cookies: Vec<(String, String)> = resp
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .filter_map(|s| s.split(';').next())
        .filter_map(|pair| pair.split_once('='))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect();
    let bytes = read_capped(resp).await?;
    if let Some(hop) = js_redirect_target(&bytes, &final_url) {
        challenge_cookies.extend(hop.cookies);
        let (resp, final_url, hop_chain) =
            send_public_get_with_proxy(&hop.target, &challenge_cookies, proxy).await?;
        record_non_2xx_if_error(&resp, &final_url, &hop_chain);
        let resp = resp.error_for_status()?;
        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        return Ok((read_capped(resp).await?, content_type, final_url));
    }
    Ok((bytes, content_type, final_url))
}

#[cfg(test)]
mod tests {
    use super::{
        charset_from_content_type, charset_from_html, decode_html, js_redirect_target, ChallengeHop,
    };

    #[test]
    fn challenge_redirect_target_extracted_from_js_page() {
        // The exact shape the freedidi.com WAF serves: JSON-escaped slashes,
        // no <html> wrapper beyond the minimal document.
        let page = b"<!doctype html><html><head><meta charset=\"utf-8\">\
<meta name=\"robots\" content=\"noindex,nofollow\">\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
<script>location.replace(\"\\/feed?_hgk=j9eff67319cf33ad0.1794633424.GVaSebtYlv\")\
</script></head><body></body></html>";
        assert_eq!(
            js_redirect_target(page, "https://www.freedidi.com/feed"),
            Some(ChallengeHop {
                target:
                    "https://www.freedidi.com/feed?_hgk=j9eff67319cf33ad0.1794633424.GVaSebtYlv"
                        .into(),
                cookies: vec![],
            })
        );
    }

    #[test]
    fn challenge_redirect_absolute_target_and_single_quotes() {
        let page =
            b"<html><script>location.replace('https://example.com/feed?x=1')</script></html>";
        assert_eq!(
            js_redirect_target(page, "https://example.com/"),
            Some(ChallengeHop {
                target: "https://example.com/feed?x=1".into(),
                cookies: vec![],
            })
        );
    }

    #[test]
    fn challenge_redirect_cross_origin_target_is_rejected() {
        // A pass-through hop is a same-site round trip; a page pointing the
        // follow-up fetch elsewhere (or at a loopback admin port) is not a
        // challenge to follow.
        let cross = b"<html><script>location.replace('https://evil.example/steal')</script></html>";
        assert_eq!(js_redirect_target(cross, "https://example.com/feed"), None);
        let loopback =
            b"<html><script>location.replace('http://127.0.0.1:9222/admin')</script></html>";
        assert_eq!(
            js_redirect_target(loopback, "https://example.com/feed"),
            None
        );
        let downgraded =
            b"<html><script>location.replace('http://example.com/feed')</script></html>";
        assert_eq!(
            js_redirect_target(downgraded, "https://example.com/feed"),
            None
        );
    }

    #[test]
    fn challenge_cookie_reload_evaluates_the_computed_cookie() {
        // The exact page freedidi.com's openresty WAF served 2026-11: compute
        // `hg_pass` from two reversed string pieces, set the cookie, then
        // reload the same URL — `location.replace(location.href)`.
        let page = b"<!doctype html><html><head><meta charset=\"utf-8\">\
<meta name=\"robots\" content=\"noindex,nofollow\">\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"></head>\
<body><noscript>Please enable JavaScript.</noscript><script>(function(){var p=[\"Gleshs2K42YUGjfns6RFDA.351\",\"5394971.f72a355dec38a9b4s\"];\
var v=p[1].split(\"\").reverse().join(\"\")+p[0].split(\"\").reverse().join(\"\");\
document.cookie=\"hg_pass=\"+v+\"; path=/; max-age=7200; SameSite=Lax\"+(location.protocol===\"https:\"?\"; Secure\":\"\");\
location.replace(location.href)})()</script></body></html>";
        let hop = js_redirect_target(page, "https://www.freedidi.com/feed").expect("challenge");
        assert_eq!(hop.target, "https://www.freedidi.com/feed");
        assert_eq!(
            hop.cookies,
            vec![(
                "hg_pass".to_string(),
                "s4b9a83ced553a27f.1794935153.ADFR6snfjGUY24K2shselG".to_string()
            )]
        );
    }

    #[test]
    fn cookie_reload_without_a_computable_cookie_is_rejected() {
        // A self-reload that sets no cookie would loop forever — not a
        // challenge to follow.
        let bare = b"<html><script>location.replace(location.href)</script></html>";
        assert_eq!(js_redirect_target(bare, "https://example.com/feed"), None);
        // An assignment the evaluator cannot read fails the same way.
        let opaque = b"<html><script>document.cookie=\"a=\"+crypto.randomUUID();\
location.replace(location.href)</script></html>";
        assert_eq!(js_redirect_target(opaque, "https://example.com/feed"), None);
    }

    #[test]
    fn location_href_must_end_at_the_identifier() {
        // `location.hrefs`, `location.href.split('?')[0]`, `location.href +
        // "?token=1"` (even across whitespace) are different expressions the
        // evaluator does not model — navigating to base_url on their behalf
        // would request an address the browser never visits.
        let with_method = b"<html><script>var p=[\"x\"];\
document.cookie=\"a=\"+p[0]+\"; path=/\";\
location.replace(location.href.split('?')[0])</script></html>";
        assert_eq!(
            js_redirect_target(with_method, "https://example.com/feed"),
            None
        );
        let typo = b"<html><script>var p=[\"x\"];document.cookie=\"a=\"+p[0]+\"; path=/\";\
location.replace(location.hrefs)</script></html>";
        assert_eq!(js_redirect_target(typo, "https://example.com/feed"), None);
        let concat = b"<html><script>var p=[\"x\"];document.cookie=\"a=\"+p[0]+\"; path=/\";\
location.replace(location.href + \"?token=1\")</script></html>";
        assert_eq!(js_redirect_target(concat, "https://example.com/feed"), None);
        // Whitespace between the identifier and the closing paren is fine.
        let spaced = b"<html><script>var p=[\"x\"];document.cookie=\"a=\"+p[0]+\"; path=/\";\
location.replace(location.href )</script></html>";
        assert!(js_redirect_target(spaced, "https://example.com/feed").is_some());
    }

    #[test]
    fn failed_redeclaration_invalidates_the_previous_binding() {
        // `var v=unknown()` throws in a browser and aborts the script — the
        // earlier `v` must not leak into the cookie assignment.
        let stale = b"<html><script>var v=\"old\";var v=unknown();\
document.cookie=\"a=\"+v+\"; path=/\";\
location.replace(location.href)</script></html>";
        assert_eq!(js_redirect_target(stale, "https://example.com/feed"), None);
        // The array path: a failed re-declaration of a pieces array leaves
        // nothing for later `NAME[n]` reads either.
        let stale_array = b"<html><script>var p=[\"old\"];var p=[unknown()];\
document.cookie=\"a=\"+p[0]+\"; path=/\";\
location.replace(location.href)</script></html>";
        assert_eq!(
            js_redirect_target(stale_array, "https://example.com/feed"),
            None
        );
        // A successful re-declaration still overwrites.
        let redone = b"<html><script>var p=[\"old\"];var p=[\"new\"];\
document.cookie=\"a=\"+p[0]+\"; path=/\";\
location.replace(location.href)</script></html>";
        let hop = js_redirect_target(redone, "https://example.com/feed").expect("challenge");
        assert_eq!(hop.cookies, vec![("a".to_string(), "new".to_string())]);
    }

    #[test]
    fn doubling_chains_hit_the_length_budget() {
        // 32 doublings from one byte would build a multi-GiB string in a
        // 2 KiB page; the evaluator's budget refuses the expression, the
        // binding dies with it, and the reload is rejected — bounded memory.
        let mut script = String::from("<html><script>var v=\"x\";");
        for _ in 0..32 {
            script.push_str("var v=v+v;");
        }
        script.push_str(
            "document.cookie=\"a=\"+v+\"; path=/\";location.replace(location.href)</script></html>",
        );
        let page = script.into_bytes();
        assert_eq!(js_redirect_target(&page, "https://example.com/feed"), None);
        // A modest chain still evaluates (the budget is a ceiling, not a ban).
        let mut script = String::from("<html><script>var v=\"abcd\";");
        for _ in 0..4 {
            script.push_str("var v=v+v;");
        }
        script.push_str(
            "document.cookie=\"a=\"+v+\"; path=/\";location.replace(location.href)</script></html>",
        );
        let page = script.into_bytes();
        let hop = js_redirect_target(&page, "https://example.com/feed").expect("challenge");
        assert_eq!(hop.cookies, vec![("a".to_string(), "abcd".repeat(16))]);
    }

    #[test]
    fn cookie_shapes_beyond_the_freedidi_page() {
        // Bare `name=value` with no `; attributes` is a valid assignment.
        let bare = b"<html><script>var p=[\"5394971.f72a355dec38a9b4s\"];\
document.cookie=\"hg_pass=\"+p[0].split(\"\").reverse().join(\"\");\
location.replace(location.href)</script></html>";
        let hop = js_redirect_target(bare, "https://example.com/feed").expect("challenge");
        assert_eq!(
            hop.cookies,
            vec![(
                "hg_pass".to_string(),
                "s4b9a83ced553a27f.1794935".to_string()
            )]
        );
        // A name re-set by a later assignment keeps the last value, in
        // first-seen order.
        let twice = b"<html><script>var p=[\"one\",\"two\"];\
document.cookie=\"a=\"+p[0]+\"; path=/\";\
document.cookie=\"b=\"+p[1]+\"; path=/\";\
document.cookie=\"a=\"+p[1]+\"; path=/\";\
location.replace(location.href)</script></html>";
        let hop = js_redirect_target(twice, "https://example.com/feed").expect("challenge");
        assert_eq!(
            hop.cookies,
            vec![
                ("a".to_string(), "two".to_string()),
                ("b".to_string(), "two".to_string()),
            ]
        );
        // A value with a control character (decoded \n) is not sendable in a
        // header — the assignment is skipped, and with nothing left to
        // present the reload is rejected.
        let control = b"<html><script>var p=[\"1\\n2\"];\
document.cookie=\"a=\"+p[0]+\"; path=/\";\
location.replace(location.href)</script></html>";
        assert_eq!(
            js_redirect_target(control, "https://example.com/feed"),
            None
        );
    }

    #[test]
    fn quoted_cookie_and_reload_samples_are_not_a_challenge() {
        // The whole reload shape quoted in visible page text (a <pre> sample)
        // or inside a script string stays content.
        let quoted = b"<html><body><pre>location.replace(location.href)</pre></body></html>";
        assert_eq!(js_redirect_target(quoted, "https://example.com/"), None);
        let in_string = b"<html><script>const s=\"document.cookie='a=b';\
location.replace(location.href)\"</script></html>";
        assert_eq!(js_redirect_target(in_string, "https://example.com/"), None);
    }

    #[test]
    fn regular_content_is_never_mistaken_for_a_challenge() {
        // A real RSS document: large, not HTML.
        let feed = b"<?xml version=\"1.0\"?><rss version=\"2.0\"><channel><title>t</title>\
</channel></rss>";
        assert_eq!(js_redirect_target(feed, "https://example.com/feed"), None);
        // A real article page: HTML but far over the challenge size.
        let mut article = b"<!doctype html><html><body>".to_vec();
        article.extend(vec![b'x'; 4096]);
        article.extend_from_slice(b"location.replace('/x')</body></html>");
        assert_eq!(js_redirect_target(&article, "https://example.com/"), None);
        // HTML with a redirect but not via location.replace.
        let meta = b"<!doctype html><html><head><meta http-equiv=\"refresh\" content=\"0;url=/a\">\
</head></html>";
        assert_eq!(js_redirect_target(meta, "https://example.com/"), None);
        // No redirect at all.
        let plain = b"<!doctype html><html><body>hello</body></html>";
        assert_eq!(js_redirect_target(plain, "https://example.com/"), None);
    }

    #[test]
    fn quoted_call_in_page_content_is_not_a_challenge() {
        // A feed-discovery page quoting the call in a `<pre>` sample: the
        // redirect lives in visible page text, not in a script, so following
        // it would fetch the quoted example URL instead of a feed.
        let quoted = b"<!doctype html><html><head><title>Site - subscribe</title>\
<link rel=\"alternate\" type=\"application/rss+xml\" href=\"/feed\"></head>\
<body><pre>location.replace('/missing')</pre></body></html>";
        assert_eq!(js_redirect_target(quoted, "https://example.com/"), None);
        // A commented-out call is content too.
        let commented = b"<html><body><!-- location.replace('/nope') --></body></html>";
        assert_eq!(js_redirect_target(commented, "https://example.com/"), None);
    }

    #[test]
    fn quoted_call_in_script_string_or_comment_is_not_a_challenge() {
        // The call assigned to a variable inside a script never runs — it is
        // a string literal, and must not redirect the fetch.
        let in_string = b"<html><script>const example = \"location.replace('/missing')\";\
</script></html>";
        assert_eq!(js_redirect_target(in_string, "https://example.com/"), None);
        // Same for a commented-out call (line and block forms).
        let line_comment = b"<html><script>// location.replace('/missing')\n</script></html>";
        assert_eq!(
            js_redirect_target(line_comment, "https://example.com/"),
            None
        );
        let block_comment = b"<html><script>/* location.replace('/missing') */</script></html>";
        assert_eq!(
            js_redirect_target(block_comment, "https://example.com/"),
            None
        );
        // A real call after a quoted sample in the same script still wins.
        let mixed = b"<html><script>const s = \"location.replace('/sample')\";\
location.replace('/real?a=1')</script></html>";
        assert_eq!(
            js_redirect_target(mixed, "https://example.com/x"),
            Some(ChallengeHop {
                target: "https://example.com/real?a=1".into(),
                cookies: vec![],
            })
        );
    }

    #[test]
    fn redirect_only_page_with_a_title_is_a_challenge() {
        // Empty body + script + a short title: the shape many challenge pages
        // carry. Visible text stays within the contentless budget.
        let titled = b"<html><head><title>Redirecting...</title></head><body>\
<script>location.replace('/next?a=1')</script></body></html>";
        assert_eq!(
            js_redirect_target(titled, "https://example.com/x"),
            Some(ChallengeHop {
                target: "https://example.com/next?a=1".into(),
                cookies: vec![],
            })
        );
    }

    #[test]
    fn charset_parsed_from_content_type_header() {
        assert_eq!(
            charset_from_content_type("text/html; charset=UTF-8").as_deref(),
            Some("utf-8")
        );
        assert_eq!(
            charset_from_content_type("text/html;charset=\"Shift_JIS\"").as_deref(),
            Some("shift_jis")
        );
        assert_eq!(
            charset_from_content_type("text/html ; CHARSET = gbk ").as_deref(),
            Some("gbk")
        );
        assert_eq!(charset_from_content_type("text/html"), None);
        assert_eq!(charset_from_content_type("text/html; charset="), None);
    }

    #[test]
    fn charset_sniffed_from_html_meta() {
        assert_eq!(
            charset_from_html(b"<html><head><meta charset=\"euc-kr\">").as_deref(),
            Some("euc-kr")
        );
        assert_eq!(
            charset_from_html(
                b"<meta http-equiv=\"Content-Type\" content=\"text/html; charset=Shift_JIS\">"
            )
            .as_deref(),
            Some("shift_jis")
        );
        assert_eq!(charset_from_html(b"<html><head><title>x</title>"), None);
    }

    #[test]
    fn charset_ignores_keyword_outside_meta_tags() {
        // A CSS `@charset` rule in an inline <style> precedes the real
        // <meta charset>. The bare-substring scan would pick the CSS rule's
        // "utf-8" and never reach the genuine Shift_JIS declaration.
        let html = b"<head><style>@charset \"UTF-8\";</style>\
            <meta charset=\"Shift_JIS\"></head>";
        assert_eq!(charset_from_html(html).as_deref(), Some("shift_jis"));

        // The literal word "charset" in an early <title> must not be mistaken
        // for a declaration.
        let html = b"<head><title>How to set the charset</title>\
            <meta charset=\"euc-kr\"></head>";
        assert_eq!(charset_from_html(html).as_deref(), Some("euc-kr"));

        // "charset" only ever appearing outside a <meta> tag yields nothing.
        assert_eq!(
            charset_from_html(b"<head><title>charset basics</title></head>"),
            None
        );
    }

    #[test]
    fn decode_html_honours_header_charset() {
        // ISO-8859-1 byte 0xE9 is 'é'. Decoded as UTF-8 it would be replaced
        // with U+FFFD; with the declared charset it round-trips correctly.
        let bytes = b"caf\xe9";
        let decoded = decode_html(bytes, Some("text/html; charset=iso-8859-1"));
        assert_eq!(decoded, "café");
    }

    #[test]
    fn decode_html_falls_back_to_meta_then_utf8() {
        // No header charset — the <meta> declaration is used instead.
        let mut html: Vec<u8> = b"<meta charset=windows-1252><body>".to_vec();
        html.push(0x80); // windows-1252 0x80 == '€'
        let decoded = decode_html(&html, None);
        assert!(decoded.contains('€'), "decoded: {decoded:?}");

        // No charset anywhere — valid UTF-8 round-trips untouched.
        assert_eq!(decode_html("héllo".as_bytes(), Some("text/html")), "héllo");
    }

    #[test]
    fn decode_html_ignores_unknown_charset_label() {
        // A bogus charset label must not panic — it falls back to UTF-8.
        assert_eq!(
            decode_html("plain".as_bytes(), Some("text/html; charset=not-a-charset")),
            "plain"
        );
    }

    struct LoopbackTestResolver {
        addr: std::net::SocketAddr,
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
    async fn loopback_client_refuses_redirects() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let canary_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let canary_addr = canary_listener.local_addr().unwrap();
        let canary_hits = Arc::new(AtomicUsize::new(0));
        let canary_hits_srv = Arc::clone(&canary_hits);
        let canary_server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = canary_listener.accept().await else {
                    break;
                };
                canary_hits_srv.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 6\r\nConnection: close\r\n\r\nSECRET",
                    )
                    .await;
            }
        });

        let redirect_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect_addr = redirect_listener.local_addr().unwrap();
        let redirect_server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = redirect_listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf).await;
                let response = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/canary\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    canary_addr.port()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });

        let client = crate::bun_runtime::loopback_client();
        let url = format!("http://127.0.0.1:{}/feed", redirect_addr.port());
        assert!(
            super::get_loopback(client, &url).await.is_err(),
            "loopback fetch must not follow redirects"
        );
        assert!(
            super::conditional_get_loopback(client, &url, None, None)
                .await
                .is_err(),
            "conditional loopback fetch must not follow redirects"
        );
        tokio::task::yield_now().await;
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        redirect_server.abort();
        canary_server.abort();
    }

    #[tokio::test]
    async fn ssrf_blocks_direct_loopback_and_ipv6_mapped_urls() {
        let client = super::build_client(10, "none");
        let blocked = [
            "http://127.0.0.1:9/feed.xml",
            "http://[::1]:9/feed.xml",
            "http://[::ffff:127.0.0.1]:9/feed.xml",
            "http://localhost:9/feed.xml",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/feed.xml",
            "file:///etc/passwd",
        ];
        for url in blocked {
            assert!(
                super::get(&client, url).await.is_err(),
                "fetch::get must block {url}"
            );
            assert!(
                super::conditional_get(&client, url, None, None)
                    .await
                    .is_err(),
                "fetch::conditional_get must block {url}"
            );
            assert!(
                super::get_public(url).await.is_err(),
                "fetch::get_public must block {url}"
            );
        }
    }

    #[tokio::test]
    async fn ssrf_blocks_302_redirect_to_loopback_canary_and_strips_cross_origin_headers() {
        use bytes::Bytes;
        use http_body_util::Full;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper::{header, Request, Response, StatusCode};
        use hyper_util::rt::TokioIo;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let canary_hits = Arc::new(AtomicUsize::new(0));
        let cross_origin_had_etag = Arc::new(AtomicUsize::new(0));
        let same_origin_had_etag = Arc::new(AtomicUsize::new(0));
        let canary_srv = Arc::clone(&canary_hits);
        let cross_srv = Arc::clone(&cross_origin_had_etag);
        let same_srv = Arc::clone(&same_origin_had_etag);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let canary = Arc::clone(&canary_srv);
                let cross = Arc::clone(&cross_srv);
                let same = Arc::clone(&same_srv);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let canary = Arc::clone(&canary);
                        let cross = Arc::clone(&cross);
                        let same = Arc::clone(&same);
                        async move {
                            match req.uri().path() {
                                "/canary" => {
                                    canary.fetch_add(1, Ordering::SeqCst);
                                    Ok::<_, hyper::Error>(
                                        Response::builder()
                                            .status(StatusCode::OK)
                                            .body(Full::new(Bytes::from_static(b"SECRET")))
                                            .unwrap(),
                                    )
                                }
                                "/redir-loopback" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(header::LOCATION, format!("http://{addr}/canary"))
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/redir-same" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::MOVED_PERMANENTLY)
                                        .header(header::LOCATION, "/same-target")
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/same-target" => {
                                    if req.headers().get(header::IF_NONE_MATCH).is_some() {
                                        same.fetch_add(1, Ordering::SeqCst);
                                    }
                                    Ok::<_, hyper::Error>(
                                        Response::builder()
                                            .status(StatusCode::OK)
                                            .body(Full::new(Bytes::from_static(b"<rss/>")))
                                            .unwrap(),
                                    )
                                }
                                "/redir-cross" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(
                                            header::LOCATION,
                                            format!(
                                                "http://other.example.test:{}/cross-target",
                                                addr.port()
                                            ),
                                        )
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/cross-target" => {
                                    if req.headers().get(header::IF_NONE_MATCH).is_some() {
                                        cross.fetch_add(1, Ordering::SeqCst);
                                    }
                                    Ok::<_, hyper::Error>(
                                        Response::builder()
                                            .status(StatusCode::OK)
                                            .body(Full::new(Bytes::from_static(b"<rss/>")))
                                            .unwrap(),
                                    )
                                }
                                _ => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::NOT_FOUND)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                            }
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();

        let redir_url = format!("http://feed.example.test:{}/redir-loopback", addr.port());
        assert!(super::get(&client, &redir_url).await.is_err());
        assert!(
            super::conditional_get(&client, &redir_url, Some("\"e\""), None)
                .await
                .is_err()
        );
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        // Same-origin 301 preserves If-None-Match and reports permanent_redirect.
        let same_url = format!("http://feed.example.test:{}/redir-same", addr.port());
        let fetched = super::conditional_get(&client, &same_url, Some("\"e1\""), None)
            .await
            .expect("same-origin redirect should succeed");
        match fetched {
            super::Fetched::Body {
                permanent_redirect, ..
            } => {
                assert_eq!(
                    permanent_redirect.as_deref(),
                    Some(format!("http://feed.example.test:{}/same-target", addr.port()).as_str())
                );
            }
            super::Fetched::NotModified { .. } => panic!("expected body"),
        }
        assert_eq!(same_origin_had_etag.load(Ordering::SeqCst), 1);

        // Cross-origin 302 strips If-None-Match.
        let cross_url = format!("http://feed.example.test:{}/redir-cross", addr.port());
        let _ = super::conditional_get(&client, &cross_url, Some("\"e2\""), None)
            .await
            .expect("cross-origin redirect should succeed");
        assert_eq!(cross_origin_had_etag.load(Ordering::SeqCst), 0);

        server.abort();
    }

    #[test]
    fn effective_proxy_url_respects_setting_env_and_no_proxy() {
        let https_tme = url::Url::parse("https://t.me/s/channel").unwrap();
        let http_tme = url::Url::parse("http://t.me/s/channel").unwrap();
        let other = url::Url::parse("https://example.com/post").unwrap();

        let env_map = |k: &str| match k {
            "HTTPS_PROXY" => Some("http://127.0.0.1:7890".to_string()),
            "HTTP_PROXY" => Some("http://127.0.0.1:7891".to_string()),
            "NO_PROXY" => Some("example.com, .corp.example:8443".to_string()),
            _ => None,
        };

        // Explicit proxy URL overrides system/no_proxy and trims whitespace.
        assert_eq!(
            super::effective_proxy_url_with_env(&other, "  http://127.0.0.1:8080  ", env_map),
            Some("http://127.0.0.1:8080".to_string())
        );
        // `"none"` disables all proxies.
        assert_eq!(
            super::effective_proxy_url_with_env(&https_tme, "none", env_map),
            None
        );
        // `"system"` uses scheme-specific env proxy and honours NO_PROXY.
        assert_eq!(
            super::effective_proxy_url_with_env(&https_tme, "system", env_map),
            Some("http://127.0.0.1:7890".to_string())
        );
        assert_eq!(
            super::effective_proxy_url_with_env(&http_tme, "", env_map),
            Some("http://127.0.0.1:7891".to_string())
        );
        assert_eq!(
            super::effective_proxy_url_with_env(&other, "system", env_map),
            None
        );

        // NO_PROXY boundary checks: sibling domains must not match, port must match.
        let sibling = url::Url::parse("https://not-example.com/a").unwrap();
        assert!(!super::matches_no_proxy(&sibling, "example.com"));
        let sub_port_match = url::Url::parse("https://api.corp.example:8443/a").unwrap();
        let sub_port_diff = url::Url::parse("https://api.corp.example:443/a").unwrap();
        assert!(super::matches_no_proxy(
            &sub_port_match,
            ".corp.example:8443"
        ));
        assert!(!super::matches_no_proxy(
            &sub_port_diff,
            ".corp.example:8443"
        ));
        assert!(super::matches_no_proxy(&https_tme, "*"));

        // Empty/whitespace `NO_PROXY` must fall back to lowercase `no_proxy`.
        let empty_upper_env = |k: &str| match k {
            "HTTPS_PROXY" => Some("http://127.0.0.1:7890".to_string()),
            "NO_PROXY" => Some("   ".to_string()),
            "no_proxy" => Some("example.com".to_string()),
            _ => None,
        };
        assert_eq!(
            super::effective_proxy_url_with_env(&other, "system", empty_upper_env),
            None
        );
        assert_eq!(
            super::effective_proxy_url_with_env(&https_tme, "system", empty_upper_env),
            Some("http://127.0.0.1:7890".to_string())
        );

        // Unsupported proxy schemes must be rejected so they cannot silently
        // disable DNS pinning.
        for bad_proxy in [
            "ftp://127.0.0.1:7890",
            "socks4://127.0.0.1:7890",
            "socks4a://127.0.0.1:7890",
            "file:///tmp/proxy",
            "http:///",
        ] {
            let bad_env = |k: &str| match k {
                "ALL_PROXY" => Some(bad_proxy.to_string()),
                _ => None,
            };
            assert_eq!(
                super::effective_proxy_url_with_env(&https_tme, "system", bad_env),
                None,
                "unsupported env proxy {bad_proxy} must be ignored"
            );
            assert_eq!(
                super::effective_proxy_url_with_env(&https_tme, bad_proxy, |_| None),
                None,
                "unsupported explicit proxy {bad_proxy} must be ignored"
            );
        }

        // Valid `https://`, `socks5://`, and `socks5h://` proxy URLs are accepted.
        for good_proxy in [
            "https://proxy.example.com:8443",
            "socks5://127.0.0.1:7890",
            "socks5h://127.0.0.1:7890",
        ] {
            let good_env = |k: &str| match k {
                "ALL_PROXY" => Some(good_proxy.to_string()),
                _ => None,
            };
            assert_eq!(
                super::effective_proxy_url_with_env(&https_tme, "system", good_env),
                Some(good_proxy.to_string()),
                "supported env proxy {good_proxy} must be accepted"
            );
            assert_eq!(
                super::effective_proxy_url_with_env(&https_tme, good_proxy, |_| None),
                Some(good_proxy.to_string()),
                "supported explicit proxy {good_proxy} must be accepted"
            );
        }

        // Errors from `build_proxied_public_client` must not echo credentials.
        let err = super::build_proxied_public_client("ftp://user:supersecret@127.0.0.1:7890")
            .unwrap_err()
            .to_string();
        assert!(
            !err.contains("supersecret"),
            "error must not leak creds: {err}"
        );
    }

    #[tokio::test]
    async fn explicit_proxy_routes_public_domains_without_local_dns_and_still_blocks_ssrf() {
        use bytes::Bytes;
        use http_body_util::Full;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper::{header, Request, Response, StatusCode};
        use hyper_util::rt::TokioIo;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = listener.local_addr().unwrap();
        let proxy_hits = Arc::new(AtomicUsize::new(0));
        let proxy_hits_srv = Arc::clone(&proxy_hits);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let hits = Arc::clone(&proxy_hits_srv);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let hits = Arc::clone(&hits);
                        async move {
                            hits.fetch_add(1, Ordering::SeqCst);
                            match req.uri().path() {
                                "/s/channel" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                                        .body(Full::new(Bytes::from_static(
                                            b"<html><body><article>Proxied OK</article></body></html>",
                                        )))
                                        .unwrap(),
                                ),
                                "/redir-loopback" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(header::LOCATION, "http://127.0.0.1/secret")
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/redir-internal" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(
                                            header::LOCATION,
                                            "http://metadata.google.internal/computeMetadata/v1/",
                                        )
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/redir-fakeip" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(header::LOCATION, "http://[fc00::1]/secret")
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                _ => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::NOT_FOUND)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                            }
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        // Include leading/trailing whitespace to verify proxy setting trimming.
        let proxy_url = format!("  http://{proxy_addr}  ");
        let client = super::build_client(10, &proxy_url);

        // Public domain (unresolvable locally, simulating poisoned/blocked local
        // DNS) must succeed via both `fetch::get` and `fetch::get_public_with_proxy`.
        let (bytes, _, _) = super::get(&client, "http://nonexistent.invalid/s/channel")
            .await
            .expect("fetch::get must route public domain through explicit proxy");
        assert!(String::from_utf8_lossy(&bytes).contains("Proxied OK"));

        let (bytes2, _, _) =
            super::get_public_with_proxy("http://nonexistent.invalid/s/channel", &proxy_url)
                .await
                .expect("get_public_with_proxy must route public domain through explicit proxy");
        assert!(String::from_utf8_lossy(&bytes2).contains("Proxied OK"));
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 2);

        // Literal private/metadata/Fake-IP URLs and internal hostnames must be
        // blocked BEFORE touching the proxy.
        for bad in [
            "http://127.0.0.1/secret",
            "http://[::1]/secret",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/secret",
            "http://198.18.0.1/secret",
            "http://[fc00::1]/secret",
            "http://localhost/secret",
            "http://printer.local/secret",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://service.internal/secret",
        ] {
            assert!(
                super::get(&client, bad).await.is_err(),
                "proxied fetch::get must block {bad}"
            );
            assert!(
                super::get_public_with_proxy(bad, &proxy_url).await.is_err(),
                "proxied get_public_with_proxy must block {bad}"
            );
        }
        assert_eq!(
            proxy_hits.load(Ordering::SeqCst),
            2,
            "blocked URLs must never reach the proxy"
        );

        // Redirects returned by the proxy to loopback, internal hostnames, or
        // literal Fake-IPs must be blocked before following.
        for redir in [
            "http://nonexistent.invalid/redir-loopback",
            "http://nonexistent.invalid/redir-internal",
            "http://nonexistent.invalid/redir-fakeip",
        ] {
            assert!(
                super::get(&client, redir).await.is_err(),
                "proxied fetch::get must block redirect {redir}"
            );
            assert!(
                super::get_public_with_proxy(redir, &proxy_url)
                    .await
                    .is_err(),
                "proxied get_public_with_proxy must block redirect {redir}"
            );
        }

        server.abort();
    }

    #[test]
    fn redirect_status_and_location_extraction_helpers() {
        use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
        use reqwest::StatusCode;

        // Only 301, 302, 303, 307, 308 are automatic redirect statuses.
        for code in [
            StatusCode::MOVED_PERMANENTLY,
            StatusCode::FOUND,
            StatusCode::SEE_OTHER,
            StatusCode::TEMPORARY_REDIRECT,
            StatusCode::PERMANENT_REDIRECT,
        ] {
            assert!(
                super::is_redirect_status(code),
                "{code} must be treated as a redirect status"
            );
        }

        // 304 Not Modified, 300 Multiple Choices, 305 Use Proxy, 306, and non-3xx
        // must NOT be treated as redirects requiring a Location header.
        for code in [
            StatusCode::MULTIPLE_CHOICES,
            StatusCode::NOT_MODIFIED,
            StatusCode::USE_PROXY,
            StatusCode::from_u16(306).unwrap(),
            StatusCode::OK,
            StatusCode::NO_CONTENT,
            StatusCode::NOT_FOUND,
            StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            assert!(
                !super::is_redirect_status(code),
                "{code} must not be treated as a redirect status"
            );
        }

        // Missing Location header -> None.
        let empty_headers = HeaderMap::new();
        assert_eq!(super::extract_redirect_location(&empty_headers), None);

        // Whitespace-only Location header -> None.
        let mut ws_headers = HeaderMap::new();
        ws_headers.insert(
            reqwest::header::LOCATION,
            HeaderValue::from_static("   \t  "),
        );
        assert_eq!(super::extract_redirect_location(&ws_headers), None);

        // Control character (interior HTAB, permitted by HeaderValue) -> None.
        let mut ctrl_headers = HeaderMap::new();
        ctrl_headers.insert(
            reqwest::header::LOCATION,
            HeaderValue::from_bytes(b"https://example.com/\tbad").unwrap(),
        );
        assert_eq!(super::extract_redirect_location(&ctrl_headers), None);

        // DEL (0x7f) is rejected by HeaderValue construction itself and can never
        // pass through extract_redirect_location.
        assert!(
            HeaderValue::from_bytes(b"https://example.com/\x7fbad").is_err(),
            "0x7f DEL must not be accepted as a valid HeaderValue"
        );

        // Invalid UTF-8 bytes (obs-text permitted by HeaderValue) -> None.
        let mut bad_utf8_headers = HeaderMap::new();
        bad_utf8_headers.insert(
            reqwest::header::LOCATION,
            HeaderValue::from_bytes(&[b'/', 0xff, 0xfe]).unwrap(),
        );
        assert_eq!(super::extract_redirect_location(&bad_utf8_headers), None);

        // Lowercase header name, surrounding whitespace, and UTF-8 path -> trimmed value.
        let mut ok_headers = HeaderMap::new();
        ok_headers.insert(
            HeaderName::from_static("location"),
            HeaderValue::from_bytes("  /feeds/文章.xml  ".as_bytes()).unwrap(),
        );
        assert_eq!(
            super::extract_redirect_location(&ok_headers),
            Some("/feeds/文章.xml")
        );
    }

    #[tokio::test]
    async fn conditional_get_handles_304_not_modified_and_permanent_redirect_to_304() {
        use bytes::Bytes;
        use http_body_util::Full;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper::{header, Request, Response, StatusCode};
        use hyper_util::rt::TokioIo;
        use std::sync::Arc;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| async move {
                        match req.uri().path() {
                            "/feed-304" => {
                                let has_inm = req
                                    .headers()
                                    .get(header::IF_NONE_MATCH)
                                    .and_then(|v| v.to_str().ok())
                                    == Some("\"v1\"");
                                let has_ims = req
                                    .headers()
                                    .get(header::IF_MODIFIED_SINCE)
                                    .and_then(|v| v.to_str().ok())
                                    == Some("Wed, 21 Oct 2015 07:28:00 GMT");
                                if has_inm || has_ims {
                                    Ok::<_, hyper::Error>(
                                        Response::builder()
                                            .status(StatusCode::NOT_MODIFIED)
                                            .header(header::ETAG, "\"v1\"")
                                            .body(Full::new(Bytes::new()))
                                            .unwrap(),
                                    )
                                } else {
                                    Ok::<_, hyper::Error>(
                                        Response::builder()
                                            .status(StatusCode::OK)
                                            .body(Full::new(Bytes::from_static(b"<rss/>")))
                                            .unwrap(),
                                    )
                                }
                            }
                            "/old-301" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::MOVED_PERMANENTLY)
                                    .header(header::LOCATION, "/feed-304")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/old-308" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::PERMANENT_REDIRECT)
                                    .header(header::LOCATION, "  /feed-304  ")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            _ => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_FOUND)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();

        // Direct 304 Not Modified without Location header must return Fetched::NotModified.
        let direct_url = format!("http://feed.example.test:{}/feed-304", addr.port());
        let res = super::conditional_get(
            &client,
            &direct_url,
            Some("\"v1\""),
            Some("Wed, 21 Oct 2015 07:28:00 GMT"),
        )
        .await
        .expect("304 Not Modified must succeed without Location header");
        match res {
            super::Fetched::NotModified { permanent_redirect } => {
                assert_eq!(permanent_redirect, None);
            }
            super::Fetched::Body { .. } => panic!("expected Fetched::NotModified"),
        }

        // Same-origin 301 -> 304 preserves conditional headers and reports permanent_redirect.
        let old_301 = format!("http://feed.example.test:{}/old-301", addr.port());
        let res_301 = super::conditional_get(&client, &old_301, Some("\"v1\""), None)
            .await
            .expect("301 -> 304 must succeed");
        match res_301 {
            super::Fetched::NotModified { permanent_redirect } => {
                assert_eq!(permanent_redirect.as_deref(), Some(direct_url.as_str()));
            }
            super::Fetched::Body { .. } => panic!("expected Fetched::NotModified"),
        }

        // Same-origin 308 (with padded Location) -> 304 also succeeds.
        let old_308 = format!("http://feed.example.test:{}/old-308", addr.port());
        let res_308 = super::conditional_get(
            &client,
            &old_308,
            None,
            Some("Wed, 21 Oct 2015 07:28:00 GMT"),
        )
        .await
        .expect("308 -> 304 must succeed");
        match res_308 {
            super::Fetched::NotModified { permanent_redirect } => {
                assert_eq!(permanent_redirect.as_deref(), Some(direct_url.as_str()));
            }
            super::Fetched::Body { .. } => panic!("expected Fetched::NotModified"),
        }

        server.abort();
    }

    #[tokio::test]
    async fn standard_redirects_non_redirect_3xx_missing_location_and_hop_limit() {
        use bytes::Bytes;
        use http_body_util::Full;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper::{header, Request, Response, StatusCode};
        use hyper_util::rt::TokioIo;
        use std::sync::Arc;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| async move {
                        match req.uri().path() {
                            "/final" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header(header::CONTENT_TYPE, "application/rss+xml")
                                    .body(Full::new(Bytes::from_static(b"<rss>ok</rss>")))
                                    .unwrap(),
                            ),
                            "/r301-abs" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::MOVED_PERMANENTLY)
                                    .header(
                                        header::LOCATION,
                                        format!(
                                            "  http://feed.example.test:{}/final  ",
                                            addr.port()
                                        ),
                                    )
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/sub/r302-rel" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .header("location", "../final")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r303" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::SEE_OTHER)
                                    .header(header::LOCATION, "/final")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r307" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::TEMPORARY_REDIRECT)
                                    .header(header::LOCATION, "/final")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r308" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::PERMANENT_REDIRECT)
                                    .header(header::LOCATION, "/final")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r302-missing-loc" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r301-empty-loc" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::MOVED_PERMANENTLY)
                                    .header(header::LOCATION, "   ")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r300-no-loc" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::MULTIPLE_CHOICES)
                                    .header(header::CONTENT_TYPE, "text/html")
                                    .body(Full::new(Bytes::from_static(b"<html>choices</html>")))
                                    .unwrap(),
                            ),
                            "/r305-no-loc" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::USE_PROXY)
                                    .body(Full::new(Bytes::from_static(b"use proxy")))
                                    .unwrap(),
                            ),
                            "/loop" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .header(header::LOCATION, "/loop")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            _ => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_FOUND)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();

        let expected_final = format!("http://feed.example.test:{}/final", addr.port());

        // Standard 301/302/303/307/308 redirects (absolute, relative, padded, lowercase header).
        for (path, expect_permanent) in [
            ("/r301-abs", true),
            ("/sub/r302-rel", false),
            ("/r303", false),
            ("/r307", false),
            ("/r308", true),
        ] {
            let url = format!("http://feed.example.test:{}{path}", addr.port());
            let (bytes, _, final_url) = super::get(&client, &url)
                .await
                .unwrap_or_else(|e| panic!("fetch::get({path}) failed: {e}"));
            assert_eq!(bytes, b"<rss>ok</rss>");
            assert_eq!(final_url, expected_final);

            let fetched = super::conditional_get(&client, &url, None, None)
                .await
                .unwrap_or_else(|e| panic!("conditional_get({path}) failed: {e}"));
            match fetched {
                super::Fetched::Body {
                    bytes,
                    doc_url,
                    permanent_redirect,
                    ..
                } => {
                    assert_eq!(bytes, b"<rss>ok</rss>");
                    assert_eq!(doc_url, expected_final);
                    if expect_permanent {
                        assert_eq!(permanent_redirect.as_deref(), Some(expected_final.as_str()));
                    } else {
                        assert_eq!(permanent_redirect, None);
                    }
                }
                super::Fetched::NotModified { .. } => panic!("expected body for {path}"),
            }
        }

        // Missing or whitespace-only Location on real 301/302 redirects still returns error.
        for path in ["/r302-missing-loc", "/r301-empty-loc"] {
            let url = format!("http://feed.example.test:{}{path}", addr.port());
            let err = super::get(&client, &url)
                .await
                .expect_err("redirect missing Location must fail")
                .to_string();
            assert!(
                err.contains("Redirect missing Location header"),
                "unexpected error for {path}: {err}"
            );
        }

        // 300 Multiple Choices and 305 Use Proxy without Location must NOT fail as missing-Location redirects.
        let url_300 = format!("http://feed.example.test:{}/r300-no-loc", addr.port());
        let (bytes_300, _, _) = super::get(&client, &url_300)
            .await
            .expect("300 Multiple Choices without Location must not fail as redirect");
        assert_eq!(bytes_300, b"<html>choices</html>");

        let url_305 = format!("http://feed.example.test:{}/r305-no-loc", addr.port());
        let (bytes_305, _, _) = super::get(&client, &url_305)
            .await
            .expect("305 Use Proxy without Location must not fail as redirect");
        assert_eq!(bytes_305, b"use proxy");

        // Redirect loop exceeds MAX_REDIRECTS and returns "Too many redirects".
        let loop_url = format!("http://feed.example.test:{}/loop", addr.port());
        let loop_err = super::get(&client, &loop_url)
            .await
            .expect_err("redirect loop must fail")
            .to_string();
        assert!(
            loop_err.contains("Too many redirects"),
            "unexpected loop error: {loop_err}"
        );

        // Also verify get_public_with_proxy handles 300 without Location and rejects 302 missing Location.
        let proxy_url = format!("http://{addr}");
        let (proxied_300, _, _) =
            super::get_public_with_proxy("http://nonexistent.invalid/r300-no-loc", &proxy_url)
                .await
                .expect("proxied 300 without Location must not fail");
        assert_eq!(proxied_300, b"<html>choices</html>");

        let proxied_missing =
            super::get_public_with_proxy("http://nonexistent.invalid/r302-missing-loc", &proxy_url)
                .await
                .expect_err("proxied 302 missing Location must fail")
                .to_string();
        assert!(
            proxied_missing.contains("Redirect missing Location header"),
            "unexpected proxied missing Location error: {proxied_missing}"
        );

        server.abort();
    }

    #[tokio::test]
    async fn conditional_get_non_redirect_3xx_and_cross_origin_redirect_to_304() {
        use bytes::Bytes;
        use http_body_util::Full;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper::{header, Request, Response, StatusCode};
        use hyper_util::rt::TokioIo;
        use std::sync::{Arc, Mutex};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        type SeenHeaders = Arc<Mutex<Vec<(String, bool, bool, bool)>>>;
        let seen_headers: SeenHeaders = Arc::new(Mutex::new(Vec::new()));
        let seen_srv = Arc::clone(&seen_headers);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let seen = Arc::clone(&seen_srv);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let seen = Arc::clone(&seen);
                        async move {
                            let path = req.uri().path().to_string();
                            let has_inm = req.headers().contains_key(header::IF_NONE_MATCH);
                            let has_ims = req.headers().contains_key(header::IF_MODIFIED_SINCE);
                            let has_cookie = req.headers().contains_key(header::COOKIE);
                            seen.lock()
                                .unwrap()
                                .push((path.clone(), has_inm, has_ims, has_cookie));

                            match path.as_str() {
                                "/r300" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::MULTIPLE_CHOICES)
                                        .body(Full::new(Bytes::from_static(b"choices-body")))
                                        .unwrap(),
                                ),
                                "/r305" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::USE_PROXY)
                                        .body(Full::new(Bytes::from_static(b"use-proxy-body")))
                                        .unwrap(),
                                ),
                                "/r306" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::from_u16(306).unwrap())
                                        .body(Full::new(Bytes::from_static(b"unused-306-body")))
                                        .unwrap(),
                                ),
                                "/cross-301-to-304" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::MOVED_PERMANENTLY)
                                        .header(
                                            header::LOCATION,
                                            format!(
                                                "http://other.example.test:{}/always-304",
                                                addr.port()
                                            ),
                                        )
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/always-304" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::NOT_MODIFIED)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/cross-301-check-stripped" => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::MOVED_PERMANENTLY)
                                        .header(
                                            header::LOCATION,
                                            format!(
                                                "http://other.example.test:{}/check-cond",
                                                addr.port()
                                            ),
                                        )
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                                "/check-cond" => {
                                    if has_inm || has_ims {
                                        Ok::<_, hyper::Error>(
                                            Response::builder()
                                                .status(StatusCode::NOT_MODIFIED)
                                                .body(Full::new(Bytes::new()))
                                                .unwrap(),
                                        )
                                    } else {
                                        Ok::<_, hyper::Error>(
                                            Response::builder()
                                                .status(StatusCode::OK)
                                                .body(Full::new(Bytes::from_static(
                                                    b"<rss>fresh</rss>",
                                                )))
                                                .unwrap(),
                                        )
                                    }
                                }
                                _ => Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::NOT_FOUND)
                                        .body(Full::new(Bytes::new()))
                                        .unwrap(),
                                ),
                            }
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .dns_resolver(Arc::new(LoopbackTestResolver { addr }))
            .build()
            .unwrap();

        // 300, 305, 306 without Location must return Fetched::Body cleanly.
        for (path, expected) in [
            ("/r300", b"choices-body".as_slice()),
            ("/r305", b"use-proxy-body".as_slice()),
            ("/r306", b"unused-306-body".as_slice()),
        ] {
            let url = format!("http://feed.example.test:{}{path}", addr.port());
            match super::conditional_get(&client, &url, Some("\"v1\""), None)
                .await
                .unwrap_or_else(|e| panic!("conditional_get({path}) failed: {e}"))
            {
                super::Fetched::Body { bytes, .. } => assert_eq!(bytes, expected),
                super::Fetched::NotModified { .. } => panic!("expected body for {path}"),
            }
        }

        // Cross-origin 301 -> 304 strips conditional headers and preserves permanent_redirect.
        let cross_304_url = format!("http://feed.example.test:{}/cross-301-to-304", addr.port());
        let expected_target_304 = format!("http://other.example.test:{}/always-304", addr.port());
        match super::conditional_get(
            &client,
            &cross_304_url,
            Some("\"v1\""),
            Some("Wed, 21 Oct 2015 07:28:00 GMT"),
        )
        .await
        .expect("cross-origin 301 -> 304 must succeed")
        {
            super::Fetched::NotModified { permanent_redirect } => {
                assert_eq!(
                    permanent_redirect.as_deref(),
                    Some(expected_target_304.as_str())
                );
            }
            super::Fetched::Body { .. } => panic!("expected Fetched::NotModified"),
        }

        // Cross-origin 301 -> endpoint checking conditional headers receives none.
        let cross_check_url = format!(
            "http://feed.example.test:{}/cross-301-check-stripped",
            addr.port()
        );
        let expected_target_check = format!("http://other.example.test:{}/check-cond", addr.port());
        match super::conditional_get(
            &client,
            &cross_check_url,
            Some("\"v1\""),
            Some("Wed, 21 Oct 2015 07:28:00 GMT"),
        )
        .await
        .expect("cross-origin 301 check must succeed")
        {
            super::Fetched::Body {
                bytes,
                permanent_redirect,
                ..
            } => {
                assert_eq!(bytes, b"<rss>fresh</rss>");
                assert_eq!(
                    permanent_redirect.as_deref(),
                    Some(expected_target_check.as_str())
                );
            }
            super::Fetched::NotModified { .. } => {
                panic!("conditional headers should have been stripped on cross-origin redirect")
            }
        }

        let captured = seen_headers.lock().unwrap();
        for target_path in ["/always-304", "/check-cond"] {
            let entry = captured
                .iter()
                .find(|(p, _, _, _)| p == target_path)
                .unwrap_or_else(|| panic!("missing request for {target_path}"));
            assert!(!entry.1, "If-None-Match leaked to {target_path}");
            assert!(!entry.2, "If-Modified-Since leaked to {target_path}");
            assert!(!entry.3, "Cookie leaked to {target_path}");
        }

        server.abort();
    }

    #[tokio::test]
    async fn loopback_get_and_conditional_get_handle_304_300_and_refuse_301_302() {
        use bytes::Bytes;
        use http_body_util::Full;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper::{header, Request, Response, StatusCode};
        use hyper_util::rt::TokioIo;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| async move {
                        match req.uri().path() {
                            "/r304" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_MODIFIED)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r300" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::MULTIPLE_CHOICES)
                                    .body(Full::new(Bytes::from_static(b"<choices/>")))
                                    .unwrap(),
                            ),
                            "/r301" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::MOVED_PERMANENTLY)
                                    .header(header::LOCATION, "/other")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            "/r302" => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::FOUND)
                                    .header(header::LOCATION, "/other")
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                            _ => Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_FOUND)
                                    .body(Full::new(Bytes::new()))
                                    .unwrap(),
                            ),
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .unwrap();
        let base = format!("http://{addr}");

        // conditional_get_loopback: 304 -> NotModified.
        match super::conditional_get_loopback(
            &client,
            &format!("{base}/r304"),
            Some("\"v1\""),
            None,
        )
        .await
        .expect("loopback 304 must return NotModified")
        {
            super::Fetched::NotModified { permanent_redirect } => {
                assert_eq!(permanent_redirect, None);
            }
            super::Fetched::Body { .. } => panic!("expected NotModified"),
        }

        // conditional_get_loopback & get_loopback: 300 passes through without redirect refusal.
        match super::conditional_get_loopback(&client, &format!("{base}/r300"), None, None)
            .await
            .expect("loopback conditional 300 must not refuse redirect")
        {
            super::Fetched::Body { bytes, .. } => assert_eq!(bytes, b"<choices/>"),
            super::Fetched::NotModified { .. } => panic!("expected Body"),
        }
        let (get_300, _, _) = super::get_loopback(&client, &format!("{base}/r300"))
            .await
            .expect("loopback get 300 must not refuse redirect");
        assert_eq!(get_300, b"<choices/>");

        // get_loopback: 304 passes through with empty body.
        let (get_304, _, _) = super::get_loopback(&client, &format!("{base}/r304"))
            .await
            .expect("loopback get 304 must not refuse redirect");
        assert!(get_304.is_empty());

        // conditional_get_loopback & get_loopback: 301 and 302 are refused.
        for path in ["/r301", "/r302"] {
            let url = format!("{base}{path}");
            let cond_err = match super::conditional_get_loopback(&client, &url, None, None).await {
                Err(e) => e.to_string(),
                Ok(_) => panic!("loopback conditional redirect must fail for {path}"),
            };
            assert!(
                cond_err.contains("Loopback fetch refused redirect"),
                "unexpected conditional_get_loopback error for {path}: {cond_err}"
            );
            let get_err = super::get_loopback(&client, &url)
                .await
                .expect_err("loopback get redirect must fail")
                .to_string();
            assert!(
                get_err.contains("Loopback fetch refused redirect"),
                "unexpected get_loopback error for {path}: {get_err}"
            );
        }

        server.abort();
    }

    #[tokio::test]
    async fn diagnostic_instrumentation_records_http_error_redirect_chain_and_ssrf() {
        use crate::diagnostics::{global_buffer, DiagnosticCategory};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _guard = super::allow_test_loopback_addr(addr);
        let base = format!("http://{addr}");

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let resp = if path.starts_with("/diag-hop1") {
                        "HTTP/1.1 302 Found\r\nLocation: /diag-final?token=hopSecret99\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    } else if path.starts_with("/diag-final") {
                        "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    } else if path.starts_with("/diag-loop") {
                        "HTTP/1.1 302 Found\r\nLocation: /diag-loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    } else {
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    };
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        let client = super::build_client(10, "none");

        // 1. Redirect chain ending in HTTP 503 with sensitive query param redacted.
        let start_url = format!("{base}/diag-hop1?api_key=startSecret88");
        assert!(super::conditional_get(&client, &start_url, None, None)
            .await
            .is_err());

        // 2. Too many redirects.
        let loop_url = format!("{base}/diag-loop");
        assert!(super::conditional_get(&client, &loop_url, None, None)
            .await
            .is_err());

        // 3. SSRF block on cloud metadata IP.
        let ssrf_url = "http://169.254.169.254/latest/meta-data?token=metaSecret77";
        assert!(super::conditional_get(&client, ssrf_url, None, None)
            .await
            .is_err());

        let events = global_buffer().snapshot();

        let http_503 = events.iter().find(|e| {
            e.category == DiagnosticCategory::FeedFetch
                && e.details.as_ref().and_then(|d| d.http_status) == Some(503)
                && e.details
                    .as_ref()
                    .and_then(|d| d.url.as_deref())
                    .is_some_and(|u| u.contains(&addr.to_string()))
        });
        let http_503 = http_503.expect("expected 503 diagnostic event with redirect chain");
        let details = http_503.details.as_ref().unwrap();
        assert_eq!(details.redirect_chain.len(), 1);
        assert_eq!(details.redirect_chain[0].status, 302);
        assert!(!details.redirect_chain[0].from_url.contains("startSecret88"));
        assert!(!details.redirect_chain[0].to_url.contains("hopSecret99"));

        let too_many = events.iter().find(|e| {
            e.category == DiagnosticCategory::Redirect
                && e.details
                    .as_ref()
                    .and_then(|d| d.url.as_deref())
                    .is_some_and(|u| u.contains(&format!("{addr}/diag-loop")))
        });
        let too_many = too_many.expect("expected redirect-limit diagnostic event");
        assert!(too_many.details.as_ref().unwrap().redirect_chain.len() > 1);

        let ssrf_ev = events.iter().find(|e| {
            e.category == DiagnosticCategory::Ssrf
                && e.details
                    .as_ref()
                    .and_then(|d| d.url.as_deref())
                    .is_some_and(|u| u.contains("169.254.169.254"))
        });
        let ssrf_ev = ssrf_ev.expect("expected SSRF diagnostic event");
        assert!(!ssrf_ev
            .details
            .as_ref()
            .unwrap()
            .url
            .as_deref()
            .unwrap()
            .contains("metaSecret77"));

        server.abort();
    }

    async fn spawn_header_echo_server(
        set_cookie_header: Option<&'static str>,
    ) -> (
        std::net::SocketAddr,
        tokio::sync::mpsc::UnboundedReceiver<String>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let tx = tx.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let _ = tx.send(req);
                    let body = "<rss><channel><title>Local</title></channel></rss>";
                    let cookie_line = set_cookie_header
                        .map(|c| format!("Set-Cookie: {c}\r\n"))
                        .unwrap_or_default();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nETag: \"v2\"\r\n{cookie_line}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });
        (addr, rx, handle)
    }

    #[tokio::test]
    async fn feed_http_options_overrides_ua_cookie_and_headers() {
        use crate::models::{FeedHttpFetchOptions, FeedHttpHeader, FeedProxyMode};
        let (addr, mut rx, server) = spawn_header_echo_server(None).await;
        let opts = FeedHttpFetchOptions {
            user_agent: Some("PaprCustomReader/2.0".into()),
            cookie: Some("sid=secret-session-42".into()),
            headers: vec![
                FeedHttpHeader {
                    name: "Referer".into(),
                    value: "https://example.org/portal".into(),
                },
                FeedHttpHeader {
                    name: "Authorization".into(),
                    value: "Bearer top-secret-token".into(),
                },
            ],
            proxy_mode: FeedProxyMode::Direct,
            proxy_url: None,
            ignore_http_cache: false,
        };
        let client = super::build_client_for_feed_options(10, "system", &opts).unwrap();
        let url = format!("http://{addr}/feed.xml");
        let fetched = super::conditional_get_with_options(
            &client,
            &url,
            Some("\"v1\""),
            Some("Wed, 21 Oct 2015 07:28:00 GMT"),
            Some(&opts),
        )
        .await
        .unwrap();
        assert!(matches!(fetched, super::Fetched::Body { .. }));

        let raw_req = rx.recv().await.unwrap().to_ascii_lowercase();
        assert!(raw_req.contains("user-agent: paprcustomreader/2.0"));
        assert!(raw_req.contains("cookie: sid=secret-session-42"));
        assert!(raw_req.contains("referer: https://example.org/portal"));
        assert!(raw_req.contains("authorization: bearer top-secret-token"));
        assert!(raw_req.contains("if-none-match: \"v1\""));
        assert!(raw_req.contains("if-modified-since: wed, 21 oct 2015 07:28:00 gmt"));
        server.abort();
    }

    #[tokio::test]
    async fn feed_http_options_ignore_cache_omits_revalidators() {
        use crate::models::FeedHttpFetchOptions;
        let (addr, mut rx, server) = spawn_header_echo_server(None).await;
        let opts = FeedHttpFetchOptions {
            ignore_http_cache: true,
            ..Default::default()
        };
        let client = super::build_client_for_feed_options(10, "none", &opts).unwrap();
        let url = format!("http://{addr}/feed.xml");
        let fetched = super::conditional_get_with_options(
            &client,
            &url,
            Some("\"v1\""),
            Some("Wed, 21 Oct 2015 07:28:00 GMT"),
            Some(&opts),
        )
        .await
        .unwrap();
        assert!(matches!(fetched, super::Fetched::Body { .. }));

        let raw_req = rx.recv().await.unwrap().to_ascii_lowercase();
        assert!(!raw_req.contains("if-none-match"));
        assert!(!raw_req.contains("if-modified-since"));
        server.abort();
    }

    #[tokio::test]
    async fn feed_http_options_cookie_does_not_pollute_shared_client_jar() {
        use crate::models::FeedHttpFetchOptions;
        let (addr, mut rx, server) = spawn_header_echo_server(Some("leaked=1; Path=/")).await;
        let shared = super::build_client(10, "none");

        // Feed A uses a dedicated jar-less client with a custom Cookie.
        let opts_a = FeedHttpFetchOptions {
            cookie: Some("feed_a_auth=private-token".into()),
            ..Default::default()
        };
        assert!(opts_a.needs_dedicated_client());
        let dedicated = super::build_client_for_feed_options(10, "none", &opts_a).unwrap();
        let url_a = format!("http://{addr}/feed-a.xml");
        super::conditional_get_with_options(&dedicated, &url_a, None, None, Some(&opts_a))
            .await
            .unwrap();
        let req_a = rx.recv().await.unwrap().to_ascii_lowercase();
        assert!(req_a.contains("cookie: feed_a_auth=private-token"));

        // Feed B uses the shared client against the same host: must see neither
        // Feed A's custom Cookie nor the `Set-Cookie: leaked=1` returned to Feed A.
        let url_b = format!("http://{addr}/feed-b.xml");
        let _guard = super::allow_test_loopback_addr(addr);
        super::conditional_get(&shared, &url_b, None, None)
            .await
            .unwrap();
        let req_b = rx.recv().await.unwrap().to_ascii_lowercase();
        assert!(!req_b.contains("feed_a_auth"));
        assert!(!req_b.contains("leaked=1"));
        server.abort();
    }

    #[tokio::test]
    async fn feed_http_options_direct_and_custom_local_proxy_routing() {
        use crate::models::{FeedHttpFetchOptions, FeedProxyMode};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (target_addr, mut target_rx, target_server) = spawn_header_echo_server(None).await;

        // 1. Direct mode bypasses a broken global proxy and reaches 127.0.0.1 directly.
        let direct_opts = FeedHttpFetchOptions {
            proxy_mode: FeedProxyMode::Direct,
            ..Default::default()
        };
        let direct_client =
            super::build_client_for_feed_options(10, "http://127.0.0.1:1", &direct_opts).unwrap();
        let url = format!("http://{target_addr}/direct.xml");
        let fetched = super::conditional_get_with_options(
            &direct_client,
            &url,
            None,
            None,
            Some(&direct_opts),
        )
        .await
        .unwrap();
        assert!(matches!(fetched, super::Fetched::Body { .. }));
        assert!(target_rx.recv().await.unwrap().contains("GET /direct.xml"));

        // 2. Custom proxy mode routes requests to the local proxy listener.
        let proxy_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        let (proxy_tx, mut proxy_rx) = tokio::sync::mpsc::unbounded_channel();
        let proxy_server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = proxy_listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let _ = proxy_tx.send(String::from_utf8_lossy(&buf[..n]).to_string());
                let body = "<rss><channel><title>ViaProxy</title></channel></rss>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let custom_opts = FeedHttpFetchOptions {
            proxy_mode: FeedProxyMode::Custom,
            proxy_url: Some(format!("http://{proxy_addr}")),
            ..Default::default()
        };
        let proxied_client =
            super::build_client_for_feed_options(10, "none", &custom_opts).unwrap();
        let proxied_url = format!("http://{target_addr}/via-proxy.xml");
        let proxied_fetched = super::conditional_get_with_options(
            &proxied_client,
            &proxied_url,
            None,
            None,
            Some(&custom_opts),
        )
        .await
        .unwrap();
        assert!(matches!(proxied_fetched, super::Fetched::Body { .. }));
        let proxy_req = proxy_rx.recv().await.unwrap();
        assert!(proxy_req.contains(&proxied_url));

        proxy_server.abort();
        target_server.abort();
    }
}

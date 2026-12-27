//! Email newsletter ingestion (feature F5, Part B).
//!
//! Competitors offer a hosted "dedicated address" for newsletters; that needs
//! a mail server Papr — being local-first — does not run. The local-first
//! equivalent is to **poll an IMAP mailbox** the user already owns (a Gmail
//! label, a Fastmail folder, …) and turn each message into an article.
//!
//! ## Design
//!
//! A newsletter source is stored as a normal row in the `feeds` table
//! (`source_type = 'newsletter'`) so it shows up in the sidebar, carries
//! articles, and participates in retention/search exactly like an RSS feed —
//! no parallel UI is needed. Its IMAP connection details live in a dedicated
//! `newsletter_sources` table keyed by `feed_id` (see migration #10 in
//! `db.rs`). The `feed_url` of the backing feed row is a synthetic
//! `imap://user@host/folder` string purely so the `UNIQUE(feed_url)`
//! constraint stops the same mailbox being added twice — it is never fetched
//! over HTTP. The IMAP app-password is stored in that table in plaintext, the
//! same approach `freshrss_connect` takes for sync credentials (the whole DB
//! is local to the user's machine).
//!
//! ## Testability
//!
//! The email → article conversion ([`email_to_article`]) is a pure function
//! over raw RFC822 bytes, exhaustively unit-tested below. The live IMAP
//! connection ([`fetch_recent`]) is the only impure part and is isolated so
//! the parsing layer can be tested without a network or a mail account.

use crate::db::NewArticle;
use crate::error::{AppError, AppResult};
use crate::models::Enclosure;
use crate::sanitize;
use base64::Engine as _;
use lol_html::{element, rewrite_str, RewriteStrSettings};
use mail_parser::{HeaderValue, MessageParser, MimeHeaders};
use scraper::{Html, Selector};
use std::collections::HashMap;

/// Maximum raw byte size for a single `cid:` inline image (2 MiB).
const MAX_INLINE_IMAGE_BYTES: usize = 2 * 1024 * 1024;
/// Maximum cumulative raw bytes for all `cid:` inline images in one email (8 MiB).
const MAX_TOTAL_INLINE_IMAGES_BYTES: usize = 8 * 1024 * 1024;
/// Deterministic placeholder URL prefix preserved across `sanitize::sanitize`
/// and restored back to safe `data:image/...;base64,...` URIs on `img[src]`.
const CID_PLACEHOLDER_PREFIX: &str = "https://papr-cid.invalid/";

/// IMAP connection details for one polled newsletter mailbox.
#[derive(Debug, Clone)]
pub struct NewsletterConfig {
    /// IMAP server host, e.g. `imap.gmail.com`.
    pub host: String,
    /// IMAP port — almost always 993 (implicit TLS).
    pub port: u16,
    /// Login username (usually the full email address).
    pub username: String,
    /// App-specific password / token.
    pub password: String,
    /// Mailbox/folder to poll, e.g. `INBOX` or `Newsletters`.
    pub folder: String,
}

/// A converted email, ready to be persisted as an article.
pub struct ParsedEmail {
    /// The article body — sanitized HTML when the mail had an HTML part,
    /// otherwise plain text wrapped as a `<pre>` block.
    pub article: NewArticle,
}

/// Compute the dedup GUID for a parsed email (or headers-only parse):
/// `Message-ID` when present and non-empty, otherwise a deterministic hash of
/// the raw RFC822 bytes.
fn guid_from_message(msg: &mail_parser::Message<'_>, raw: &[u8]) -> String {
    msg.message_id()
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("papr-newsletter-{}", stable_hash(raw)))
}

/// Extract the dedup GUID from raw RFC822 bytes without decoding MIME bodies
/// or running HTML sanitization.
///
/// Produces the exact same `guid` as [`email_to_article`] so callers can skip
/// already-ingested or tombstoned newsletters before doing CPU-heavy HTML work.
pub fn extract_email_guid(raw: &[u8]) -> Option<String> {
    let msg = MessageParser::default().parse_headers(raw)?;
    Some(guid_from_message(&msg, raw))
}

/// Convert one raw RFC822 message into an article.
///
/// Pure and network-free. Mapping:
/// - `Subject`            → title
/// - `From` display name  → author (address used when there is no name)
/// - HTML body (or text)  → sanitized content
/// - `Date`               → `published_at` (RFC 3339); `None` when absent
/// - `Message-ID`         → guid (falls back to a content hash)
///
/// Returns `None` only when the bytes do not parse as an email at all.
pub fn email_to_article(raw: &[u8]) -> Option<ParsedEmail> {
    let msg = MessageParser::default().parse(raw)?;

    let subject = msg.subject().unwrap_or("(no subject)").trim();
    let title = if subject.is_empty() {
        "(no subject)".to_string()
    } else {
        subject.to_string()
    };

    // ── Sender: prefer the display name, fall back to the address. ──
    let author = match msg.from().and_then(|addr| addr.first()) {
        Some(a) => a
            .name()
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| a.address().unwrap_or("").trim().to_string()),
        None => "Unknown sender".to_string(),
    };

    // ── Body: a genuine HTML part wins; otherwise wrap the plain-text part.
    // `body_html` / `html_bodies` would synthesize HTML from a text-only
    // mail, so we look for a part whose decoded type is actually `Html`. ──
    let has_html_part = msg
        .html_bodies()
        .any(|p| matches!(p.body, mail_parser::PartType::Html(_)));
    let raw_html = if has_html_part {
        msg.body_html(0).map(|h| h.into_owned())
    } else {
        None
    };

    let (content_html, body_text) = if let Some(ref html) = raw_html {
        let cid_map = collect_cid_inline_images(&msg);
        let (pre_cleaned, placeholder_map) = preprocess_newsletter_html(html, &cid_map);
        let sanitized = sanitize::sanitize(&pre_cleaned, None);
        let restored = restore_cid_placeholders(&sanitized, &placeholder_map);
        let text = sanitize::html_to_text(&pre_cleaned);
        (Some(restored), text)
    } else if let Some(text) = msg.body_text(0) {
        // Plain-text newsletter: preserve its line breaks by wrapping the
        // (HTML-escaped) text in a <pre> block.
        let text = text.trim().to_string();
        let escaped = sanitize::escape_html(&text);
        (Some(format!("<pre>{escaped}</pre>")), text)
    } else {
        (None, String::new())
    };

    let url = extract_web_version_url(&msg, raw_html.as_deref());

    // ── Date → RFC 3339. `mail-parser` already decodes RFC 2822 dates. A
    // future-dated `Date:` header (clock-wrong sender, spam) would otherwise
    // pin the message to the top of the newest-first list forever, so clamp
    // it the same way the RSS path does in `parse::clamp_publish_date`. ──
    let published_at = msg
        .date()
        .map(|d| d.to_rfc3339())
        .filter(|s| !s.is_empty())
        .map(|s| match chrono::DateTime::parse_from_rfc3339(&s) {
            Ok(dt) => crate::ingestion::parse::clamp_publish_date(dt.with_timezone(&chrono::Utc))
                .to_rfc3339(),
            Err(_) => s,
        });

    // ── GUID: Message-ID is globally unique; hash the body if missing. ──
    let guid = guid_from_message(&msg, raw);

    // ── Attachments → enclosures (so podcast-style audio mails still work). ──
    let enclosures: Vec<Enclosure> = msg
        .attachments()
        .filter_map(|att| {
            let name = att.attachment_name()?;
            let mime = att.content_type().map(|c| {
                let mut t = c.ctype().to_string();
                if let Some(sub) = c.subtype() {
                    t.push('/');
                    t.push_str(sub);
                }
                t
            });
            // Emails embed attachment bytes inline; we only surface a
            // descriptive pseudo-URL (there is nothing to link to).
            Some(Enclosure {
                url: format!("cid:{name}"),
                mime_type: mime,
                length: Some(att.body.len() as i64),
            })
        })
        .collect();

    let summary = if body_text.is_empty() {
        None
    } else {
        Some(body_text.chars().take(280).collect())
    };

    let article = NewArticle {
        guid,
        url,
        title,
        author: Some(author),
        summary,
        content_html,
        body_text,
        image_url: None,
        published_at,
        enclosures,
        ..Default::default()
    };

    Some(ParsedEmail { article })
}

/// Normalize a MIME `Content-ID` by trimming whitespace, stripping surrounding
/// `<...>` angle brackets, and lowercasing for case-insensitive matching.
fn normalize_cid(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_ascii_lowercase()
}

/// Percent-decode a `cid:` target (e.g. `logo%40example.com` -> `logo@example.com`).
fn percent_decode_cid(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    if !bytes.contains(&b'%') {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut changed = false;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = (bytes[i + 1] as char).to_digit(16);
            let h2 = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (h1, h2) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                changed = true;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    if !changed {
        return None;
    }
    String::from_utf8(out).ok()
}

/// Return a canonical MIME string only for whitelisted raster image types.
/// Explicitly rejects `image/svg+xml` and all non-image parts.
fn whitelisted_inline_image_mime(part: &mail_parser::MessagePart<'_>) -> Option<&'static str> {
    let ct = part.content_type()?;
    if !ct.ctype().eq_ignore_ascii_case("image") {
        return None;
    }
    let sub = ct.subtype()?.to_ascii_lowercase();
    match sub.as_str() {
        "png" => Some("image/png"),
        "jpeg" | "jpg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg+xml" => None,
        _ => None,
    }
}

/// Collect safe `Content-ID` inline raster images from MIME parts into a map of
/// normalized CID -> `data:{mime};base64,{b64}`, enforcing per-image and total
/// byte budgets.
fn collect_cid_inline_images(msg: &mail_parser::Message<'_>) -> HashMap<String, String> {
    let mut images = HashMap::new();
    let mut total_bytes = 0usize;

    for part in &msg.parts {
        let Some(cid_raw) = part.content_id() else {
            continue;
        };
        let cid = normalize_cid(cid_raw);
        if cid.is_empty() || images.contains_key(&cid) {
            continue;
        }
        let Some(mime) = whitelisted_inline_image_mime(part) else {
            continue;
        };
        let bytes = part.contents();
        if bytes.is_empty() || bytes.len() > MAX_INLINE_IMAGE_BYTES {
            continue;
        }
        if total_bytes.saturating_add(bytes.len()) > MAX_TOTAL_INLINE_IMAGES_BYTES {
            continue;
        }
        total_bytes += bytes.len();
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        images.insert(cid, format!("data:{mime};base64,{b64}"));
    }

    images
}

/// Strip an ASCII suffix case-insensitively without slicing through a
/// multi-byte UTF-8 character.
fn strip_ascii_suffix_ci<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    let bytes = s.as_bytes();
    let suffix_bytes = suffix.as_bytes();
    if bytes.len() >= suffix_bytes.len()
        && bytes[bytes.len() - suffix_bytes.len()..].eq_ignore_ascii_case(suffix_bytes)
    {
        Some(&s[..bytes.len() - suffix_bytes.len()])
    } else {
        None
    }
}

/// Parse a numeric pixel dimension such as `"0"`, `"1"`, `"0px"`, `"1px"`.
/// Rejects percentages and non-numeric values like `"auto"`.
fn parse_px_dimension(raw: &str) -> Option<f32> {
    let mut s = raw.trim();
    if let Some(stripped) = strip_ascii_suffix_ci(s, "!important") {
        s = stripped.trim();
    }
    if let Some(stripped) = strip_ascii_suffix_ci(s, "px") {
        s = stripped.trim();
    }
    s.parse::<f32>().ok().filter(|v| v.is_finite() && *v >= 0.0)
}

fn is_tiny_dimension_attr(val: &str) -> bool {
    parse_px_dimension(val).is_some_and(|v| v <= 1.0)
}

fn has_normal_display_dimensions(width: Option<&str>, height: Option<&str>) -> bool {
    width.and_then(parse_px_dimension).is_some_and(|v| v > 1.0)
        || height.and_then(parse_px_dimension).is_some_and(|v| v > 1.0)
}

fn has_hidden_inline_style(style: &str) -> bool {
    for decl in style.split(';') {
        let Some((prop_raw, val_raw)) = decl.split_once(':') else {
            continue;
        };
        let prop = prop_raw.trim().to_ascii_lowercase();
        let mut val = val_raw.trim();
        if let Some(stripped) = strip_ascii_suffix_ci(val, "!important") {
            val = stripped.trim();
        }
        match prop.as_str() {
            "display" if val.eq_ignore_ascii_case("none") => return true,
            "visibility" if val.eq_ignore_ascii_case("hidden") => return true,
            "opacity" if val.parse::<f32>().ok().is_some_and(|v| v == 0.0) => return true,
            "width" | "height" if parse_px_dimension(val).is_some_and(|v| v <= 1.0) => return true,
            _ => {}
        }
    }
    false
}

fn is_tracking_beacon_url(src: &str) -> bool {
    let lower = src.to_ascii_lowercase();
    const BEACON_PATTERNS: &[&str] = &[
        "/wf/open",
        "/track/open",
        "list-manage.com/track/open",
        "open.substack.com/pub/",
        "mailchi.mp/track",
        "/pixel.",
        "/pixel?",
        "/pixel/",
        "tracking-pixel",
        "tracking_pixel",
        "open-pixel",
        "open_pixel",
        "pixel.gif",
        "pixel.png",
    ];
    BEACON_PATTERNS.iter().any(|p| lower.contains(p)) || lower.ends_with("/pixel")
}

/// Pre-clean newsletter HTML in a single `lol_html` pass prior to
/// `sanitize::sanitize`:
/// - Strip open-tracking pixels (1x1 attributes, hidden inline styles, and
///   known tracking beacon URLs without normal display dimensions).
/// - Rewrite valid `cid:` `img[src]` values to deterministic placeholder URLs
///   (`https://papr-cid.invalid/img-<n>`) so `ammonia` preserves the `<img>`
///   tag, and remove broken/rejected `cid:` images.
fn preprocess_newsletter_html(
    html: &str,
    cid_map: &HashMap<String, String>,
) -> (String, HashMap<String, String>) {
    let mut placeholder_map: HashMap<String, String> = HashMap::new();
    let mut cid_to_placeholder: HashMap<String, String> = HashMap::new();
    let mut next_idx = 0usize;

    let settings = RewriteStrSettings {
        element_content_handlers: vec![element!("img", |el| {
            let width = el.get_attribute("width");
            let height = el.get_attribute("height");
            let style = el.get_attribute("style");
            let src = el.get_attribute("src");

            if width.as_deref().is_some_and(is_tiny_dimension_attr)
                || height.as_deref().is_some_and(is_tiny_dimension_attr)
                || style.as_deref().is_some_and(has_hidden_inline_style)
            {
                el.remove();
                return Ok(());
            }

            if let Some(src_val) = src.as_deref() {
                let trimmed = src_val.trim();
                let bytes = trimmed.as_bytes();
                if bytes.len() >= 4 && bytes[..4].eq_ignore_ascii_case(b"cid:") {
                    let target = &trimmed[4..];
                    let norm = normalize_cid(target);
                    let resolved = cid_map.get(&norm).map(|u| (norm, u)).or_else(|| {
                        let decoded = percent_decode_cid(target)?;
                        let decoded_norm = normalize_cid(&decoded);
                        cid_map.get(&decoded_norm).map(|u| (decoded_norm, u))
                    });

                    if let Some((key, data_uri)) = resolved {
                        let placeholder = cid_to_placeholder
                            .entry(key)
                            .or_insert_with(|| {
                                let token = format!("{CID_PLACEHOLDER_PREFIX}img-{next_idx}");
                                next_idx += 1;
                                token
                            })
                            .clone();
                        placeholder_map
                            .entry(placeholder.clone())
                            .or_insert_with(|| data_uri.clone());
                        let _ = el.set_attribute("src", &placeholder);
                    } else {
                        el.remove();
                    }
                    return Ok(());
                }

                if !has_normal_display_dimensions(width.as_deref(), height.as_deref())
                    && is_tracking_beacon_url(trimmed)
                {
                    el.remove();
                }
            }

            Ok(())
        })],
        ..RewriteStrSettings::new()
    };

    match rewrite_str(html, settings) {
        Ok(rewritten) => (rewritten, placeholder_map),
        Err(_) => (html.to_string(), HashMap::new()),
    }
}

/// Restore exact `img[src]` placeholder URLs back to their `data:image/...`
/// URIs after `sanitize::sanitize` has finished. Never touches text nodes or
/// non-`img[src]` attributes.
fn restore_cid_placeholders(
    sanitized_html: &str,
    placeholder_map: &HashMap<String, String>,
) -> String {
    if placeholder_map.is_empty() {
        return sanitized_html.to_string();
    }

    let settings = RewriteStrSettings {
        element_content_handlers: vec![element!("img[src]", |el| {
            if let Some(src) = el.get_attribute("src") {
                if let Some(data_uri) = placeholder_map.get(&src) {
                    let _ = el.set_attribute("src", data_uri);
                }
            }
            Ok(())
        })],
        ..RewriteStrSettings::new()
    };

    rewrite_str(sanitized_html, settings).unwrap_or_else(|_| sanitized_html.to_string())
}

fn validate_http_url(candidate: &str) -> Option<String> {
    let cleaned = candidate
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim();
    let parsed = url::Url::parse(cleaned).ok()?;
    match parsed.scheme() {
        "http" | "https" => Some(parsed.into()),
        _ => None,
    }
}

fn extract_url_from_header_text(text: &str) -> Option<String> {
    let mut rest = text;
    while let Some(open) = rest.find('<') {
        let after_open = &rest[open + 1..];
        let Some(close) = after_open.find('>') else {
            break;
        };
        if let Some(valid) = validate_http_url(&after_open[..close]) {
            return Some(valid);
        }
        rest = &after_open[close + 1..];
    }
    validate_http_url(text)
}

fn header_value_to_http_url(value: &HeaderValue<'_>) -> Option<String> {
    match value {
        HeaderValue::Text(t) => extract_url_from_header_text(t),
        HeaderValue::TextList(list) => list.iter().find_map(|t| extract_url_from_header_text(t)),
        HeaderValue::Address(addr) => addr
            .iter()
            .filter_map(|a| a.address())
            .find_map(extract_url_from_header_text),
        _ => value.as_text().and_then(extract_url_from_header_text),
    }
}

fn is_web_version_link_text(normalized_lower: &str) -> bool {
    const PHRASES: &[&str] = &[
        "view in browser",
        "view this email in your browser",
        "view email in browser",
        "view in your browser",
        "open in browser",
        "read online",
        "read in browser",
        "view online",
        "web version",
        "read on the web",
        "view on the web",
        "read it online",
        "在浏览器中查看",
        "在网页中查看",
        "阅读原文",
        "查看原文",
        "网页版",
    ];
    PHRASES.iter().any(|p| normalized_lower.contains(p))
}

fn is_unsubscribe_link(normalized_text: &str, href_lower: &str) -> bool {
    const UNSUB_KEYWORDS: &[&str] = &[
        "unsubscribe",
        "opt-out",
        "optout",
        "manage preferences",
        "退订",
        "取消订阅",
    ];
    UNSUB_KEYWORDS
        .iter()
        .any(|kw| normalized_text.contains(kw) || href_lower.contains(kw))
}

/// Extract a web-version original URL for the newsletter using fixed priority:
/// 1. `Archived-At` header
/// 2. `List-Archive` header
/// 3. Common "View in browser" / "阅读原文" `<a>` links in the raw HTML body
fn extract_web_version_url(
    msg: &mail_parser::Message<'_>,
    raw_html: Option<&str>,
) -> Option<String> {
    for header in msg.headers() {
        if header.name().eq_ignore_ascii_case("archived-at") {
            if let Some(url) = header_value_to_http_url(header.value()) {
                return Some(url);
            }
        }
    }

    for header in msg.headers() {
        if header.name().eq_ignore_ascii_case("list-archive") {
            if let Some(url) = header_value_to_http_url(header.value()) {
                return Some(url);
            }
        }
    }

    let html = raw_html?;
    let doc = Html::parse_document(html);
    let selector = Selector::parse("a[href]").ok()?;
    for el in doc.select(&selector) {
        let Some(href) = el.value().attr("href").map(str::trim) else {
            continue;
        };
        if href.is_empty() {
            continue;
        }
        let href_lower = href.to_ascii_lowercase();
        if href_lower.starts_with("mailto:") {
            continue;
        }
        let text: String = el
            .text()
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
        if text.is_empty() || is_unsubscribe_link(&text, &href_lower) {
            continue;
        }
        if is_web_version_link_text(&text) {
            if let Some(url) = validate_http_url(href) {
                return Some(url);
            }
        }
    }

    None
}

/// A deterministic 64-bit hash, used to synthesize a guid for an email that
/// carries no `Message-ID` header (so re-polling the same mail still dedups).
fn stable_hash(bytes: &[u8]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut h);
    h.finish()
}

/// Synthetic feed URL for a newsletter source. Not fetched over HTTP — it only
/// gives the `feeds.feed_url UNIQUE` constraint a value so the same mailbox
/// cannot be added twice.
pub fn synthetic_feed_url(cfg: &NewsletterConfig) -> String {
    format!(
        "imap://{}@{}:{}/{}",
        cfg.username, cfg.host, cfg.port, cfg.folder
    )
}

// ─────────────────────────── live IMAP ───────────────────────────

/// Connect to the IMAP server over implicit TLS and return the raw RFC822
/// bytes of the most recent `limit` messages in `cfg.folder`.
///
/// This is the **only** impure function in this module. It is a synchronous,
/// blocking call (the `imap` crate is blocking) — callers must run it on a
/// blocking thread (`spawn_blocking`). Parsing the returned bytes is delegated
/// to the pure [`email_to_article`].
pub fn fetch_recent(cfg: &NewsletterConfig, limit: usize) -> AppResult<Vec<Vec<u8>>> {
    // Implicit-TLS IMAP (port 993). `imap::ClientBuilder` wraps the TLS
    // handshake; `rustls` is used so there is no OpenSSL system dependency.
    let client = imap::ClientBuilder::new(&cfg.host, cfg.port)
        .connect()
        .map_err(|e| AppError::other(format!("IMAP connect failed: {e}")))?;

    let mut session = client
        .login(&cfg.username, &cfg.password)
        .map_err(|(e, _)| AppError::other(format!("IMAP login failed: {e}")))?;

    let mailbox = session
        .select(&cfg.folder)
        .map_err(|e| AppError::other(format!("IMAP select '{}' failed: {e}", cfg.folder)))?;

    let total = mailbox.exists;
    let mut bodies: Vec<Vec<u8>> = Vec::new();
    if total > 0 {
        // Fetch the last `limit` messages by sequence number (newest tail).
        let start = total.saturating_sub(limit as u32) + 1;
        let range = format!("{start}:{total}");
        let messages = session
            .fetch(range, "RFC822")
            .map_err(|e| AppError::other(format!("IMAP fetch failed: {e}")))?;
        for msg in messages.iter() {
            if let Some(body) = msg.body() {
                bodies.push(body.to_vec());
            }
        }
    }

    let _ = session.logout();
    Ok(bodies)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A complete plain-text email.
    const PLAIN: &[u8] = b"From: Jane Doe <jane@example.com>\r\n\
Subject: Weekly digest\r\n\
Date: Tue, 15 Nov 2022 10:30:00 +0000\r\n\
Message-ID: <abc123@example.com>\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
\r\n\
Hello there, this is the body of the newsletter.\r\n";

    #[test]
    fn parses_plain_text_email() {
        let p = email_to_article(PLAIN).expect("should parse");
        assert_eq!(p.article.title, "Weekly digest");
        assert_eq!(p.article.author.as_deref(), Some("Jane Doe"));
        assert!(p.article.body_text.contains("body of the newsletter"));
        assert_eq!(p.article.guid, "abc123@example.com");
        assert!(p.article.published_at.is_some());
        // Plain text is wrapped in <pre>.
        assert!(p.article.content_html.as_deref().unwrap().contains("<pre>"));
    }

    #[test]
    fn parses_multipart_html_email() {
        let raw = b"From: News <news@site.com>\r\n\
Subject: HTML newsletter\r\n\
Date: Wed, 01 Jan 2025 12:00:00 +0000\r\n\
Message-ID: <html1@site.com>\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/alternative; boundary=\"BOUND\"\r\n\
\r\n\
--BOUND\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
\r\n\
plain fallback\r\n\
--BOUND\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<html><body><h1>Big News</h1><p>An <b>HTML</b> body.</p><script>alert(1)</script></body></html>\r\n\
--BOUND--\r\n";
        let p = email_to_article(raw).expect("should parse");
        assert_eq!(p.article.title, "HTML newsletter");
        let html = p.article.content_html.as_deref().unwrap();
        // HTML part is preferred and sanitized (no <script>).
        assert!(html.contains("Big News"));
        assert!(!html.contains("<script>"));
        // body_text is the text rendering of the HTML part.
        assert!(p.article.body_text.contains("Big News"));
        assert!(p.article.body_text.contains("HTML body"));
    }

    #[test]
    fn far_future_date_is_clamped_to_now() {
        // A `Date:` header decades in the future must not pin the message to
        // the top of the list forever — it is clamped down to ~now.
        let raw = b"From: a@b.com\r\n\
Subject: From the future\r\n\
Date: Mon, 01 Jan 2099 12:00:00 +0000\r\n\
Message-ID: <future@b.com>\r\n\
Content-Type: text/plain\r\n\
\r\n\
body\r\n";
        let p = email_to_article(raw).expect("parse");
        let published = p.article.published_at.expect("has a date");
        let parsed = chrono::DateTime::parse_from_rfc3339(&published).expect("rfc3339");
        // Clamped to roughly "now", well short of the year-2099 header.
        assert!(
            parsed.with_timezone(&chrono::Utc) < chrono::Utc::now() + chrono::Duration::days(2)
        );
    }

    #[test]
    fn missing_date_yields_none_published_at() {
        let raw = b"From: x@y.com\r\n\
Subject: No date here\r\n\
Message-ID: <nodate@y.com>\r\n\
Content-Type: text/plain\r\n\
\r\n\
body\r\n";
        let p = email_to_article(raw).expect("should parse");
        assert_eq!(p.article.published_at, None);
        assert_eq!(p.article.title, "No date here");
    }

    #[test]
    fn missing_message_id_synthesizes_stable_guid() {
        let raw = b"From: a@b.com\r\n\
Subject: No id\r\n\
Content-Type: text/plain\r\n\
\r\n\
some content\r\n";
        let p1 = email_to_article(raw).expect("parse");
        let p2 = email_to_article(raw).expect("parse");
        assert!(p1.article.guid.starts_with("papr-newsletter-"));
        // Deterministic: the same bytes always hash to the same guid.
        assert_eq!(p1.article.guid, p2.article.guid);
    }

    #[test]
    fn sender_without_display_name_uses_address() {
        let raw = b"From: bare@example.org\r\n\
Subject: Bare sender\r\n\
Content-Type: text/plain\r\n\
\r\n\
hi\r\n";
        let p = email_to_article(raw).expect("parse");
        assert_eq!(p.article.author.as_deref(), Some("bare@example.org"));
    }

    #[test]
    fn missing_subject_falls_back() {
        let raw = b"From: a@b.com\r\n\
Message-ID: <s@b.com>\r\n\
Content-Type: text/plain\r\n\
\r\n\
body\r\n";
        let p = email_to_article(raw).expect("parse");
        assert_eq!(p.article.title, "(no subject)");
    }

    #[test]
    fn encoded_word_subject_is_decoded() {
        // RFC 2047 encoded-word: "=?utf-8?B?...?=" → "Héllo"
        let raw = b"From: a@b.com\r\n\
Subject: =?utf-8?B?SMOpbGxv?=\r\n\
Message-ID: <enc@b.com>\r\n\
Content-Type: text/plain\r\n\
\r\n\
body\r\n";
        let p = email_to_article(raw).expect("parse");
        assert_eq!(p.article.title, "Héllo");
    }

    #[test]
    fn quoted_printable_body_is_decoded() {
        let raw = b"From: a@b.com\r\n\
Subject: QP body\r\n\
Message-ID: <qp@b.com>\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
Content-Transfer-Encoding: quoted-printable\r\n\
\r\n\
Caf=C3=A9 time=21\r\n";
        let p = email_to_article(raw).expect("parse");
        assert!(
            p.article.body_text.contains("Café time!"),
            "body was: {:?}",
            p.article.body_text
        );
    }

    #[test]
    fn latin1_charset_body_is_decoded() {
        // ISO-8859-1 byte 0xE9 == 'é'.
        let mut raw: Vec<u8> = b"From: a@b.com\r\n\
Subject: Latin1\r\n\
Message-ID: <l1@b.com>\r\n\
Content-Type: text/plain; charset=iso-8859-1\r\n\
\r\n\
caf"
        .to_vec();
        raw.push(0xE9);
        raw.extend_from_slice(b"\r\n");
        let p = email_to_article(&raw).expect("parse");
        assert!(
            p.article.body_text.contains("café"),
            "body was: {:?}",
            p.article.body_text
        );
    }

    #[test]
    fn html_special_chars_escaped_in_plain_wrap() {
        let raw = b"From: a@b.com\r\n\
Subject: Angle brackets\r\n\
Message-ID: <ab@b.com>\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
\r\n\
use <div> & such\r\n";
        let p = email_to_article(raw).expect("parse");
        let html = p.article.content_html.as_deref().unwrap();
        assert!(html.contains("&lt;div&gt;"));
        assert!(html.contains("&amp;"));
    }

    #[test]
    fn garbage_bytes_still_parse_as_degenerate_email() {
        // mail-parser is lenient; arbitrary bytes parse as a body-only email.
        // We only require it not to panic and to produce some article.
        let p = email_to_article(b"not really an email");
        assert!(p.is_some());
    }

    #[test]
    fn synthetic_url_is_unique_per_mailbox() {
        let cfg = NewsletterConfig {
            host: "imap.gmail.com".into(),
            port: 993,
            username: "me@gmail.com".into(),
            password: "secret".into(),
            folder: "Newsletters".into(),
        };
        assert_eq!(
            synthetic_feed_url(&cfg),
            "imap://me@gmail.com@imap.gmail.com:993/Newsletters"
        );
    }

    #[test]
    fn extract_email_guid_matches_email_to_article_without_sanitizing() {
        let html_mail = b"From: News <news@site.com>\r\n\
Subject: HTML newsletter\r\n\
Message-ID: <html-guid@site.com>\r\n\
MIME-Version: 1.0\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<html><body><p>Hello</p><img data-src=\"https://ex.com/a.jpg\"></body></html>\r\n";

        let no_id_mail = b"From: a@b.com\r\n\
Subject: No id\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<p>some content</p>\r\n";

        let degenerate = b"not really an email";

        for raw in [
            PLAIN,
            html_mail.as_slice(),
            no_id_mail.as_slice(),
            degenerate.as_slice(),
        ] {
            crate::sanitize::test_counters::reset();
            let guid = extract_email_guid(raw);
            let counts = crate::sanitize::test_counters::snapshot();
            assert_eq!(counts.sanitize, 0, "extract_email_guid must not sanitize");
            assert_eq!(
                counts.html_to_text, 0,
                "extract_email_guid must not extract text"
            );
            assert_eq!(
                counts.first_image, 0,
                "extract_email_guid must not scan images"
            );

            let full = email_to_article(raw).expect("email_to_article should parse");
            assert_eq!(
                guid.as_deref(),
                Some(full.article.guid.as_str()),
                "extract_email_guid must match email_to_article guid"
            );
        }
    }

    #[test]
    fn restores_whitelisted_cid_inline_images_and_rejects_svg_or_oversized() {
        let png_bytes = b"\x89PNG\r\n\x1a\nfake-png";
        let jpeg_bytes = b"\xff\xd8\xff\xe0fake-jpeg";
        let webp_bytes = b"RIFF\x00\x00\x00\x00WEBPfake";
        let png_b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
        let jpeg_b64 = base64::engine::general_purpose::STANDARD.encode(jpeg_bytes);
        let webp_b64 = base64::engine::general_purpose::STANDARD.encode(webp_bytes);
        let svg_b64 = base64::engine::general_purpose::STANDARD
            .encode(b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
        let big_b64 =
            base64::engine::general_purpose::STANDARD
                .encode(vec![0xABu8; MAX_INLINE_IMAGE_BYTES + 1]);

        let raw = format!(
            "From: Dispatch <hello@example.com>\r\n\
Subject: Illustrated issue\r\n\
Message-ID: <cid-test@example.com>\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/related; boundary=\"REL\"\r\n\
\r\n\
--REL\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<html><body>\
<p>Fake placeholder text: https://papr-cid.invalid/img-0</p>\
<a href=\"https://papr-cid.invalid/img-0\">keep link</a>\
<img src=\"CID:hero%40example.com\" alt=\"hero\">\
<img src=\"cid:photo@example.com\" alt=\"photo\">\
<img src=\"cid:<webp@example.com>\" alt=\"webp\">\
<img src=\"cid:evil@example.com\" alt=\"svg\">\
<img src=\"cid:huge@example.com\" alt=\"huge\">\
<img src=\"cid:missing@example.com\" alt=\"missing\">\
</body></html>\r\n\
--REL\r\n\
Content-Type: image/png\r\n\
Content-Transfer-Encoding: base64\r\n\
Content-ID: <hero@example.com>\r\n\
\r\n\
{png_b64}\r\n\
--REL\r\n\
Content-Type: image/jpeg\r\n\
Content-Transfer-Encoding: base64\r\n\
Content-ID: <photo@example.com>\r\n\
\r\n\
{jpeg_b64}\r\n\
--REL\r\n\
Content-Type: image/webp\r\n\
Content-Transfer-Encoding: base64\r\n\
Content-ID: <webp@example.com>\r\n\
\r\n\
{webp_b64}\r\n\
--REL\r\n\
Content-Type: image/svg+xml\r\n\
Content-Transfer-Encoding: base64\r\n\
Content-ID: <evil@example.com>\r\n\
\r\n\
{svg_b64}\r\n\
--REL\r\n\
Content-Type: image/png\r\n\
Content-Transfer-Encoding: base64\r\n\
Content-ID: <huge@example.com>\r\n\
\r\n\
{big_b64}\r\n\
--REL--\r\n"
        );

        let parsed = email_to_article(raw.as_bytes()).expect("should parse");
        let html = parsed.article.content_html.as_deref().unwrap();

        assert!(html.contains(&format!("data:image/png;base64,{png_b64}")));
        assert!(html.contains(&format!("data:image/jpeg;base64,{jpeg_b64}")));
        assert!(html.contains(&format!("data:image/webp;base64,{webp_b64}")));
        // Rejected SVG, oversized, and missing cid: images must be removed.
        assert!(!html.contains("image/svg+xml"));
        assert!(!html.contains("alt=\"svg\""));
        assert!(!html.contains("alt=\"huge\""));
        assert!(!html.contains("alt=\"missing\""));
        // Body text and <a> href mentioning the placeholder URL must not be rewritten.
        assert!(html.contains("Fake placeholder text: https://papr-cid.invalid/img-0"));
        assert!(html.contains("href=\"https://papr-cid.invalid/img-0\""));
    }

    #[test]
    fn strips_tracking_pixels_and_preserves_normal_images() {
        let raw = b"From: News <news@example.com>\r\n\
Subject: Pixel cleanup\r\n\
Message-ID: <pixel-test@example.com>\r\n\
MIME-Version: 1.0\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<html><body>\
<p>Readable newsletter paragraph.</p>\
<img src=\"https://cdn.example.com/hero.jpg\" width=\"640\" height=\"360\" alt=\"hero\">\
<img src=\"https://trk.example.com/a.gif\" width=\"1\" height=\"1\" alt=\"one-by-one\">\
<img src=\"https://trk.example.com/b.gif\" width=\"0px\" alt=\"zero-px\">\
<img src=\"https://trk.example.com/c.gif\" style=\"display: none;\" alt=\"display-none\">\
<img src=\"https://trk.example.com/d.gif\" style=\"visibility:hidden\" alt=\"vis-hidden\">\
<img src=\"https://trk.example.com/e.gif\" style=\"opacity: 0\" alt=\"opacity-zero\">\
<img src=\"https://trk.example.com/f.gif\" style=\"width: 1px; height: 1px\" alt=\"style-1px\">\
<img src=\"https://sendgrid.example.com/wf/open?upn=abc\" alt=\"sendgrid-open\">\
<img src=\"https://open.substack.com/pub/demo/pixel\" alt=\"substack-open\">\
<img src=\"https://us1.list-manage.com/track/open.php?u=1\" alt=\"mailchimp-open\">\
<img src=\"https://cdn.example.com/pixel-art.png\" width=\"400\" height=\"300\" alt=\"pixel-art\">\
</body></html>\r\n";

        let parsed = email_to_article(raw).expect("should parse");
        let html = parsed.article.content_html.as_deref().unwrap();

        assert!(html.contains("https://cdn.example.com/hero.jpg"));
        assert!(html.contains("https://cdn.example.com/pixel-art.png"));
        assert!(!html.contains("trk.example.com"));
        assert!(!html.contains("/wf/open"));
        assert!(!html.contains("open.substack.com/pub/"));
        assert!(!html.contains("list-manage.com/track/open"));
        assert!(parsed
            .article
            .body_text
            .contains("Readable newsletter paragraph."));
    }

    #[test]
    fn extracts_web_version_url_by_priority_and_ignores_invalid_schemes() {
        // 1. Archived-At wins over List-Archive and body link.
        let archived_at_mail = b"From: News <n@example.com>\r\n\
Subject: Priority 1\r\n\
Message-ID: <p1@example.com>\r\n\
Archived-At: <https://example.com/archive/1>\r\n\
List-Archive: <https://example.com/list>\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<p><a href=\"https://example.com/web\">View in browser</a></p>\r\n";
        let p1 = email_to_article(archived_at_mail).expect("parse p1");
        assert_eq!(
            p1.article.url.as_deref(),
            Some("https://example.com/archive/1")
        );

        // 2. List-Archive wins over body link when Archived-At is absent or non-HTTP.
        let list_archive_mail = b"From: News <n@example.com>\r\n\
Subject: Priority 2\r\n\
Message-ID: <p2@example.com>\r\n\
Archived-At: <javascript:alert(1)>\r\n\
List-Archive: <mailto:archive@example.com>, <https://example.com/list/issue-2>\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<p><a href=\"https://example.com/web\">View in browser</a></p>\r\n";
        let p2 = email_to_article(list_archive_mail).expect("parse p2");
        assert_eq!(
            p2.article.url.as_deref(),
            Some("https://example.com/list/issue-2")
        );

        // 3. Body fallback matches English and Chinese web-version links, skipping
        //    mailto:, javascript:, and unsubscribe links.
        let body_link_mail = "From: News <n@example.com>\r\n\
Subject: Priority 3\r\n\
Message-ID: <p3@example.com>\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<p><a href=\"mailto:hi@example.com\">View in browser</a></p>\
<p><a href=\"javascript:void(0)\">Read online</a></p>\
<p><a href=\"https://example.com/unsubscribe\">Unsubscribe or view in browser</a></p>\
<p><a href=\"https://example.com/zh/issue-3\">  在浏览器中查看  </a></p>\r\n";
        let p3 = email_to_article(body_link_mail.as_bytes()).expect("parse p3");
        assert_eq!(
            p3.article.url.as_deref(),
            Some("https://example.com/zh/issue-3")
        );

        // 4. Plain email without headers or links yields None.
        let p4 = email_to_article(PLAIN).expect("parse plain");
        assert_eq!(p4.article.url, None);
    }

    #[test]
    fn non_ascii_image_attributes_do_not_panic() {
        assert_eq!(parse_px_dimension("a€€€é"), None);
        assert_eq!(parse_px_dimension("1px"), Some(1.0));
        assert_eq!(parse_px_dimension("0PX !important"), Some(0.0));
        assert!(!has_hidden_inline_style("width: a€€€é"));
        assert!(has_hidden_inline_style("width: 1px !important"));

        let raw = "From: News <n@example.com>\r\n\
Subject: Unicode attrs\r\n\
Message-ID: <unicode-attrs@example.com>\r\n\
MIME-Version: 1.0\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<html><body>\
<img src=\"€é€é\" width=\"a€€€é\" alt=\"unicode-src\">\
<img src=\"cid:€é€é\" alt=\"unicode-cid\">\
</body></html>\r\n";
        let parsed = email_to_article(raw.as_bytes()).expect("should parse");
        let html = parsed.article.content_html.as_deref().unwrap();
        assert!(!html.contains("unicode-cid"));
    }
}

//! Outbound delivery for scheduled AI briefings: custom webhooks (delegated to
//! [`crate::integrations::dispatch_briefing_webhooks`]) and optional SMTP email
//! targets.
//!
//! All network I/O runs outside SQLite write transactions, enforces bounded
//! timeouts ([`crate::integrations::RULE_WEBHOOK_TIMEOUT_SECS`]), and strictly
//! redacts credentials, auth tokens, and URLs from logs and error messages.

use crate::db;
use crate::error::{AppError, AppResult};
use crate::integrations::{dispatch_briefing_webhooks, RULE_WEBHOOK_TIMEOUT_SECS};
use crate::models::{AiBriefing, BriefingDeliveryLog, BriefingSchedule, BriefingSmtpConfig};
use crate::state::AppState;
use base64::Engine as _;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;

const SMTP_SETTING_KEY: &str = "briefing_smtp";

/// Load the saved SMTP configuration from SQLite settings (or defaults if unset).
pub(crate) fn load_smtp_config(conn: &rusqlite::Connection) -> BriefingSmtpConfig {
    db::get_setting(conn, SMTP_SETTING_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Persist the SMTP configuration to SQLite settings.
pub(crate) fn save_smtp_config(
    conn: &rusqlite::Connection,
    cfg: &BriefingSmtpConfig,
) -> AppResult<()> {
    let json = serde_json::to_string(cfg)
        .map_err(|e| AppError::coded_detail("smtpConfigSaveFailed", e.to_string()))?;
    db::set_setting(conn, SMTP_SETTING_KEY, &json)
}

/// Parse a comma- or semicolon-separated recipient list into trimmed non-empty
/// email addresses (basic sanity check: must contain `@` and no CR/LF).
pub(crate) fn parse_recipients(raw: &str) -> Vec<String> {
    raw.split([',', ';', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.contains('@') && !s.contains(['\r', '\n']))
        .map(str::to_string)
        .collect()
}

/// Strip CR/LF from header fields to prevent SMTP header injection.
fn sanitize_header_value(value: &str) -> String {
    value
        .chars()
        .filter(|c| *c != '\r' && *c != '\n')
        .collect::<String>()
        .trim()
        .to_string()
}

/// Encode a `Subject` header value using RFC 2047 UTF-8 Base64 when it contains
/// any non-ASCII bytes; printable ASCII subjects are returned unchanged.
fn encode_rfc2047_subject(subject: &str) -> String {
    let clean = sanitize_header_value(subject);
    if clean.bytes().all(|b| (0x20..=0x7E).contains(&b)) {
        return clean;
    }
    // Each 45-byte UTF-8 slice encodes to at most 60 Base64 chars, keeping each
    // encoded-word (`=?UTF-8?B?...?=`) within RFC 2047's 75-character limit.
    const MAX_CHUNK_BYTES: usize = 45;
    let mut words = Vec::new();
    let mut start = 0;
    while start < clean.len() {
        let mut end = start;
        for (rel_idx, ch) in clean[start..].char_indices() {
            let next_end = start + rel_idx + ch.len_utf8();
            if next_end - start > MAX_CHUNK_BYTES && end > start {
                break;
            }
            end = next_end;
        }
        let encoded =
            base64::engine::general_purpose::STANDARD.encode(&clean.as_bytes()[start..end]);
        words.push(format!("=?UTF-8?B?{encoded}?="));
        start = end;
    }
    words.join("\r\n ")
}

/// Base64-encode UTF-8 content and wrap lines at 76 characters with CRLF per
/// RFC 2045 §6.8.
fn encode_base64_mime(content: &str) -> String {
    let encoded = base64::engine::general_purpose::STANDARD.encode(content.as_bytes());
    if encoded.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(encoded.len() + (encoded.len() / 76) * 2);
    for (idx, chunk) in encoded.as_bytes().chunks(76).enumerate() {
        if idx > 0 {
            out.push_str("\r\n");
        }
        // Base64 output is strictly ASCII.
        if let Ok(s) = std::str::from_utf8(chunk) {
            out.push_str(s);
        }
    }
    out
}

/// Escape HTML special characters for text nodes and quoted attribute values.
fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Only allow `http://`, `https://`, and `mailto:` links in rendered email HTML.
fn is_allowed_link_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
}

/// Render inline Markdown (`**bold**`, `*italic*`, `` `code` ``, `[text](url)`)
/// to escaped HTML with inline styles and strict URL scheme allowlisting.
fn render_inline_markdown(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 32);
    let bytes = input.as_bytes();
    let mut i = 0;

    while i < input.len() {
        let rest = &input[i..];

        // 1. Inline code: `...`
        if bytes[i] == b'`' {
            if let Some(rel_end) = rest[1..].find('`') {
                if rel_end > 0 {
                    let code_inner = &rest[1..1 + rel_end];
                    out.push_str(
                        "<code style=\"font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px;background-color:#f1ede5;color:#1c1c16;padding:1px 5px;border-radius:4px;\">",
                    );
                    out.push_str(&escape_html(code_inner));
                    out.push_str("</code>");
                    i += rel_end + 2;
                    continue;
                }
            }
        }

        // 2. Bold: **...**
        if let Some(after_bold) = rest.strip_prefix("**") {
            if let Some(rel_end) = after_bold.find("**") {
                if rel_end > 0 {
                    let bold_inner = &after_bold[..rel_end];
                    out.push_str("<strong style=\"font-weight:600;color:#1c1c16;\">");
                    out.push_str(&render_inline_markdown(bold_inner));
                    out.push_str("</strong>");
                    i += rel_end + 4;
                    continue;
                }
            }
            // Unclosed `**`: emit both asterisks literally so the second `*` is
            // not misinterpreted as an opening italic delimiter.
            out.push_str("**");
            i += 2;
            continue;
        }

        // 3. Italic: *...* (single asterisk, not followed by whitespace or '*')
        if bytes[i] == b'*' && !rest.starts_with("**") {
            let after_star = &rest[1..];
            if !after_star.is_empty() && !after_star.starts_with(char::is_whitespace) {
                if let Some(rel_end) = after_star.find('*') {
                    let italic_inner = &after_star[..rel_end];
                    if !italic_inner.is_empty() && !italic_inner.ends_with(char::is_whitespace) {
                        out.push_str("<em style=\"font-style:italic;\">");
                        out.push_str(&render_inline_markdown(italic_inner));
                        out.push_str("</em>");
                        i += rel_end + 2;
                        continue;
                    }
                }
            }
        }

        // 4. Link: [label](url)
        if bytes[i] == b'[' {
            if let Some(close_bracket) = rest[1..].find(']') {
                let after_bracket = &rest[1 + close_bracket + 1..];
                if let Some(after_paren) = after_bracket.strip_prefix('(') {
                    if let Some(close_paren) = after_paren.find(')') {
                        let label = &rest[1..1 + close_bracket];
                        let url = after_paren[..close_paren].trim();
                        if !label.is_empty() && !url.is_empty() && !url.contains(['\r', '\n']) {
                            if is_allowed_link_url(url) {
                                out.push_str("<a href=\"");
                                out.push_str(&escape_html(url));
                                out.push_str(
                                    "\" style=\"color:#ae4f30;text-decoration:underline;text-underline-offset:3px;word-break:break-word;\">",
                                );
                                out.push_str(&render_inline_markdown(label));
                                out.push_str("</a>");
                            } else {
                                // Disallowed protocol (e.g. javascript:, data:) degrades to plain text.
                                out.push_str(&escape_html(label));
                            }
                            i += 1 + close_bracket + 1 + 1 + close_paren + 1;
                            continue;
                        }
                    }
                }
            }
        }

        // Default: consume one UTF-8 character safely and HTML-escape it.
        if let Some(ch) = rest.chars().next() {
            match ch {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                '"' => out.push_str("&quot;"),
                '\'' => out.push_str("&#39;"),
                _ => out.push(ch),
            }
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    out
}

fn is_horizontal_rule(trimmed: &str) -> bool {
    let mut marker: Option<char> = None;
    let mut count = 0usize;
    for ch in trimmed.chars() {
        if ch == ' ' || ch == '\t' {
            continue;
        }
        if matches!(ch, '-' | '*' | '_') {
            match marker {
                Some(m) if m != ch => return false,
                None => marker = Some(ch),
                _ => {}
            }
            count += 1;
        } else {
            return false;
        }
    }
    count >= 3
}

fn strip_ordered_list_prefix(trimmed: &str) -> Option<&str> {
    let dot_idx = trimmed.find(". ")?;
    if dot_idx == 0 {
        return None;
    }
    if trimmed[..dot_idx].bytes().all(|b| b.is_ascii_digit()) {
        Some(&trimmed[dot_idx + 2..])
    } else {
        None
    }
}

/// Render a Markdown AI briefing into a responsive, inline-CSS Papr warm-paper
/// HTML email (`#fdf9f0` paper card, `#1c1c16` ink text, `#ae4f30` terracotta
/// accent) with zero external dependencies and strict HTML escaping.
pub(crate) fn render_briefing_markdown_to_html(
    title: &str,
    scope_label: &str,
    markdown: &str,
) -> String {
    #[derive(PartialEq, Eq)]
    enum ListKind {
        None,
        Unordered,
        Ordered,
    }

    let mut body = String::with_capacity(markdown.len() * 2 + 512);
    let mut list_kind = ListKind::None;
    let mut paragraph_lines: Vec<&str> = Vec::new();
    let mut quote_lines: Vec<&str> = Vec::new();

    let flush_paragraph = |out: &mut String, lines: &mut Vec<&str>| {
        if lines.is_empty() {
            return;
        }
        out.push_str(
            "<p style=\"font-size:15px;line-height:1.7;color:#1c1c16;margin:0 0 14px 0;\">",
        );
        for (idx, line) in lines.iter().enumerate() {
            if idx > 0 {
                out.push_str("<br>");
            }
            out.push_str(&render_inline_markdown(line));
        }
        out.push_str("</p>");
        lines.clear();
    };

    let flush_quote = |out: &mut String, lines: &mut Vec<&str>| {
        if lines.is_empty() {
            return;
        }
        out.push_str(
            "<blockquote style=\"margin:16px 0;padding:6px 0 6px 16px;border-left:3px solid #ae4f30;color:#56423d;font-size:15px;line-height:1.7;\">",
        );
        for (idx, line) in lines.iter().enumerate() {
            if idx > 0 {
                out.push_str("<br>");
            }
            out.push_str(&render_inline_markdown(line));
        }
        out.push_str("</blockquote>");
        lines.clear();
    };

    let close_list = |out: &mut String, kind: &mut ListKind| match kind {
        ListKind::Unordered => {
            out.push_str("</ul>");
            *kind = ListKind::None;
        }
        ListKind::Ordered => {
            out.push_str("</ol>");
            *kind = ListKind::None;
        }
        ListKind::None => {}
    };

    for raw_line in markdown.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            flush_paragraph(&mut body, &mut paragraph_lines);
            flush_quote(&mut body, &mut quote_lines);
            close_list(&mut body, &mut list_kind);
            continue;
        }

        if is_horizontal_rule(trimmed) {
            flush_paragraph(&mut body, &mut paragraph_lines);
            flush_quote(&mut body, &mut quote_lines);
            close_list(&mut body, &mut list_kind);
            body.push_str("<hr style=\"border:0;border-top:1px solid #e6e2d9;margin:24px 0;\">");
            continue;
        }

        if let Some(heading) = trimmed
            .strip_prefix("### ")
            .or_else(|| trimmed.strip_prefix("#### "))
        {
            flush_paragraph(&mut body, &mut paragraph_lines);
            flush_quote(&mut body, &mut quote_lines);
            close_list(&mut body, &mut list_kind);
            body.push_str(
                "<h3 style=\"font-family:Georgia,'Noto Serif SC','Songti SC',serif;font-size:18px;line-height:26px;font-weight:600;color:#1c1c16;margin:22px 0 8px 0;\">",
            );
            body.push_str(&render_inline_markdown(heading.trim()));
            body.push_str("</h3>");
            continue;
        }

        if let Some(heading) = trimmed.strip_prefix("## ") {
            flush_paragraph(&mut body, &mut paragraph_lines);
            flush_quote(&mut body, &mut quote_lines);
            close_list(&mut body, &mut list_kind);
            body.push_str(
                "<h2 style=\"font-size:16px;line-height:24px;font-weight:600;color:#1c1c16;margin:28px 0 14px 0;padding-bottom:6px;border-bottom:1px solid #ece8df;\">",
            );
            body.push_str(&render_inline_markdown(heading.trim()));
            body.push_str("</h2>");
            continue;
        }

        if let Some(heading) = trimmed.strip_prefix("# ") {
            flush_paragraph(&mut body, &mut paragraph_lines);
            flush_quote(&mut body, &mut quote_lines);
            close_list(&mut body, &mut list_kind);
            body.push_str(
                "<h1 style=\"font-family:Georgia,'Noto Serif SC','Songti SC',serif;font-size:21px;line-height:30px;font-weight:600;color:#1c1c16;margin:24px 0 14px 0;\">",
            );
            body.push_str(&render_inline_markdown(heading.trim()));
            body.push_str("</h1>");
            continue;
        }

        if let Some(quote) = trimmed.strip_prefix('>') {
            flush_paragraph(&mut body, &mut paragraph_lines);
            close_list(&mut body, &mut list_kind);
            quote_lines.push(quote.trim());
            continue;
        }

        if let Some(item) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("+ "))
        {
            flush_paragraph(&mut body, &mut paragraph_lines);
            flush_quote(&mut body, &mut quote_lines);
            if list_kind != ListKind::Unordered {
                close_list(&mut body, &mut list_kind);
                body.push_str("<ul style=\"margin:0 0 16px 0;padding-left:20px;color:#1c1c16;\">");
                list_kind = ListKind::Unordered;
            }
            body.push_str("<li style=\"font-size:15px;line-height:1.7;margin:0 0 10px 0;\">");
            body.push_str(&render_inline_markdown(item.trim()));
            body.push_str("</li>");
            continue;
        }

        if let Some(item) = strip_ordered_list_prefix(trimmed) {
            flush_paragraph(&mut body, &mut paragraph_lines);
            flush_quote(&mut body, &mut quote_lines);
            if list_kind != ListKind::Ordered {
                close_list(&mut body, &mut list_kind);
                body.push_str("<ol style=\"margin:0 0 16px 0;padding-left:22px;color:#1c1c16;\">");
                list_kind = ListKind::Ordered;
            }
            body.push_str("<li style=\"font-size:15px;line-height:1.7;margin:0 0 10px 0;\">");
            body.push_str(&render_inline_markdown(item.trim()));
            body.push_str("</li>");
            continue;
        }

        flush_quote(&mut body, &mut quote_lines);
        close_list(&mut body, &mut list_kind);
        paragraph_lines.push(trimmed);
    }

    flush_paragraph(&mut body, &mut paragraph_lines);
    flush_quote(&mut body, &mut quote_lines);
    close_list(&mut body, &mut list_kind);

    let escaped_title = escape_html(title.trim());
    let scope_badge = if scope_label.trim().is_empty() {
        String::new()
    } else {
        format!(
            "<td align=\"right\" valign=\"middle\"><span style=\"display:inline-block;font-size:11px;line-height:16px;font-weight:500;color:#625e57;background-color:#ece8df;padding:4px 10px;border-radius:9999px;\">{}</span></td>",
            escape_html(scope_label.trim())
        )
    };

    format!(
        "<!DOCTYPE html>\
<html lang=\"zh-CN\">\
<head>\
<meta charset=\"utf-8\">\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1.0\">\
<title>{escaped_title}</title>\
</head>\
<body style=\"margin:0;padding:0;background-color:#f1ede5;color:#1c1c16;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Noto Sans SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;-webkit-font-smoothing:antialiased;\">\
<div style=\"width:100%;background-color:#f1ede5;padding:28px 12px;box-sizing:border-box;\">\
<div style=\"max-width:640px;margin:0 auto;background-color:#fdf9f0;border:1px solid #e6e2d9;border-radius:10px;padding:36px 36px 32px 36px;box-sizing:border-box;\">\
<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" border=\"0\" style=\"margin-bottom:16px;\">\
<tr>\
<td align=\"left\" valign=\"middle\"><span style=\"font-size:12px;line-height:16px;font-weight:600;letter-spacing:0.06em;color:#ae4f30;\">Papr · AI 简报</span></td>\
{scope_badge}\
</tr>\
</table>\
<h1 style=\"font-family:Georgia,'Noto Serif SC','Songti SC',serif;font-size:24px;line-height:34px;font-weight:600;color:#1c1c16;margin:0 0 22px 0;\">{escaped_title}</h1>\
<hr style=\"border:0;border-top:1px solid #e6e2d9;margin:0 0 24px 0;\">\
{body}\
</div>\
<div style=\"max-width:640px;margin:20px auto 0 auto;text-align:center;font-size:12px;line-height:18px;color:#625e57;\">\
由本地 Papr 定时简报生成 · 保留纯文本降级兼容\
</div>\
</div>\
</body>\
</html>"
    )
}

/// Build an RFC 2046 `multipart/alternative` MIME email message containing
/// Base64-encoded UTF-8 `text/plain` and `text/html` parts plus an RFC 2047
/// encoded `Subject` header.
fn build_mime_message(
    from: &str,
    to_header: &str,
    subject: &str,
    date: &str,
    plain_body: &str,
    html_body: &str,
    boundary: &str,
) -> String {
    let encoded_subject = encode_rfc2047_subject(subject);
    let plain_b64 = encode_base64_mime(plain_body);
    let html_b64 = encode_base64_mime(html_body);
    format!(
        "From: {from}\r\n\
         To: {to_header}\r\n\
         Subject: {encoded_subject}\r\n\
         Date: {date}\r\n\
         MIME-Version: 1.0\r\n\
         Content-Type: multipart/alternative; boundary=\"{boundary}\"\r\n\
         \r\n\
         --{boundary}\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\
         Content-Transfer-Encoding: base64\r\n\
         \r\n\
         {plain_b64}\r\n\
         --{boundary}\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Transfer-Encoding: base64\r\n\
         \r\n\
         {html_b64}\r\n\
         --{boundary}--\r\n"
    )
}

/// Build a redacted structured error for SMTP failures — never includes password,
/// username, or auth payloads.
fn redact_smtp_error(stage: &str, code: Option<u16>) -> AppError {
    match code {
        Some(c) => AppError::coded_detail("smtpCommandRejected", format!("{stage} ({c})")),
        None => AppError::coded_detail("smtpCommandFailed", stage),
    }
}

/// Build a rustls `ClientConfig` using the OS native trust store.
fn build_tls_config() -> AppResult<Arc<ClientConfig>> {
    let mut roots = RootCertStore::empty();
    let native = rustls_native_certs::load_native_certs();
    for cert in native.certs {
        let _ = roots.add(cert);
    }
    // rustls 0.23.48 deprecated `ring::default_provider()` due to lack of
    // post-quantum key exchange; keep `ring` here to avoid pulling `aws-lc-rs`
    // (CMake/NASM build dependency) into desktop builds.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| AppError::code("smtpTlsInitFailed"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(config))
}

/// Read one (possibly multi-line) SMTP server response and return its 3-digit
/// status code.
async fn read_smtp_code<R: AsyncRead + Unpin>(reader: &mut BufReader<R>) -> AppResult<u16> {
    let mut line = String::new();
    let mut last_code: Option<u16> = None;
    for _ in 0..64 {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|_| AppError::code("smtpReadFailed"))?;
        if n == 0 {
            return Err(AppError::code("smtpConnectionClosed"));
        }
        let bytes = line.as_bytes();
        if bytes.len() < 3 {
            return Err(AppError::code("smtpMalformedResponse"));
        }
        let code_str = std::str::from_utf8(&bytes[..3])
            .map_err(|_| AppError::code("smtpMalformedResponse"))?;
        let code: u16 = code_str
            .parse()
            .map_err(|_| AppError::code("smtpMalformedResponse"))?;
        last_code = Some(code);
        // Multi-line responses have '-' at byte 3; final line has ' ' or EOL.
        if bytes.get(3) != Some(&b'-') {
            break;
        }
    }
    last_code.ok_or_else(|| AppError::code("smtpEmptyResponse"))
}

async fn send_cmd<S: AsyncRead + AsyncWrite + Unpin>(
    reader: &mut BufReader<S>,
    cmd: &str,
    stage: &str,
    expected_prefix: u16,
) -> AppResult<u16> {
    reader
        .get_mut()
        .write_all(cmd.as_bytes())
        .await
        .map_err(|_| redact_smtp_error(stage, None))?;
    reader
        .get_mut()
        .write_all(b"\r\n")
        .await
        .map_err(|_| redact_smtp_error(stage, None))?;
    reader
        .get_mut()
        .flush()
        .await
        .map_err(|_| redact_smtp_error(stage, None))?;
    let code = read_smtp_code(reader).await?;
    if code / 100 != expected_prefix {
        return Err(redact_smtp_error(stage, Some(code)));
    }
    Ok(code)
}

/// Dot-stuff an RFC 5321 message body so lines starting with `.` are escaped.
fn dot_stuff(body: &str) -> String {
    let mut out = String::with_capacity(body.len() + 32);
    for line in body.split('\n') {
        let clean = line.strip_suffix('\r').unwrap_or(line);
        if clean.starts_with('.') {
            out.push('.');
        }
        out.push_str(clean);
        out.push_str("\r\n");
    }
    out
}

/// Complete an SMTP conversation after the transport (plain or TLS) is ready.
async fn run_smtp_session<S: AsyncRead + AsyncWrite + Unpin>(
    mut reader: BufReader<S>,
    cfg: &BriefingSmtpConfig,
    recipients: &[String],
    subject: &str,
    plain_body: &str,
    html_body: &str,
    expect_greeting: bool,
) -> AppResult<()> {
    if expect_greeting {
        let code = read_smtp_code(&mut reader).await?;
        if code != 220 {
            return Err(redact_smtp_error("greeting", Some(code)));
        }
    }

    send_cmd(&mut reader, "EHLO papr.local", "EHLO", 2).await?;

    if !cfg.username.trim().is_empty() {
        // AUTH PLAIN \0user\0pass (base64). Never log this string!
        let mut raw_auth = Vec::new();
        raw_auth.push(0);
        raw_auth.extend_from_slice(cfg.username.trim().as_bytes());
        raw_auth.push(0);
        raw_auth.extend_from_slice(cfg.password.as_bytes());
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw_auth);
        let auth_cmd = format!("AUTH PLAIN {encoded}");
        let code = send_cmd(&mut reader, &auth_cmd, "auth", 2).await?;
        if code != 235 {
            return Err(redact_smtp_error("auth", Some(code)));
        }
    }

    let from = sanitize_header_value(if cfg.from.trim().is_empty() {
        cfg.username.trim()
    } else {
        cfg.from.trim()
    });
    if !from.contains('@') {
        return Err(AppError::code("smtpInvalidSender"));
    }

    send_cmd(&mut reader, &format!("MAIL FROM:<{from}>"), "MAIL FROM", 2).await?;
    for rcpt in recipients {
        let clean_rcpt = sanitize_header_value(rcpt);
        send_cmd(
            &mut reader,
            &format!("RCPT TO:<{clean_rcpt}>"),
            "RCPT TO",
            2,
        )
        .await?;
    }

    if !recipients.is_empty() {
        send_cmd(&mut reader, "DATA", "DATA", 3).await?;
        let to_header = recipients
            .iter()
            .map(|r| sanitize_header_value(r))
            .collect::<Vec<_>>()
            .join(", ");
        let now = chrono::Utc::now();
        let date = now.to_rfc2822();
        let boundary = format!(
            "----=_PaprBriefing_{}",
            now.timestamp_nanos_opt()
                .unwrap_or_else(|| now.timestamp_micros())
        );
        let mime = build_mime_message(
            &from, &to_header, subject, &date, plain_body, html_body, &boundary,
        );
        let message = format!("{}\r\n.\r\n", dot_stuff(&mime));
        reader
            .get_mut()
            .write_all(message.as_bytes())
            .await
            .map_err(|_| redact_smtp_error("DATA", None))?;
        reader
            .get_mut()
            .flush()
            .await
            .map_err(|_| redact_smtp_error("DATA", None))?;
        let code = read_smtp_code(&mut reader).await?;
        if code / 100 != 2 {
            return Err(redact_smtp_error("DATA", Some(code)));
        }
    }

    let _ = send_cmd(&mut reader, "QUIT", "QUIT", 2).await;
    Ok(())
}

/// Send an email over SMTP using implicit TLS, STARTTLS, or plain TCP.
pub(crate) async fn send_smtp_message(
    cfg: &BriefingSmtpConfig,
    recipients: &[String],
    subject: &str,
    plain_body: &str,
    html_body: &str,
) -> AppResult<()> {
    let host = cfg.host.trim();
    if host.is_empty() || cfg.port == 0 {
        return Err(AppError::code("smtpNotConfigured"));
    }
    if recipients.is_empty() {
        return Err(AppError::code("smtpNoRecipients"));
    }

    let addr = format!("{host}:{}", cfg.port);
    let stream = TcpStream::connect(&addr)
        .await
        .map_err(|_| AppError::code("smtpConnectionFailed"))?;

    if cfg.use_tls {
        let tls_cfg = build_tls_config()?;
        let server_name = ServerName::try_from(host.to_string())
            .map_err(|_| AppError::code("smtpInvalidTlsHost"))?;
        let connector = TlsConnector::from(tls_cfg);
        let tls_stream = connector
            .connect(server_name, stream)
            .await
            .map_err(|_| AppError::code("smtpTlsHandshakeFailed"))?;
        return run_smtp_session(
            BufReader::new(tls_stream),
            cfg,
            recipients,
            subject,
            plain_body,
            html_body,
            true,
        )
        .await;
    }

    if cfg.starttls {
        let mut reader = BufReader::new(stream);
        let code = read_smtp_code(&mut reader).await?;
        if code != 220 {
            return Err(redact_smtp_error("greeting", Some(code)));
        }
        send_cmd(&mut reader, "EHLO papr.local", "EHLO", 2).await?;
        send_cmd(&mut reader, "STARTTLS", "STARTTLS", 2).await?;
        let raw_stream = reader.into_inner();
        let tls_cfg = build_tls_config()?;
        let server_name = ServerName::try_from(host.to_string())
            .map_err(|_| AppError::code("smtpInvalidTlsHost"))?;
        let connector = TlsConnector::from(tls_cfg);
        let tls_stream = connector
            .connect(server_name, raw_stream)
            .await
            .map_err(|_| AppError::code("smtpStarttlsHandshakeFailed"))?;
        return run_smtp_session(
            BufReader::new(tls_stream),
            cfg,
            recipients,
            subject,
            plain_body,
            html_body,
            false,
        )
        .await;
    }

    run_smtp_session(
        BufReader::new(stream),
        cfg,
        recipients,
        subject,
        plain_body,
        html_body,
        true,
    )
    .await
}

/// Test SMTP settings by sending a short test message to the configured `from`
/// address (or explicit `test_to` recipient) with bounded timeout.
pub(crate) async fn test_briefing_smtp(
    cfg: &BriefingSmtpConfig,
    test_to: Option<&str>,
) -> AppResult<()> {
    let target = test_to
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if cfg.from.trim().is_empty() {
                cfg.username.trim()
            } else {
                cfg.from.trim()
            }
        });
    let recipients = parse_recipients(target);
    let subject = "Papr · SMTP delivery test";
    let plain_body = "Your Papr briefing email delivery configuration is working.";
    let html_body = render_briefing_markdown_to_html(subject, "SMTP Test", plain_body);
    tokio::time::timeout(
        Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS),
        send_smtp_message(cfg, &recipients, subject, plain_body, &html_body),
    )
    .await
    .map_err(|_| AppError::coded_detail("smtpTimeout", format!("{RULE_WEBHOOK_TIMEOUT_SECS}s")))?
}

/// Partition `schedule.webhook_ids` into custom webhook IDs (no `im:` prefix)
/// and native IM channel IDs (`im:<channel_id>`, with the prefix stripped).
pub(crate) fn split_delivery_targets(webhook_ids: &[String]) -> (Vec<String>, Vec<String>) {
    let mut custom_webhook_ids = Vec::new();
    let mut im_channel_ids = Vec::new();
    for raw in webhook_ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(im_id) = trimmed.strip_prefix(crate::briefing_channels::IM_CHANNEL_ID_PREFIX) {
            let im_id = im_id.trim();
            if !im_id.is_empty() {
                im_channel_ids.push(im_id.to_string());
            }
        } else {
            custom_webhook_ids.push(trimmed.to_string());
        }
    }
    (custom_webhook_ids, im_channel_ids)
}

/// Dispatch a generated briefing to all configured outbound channels (custom
/// webhooks + native IM channels + optional SMTP email) outside any SQLite
/// write transaction.
pub(crate) async fn dispatch_briefing_deliveries(
    app: &AppHandle,
    schedule: &BriefingSchedule,
    briefing: &AiBriefing,
) -> Vec<BriefingDeliveryLog> {
    let (custom_webhook_ids, im_channel_ids) = split_delivery_targets(&schedule.webhook_ids);
    let mut logs = dispatch_briefing_webhooks(app, briefing, &custom_webhook_ids).await;
    if !im_channel_ids.is_empty() {
        let im_logs =
            crate::briefing_channels::dispatch_briefing_im_channels(app, briefing, &im_channel_ids)
                .await;
        logs.extend(im_logs);
    }

    let recipients = parse_recipients(&schedule.email_to);
    if !recipients.is_empty() {
        let state = app.state::<AppState>();
        let smtp_cfg = state.db.read(load_smtp_config).await;
        let delivered_at = chrono::Utc::now().to_rfc3339();
        let target_label = recipients.join(", ");
        if !smtp_cfg.enabled {
            logs.push(BriefingDeliveryLog {
                channel: "email".to_string(),
                target_id: "smtp".to_string(),
                target_label,
                status: "error".to_string(),
                error: Some(AppError::code("smtpDisabled").to_string()),
                delivered_at,
            });
        } else {
            let subject = format!("Papr Briefing: {}", briefing.title);
            let scope_badge = format!(
                "{} · {}d · {} articles",
                briefing.scope_label, briefing.days, briefing.article_count
            );
            let plain_body = format!(
                "{}\nScope: {} ({}d, {} articles)\n\n{}",
                briefing.title,
                briefing.scope_label,
                briefing.days,
                briefing.article_count,
                briefing.content
            );
            let html_body =
                render_briefing_markdown_to_html(&briefing.title, &scope_badge, &briefing.content);
            let res = tokio::time::timeout(
                Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS),
                send_smtp_message(&smtp_cfg, &recipients, &subject, &plain_body, &html_body),
            )
            .await;
            let delivered_at = chrono::Utc::now().to_rfc3339();
            match res {
                Ok(Ok(())) => logs.push(BriefingDeliveryLog {
                    channel: "email".to_string(),
                    target_id: "smtp".to_string(),
                    target_label,
                    status: "ok".to_string(),
                    error: None,
                    delivered_at,
                }),
                Ok(Err(e)) => {
                    log::warn!("briefing email delivery failed: {e}");
                    logs.push(BriefingDeliveryLog {
                        channel: "email".to_string(),
                        target_id: "smtp".to_string(),
                        target_label,
                        status: "error".to_string(),
                        error: Some(e.to_string()),
                        delivered_at,
                    });
                }
                Err(_) => {
                    let err = AppError::coded_detail(
                        "smtpTimeout",
                        format!("{RULE_WEBHOOK_TIMEOUT_SECS}s"),
                    );
                    log::warn!("briefing email delivery: {err}");
                    logs.push(BriefingDeliveryLog {
                        channel: "email".to_string(),
                        target_id: "smtp".to_string(),
                        target_label,
                        status: "error".to_string(),
                        error: Some(err.to_string()),
                        delivered_at,
                    });
                }
            }
        }
    }

    logs
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn parse_recipients_filters_invalid_and_splits_delimiters() {
        let out = parse_recipients("alice@example.com, bob@example.org; invalid; \n carol@test.io");
        assert_eq!(
            out,
            vec!["alice@example.com", "bob@example.org", "carol@test.io"]
        );
    }

    #[test]
    fn dot_stuff_escapes_leading_dots() {
        assert_eq!(
            dot_stuff("hello\n.dot\nworld"),
            "hello\r\n..dot\r\nworld\r\n"
        );
    }

    #[tokio::test]
    async fn send_smtp_message_delivers_and_redacts_auth_on_failure() {
        // Spin up a minimal loopback mock SMTP server that accepts AUTH PLAIN
        // and records the DATA payload.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            reader
                .get_mut()
                .write_all(b"220 mock.local ESMTP\r\n")
                .await
                .unwrap();

            let mut received = Vec::new();
            let mut in_data = false;
            let mut line = String::new();
            loop {
                line.clear();
                let n = reader.read_line(&mut line).await.unwrap();
                if n == 0 {
                    break;
                }
                if in_data {
                    if line == ".\r\n" {
                        in_data = false;
                        reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
                    } else {
                        received.push(line.clone());
                    }
                    continue;
                }
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    reader
                        .get_mut()
                        .write_all(b"250-mock.local\r\n250 AUTH PLAIN\r\n")
                        .await
                        .unwrap();
                } else if upper.starts_with("AUTH PLAIN") {
                    reader
                        .get_mut()
                        .write_all(b"235 Auth OK\r\n")
                        .await
                        .unwrap();
                } else if upper.starts_with("MAIL FROM") || upper.starts_with("RCPT TO") {
                    reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
                } else if upper.starts_with("DATA") {
                    in_data = true;
                    reader
                        .get_mut()
                        .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                        .await
                        .unwrap();
                } else if upper.starts_with("QUIT") {
                    reader.get_mut().write_all(b"221 Bye\r\n").await.unwrap();
                    break;
                }
            }
            received.join("")
        });

        let cfg = BriefingSmtpConfig {
            enabled: true,
            host: "127.0.0.1".to_string(),
            port,
            username: "bot@example.com".to_string(),
            password: "super-secret-password".to_string(),
            from: "bot@example.com".to_string(),
            use_tls: false,
            starttls: false,
        };
        let plain_body = "## Top Stories\n- Item 1";
        let html_body =
            render_briefing_markdown_to_html("Morning Digest", "Unread · 1d", plain_body);
        send_smtp_message(
            &cfg,
            &["reader@example.com".to_string()],
            "Morning Digest",
            plain_body,
            &html_body,
        )
        .await
        .expect("mock SMTP delivery should succeed");

        let data = server.await.unwrap();
        assert!(data.contains("Subject: Morning Digest\r\n"));
        assert!(data.contains("Content-Type: multipart/alternative; boundary=\""));
        assert!(data.contains("Content-Type: text/plain; charset=utf-8\r\n"));
        assert!(data.contains("Content-Type: text/html; charset=utf-8\r\n"));
        assert!(data.contains("Content-Transfer-Encoding: base64\r\n"));
        assert!(data.contains(&encode_base64_mime(plain_body)));
        assert!(data.contains(&encode_base64_mime(&html_body)));
    }

    #[tokio::test]
    async fn smtp_auth_error_never_leaks_credentials() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            reader
                .get_mut()
                .write_all(b"220 mock.local ESMTP\r\n")
                .await
                .unwrap();
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).await.unwrap() == 0 {
                    break;
                }
                if line.to_ascii_uppercase().starts_with("EHLO") {
                    reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
                } else if line.to_ascii_uppercase().starts_with("AUTH") {
                    reader
                        .get_mut()
                        .write_all(b"535 Authentication failed\r\n")
                        .await
                        .unwrap();
                    break;
                }
            }
        });

        let cfg = BriefingSmtpConfig {
            enabled: true,
            host: "127.0.0.1".to_string(),
            port,
            username: "secret-user@example.com".to_string(),
            password: "super-secret-password-999".to_string(),
            from: "secret-user@example.com".to_string(),
            use_tls: false,
            starttls: false,
        };
        let err = send_smtp_message(
            &cfg,
            &["reader@example.com".to_string()],
            "Test",
            "Body",
            "<p>Body</p>",
        )
        .await
        .expect_err("auth should fail");
        let msg = err.to_string();
        assert!(msg.contains("535"), "expected status code in {msg}");
        assert!(!msg.contains("super-secret-password-999"));
        assert!(!msg.contains("secret-user@example.com"));
    }

    #[test]
    fn render_briefing_markdown_to_html_formats_structures_and_papr_palette() {
        let md = "\
## 核心要点
- **推理突破**：详情见 [基准报告](https://example.com/report?a=1&b=2) 与 `llama.cpp`
- *端侧隐私*：联系 [编辑部](mailto:editor@example.com)

> 本地优先阅读器让信息流回归宁静。

---

### 精选深度阅读
1. 第一篇深度分析
2. 第二篇综述

普通段落内容。";

        let html = render_briefing_markdown_to_html("今日科技早报", "过去 24 小时 · 18 篇", md);
        assert!(html.contains("#fdf9f0"));
        assert!(html.contains("#1c1c16"));
        assert!(html.contains("#ae4f30"));
        assert!(html.contains("Papr · AI 简报"));
        assert!(html.contains("过去 24 小时 · 18 篇"));
        assert!(html.contains("由本地 Papr 定时简报生成"));
        assert!(html.contains("<h2 "));
        assert!(html.contains("<h3 "));
        assert!(html.contains("<ul "));
        assert!(html.contains("<ol "));
        assert!(html.contains("<blockquote "));
        assert!(html.contains("<hr "));
        assert!(html.contains("<strong "));
        assert!(html.contains("<em "));
        assert!(html.contains("<code "));
        assert!(html.contains("href=\"https://example.com/report?a=1&amp;b=2\""));
        assert!(html.contains("href=\"mailto:editor@example.com\""));
    }

    #[test]
    fn render_briefing_markdown_to_html_escapes_html_and_filters_unsafe_links() {
        let md = "\
<script>alert('xss')</script>
- [点击](javascript:alert(1))
- [数据](data:text/html,<script>evil()</script>)
- [安全](https://safe.example.com/path?x=\"1\"&y='2')
- 未闭合 **加粗 与 *斜体 与 `代码 与 [链接";

        let html = render_briefing_markdown_to_html("<b>Title</b>", "Scope & \"All\"", md);
        assert!(!html.contains("<script>"));
        assert!(html.contains("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;"));
        assert!(html.contains("&lt;b&gt;Title&lt;/b&gt;"));
        assert!(html.contains("Scope &amp; &quot;All&quot;"));
        assert!(!html.contains("javascript:"));
        assert!(!html.contains("data:text/html"));
        assert!(html.contains("点击"));
        assert!(html.contains("数据"));
        assert!(html
            .contains("href=\"https://safe.example.com/path?x=&quot;1&quot;&amp;y=&#39;2&#39;\""));
        assert!(html.contains("未闭合 **加粗 与 *斜体 与 `代码 与 [链接"));

        // Empty markdown should render a valid HTML document without panicking.
        let empty_html = render_briefing_markdown_to_html("Empty", "", "");
        assert!(empty_html.contains("<!DOCTYPE html>"));
        assert!(empty_html.contains("Empty"));
    }

    #[test]
    fn encode_rfc2047_subject_handles_ascii_and_chinese_subjects() {
        assert_eq!(
            encode_rfc2047_subject("Papr Briefing: Morning Digest\r\nInjected"),
            "Papr Briefing: Morning DigestInjected"
        );

        let zh_subject = "Papr · AI 简报：今日科技早报";
        let encoded = encode_rfc2047_subject(zh_subject);
        assert!(encoded.starts_with("=?UTF-8?B?"));
        assert!(encoded.ends_with("?="));
        assert!(encoded.is_ascii());

        // Decode all RFC 2047 encoded words and verify lossless round-trip.
        let mut decoded_bytes = Vec::new();
        for word in encoded.split("\r\n ") {
            let b64 = word
                .strip_prefix("=?UTF-8?B?")
                .and_then(|s| s.strip_suffix("?="))
                .expect("valid RFC 2047 word");
            decoded_bytes.extend(
                base64::engine::general_purpose::STANDARD
                    .decode(b64)
                    .expect("valid base64"),
            );
        }
        assert_eq!(String::from_utf8(decoded_bytes).unwrap(), zh_subject);
    }

    #[test]
    fn build_mime_message_produces_valid_multipart_alternative_with_76_char_base64() {
        let long_plain =
            "这是一段用于测试 RFC 2045 76 字符 Base64 折行的较长中文定时简报正文内容。".repeat(4);
        let long_html = render_briefing_markdown_to_html("中文早报", "全部未读", &long_plain);
        let boundary = "----=_PaprTestBoundary";
        let mime = build_mime_message(
            "bot@example.com",
            "reader@example.com",
            "Papr 简报：今日要闻",
            "Sat, 26 Dec 2026 08:00:00 +0000",
            &long_plain,
            &long_html,
            boundary,
        );

        assert!(mime.contains("MIME-Version: 1.0\r\n"));
        assert!(mime.contains(
            "Content-Type: multipart/alternative; boundary=\"----=_PaprTestBoundary\"\r\n"
        ));
        assert!(mime.contains("Subject: =?UTF-8?B?"));
        assert!(mime.contains("--\r\n"));

        let parts: Vec<&str> = mime.split(&format!("--{boundary}")).collect();
        assert_eq!(parts.len(), 4, "expected header + plain + html + epilogue");
        assert!(parts[1].contains("Content-Type: text/plain; charset=utf-8\r\n"));
        assert!(parts[1].contains("Content-Transfer-Encoding: base64\r\n"));
        assert!(parts[2].contains("Content-Type: text/html; charset=utf-8\r\n"));
        assert!(parts[2].contains("Content-Transfer-Encoding: base64\r\n"));
        assert!(parts[3].starts_with("--\r\n"));

        // Verify Base64 lines are wrapped at <= 76 characters and decode cleanly.
        for (part, expected) in [
            (parts[1], long_plain.as_str()),
            (parts[2], long_html.as_str()),
        ] {
            let (_, body) = part
                .split_once("\r\n\r\n")
                .expect("part headers/body split");
            let trimmed = body.trim_end_matches("\r\n");
            for line in trimmed.split("\r\n") {
                assert!(
                    line.len() <= 76,
                    "base64 line exceeded 76 chars: len={}",
                    line.len()
                );
            }
            let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(compact)
                .expect("valid base64 body");
            assert_eq!(String::from_utf8(decoded).unwrap(), expected);
        }
    }

    #[test]
    fn split_delivery_targets_separates_im_and_custom_webhooks() {
        let targets = vec![
            "wh-1".to_string(),
            "im:feishu-team".to_string(),
            "  ".to_string(),
            "im:".to_string(),
            "im:tg-personal".to_string(),
            "wh-2".to_string(),
        ];
        let (custom, im) = split_delivery_targets(&targets);
        assert_eq!(custom, vec!["wh-1", "wh-2"]);
        assert_eq!(im, vec!["feishu-team", "tg-personal"]);
    }
}

//! Native IM & mobile push connectors for scheduled AI briefings.
//!
//! Supports 6 first-class channels: Telegram, Feishu (Lark), DingTalk, Discord,
//! Slack, and Bark. Channel configurations are stored as JSON in SQLite's
//! `settings` table under `briefing_im_channels_json` (no schema migration).
//!
//! Security & reliability guarantees:
//! - Pure-Rust SHA-256 & HMAC-SHA256 for Feishu and DingTalk signing (zero new crates).
//! - Standard `http://` / `https://` scheme validation only (supports self-hosted
//!   Bark servers and custom reverse proxies without IP/host/redirect blocking).
//! - All tokens, webhook path secrets, device keys, and signing secrets are
//!   strictly redacted from logs and returned error messages.
//! - Every outbound request is bounded by [`RULE_WEBHOOK_TIMEOUT_SECS`] and runs
//!   outside any SQLite write transaction.

use crate::db;
use crate::error::{AppError, AppResult};
use crate::integrations::RULE_WEBHOOK_TIMEOUT_SECS;
use crate::models::{AiBriefing, BriefingDeliveryLog};
use crate::state::AppState;
use base64::Engine as _;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

pub(crate) const BRIEFING_IM_CHANNELS_SETTING_KEY: &str = "briefing_im_channels_json";
pub(crate) const IM_CHANNEL_ID_PREFIX: &str = "im:";

const TELEGRAM_MAX_CHARS: usize = 4096;
const DISCORD_MAX_CHARS: usize = 2000;
const SLACK_BLOCK_MAX_CHARS: usize = 2900;
const BARK_MAX_BODY_CHARS: usize = 3500;
const DEFAULT_TELEGRAM_API_BASE: &str = "https://api.telegram.org";
const DEFAULT_BARK_SERVER: &str = "https://api.day.app";

/// Supported native IM / mobile push platforms.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImChannelKind {
    Telegram,
    Feishu,
    Dingtalk,
    Discord,
    Slack,
    Bark,
}

impl ImChannelKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Telegram => "telegram",
            Self::Feishu => "feishu",
            Self::Dingtalk => "dingtalk",
            Self::Discord => "discord",
            Self::Slack => "slack",
            Self::Bark => "bark",
        }
    }
}

fn default_true() -> bool {
    true
}

/// Configuration for a single native IM / mobile push channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingImChannel {
    pub id: String,
    pub name: String,
    pub kind: ImChannelKind,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Webhook URL for Feishu, DingTalk, Discord, and Slack.
    #[serde(default)]
    pub webhook_url: String,
    /// Optional signing secret for Feishu or DingTalk.
    #[serde(default)]
    pub secret: String,
    /// Telegram Bot Token (`123456:ABC...`).
    #[serde(default)]
    pub bot_token: String,
    /// Telegram target Chat ID (`@channel` or numeric ID).
    #[serde(default)]
    pub chat_id: String,
    /// Optional custom Telegram Bot API base URL (defaults to `https://api.telegram.org`).
    #[serde(default)]
    pub api_base_url: String,
    /// Optional Telegram parse mode (`""`, `"Markdown"`, `"MarkdownV2"`, `"HTML"`).
    #[serde(default)]
    pub parse_mode: String,
    /// Feishu: send as interactive card (true) or plain text (false).
    #[serde(default = "default_true")]
    pub use_card: bool,
    /// Discord: send as embed card (true) or plain chunked text (false).
    #[serde(default = "default_true")]
    pub use_embed: bool,
    /// Bark server URL (defaults to `https://api.day.app`).
    #[serde(default)]
    pub bark_server_url: String,
    /// Bark device key.
    #[serde(default)]
    pub bark_device_key: String,
    /// Optional Bark notification group.
    #[serde(default)]
    pub bark_group: String,
    /// Optional Bark notification icon URL.
    #[serde(default)]
    pub bark_icon: String,
}

/// Result returned by `briefing_test_im_channel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImChannelTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub status_code: Option<u16>,
    pub message: String,
    pub error: Option<String>,
}

/// Load all configured native IM channels from SQLite settings.
pub(crate) fn load_im_channels(conn: &rusqlite::Connection) -> Vec<BriefingImChannel> {
    db::get_setting(conn, BRIEFING_IM_CHANNELS_SETTING_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Vec<BriefingImChannel>>(&raw).ok())
        .unwrap_or_default()
}

/// Validate required fields and `http://`/`https://` URL syntax per platform.
/// Intentionally permits LAN/localhost/self-hosted endpoints and custom proxies.
pub(crate) fn validate_im_channel(ch: &BriefingImChannel) -> AppResult<()> {
    match ch.kind {
        ImChannelKind::Feishu => {
            parse_http_url(&ch.webhook_url, "Feishu webhook URL")?;
        }
        ImChannelKind::Dingtalk => {
            parse_http_url(&ch.webhook_url, "DingTalk webhook URL")?;
        }
        ImChannelKind::Discord => {
            parse_http_url(&ch.webhook_url, "Discord webhook URL")?;
        }
        ImChannelKind::Slack => {
            parse_http_url(&ch.webhook_url, "Slack webhook URL")?;
        }
        ImChannelKind::Telegram => {
            if ch.bot_token.trim().is_empty() {
                return Err(AppError::other("Telegram bot token is required"));
            }
            if ch.chat_id.trim().is_empty() {
                return Err(AppError::other("Telegram chat ID is required"));
            }
            if !ch.api_base_url.trim().is_empty() {
                parse_http_url(&ch.api_base_url, "Telegram API base URL")?;
            }
        }
        ImChannelKind::Bark => {
            if ch.bark_device_key.trim().is_empty() {
                return Err(AppError::other("Bark device key is required"));
            }
            if !ch.bark_server_url.trim().is_empty() {
                parse_http_url(&ch.bark_server_url, "Bark server URL")?;
            }
            if !ch.bark_icon.trim().is_empty() {
                parse_http_url(&ch.bark_icon, "Bark icon URL")?;
            }
        }
    }
    Ok(())
}

/// Normalize, validate, and persist the list of native IM channels to SQLite settings.
pub(crate) fn save_im_channels(
    conn: &rusqlite::Connection,
    channels: &[BriefingImChannel],
) -> AppResult<Vec<BriefingImChannel>> {
    let mut normalized = Vec::with_capacity(channels.len());
    let mut seen_ids = std::collections::HashSet::new();
    for (idx, ch) in channels.iter().enumerate() {
        let mut item = ch.clone();
        item.id = item.id.trim().to_string();
        if item.id.is_empty() {
            item.id = format!("ch-{}-{}", item.kind.as_str(), idx + 1);
        }
        while !seen_ids.insert(item.id.clone()) {
            item.id.push_str("-dup");
        }
        item.name = item.name.trim().to_string();
        item.webhook_url = item.webhook_url.trim().to_string();
        item.secret = item.secret.trim().to_string();
        item.bot_token = item.bot_token.trim().to_string();
        item.chat_id = item.chat_id.trim().to_string();
        item.api_base_url = item.api_base_url.trim().to_string();
        item.parse_mode = item.parse_mode.trim().to_string();
        item.bark_server_url = item.bark_server_url.trim().to_string();
        item.bark_device_key = item.bark_device_key.trim().to_string();
        item.bark_group = item.bark_group.trim().to_string();
        item.bark_icon = item.bark_icon.trim().to_string();
        validate_im_channel(&item)?;
        normalized.push(item);
    }

    let json = serde_json::to_string(&normalized)
        .map_err(|e| AppError::other(format!("failed to serialize IM channels: {e}")))?;
    db::set_setting(conn, BRIEFING_IM_CHANNELS_SETTING_KEY, &json)?;
    Ok(normalized)
}

// ─────────────────────────── Pure-Rust SHA-256 & HMAC-SHA256 ───────────────────────────

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Pure-Rust FIPS 180-4 SHA-256 digest (zero external crypto crates).
pub(crate) fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, chunk) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*chunk);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// Pure-Rust RFC 2104 HMAC-SHA256.
pub(crate) fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut k_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let hashed = sha256(key);
        k_block[..32].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut o_key_pad = [0u8; BLOCK_SIZE];
    let mut i_key_pad = [0u8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        o_key_pad[i] = k_block[i] ^ 0x5c;
        i_key_pad[i] = k_block[i] ^ 0x36;
    }

    let mut inner = Vec::with_capacity(BLOCK_SIZE + message.len());
    inner.extend_from_slice(&i_key_pad);
    inner.extend_from_slice(message);
    let inner_hash = sha256(&inner);

    let mut outer = Vec::with_capacity(BLOCK_SIZE + 32);
    outer.extend_from_slice(&o_key_pad);
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

/// Feishu custom bot webhook signature:
/// `Base64(HMAC-SHA256(key = "{timestamp_secs}\n{secret}", msg = ""))`.
pub(crate) fn compute_feishu_sign(timestamp_secs: i64, secret: &str) -> String {
    let string_to_sign = format!("{timestamp_secs}\n{secret}");
    let mac = hmac_sha256(string_to_sign.as_bytes(), b"");
    base64::engine::general_purpose::STANDARD.encode(mac)
}

/// DingTalk custom robot webhook signature:
/// `URL_ENCODE(Base64(HMAC-SHA256(key = "{secret}", msg = "{timestamp_ms}\n{secret}")))`.
pub(crate) fn compute_dingtalk_sign(timestamp_ms: i64, secret: &str) -> String {
    let string_to_sign = format!("{timestamp_ms}\n{secret}");
    let mac = hmac_sha256(secret.as_bytes(), string_to_sign.as_bytes());
    let b64 = base64::engine::general_purpose::STANDARD.encode(mac);
    percent_encode_component(&b64)
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

// ─────────────────────────── Message Chunking & Redaction ───────────────────────────

/// Split a message into chunks of at most `max_chars` Unicode scalar values,
/// preferring paragraph (`\n\n`) and line (`\n`) boundaries and never slicing
/// through a multi-byte UTF-8 character.
pub(crate) fn split_message_chunks(text: &str, max_chars: usize) -> Vec<String> {
    let max_chars = max_chars.max(1);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return vec![String::new()];
    }
    if trimmed.chars().count() <= max_chars {
        return vec![trimmed.to_string()];
    }

    let mut chunks: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut current_len = 0usize;

    for para in trimmed.split("\n\n") {
        let para_len = para.chars().count();
        if para_len <= max_chars {
            let sep_len = if current.is_empty() { 0 } else { 2 };
            if current_len + sep_len + para_len <= max_chars {
                if !current.is_empty() {
                    current.push_str("\n\n");
                    current_len += 2;
                }
                current.push_str(para);
                current_len += para_len;
            } else {
                if !current.is_empty() {
                    chunks.push(std::mem::take(&mut current));
                }
                current.push_str(para);
                current_len = para_len;
            }
            continue;
        }

        // Paragraph itself exceeds max_chars: flush current buffer and split by lines.
        if !current.is_empty() {
            chunks.push(std::mem::take(&mut current));
            current_len = 0;
        }
        for line in para.split('\n') {
            let line_len = line.chars().count();
            if line_len <= max_chars {
                let sep_len = if current.is_empty() { 0 } else { 1 };
                if current_len + sep_len + line_len <= max_chars {
                    if !current.is_empty() {
                        current.push('\n');
                        current_len += 1;
                    }
                    current.push_str(line);
                    current_len += line_len;
                } else {
                    if !current.is_empty() {
                        chunks.push(std::mem::take(&mut current));
                    }
                    current.push_str(line);
                    current_len = line_len;
                }
            } else {
                // Single line exceeds max_chars: hard-split on char boundaries.
                if !current.is_empty() {
                    chunks.push(std::mem::take(&mut current));
                    current_len = 0;
                }
                let mut part = String::new();
                let mut part_len = 0usize;
                for ch in line.chars() {
                    if part_len >= max_chars {
                        chunks.push(std::mem::take(&mut part));
                        part_len = 0;
                    }
                    part.push(ch);
                    part_len += 1;
                }
                if !part.is_empty() {
                    current = part;
                    current_len = part_len;
                }
            }
        }
    }

    if !current.is_empty() {
        chunks.push(current);
    }
    if chunks.is_empty() {
        chunks.push(String::new());
    }
    chunks
}

/// Validate that a URL uses standard `http://` or `https://` scheme.
/// Intentionally allows self-hosted LAN/localhost endpoints and custom proxies.
fn parse_http_url(raw: &str, field_name: &str) -> AppResult<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::other(format!("{field_name} is required")));
    }
    let parsed =
        Url::parse(trimmed).map_err(|_| AppError::other(format!("invalid {field_name} URL")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::other(format!(
            "{field_name} must start with http:// or https://"
        )));
    }
    Ok(parsed)
}

/// Redact all sensitive channel credentials (bot token, signing secret, device key,
/// and webhook path/query tokens) from error strings and logs.
pub(crate) fn redact_channel_secrets(raw: &str, channel: &BriefingImChannel) -> String {
    let mut out = raw.to_string();

    for secret in [
        channel.bot_token.trim(),
        channel.secret.trim(),
        channel.bark_device_key.trim(),
        channel.webhook_url.trim(),
    ] {
        if !secret.is_empty() {
            out = out.replace(secret, "[REDACTED]");
        }
    }

    // Also redact individual path/query tokens from webhook_url if present in error text.
    if let Ok(parsed) = Url::parse(channel.webhook_url.trim()) {
        if let Some(q) = parsed.query() {
            if !q.is_empty() {
                out = out.replace(q, "[REDACTED]");
            }
        }
        if let Some(segments) = parsed.path_segments() {
            for seg in segments {
                if seg.len() >= 12 {
                    out = out.replace(seg, "[REDACTED]");
                }
            }
        }
    }

    // Scrub Telegram `/bot<token>/` patterns if a partial token appears.
    while let Some(pos) = out.find("/bot") {
        let after = &out[pos + 4..];
        let end_rel = after
            .find(['/', '?', ' ', '"', '\''])
            .unwrap_or(after.len());
        if end_rel > 0 && after[..end_rel].contains(':') {
            let mut replaced = String::with_capacity(out.len());
            replaced.push_str(&out[..pos + 4]);
            replaced.push_str("[REDACTED]");
            replaced.push_str(&out[pos + 4 + end_rel..]);
            out = replaced;
        } else {
            break;
        }
    }

    if out.chars().count() > 280 {
        let truncated: String = out.chars().take(280).collect();
        format!("{truncated}…")
    } else {
        out
    }
}

fn format_briefing_header(briefing: &AiBriefing) -> String {
    format!(
        "{}\n{} · {}d · {} articles",
        briefing.title.trim(),
        briefing.scope_label.trim(),
        briefing.days,
        briefing.article_count
    )
}

fn format_briefing_full_text(briefing: &AiBriefing) -> String {
    let header = format_briefing_header(briefing);
    let body = briefing.content.trim();
    if body.is_empty() {
        header
    } else {
        format!("{header}\n\n{body}")
    }
}

fn build_test_briefing() -> AiBriefing {
    AiBriefing {
        id: 0,
        title: "Papr 推送连通性测试 / Push Connectivity Test".to_string(),
        scope_label: "Test".to_string(),
        days: 1,
        article_count: 1,
        content: "这是一条来自 Papr 的定时简报测试消息，看到此消息说明当前推送渠道配置已生效。\n\nThis is a test briefing notification from Papr. Your native push channel is ready.".to_string(),
        created_at: chrono::Utc::now().to_rfc3339(),
        schedule_id: None,
        scheduled_date: None,
    }
}

// ─────────────────────────── Platform Senders ───────────────────────────

async fn post_json_checked(
    client: &Client,
    url: &str,
    payload: &Value,
    channel: &BriefingImChannel,
) -> Result<(u16, String), (Option<u16>, String)> {
    let resp = client
        .post(url)
        .timeout(Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS))
        .json(payload)
        .send()
        .await
        .map_err(|e| {
            let msg = if e.is_timeout() {
                format!("request timed out after {RULE_WEBHOOK_TIMEOUT_SECS}s")
            } else {
                redact_channel_secrets(&e.to_string(), channel)
            };
            (None, msg)
        })?;

    let status = resp.status().as_u16();
    let body_text = resp.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        let snippet = redact_channel_secrets(body_text.trim(), channel);
        let err = if snippet.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {snippet}")
        };
        return Err((Some(status), err));
    }
    Ok((status, body_text))
}

async fn send_telegram(
    client: &Client,
    channel: &BriefingImChannel,
    briefing: &AiBriefing,
) -> Result<u16, (Option<u16>, String)> {
    let token = channel.bot_token.trim();
    if token.is_empty() {
        return Err((None, "Telegram bot token is required".to_string()));
    }
    let chat_id = channel.chat_id.trim();
    if chat_id.is_empty() {
        return Err((None, "Telegram chat ID is required".to_string()));
    }
    let base_raw = if channel.api_base_url.trim().is_empty() {
        DEFAULT_TELEGRAM_API_BASE
    } else {
        channel.api_base_url.trim()
    };
    let base = parse_http_url(base_raw, "Telegram API base URL")
        .map_err(|e| (None, redact_channel_secrets(&e.to_string(), channel)))?;
    let endpoint = format!(
        "{}/bot{}/sendMessage",
        base.as_str().trim_end_matches('/'),
        token
    );

    let chunks = split_message_chunks(&format_briefing_full_text(briefing), TELEGRAM_MAX_CHARS);
    let mut last_status = 200u16;
    for chunk in chunks {
        let mut payload = json!({
            "chat_id": chat_id,
            "text": chunk,
            "disable_web_page_preview": true,
        });
        let parse_mode = channel.parse_mode.trim();
        if !parse_mode.is_empty() {
            payload["parse_mode"] = Value::String(parse_mode.to_string());
        }
        let (status, body) = post_json_checked(client, &endpoint, &payload, channel).await?;
        last_status = status;
        if let Ok(val) = serde_json::from_str::<Value>(&body) {
            if val.get("ok").and_then(Value::as_bool) == Some(false) {
                let desc = val
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("Telegram API returned ok=false");
                return Err((
                    Some(status),
                    redact_channel_secrets(&format!("Telegram error: {desc}"), channel),
                ));
            }
        }
    }
    Ok(last_status)
}

async fn send_feishu(
    client: &Client,
    channel: &BriefingImChannel,
    briefing: &AiBriefing,
) -> Result<u16, (Option<u16>, String)> {
    let url = parse_http_url(&channel.webhook_url, "Feishu webhook URL")
        .map_err(|e| (None, redact_channel_secrets(&e.to_string(), channel)))?;

    let scope_meta = format!(
        "{} · {}d · {} articles",
        briefing.scope_label, briefing.days, briefing.article_count
    );

    let mut payload = if channel.use_card {
        let body = briefing.content.trim();
        let card_content: String = body.chars().take(12_000).collect();
        json!({
            "msg_type": "interactive",
            "card": {
                "config": { "wide_screen_mode": true },
                "header": {
                    "title": {
                        "tag": "plain_text",
                        "content": briefing.title.trim(),
                    },
                    "template": "indigo",
                },
                "elements": [
                    {
                        "tag": "div",
                        "text": {
                            "tag": "lark_md",
                            "content": format!("**{scope_meta}**"),
                        }
                    },
                    { "tag": "hr" },
                    {
                        "tag": "markdown",
                        "content": card_content,
                    }
                ]
            }
        })
    } else {
        json!({
            "msg_type": "text",
            "content": {
                "text": format_briefing_full_text(briefing),
            }
        })
    };

    if !channel.secret.trim().is_empty() {
        let ts = chrono::Utc::now().timestamp();
        let sign = compute_feishu_sign(ts, channel.secret.trim());
        payload["timestamp"] = Value::String(ts.to_string());
        payload["sign"] = Value::String(sign);
    }

    let (status, body) = post_json_checked(client, url.as_str(), &payload, channel).await?;
    if let Ok(val) = serde_json::from_str::<Value>(&body) {
        let code = val
            .get("code")
            .or_else(|| val.get("StatusCode"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if code != 0 {
            let msg = val
                .get("msg")
                .or_else(|| val.get("StatusMessage"))
                .and_then(Value::as_str)
                .unwrap_or("Feishu API error");
            return Err((
                Some(status),
                redact_channel_secrets(&format!("Feishu error {code}: {msg}"), channel),
            ));
        }
    }
    Ok(status)
}

async fn send_dingtalk(
    client: &Client,
    channel: &BriefingImChannel,
    briefing: &AiBriefing,
) -> Result<u16, (Option<u16>, String)> {
    let url = parse_http_url(&channel.webhook_url, "DingTalk webhook URL")
        .map_err(|e| (None, redact_channel_secrets(&e.to_string(), channel)))?;

    let mut endpoint = url.to_string();
    if !channel.secret.trim().is_empty() {
        let ts_ms = chrono::Utc::now().timestamp_millis();
        let sign = compute_dingtalk_sign(ts_ms, channel.secret.trim());
        let sep = if endpoint.contains('?') { '&' } else { '?' };
        endpoint.push_str(&format!("{sep}timestamp={ts_ms}&sign={sign}"));
    }

    let md_text = format!(
        "### {}\n> {} · {}d · {} articles\n\n{}",
        briefing.title.trim(),
        briefing.scope_label.trim(),
        briefing.days,
        briefing.article_count,
        briefing.content.trim()
    );
    let payload = json!({
        "msgtype": "markdown",
        "markdown": {
            "title": briefing.title.trim(),
            "text": md_text,
        }
    });

    let (status, body) = post_json_checked(client, &endpoint, &payload, channel).await?;
    if let Ok(val) = serde_json::from_str::<Value>(&body) {
        let errcode = val.get("errcode").and_then(Value::as_i64).unwrap_or(0);
        if errcode != 0 {
            let errmsg = val
                .get("errmsg")
                .and_then(Value::as_str)
                .unwrap_or("DingTalk API error");
            return Err((
                Some(status),
                redact_channel_secrets(&format!("DingTalk error {errcode}: {errmsg}"), channel),
            ));
        }
    }
    Ok(status)
}

async fn send_discord(
    client: &Client,
    channel: &BriefingImChannel,
    briefing: &AiBriefing,
) -> Result<u16, (Option<u16>, String)> {
    let url = parse_http_url(&channel.webhook_url, "Discord webhook URL")
        .map_err(|e| (None, redact_channel_secrets(&e.to_string(), channel)))?;

    let mut last_status = 200u16;
    if channel.use_embed {
        let chunks = split_message_chunks(briefing.content.trim(), DISCORD_MAX_CHARS);
        let footer = format!(
            "{} · {}d · {} articles",
            briefing.scope_label.trim(),
            briefing.days,
            briefing.article_count
        );
        for (idx, chunk) in chunks.iter().enumerate() {
            let title = if idx == 0 {
                briefing.title.trim().to_string()
            } else {
                format!("{} ({}/{})", briefing.title.trim(), idx + 1, chunks.len())
            };
            let payload = json!({
                "embeds": [{
                    "title": title,
                    "description": chunk,
                    "footer": { "text": footer },
                }]
            });
            let (status, _) = post_json_checked(client, url.as_str(), &payload, channel).await?;
            last_status = status;
        }
    } else {
        let chunks = split_message_chunks(&format_briefing_full_text(briefing), DISCORD_MAX_CHARS);
        for chunk in chunks {
            let payload = json!({ "content": chunk });
            let (status, _) = post_json_checked(client, url.as_str(), &payload, channel).await?;
            last_status = status;
        }
    }
    Ok(last_status)
}

async fn send_slack(
    client: &Client,
    channel: &BriefingImChannel,
    briefing: &AiBriefing,
) -> Result<u16, (Option<u16>, String)> {
    let url = parse_http_url(&channel.webhook_url, "Slack webhook URL")
        .map_err(|e| (None, redact_channel_secrets(&e.to_string(), channel)))?;

    let chunks = split_message_chunks(briefing.content.trim(), SLACK_BLOCK_MAX_CHARS);
    let mut blocks = vec![
        json!({
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": briefing.title.trim().chars().take(140).collect::<String>(),
            }
        }),
        json!({
            "type": "context",
            "elements": [{
                "type": "mrkdwn",
                "text": format!("*{}* · {}d · {} articles", briefing.scope_label.trim(), briefing.days, briefing.article_count),
            }]
        }),
    ];
    for chunk in chunks.iter().take(45) {
        blocks.push(json!({
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": chunk,
            }
        }));
    }
    let payload = json!({
        "text": format_briefing_header(briefing),
        "blocks": blocks,
    });
    let (status, _) = post_json_checked(client, url.as_str(), &payload, channel).await?;
    Ok(status)
}

async fn send_bark(
    client: &Client,
    channel: &BriefingImChannel,
    briefing: &AiBriefing,
) -> Result<u16, (Option<u16>, String)> {
    let device_key = channel.bark_device_key.trim();
    if device_key.is_empty() {
        return Err((None, "Bark device key is required".to_string()));
    }
    let server_raw = if channel.bark_server_url.trim().is_empty() {
        DEFAULT_BARK_SERVER
    } else {
        channel.bark_server_url.trim()
    };
    let server = parse_http_url(server_raw, "Bark server URL")
        .map_err(|e| (None, redact_channel_secrets(&e.to_string(), channel)))?;
    let endpoint = format!("{}/push", server.as_str().trim_end_matches('/'));

    let full_body = format!(
        "{} · {}d · {} articles\n\n{}",
        briefing.scope_label.trim(),
        briefing.days,
        briefing.article_count,
        briefing.content.trim()
    );
    let body_clipped: String = full_body.chars().take(BARK_MAX_BODY_CHARS).collect();
    let mut payload = json!({
        "device_key": device_key,
        "title": briefing.title.trim(),
        "body": body_clipped,
    });
    if !channel.bark_group.trim().is_empty() {
        payload["group"] = Value::String(channel.bark_group.trim().to_string());
    }
    if !channel.bark_icon.trim().is_empty() {
        payload["icon"] = Value::String(channel.bark_icon.trim().to_string());
    }

    let (status, body) = post_json_checked(client, &endpoint, &payload, channel).await?;
    if let Ok(val) = serde_json::from_str::<Value>(&body) {
        if let Some(code) = val.get("code").and_then(Value::as_i64) {
            if code != 200 {
                let msg = val
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Bark API error");
                return Err((
                    Some(status),
                    redact_channel_secrets(&format!("Bark error {code}: {msg}"), channel),
                ));
            }
        }
    }
    Ok(status)
}

async fn send_im_channel(
    client: &Client,
    channel: &BriefingImChannel,
    briefing: &AiBriefing,
) -> Result<u16, (Option<u16>, String)> {
    match channel.kind {
        ImChannelKind::Telegram => send_telegram(client, channel, briefing).await,
        ImChannelKind::Feishu => send_feishu(client, channel, briefing).await,
        ImChannelKind::Dingtalk => send_dingtalk(client, channel, briefing).await,
        ImChannelKind::Discord => send_discord(client, channel, briefing).await,
        ImChannelKind::Slack => send_slack(client, channel, briefing).await,
        ImChannelKind::Bark => send_bark(client, channel, briefing).await,
    }
}

/// Test a single (possibly unsaved draft) native IM channel configuration and
/// return structured latency and redacted diagnostic info.
pub(crate) async fn test_im_channel(
    client: &Client,
    channel: &BriefingImChannel,
) -> ImChannelTestResult {
    let started = Instant::now();
    let test_briefing = build_test_briefing();
    let timeout_res = tokio::time::timeout(
        Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS),
        send_im_channel(client, channel, &test_briefing),
    )
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;

    match timeout_res {
        Ok(Ok(status)) => ImChannelTestResult {
            ok: true,
            latency_ms,
            status_code: Some(status),
            message: format!("Delivered via {} ({latency_ms}ms)", channel.kind.as_str()),
            error: None,
        },
        Ok(Err((status_code, err))) => {
            let safe_err = redact_channel_secrets(&err, channel);
            log::warn!(
                "briefing IM channel test ({}) failed: {safe_err}",
                channel.kind.as_str()
            );
            ImChannelTestResult {
                ok: false,
                latency_ms,
                status_code,
                message: format!("Delivery failed ({latency_ms}ms)"),
                error: Some(safe_err),
            }
        }
        Err(_) => {
            let safe_err = format!("timed out after {RULE_WEBHOOK_TIMEOUT_SECS}s");
            log::warn!(
                "briefing IM channel test ({}) {safe_err}",
                channel.kind.as_str()
            );
            ImChannelTestResult {
                ok: false,
                latency_ms,
                status_code: None,
                message: format!("Delivery timed out ({latency_ms}ms)"),
                error: Some(safe_err),
            }
        }
    }
}

/// Dispatch a generated briefing to the specified native IM channel IDs
/// (already stripped of the `im:` prefix) outside any SQLite write transaction.
pub(crate) async fn dispatch_briefing_im_channels(
    app: &AppHandle,
    briefing: &AiBriefing,
    channel_ids: &[String],
) -> Vec<BriefingDeliveryLog> {
    if channel_ids.is_empty() {
        return Vec::new();
    }
    let state = app.state::<AppState>();
    let channels = state.db.read(load_im_channels).await;
    let client = state.http();
    dispatch_briefing_im_channels_with_client(&client, &channels, briefing, channel_ids).await
}

/// Core testable dispatcher decoupled from `AppHandle`.
pub(crate) async fn dispatch_briefing_im_channels_with_client(
    client: &Client,
    configured: &[BriefingImChannel],
    briefing: &AiBriefing,
    channel_ids: &[String],
) -> Vec<BriefingDeliveryLog> {
    let by_id: HashMap<&str, &BriefingImChannel> =
        configured.iter().map(|c| (c.id.as_str(), c)).collect();

    let mut logs = Vec::with_capacity(channel_ids.len());
    for cid in channel_ids {
        let delivered_at = chrono::Utc::now().to_rfc3339();
        let Some(channel) = by_id.get(cid.as_str()).copied() else {
            logs.push(BriefingDeliveryLog {
                channel: "im".to_string(),
                target_id: format!("{IM_CHANNEL_ID_PREFIX}{cid}"),
                target_label: cid.clone(),
                status: "error".to_string(),
                error: Some("native IM channel not found".to_string()),
                delivered_at,
            });
            continue;
        };

        let label = if channel.name.trim().is_empty() {
            format!("{} ({})", channel.kind.as_str(), channel.id)
        } else {
            channel.name.clone()
        };
        let target_id = format!("{IM_CHANNEL_ID_PREFIX}{}", channel.id);

        if !channel.enabled {
            logs.push(BriefingDeliveryLog {
                channel: format!("im:{}", channel.kind.as_str()),
                target_id,
                target_label: label,
                status: "error".to_string(),
                error: Some("channel is disabled".to_string()),
                delivered_at,
            });
            continue;
        }

        let res = tokio::time::timeout(
            Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS),
            send_im_channel(client, channel, briefing),
        )
        .await;
        let delivered_at = chrono::Utc::now().to_rfc3339();
        match res {
            Ok(Ok(_status)) => logs.push(BriefingDeliveryLog {
                channel: format!("im:{}", channel.kind.as_str()),
                target_id,
                target_label: label,
                status: "ok".to_string(),
                error: None,
                delivered_at,
            }),
            Ok(Err((_code, err))) => {
                let safe_err = redact_channel_secrets(&err, channel);
                log::warn!("briefing IM channel '{}' failed: {safe_err}", channel.id);
                logs.push(BriefingDeliveryLog {
                    channel: format!("im:{}", channel.kind.as_str()),
                    target_id,
                    target_label: label,
                    status: "error".to_string(),
                    error: Some(safe_err),
                    delivered_at,
                });
            }
            Err(_) => {
                let safe_err = format!("timed out after {RULE_WEBHOOK_TIMEOUT_SECS}s");
                log::warn!("briefing IM channel '{}' {safe_err}", channel.id);
                logs.push(BriefingDeliveryLog {
                    channel: format!("im:{}", channel.kind.as_str()),
                    target_id,
                    target_label: label,
                    status: "error".to_string(),
                    error: Some(safe_err),
                    delivered_at,
                });
            }
        }
    }
    logs
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn hex_lower(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn sha256_and_hmac_sha256_match_rfc_vectors() {
        // FIPS 180-4 SHA-256("abc")
        assert_eq!(
            hex_lower(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // RFC 4231 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        assert_eq!(
            hex_lower(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn feishu_and_dingtalk_signatures_match_official_algorithms() {
        // Feishu: key = "{ts}\n{secret}", msg = "" -> Base64
        let feishu_sig = compute_feishu_sign(1599360473, "demo");
        let expected_feishu =
            base64::engine::general_purpose::STANDARD.encode(hmac_sha256(b"1599360473\ndemo", b""));
        assert_eq!(feishu_sig, expected_feishu);
        assert_eq!(feishu_sig.len(), 44); // 32-byte HMAC-SHA256 Base64 is always 44 chars

        // DingTalk: key = "{secret}", msg = "{ts_ms}\n{secret}" -> Base64 -> URL-encode
        let dt_sig = compute_dingtalk_sign(1577262236757, "this is secret");
        assert!(!dt_sig.contains('+'));
        assert!(!dt_sig.contains('/'));
        assert!(!dt_sig.contains('='));
        let raw_b64 = base64::engine::general_purpose::STANDARD.encode(hmac_sha256(
            b"this is secret",
            b"1577262236757\nthis is secret",
        ));
        assert_eq!(dt_sig, percent_encode_component(&raw_b64));
    }

    #[test]
    fn split_message_chunks_preserves_multibyte_chinese_and_bounds() {
        // 5000 Chinese chars across paragraphs -> Telegram 4096 & Discord 2000 bounds
        let para = "人工智能早报测试内容，涵盖开源模型与前沿论文解读。".repeat(40);
        let full = format!("{para}\n\n{para}\n\n{para}\n\n{para}\n\n{para}");
        assert!(full.chars().count() > 4500);

        let tg_chunks = split_message_chunks(&full, TELEGRAM_MAX_CHARS);
        assert!(tg_chunks.len() >= 2);
        for c in &tg_chunks {
            assert!(c.chars().count() <= TELEGRAM_MAX_CHARS);
            assert!(std::str::from_utf8(c.as_bytes()).is_ok());
        }

        let dc_chunks = split_message_chunks(&full, DISCORD_MAX_CHARS);
        assert!(dc_chunks.len() >= 3);
        for c in &dc_chunks {
            assert!(c.chars().count() <= DISCORD_MAX_CHARS);
            assert!(std::str::from_utf8(c.as_bytes()).is_ok());
        }

        // Single huge line with no newlines still splits cleanly on UTF-8 char boundaries
        let huge_line = "中".repeat(2505);
        let line_chunks = split_message_chunks(&huge_line, DISCORD_MAX_CHARS);
        assert_eq!(line_chunks.len(), 2);
        assert_eq!(line_chunks[0].chars().count(), 2000);
        assert_eq!(line_chunks[1].chars().count(), 505);
    }

    #[test]
    fn redact_channel_secrets_hides_tokens_secrets_and_webhook_paths() {
        let ch = BriefingImChannel {
            id: "tg-1".into(),
            name: "My Bot".into(),
            kind: ImChannelKind::Telegram,
            enabled: true,
            webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/9a8b7c6d-4e3f-2a1b-9c8d?access_token=topsecret123".into(),
            secret: "SEC_SUPER_SECRET_KEY".into(),
            bot_token: "123456789:AAH_super_secret_bot_token".into(),
            chat_id: "-10012345".into(),
            api_base_url: String::new(),
            parse_mode: String::new(),
            use_card: true,
            use_embed: true,
            bark_server_url: String::new(),
            bark_device_key: "BARK_DEV_KEY_999".into(),
            bark_group: String::new(),
            bark_icon: String::new(),
        };

        let raw = "failed POST https://api.telegram.org/bot123456789:AAH_super_secret_bot_token/sendMessage with SEC_SUPER_SECRET_KEY and BARK_DEV_KEY_999 and 9a8b7c6d-4e3f-2a1b-9c8d";
        let safe = redact_channel_secrets(raw, &ch);
        assert!(!safe.contains("AAH_super_secret_bot_token"));
        assert!(!safe.contains("SEC_SUPER_SECRET_KEY"));
        assert!(!safe.contains("BARK_DEV_KEY_999"));
        assert!(!safe.contains("9a8b7c6d-4e3f-2a1b-9c8d"));
        assert!(safe.contains("[REDACTED]"));
    }

    #[tokio::test]
    async fn test_im_channel_and_dispatch_work_against_local_http_server() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let mut received = Vec::new();
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut raw = Vec::new();
                let mut chunk = vec![0u8; 8192];
                loop {
                    let n = sock.read(&mut chunk).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&chunk[..n]);
                    if let Some((headers_end, head)) = raw
                        .windows(4)
                        .position(|w| w == b"\r\n\r\n")
                        .map(|idx| (idx + 4, &raw[..idx]))
                    {
                        let content_length = String::from_utf8_lossy(head)
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().ok())?
                            })
                            .unwrap_or(0);
                        if raw.len() >= headers_end + content_length {
                            break;
                        }
                    }
                }
                let req_str = String::from_utf8_lossy(&raw).to_string();
                received.push(req_str);
                let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\n{\"code\":0}";
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
            received
        });

        let ch = BriefingImChannel {
            id: "feishu-1".into(),
            name: "Feishu Team".into(),
            kind: ImChannelKind::Feishu,
            enabled: true,
            webhook_url: format!("http://127.0.0.1:{port}/hook/secret-path-token-12345"),
            secret: "my-feishu-secret".into(),
            bot_token: String::new(),
            chat_id: String::new(),
            api_base_url: String::new(),
            parse_mode: String::new(),
            use_card: true,
            use_embed: false,
            bark_server_url: String::new(),
            bark_device_key: String::new(),
            bark_group: String::new(),
            bark_icon: String::new(),
        };

        // Loopback must not go through the machine's HTTP proxy.
        let client = Client::builder().no_proxy().build().unwrap();
        let test_res = test_im_channel(&client, &ch).await;
        assert!(test_res.ok, "expected ok, got {:?}", test_res.error);
        assert_eq!(test_res.status_code, Some(200));

        let briefing = build_test_briefing();
        let logs = dispatch_briefing_im_channels_with_client(
            &client,
            std::slice::from_ref(&ch),
            &briefing,
            &["feishu-1".to_string(), "missing-id".to_string()],
        )
        .await;
        assert_eq!(logs.len(), 2);
        assert_eq!(logs[0].status, "ok");
        assert_eq!(logs[0].target_id, "im:feishu-1");
        assert_eq!(logs[1].status, "error");
        assert_eq!(logs[1].target_id, "im:missing-id");

        let reqs = server.await.unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].contains("\"msg_type\":\"interactive\""));
        assert!(reqs[0].contains("\"sign\""));
    }

    fn blank_channel(kind: ImChannelKind) -> BriefingImChannel {
        BriefingImChannel {
            id: format!("ch-{}", kind.as_str()),
            name: "Test".into(),
            kind,
            enabled: true,
            webhook_url: String::new(),
            secret: String::new(),
            bot_token: String::new(),
            chat_id: String::new(),
            api_base_url: String::new(),
            parse_mode: String::new(),
            use_card: true,
            use_embed: true,
            bark_server_url: String::new(),
            bark_device_key: String::new(),
            bark_group: String::new(),
            bark_icon: String::new(),
        }
    }

    fn setup_settings_db() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .unwrap();
        conn
    }

    #[test]
    fn save_im_channels_validates_all_platforms_and_preserves_existing_on_error() {
        let conn = setup_settings_db();

        // Save an initial valid channel (including LAN / self-hosted URLs).
        let mut initial_bark = blank_channel(ImChannelKind::Bark);
        initial_bark.bark_device_key = "dev-key-1".into();
        initial_bark.bark_server_url = "http://192.168.1.50:8080".into();
        initial_bark.bark_icon = "http://localhost:9000/icon.png".into();

        let mut initial_tg = blank_channel(ImChannelKind::Telegram);
        initial_tg.bot_token = "123:abc".into();
        initial_tg.chat_id = "-100123".into();
        initial_tg.api_base_url = "http://127.0.0.1:8081".into();

        let saved = save_im_channels(&conn, &[initial_bark.clone(), initial_tg.clone()]).unwrap();
        assert_eq!(saved.len(), 2);

        // Webhook-based platforms reject empty or non-http(s) URLs.
        for kind in [
            ImChannelKind::Feishu,
            ImChannelKind::Dingtalk,
            ImChannelKind::Discord,
            ImChannelKind::Slack,
        ] {
            let empty_ch = blank_channel(kind);
            assert!(
                save_im_channels(&conn, &[empty_ch]).is_err(),
                "{kind:?} should reject empty webhook_url"
            );

            let mut bad_scheme = blank_channel(kind);
            bad_scheme.webhook_url = "ftp://example.com/hook".into();
            assert!(
                save_im_channels(&conn, &[bad_scheme]).is_err(),
                "{kind:?} should reject non-http(s) webhook_url"
            );

            let mut valid_lan = blank_channel(kind);
            valid_lan.webhook_url = "http://10.0.0.5:3000/hook".into();
            assert!(
                validate_im_channel(&valid_lan).is_ok(),
                "{kind:?} should allow LAN http:// webhook_url"
            );
        }

        // Telegram rejects missing bot_token, missing chat_id, or invalid api_base_url.
        let mut tg_no_token = blank_channel(ImChannelKind::Telegram);
        tg_no_token.chat_id = "-1001".into();
        assert!(save_im_channels(&conn, &[tg_no_token]).is_err());

        let mut tg_no_chat = blank_channel(ImChannelKind::Telegram);
        tg_no_chat.bot_token = "123:abc".into();
        assert!(save_im_channels(&conn, &[tg_no_chat]).is_err());

        let mut tg_bad_base = blank_channel(ImChannelKind::Telegram);
        tg_bad_base.bot_token = "123:abc".into();
        tg_bad_base.chat_id = "-1001".into();
        tg_bad_base.api_base_url = "ws://proxy.local".into();
        assert!(save_im_channels(&conn, &[tg_bad_base]).is_err());

        // Bark rejects missing device key or invalid server/icon URLs.
        let bark_no_key = blank_channel(ImChannelKind::Bark);
        assert!(save_im_channels(&conn, &[bark_no_key]).is_err());

        let mut bark_bad_server = blank_channel(ImChannelKind::Bark);
        bark_bad_server.bark_device_key = "key".into();
        bark_bad_server.bark_server_url = "file:///tmp/bark".into();
        assert!(save_im_channels(&conn, &[bark_bad_server]).is_err());

        let mut bark_bad_icon = blank_channel(ImChannelKind::Bark);
        bark_bad_icon.bark_device_key = "key".into();
        bark_bad_icon.bark_icon = "javascript:alert(1)".into();
        assert!(save_im_channels(&conn, &[bark_bad_icon]).is_err());

        // Failed saves must not overwrite previously persisted settings.
        let reloaded = load_im_channels(&conn);
        assert_eq!(reloaded, saved);
    }
}

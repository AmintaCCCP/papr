//! Native Rust YouTube caption extractor and transcript formatter.
//!
//! Fetches player metadata via YouTube's InnerTube multi-client chain
//! (`ANDROID`, `IOS`, `ANDROID_VR`) with a `watch?v=` HTML fallback, filters
//! PO-Token-restricted (`exp=xpe`) caption tracks, detects the original audio
//! language on multi-audio videos, selects the best available track, fetches
//! and parses `timedtext` payloads (JSON3, WebVTT, `#EXTM3U` HLS-VTT, or
//! XML/SRV3) with transient-error retries, groups short cues into readable
//! timestamped paragraphs, and emits sanitized semantic HTML ready for
//! `db::set_extracted_html`, FTS5 search, AI summarization, and jump-to-time
//! playback in the reader.

use crate::error::{AppError, AppResult};
use crate::extraction;
use crate::ingestion::fetch;
use crate::sanitize;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, COOKIE, ORIGIN, USER_AGENT};
use reqwest::{Client, StatusCode};
use scraper::{Html, Selector};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

const INNERTUBE_PLAYER_ENDPOINT: &str =
    "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const YOUTUBE_ORIGIN: &str = "https://www.youtube.com";
const MAX_TRACK_FETCH_RETRIES: usize = 2;
const RETRY_BASE_DELAY_MS: u64 = 300;
/// Global cap on HLS playlist/segment fetch attempts across all nested
/// playlists, plus the byte, cue and duration budgets they share.
const MAX_HLS_SEGMENTS: usize = 128;
const MAX_HLS_BYTES: usize = 8 * 1024 * 1024;
const MAX_HLS_CUES: usize = 10_000;
const MAX_HLS_DURATION_MS: u64 = 6 * 60 * 60 * 1_000;

/// Structured error code when YouTube requires sign-in / bot verification and
/// no authenticated session is available.
pub const CODE_SIGN_IN_REQUIRED: &str = "youtubeSignInRequired";
/// Structured error code when an authenticated YouTube session was used but
/// still rejected by bot verification / `LOGIN_REQUIRED` (session expired or
/// revoked). The one code that marks the persisted re-auth flag; see
/// [`youtube_reauth_action`].
pub const CODE_AUTH_INVALID: &str = "youtubeAuthInvalid";

/// Return `true` when `code` is a YouTube authentication/bot-verification
/// error code, i.e. one an authenticated retry may get past. This decides
/// whether to retry with a session — not whether to prompt for one.
pub fn is_youtube_auth_error_code(code: &str) -> bool {
    matches!(
        code,
        CODE_SIGN_IN_REQUIRED | "youtubeAuthRequired" | CODE_AUTH_INVALID
    )
}

/// Return `true` when a YouTube playability reason indicates sign-in or
/// anti-bot verification (e.g. `"Sign in to confirm you're not a bot"`).
pub fn is_bot_or_login_reason(reason: &str) -> bool {
    let lower = reason.to_ascii_lowercase();
    lower.contains("not a bot")
        || lower.contains("sign in to confirm")
        || lower.contains("login_required")
        || lower.contains("requires sign-in")
        || lower.contains("confirm your age")
}

/// Check whether a cookie domain belongs to YouTube or Google (suffix match,
/// avoiding `wry`'s exact-domain bug on leading-dot cookies).
pub fn is_youtube_or_google_cookie_domain(domain: Option<&str>) -> bool {
    let Some(raw) = domain else {
        return false;
    };
    let normalized = raw.trim().trim_start_matches('.').to_ascii_lowercase();
    normalized == "youtube.com"
        || normalized.ends_with(".youtube.com")
        || normalized == "google.com"
        || normalized.ends_with(".google.com")
}

/// Return `true` when `name` is a core Google/YouTube authenticated session
/// cookie.
pub fn is_youtube_auth_cookie_name(name: &str) -> bool {
    matches!(
        name,
        "SID"
            | "__Secure-1PSID"
            | "__Secure-3PSID"
            | "SAPISID"
            | "__Secure-1PAPISID"
            | "__Secure-3PAPISID"
            | "LOGIN_INFO"
    )
}

fn is_youtube_allowed_cookie_name(name: &str) -> bool {
    is_youtube_auth_cookie_name(name)
        || matches!(
            name,
            "HSID"
                | "SSID"
                | "APISID"
                | "SIDCC"
                | "__Secure-1PSIDCC"
                | "__Secure-3PSIDCC"
                | "__Secure-1PSIDTS"
                | "__Secure-3PSIDTS"
                | "PREF"
                | "SOCS"
                | "CONSENT"
                | "YSC"
                | "VISITOR_INFO1_LIVE"
                | "VISITOR_PRIVACY_METADATA"
                | "GPS"
        )
}

/// Whether `token` is safe inside a `Cookie` request header: ASCII only, no
/// cookie delimiter and no line break (mirrors the Xiaohongshu header builder).
fn is_safe_cookie_token(token: &str) -> bool {
    token.is_ascii() && !token.contains([';', '\r', '\n'])
}

fn is_youtube_specific_domain(domain: Option<&str>) -> bool {
    let Some(raw) = domain else {
        return false;
    };
    let normalized = raw.trim().trim_start_matches('.').to_ascii_lowercase();
    normalized == "youtube.com" || normalized.ends_with(".youtube.com")
}

/// Pure-Rust RFC 3174 SHA-1 hex digest (lowercase, 40 chars). Used solely for
/// YouTube `SAPISIDHASH` header generation without pulling in an extra crate.
fn sha1_hex(data: &[u8]) -> String {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for (i, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    format!("{h0:08x}{h1:08x}{h2:08x}{h3:08x}{h4:08x}")
}

/// Compute YouTube's `SAPISIDHASH` authorization header value for the `WEB`
/// InnerTube client: `SAPISIDHASH <timestamp>_<sha1(timestamp + " " + sapisid + " " + origin)>`.
pub fn compute_sapisidhash(sapisid: &str, origin: &str, timestamp_secs: u64) -> String {
    let payload = format!("{timestamp_secs} {sapisid} {origin}");
    let digest = sha1_hex(payload.as_bytes());
    format!("SAPISIDHASH {timestamp_secs}_{digest}")
}

/// Secret-safe YouTube authentication context extracted from Papr's shared
/// persistent WebView cookie store. Never logs or formats raw cookie values.
#[derive(Clone)]
pub struct YoutubeAuthContext {
    cookie_header: String,
    sapisid: Option<String>,
    user_agent: Option<String>,
    has_auth_session: bool,
    cookie_count: usize,
}

impl fmt::Debug for YoutubeAuthContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("YoutubeAuthContext")
            .field("has_auth_session", &self.has_auth_session)
            .field("cookie_count", &self.cookie_count)
            .field("has_sapisid", &self.sapisid.is_some())
            .field("has_user_agent", &self.user_agent.is_some())
            .finish()
    }
}

impl YoutubeAuthContext {
    /// Build a [`YoutubeAuthContext`] from `(domain, name, value)` cookie
    /// entries (e.g. from `webview.cookies()`). Only allowlisted cookies from
    /// `.youtube.com` / `.google.com` are retained; `.youtube.com` wins over
    /// `.google.com` on name collision.
    pub fn from_cookie_entries<'a>(
        entries: impl IntoIterator<Item = (Option<&'a str>, &'a str, &'a str)>,
        user_agent: Option<String>,
    ) -> Option<Self> {
        // Track `(is_yt_domain, value)` so `.youtube.com` overrides `.google.com`.
        let mut selected: BTreeMap<String, (bool, String)> = BTreeMap::new();
        for (domain, name, value) in entries {
            if !is_youtube_or_google_cookie_domain(domain) {
                continue;
            }
            let name = name.trim();
            let value = value.trim();
            if name.is_empty()
                || value.is_empty()
                || !is_youtube_allowed_cookie_name(name)
                // A cookie is a single header token: a delimiter, control
                // character or non-ASCII byte could smuggle in a second
                // cookie or header.
                || !is_safe_cookie_token(name)
                || !is_safe_cookie_token(value)
            {
                continue;
            }
            let yt_specific = is_youtube_specific_domain(domain);
            match selected.get(name) {
                Some((existing_yt, _)) if *existing_yt && !yt_specific => {}
                _ => {
                    selected.insert(name.to_string(), (yt_specific, value.to_string()));
                }
            }
        }
        if selected.is_empty() {
            return None;
        }

        let has_auth_session = selected.keys().any(|k| is_youtube_auth_cookie_name(k));
        let sapisid = selected
            .get("__Secure-3PAPISID")
            .or_else(|| selected.get("SAPISID"))
            .or_else(|| selected.get("__Secure-1PAPISID"))
            .map(|(_, v)| v.clone());

        let cookie_header = selected
            .iter()
            .map(|(k, (_, v))| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("; ");

        Some(Self {
            cookie_header,
            sapisid,
            user_agent: user_agent.filter(|ua| !ua.trim().is_empty()),
            has_auth_session,
            cookie_count: selected.len(),
        })
    }

    pub fn has_auth_session(&self) -> bool {
        self.has_auth_session
    }

    /// The raw session cookies, for building the `Cookie` header of an
    /// authenticated request inside this crate — never for display.
    pub(crate) fn cookie_header(&self) -> &str {
        &self.cookie_header
    }

    /// The raw SAPISID, for computing `SAPISIDHASH` inside this crate.
    pub(crate) fn sapisid(&self) -> Option<&str> {
        self.sapisid.as_deref()
    }

    pub fn user_agent(&self) -> Option<&str> {
        self.user_agent.as_deref()
    }

    pub fn sapisidhash_header(&self, origin: &str) -> Option<String> {
        let sapisid = self.sapisid()?;
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Some(compute_sapisidhash(sapisid, origin, ts))
    }
}

/// Hosts that may receive the authenticated `Cookie` header on a GET:
/// YouTube itself, as an exact match. Never a suffix match — neither
/// lookalike registrable domains nor other Google properties that happen to
/// sit under `google.com` (Apps Script, Docs, Mail, …) qualify.
const YOUTUBE_AUTH_GET_HOSTS: &[&str] = &["youtube.com", "www.youtube.com", "m.youtube.com"];

/// Loopback is admitted only in unit tests, where the authenticated flows run
/// against a mock server; never in a real build.
fn is_test_loopback_host(host: &str) -> bool {
    #[cfg(test)]
    {
        matches!(host, "127.0.0.1" | "localhost" | "::1")
    }
    #[cfg(not(test))]
    {
        let _ = host;
        false
    }
}

/// Whether the authenticated `Cookie` header may be attached to a GET for
/// `raw_url`: `https` on an exact YouTube host (plus loopback in unit tests).
fn can_send_youtube_auth_to_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    (parsed.scheme() == "https" && YOUTUBE_AUTH_GET_HOSTS.contains(&host.as_str()))
        || is_test_loopback_host(&host)
}

/// The only endpoint that may receive `Authorization: SAPISIDHASH` (with the
/// session `Cookie` on its POST): YouTube's constant InnerTube player URL.
/// Loopback is admitted in unit tests so the authenticated flow can be driven
/// against a mock server.
fn innertube_endpoint_accepts_auth(endpoint: &str) -> bool {
    endpoint == INNERTUBE_PLAYER_ENDPOINT
        || Url::parse(endpoint)
            .ok()
            .and_then(|u| u.host_str().map(is_test_loopback_host))
            .unwrap_or(false)
}

#[derive(Debug, Clone, Copy)]
struct InnerTubeClient {
    name: &'static str,
    version: &'static str,
    user_agent: &'static str,
    client_name_header: &'static str,
    device_make: Option<&'static str>,
    device_model: Option<&'static str>,
    os_name: Option<&'static str>,
    os_version: Option<&'static str>,
    android_sdk_version: Option<u32>,
}

const INNERTUBE_CLIENTS: &[InnerTubeClient] = &[
    InnerTubeClient {
        name: "ANDROID",
        version: "20.10.38",
        user_agent: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
        client_name_header: "3",
        device_make: None,
        device_model: None,
        os_name: Some("Android"),
        os_version: Some("14"),
        android_sdk_version: Some(34),
    },
    InnerTubeClient {
        name: "IOS",
        version: "20.10.4",
        user_agent: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        client_name_header: "5",
        device_make: Some("Apple"),
        device_model: Some("iPhone16,2"),
        os_name: Some("iPhone"),
        os_version: Some("18.3.2.22D82"),
        android_sdk_version: None,
    },
    InnerTubeClient {
        name: "ANDROID_VR",
        version: "1.60.19",
        user_agent: "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
        client_name_header: "28",
        device_make: Some("Oculus"),
        device_model: Some("Quest 3"),
        os_name: Some("Android"),
        os_version: Some("12L"),
        android_sdk_version: Some(32),
    },
];

const WEB_INNERTUBE_CLIENT: InnerTubeClient = InnerTubeClient {
    name: "WEB",
    version: "2.20250312.04.00",
    user_agent: fetch::USER_AGENT,
    client_name_header: "1",
    device_make: None,
    device_model: None,
    os_name: None,
    os_version: None,
    android_sdk_version: None,
};

#[derive(Debug, Clone, PartialEq, Eq)]
enum PlayabilityStatus {
    Ok,
    LoginRequired(Option<String>),
    Unplayable(Option<String>),
    LiveStreamOffline(Option<String>),
    Error(Option<String>),
    Other {
        status: String,
        reason: Option<String>,
    },
}

static XML_TEXT_SELECTOR: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("text").expect("text selector is valid"));
static SRV3_P_SELECTOR: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("p[t]").expect("p[t] selector is valid"));

/// A single caption track advertised in YouTube's player payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptionTrack {
    pub base_url: String,
    pub language_code: String,
    pub is_auto: bool,
    pub name: Option<String>,
}

/// A single timed caption cue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptionCue {
    pub start_ms: u64,
    pub dur_ms: u64,
    pub text: String,
}

/// A grouped, readable transcript paragraph anchored to an integer start second.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptParagraph {
    pub start_sec: u32,
    pub text: String,
}

/// Extract an 11-character YouTube video ID from standard watch, short, embed,
/// shorts, or live URLs.
pub fn extract_video_id(raw_url: &str) -> Option<String> {
    let url = Url::parse(raw_url).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let is_yt = host == "youtube.com"
        || host.ends_with(".youtube.com")
        || host == "youtube-nocookie.com"
        || host.ends_with(".youtube-nocookie.com");
    let is_short = host == "youtu.be" || host.ends_with(".youtu.be");

    if !is_yt && !is_short {
        return None;
    }

    if is_short {
        let seg = url.path_segments()?.find(|s| !s.is_empty())?;
        return is_valid_video_id(seg).then(|| seg.to_string());
    }

    if let Some((_, v)) = url.query_pairs().find(|(k, _)| k == "v") {
        if is_valid_video_id(&v) {
            return Some(v.into_owned());
        }
    }

    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    if segments.len() >= 2
        && matches!(segments[0], "embed" | "shorts" | "live" | "v")
        && is_valid_video_id(segments[1])
    {
        return Some(segments[1].to_string());
    }
    None
}

fn is_valid_video_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Normalize a YouTube video URL to its canonical watch page URL so caption
/// tracks in `ytInitialPlayerResponse` are always present.
pub fn watch_url(raw_url: &str) -> String {
    match extract_video_id(raw_url) {
        Some(id) => format!("https://www.youtube.com/watch?v={id}"),
        None => raw_url.to_string(),
    }
}

/// Parse available caption tracks from a YouTube watch page HTML document.
pub fn parse_caption_tracks(watch_html: &str) -> Vec<CaptionTrack> {
    if let Some(tracks) = extract_tracks_from_player_response(watch_html) {
        if !tracks.is_empty() {
            return tracks;
        }
    }
    extract_tracks_from_inline_array(watch_html).unwrap_or_default()
}

fn extract_player_response_from_html(html: &str) -> Option<Value> {
    const MARKER: &str = "ytInitialPlayerResponse";
    let mut search_from = 0;
    let mut first_valid: Option<Value> = None;

    while let Some(rel) = html[search_from..].find(MARKER) {
        let after_marker = search_from + rel + MARKER.len();
        search_from = after_marker;

        let tail = &html[after_marker..];
        let trimmed = tail.trim_start();
        let Some(after_eq) = trimmed.strip_prefix('=') else {
            continue;
        };
        let after_eq_trimmed = after_eq.trim_start();
        if !after_eq_trimmed.starts_with('{') {
            continue;
        }

        let Some(json_slice) = extract_balanced_json(after_eq_trimmed, b'{', b'}') else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(json_slice) else {
            continue;
        };
        if val
            .pointer("/captions/playerCaptionsTracklistRenderer/captionTracks")
            .and_then(Value::as_array)
            .is_some()
        {
            return Some(val);
        }
        if first_valid.is_none() {
            first_valid = Some(val);
        }
    }
    first_valid
}

fn extract_tracks_from_player_response(html: &str) -> Option<Vec<CaptionTrack>> {
    let val = extract_player_response_from_html(html)?;
    let arr = val
        .pointer("/captions/playerCaptionsTracklistRenderer/captionTracks")
        .and_then(Value::as_array)?;
    Some(parse_track_array(arr))
}

fn parse_tracks_from_player_response(player_response: &Value) -> Vec<CaptionTrack> {
    player_response
        .pointer("/captions/playerCaptionsTracklistRenderer/captionTracks")
        .and_then(Value::as_array)
        .map(|arr| parse_track_array(arr))
        .unwrap_or_default()
}

fn build_innertube_player_request(video_id: &str, client: &InnerTubeClient) -> Value {
    let mut client_obj = serde_json::Map::new();
    client_obj.insert("clientName".into(), json!(client.name));
    client_obj.insert("clientVersion".into(), json!(client.version));
    client_obj.insert("hl".into(), json!("en"));
    client_obj.insert("gl".into(), json!("US"));
    if let Some(make) = client.device_make {
        client_obj.insert("deviceMake".into(), json!(make));
    }
    if let Some(model) = client.device_model {
        client_obj.insert("deviceModel".into(), json!(model));
    }
    if let Some(os_name) = client.os_name {
        client_obj.insert("osName".into(), json!(os_name));
    }
    if let Some(os_version) = client.os_version {
        client_obj.insert("osVersion".into(), json!(os_version));
    }
    if let Some(sdk) = client.android_sdk_version {
        client_obj.insert("androidSdkVersion".into(), json!(sdk));
    }

    json!({
        "videoId": video_id,
        "context": {
            "client": Value::Object(client_obj),
        },
        "contentCheckOk": true,
        "racyCheckOk": true,
    })
}

fn parse_playability_status(player_response: &Value) -> Option<PlayabilityStatus> {
    let ps = player_response.get("playabilityStatus")?;
    let status = ps.get("status").and_then(Value::as_str)?.trim();
    if status.is_empty() {
        return None;
    }
    let reason = extract_playability_reason(ps);
    match status {
        "OK" => Some(PlayabilityStatus::Ok),
        "LOGIN_REQUIRED" => Some(PlayabilityStatus::LoginRequired(reason)),
        "UNPLAYABLE" => Some(PlayabilityStatus::Unplayable(reason)),
        "LIVE_STREAM_OFFLINE" => Some(PlayabilityStatus::LiveStreamOffline(reason)),
        "ERROR" => Some(PlayabilityStatus::Error(reason)),
        other => Some(PlayabilityStatus::Other {
            status: other.to_string(),
            reason,
        }),
    }
}

fn extract_playability_reason(ps: &Value) -> Option<String> {
    if let Some(r) = ps.get("reason").and_then(Value::as_str) {
        let trimmed = r.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(msg) = ps
        .get("messages")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(Value::as_str)
    {
        let trimmed = msg.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    extract_track_name(ps.pointer("/errorScreen/playerErrorMessageRenderer/subreason")).or_else(
        || extract_track_name(ps.pointer("/errorScreen/playerErrorMessageRenderer/reason")),
    )
}

fn is_auth_playability_failure(status: &PlayabilityStatus) -> bool {
    match status {
        // `LOGIN_REQUIRED` is only a session/bot problem when YouTube asks the
        // viewer to prove they are not a bot. A private, members-only or
        // removed video reports `LOGIN_REQUIRED` as well — with a perfectly
        // valid session.
        PlayabilityStatus::LoginRequired(reason) => {
            reason.as_deref().is_some_and(is_bot_or_login_reason)
        }
        PlayabilityStatus::Unplayable(Some(reason))
        | PlayabilityStatus::Error(Some(reason))
        | PlayabilityStatus::Other {
            reason: Some(reason),
            ..
        } => is_bot_or_login_reason(reason),
        _ => false,
    }
}

#[cfg(test)]
fn playability_error(status: &PlayabilityStatus) -> AppError {
    playability_error_with_auth(status, false)
}

fn playability_error_with_auth(status: &PlayabilityStatus, used_auth: bool) -> AppError {
    if is_auth_playability_failure(status) {
        let code = if used_auth {
            CODE_AUTH_INVALID
        } else {
            CODE_SIGN_IN_REQUIRED
        };
        let reason = match status {
            PlayabilityStatus::LoginRequired(r)
            | PlayabilityStatus::Unplayable(r)
            | PlayabilityStatus::Error(r)
            | PlayabilityStatus::Other { reason: r, .. } => r.as_deref(),
            _ => None,
        };
        return match reason {
            Some(r) if !r.trim().is_empty() => AppError::coded_detail(code, r.to_string()),
            _ => AppError::code(code),
        };
    }
    match status {
        PlayabilityStatus::Ok => AppError::code("youtubeNoCaptions"),
        // Signed in, a `LOGIN_REQUIRED` that is not a bot check means the
        // video is simply not available to this viewer. Report it as
        // unplayable: asking for yet another sign-in would not help.
        PlayabilityStatus::LoginRequired(reason) if used_auth => match reason {
            Some(r) if !r.trim().is_empty() => {
                AppError::coded_detail("youtubeUnplayable", r.clone())
            }
            _ => AppError::code("youtubeUnplayable"),
        },
        PlayabilityStatus::LoginRequired(Some(reason)) => {
            AppError::coded_detail(CODE_SIGN_IN_REQUIRED, reason.clone())
        }
        PlayabilityStatus::LoginRequired(None) => AppError::code(CODE_SIGN_IN_REQUIRED),
        PlayabilityStatus::Unplayable(Some(reason)) => {
            AppError::coded_detail("youtubeUnplayable", reason.clone())
        }
        PlayabilityStatus::Unplayable(None) => AppError::code("youtubeUnplayable"),
        PlayabilityStatus::LiveStreamOffline(Some(reason)) => {
            AppError::coded_detail("youtubeLiveOffline", reason.clone())
        }
        PlayabilityStatus::LiveStreamOffline(None) => AppError::code("youtubeLiveOffline"),
        PlayabilityStatus::Error(Some(reason)) => {
            AppError::coded_detail("youtubeUnavailable", reason.clone())
        }
        PlayabilityStatus::Error(None) => AppError::code("youtubeUnavailable"),
        PlayabilityStatus::Other {
            status,
            reason: Some(reason),
        } => AppError::coded_detail("youtubeUnavailable", format!("{status}: {reason}")),
        PlayabilityStatus::Other {
            status,
            reason: None,
        } => AppError::coded_detail("youtubeUnavailable", status.clone()),
    }
}

fn extract_best_thumbnail(player_response: &Value) -> Option<String> {
    let thumbnails = player_response
        .pointer("/videoDetails/thumbnail/thumbnails")
        .and_then(Value::as_array)?;

    thumbnails
        .iter()
        .enumerate()
        .filter_map(|(idx, item)| {
            let url = item.get("url").and_then(Value::as_str)?.trim();
            if url.is_empty() {
                return None;
            }
            let width = item.get("width").and_then(Value::as_u64).unwrap_or(0);
            let height = item.get("height").and_then(Value::as_u64).unwrap_or(0);
            let area = width.saturating_mul(height);
            Some(((area, width, idx), url.to_string()))
        })
        .max_by_key(|(rank, _)| *rank)
        .map(|(_, url)| url)
}

fn fallback_thumbnail_url(video_id: &str) -> String {
    format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg")
}

/// Detect the creator's original audio language from `streamingData` formats
/// on multi-audio or AI auto-dubbed videos.
#[cfg(test)]
fn extract_original_audio_language(player_response: &Value) -> Option<String> {
    extract_original_audio_language_ranked(player_response).map(|(_, lang)| lang)
}

fn extract_original_audio_language_ranked(player_response: &Value) -> Option<(u8, String)> {
    let mut best: Option<(u8, String)> = None;

    for pointer in ["/streamingData/adaptiveFormats", "/streamingData/formats"] {
        let Some(formats) = player_response.pointer(pointer).and_then(Value::as_array) else {
            continue;
        };
        for fmt in formats {
            let Some(audio_track) = fmt.get("audioTrack") else {
                continue;
            };
            let is_auto_dubbed = audio_track.get("isAutoDubbed").and_then(Value::as_bool);
            if is_auto_dubbed == Some(true) {
                continue;
            }
            let id = audio_track
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let Some(lang) = extract_lang_from_audio_track_id(id) else {
                continue;
            };
            let display_name = audio_track
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or("");
            let audio_is_default = audio_track
                .get("audioIsDefault")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let has_original_marker =
                display_name.to_ascii_lowercase().contains("original") || id.ends_with(".4");

            let rank = if has_original_marker {
                0
            } else if is_auto_dubbed == Some(false) && audio_is_default {
                1
            } else if is_auto_dubbed == Some(false) {
                2
            } else if audio_is_default {
                3
            } else {
                continue;
            };

            if best.as_ref().is_none_or(|(best_rank, _)| rank < *best_rank) {
                best = Some((rank, lang));
            }
        }
    }

    best
}

fn merge_original_audio_language(best: &mut Option<(u8, String)>, candidate: Option<(u8, String)>) {
    let Some((rank, lang)) = candidate else {
        return;
    };
    if best.as_ref().is_none_or(|(best_rank, _)| rank < *best_rank) {
        *best = Some((rank, lang));
    }
}

fn extract_lang_from_audio_track_id(id: &str) -> Option<String> {
    let raw = id.split('.').next()?.trim();
    if raw.is_empty() {
        return None;
    }
    // Sanity check: BCP-47 language tags are ASCII alphanumeric + '-' / '_'.
    if raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Some(raw.to_string())
    } else {
        None
    }
}

/// Returns `true` when a timedtext `baseUrl` carries YouTube's `exp=xpe`
/// experiment flag, which requires a PO-Token and returns an empty 0-byte body
/// to unauthenticated fetches.
fn is_po_token_restricted_url(raw_url: &str) -> bool {
    if let Ok(parsed) = Url::parse(raw_url) {
        return parsed.query_pairs().any(|(k, v)| {
            (k.eq_ignore_ascii_case("exp")
                && v.split(',')
                    .any(|part| part.trim().eq_ignore_ascii_case("xpe")))
                || k.eq_ignore_ascii_case("exp=xpe")
        });
    }
    let lower = raw_url.to_ascii_lowercase();
    lower.contains("exp=xpe") || lower.contains("exp%3dxpe")
}

fn extract_tracks_from_inline_array(html: &str) -> Option<Vec<CaptionTrack>> {
    const MARKER: &str = "\"captionTracks\"";
    let mut search_from = 0;

    while let Some(rel) = html[search_from..].find(MARKER) {
        let after_marker = search_from + rel + MARKER.len();
        search_from = after_marker;

        let tail = html[after_marker..].trim_start();
        let Some(after_colon) = tail.strip_prefix(':') else {
            continue;
        };
        let after_colon_trimmed = after_colon.trim_start();
        if !after_colon_trimmed.starts_with('[') {
            continue;
        }
        let Some(json_slice) = extract_balanced_json(after_colon_trimmed, b'[', b']') else {
            continue;
        };
        let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(json_slice) else {
            continue;
        };
        return Some(parse_track_array(&arr));
    }
    None
}

/// Extract a balanced JSON object or array starting at byte 0 of `s`, respecting
/// JSON string literals and backslash escapes.
fn extract_balanced_json(s: &str, open: u8, close: u8) -> Option<&str> {
    let bytes = s.as_bytes();
    if bytes.first().copied() != Some(open) {
        return None;
    }
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;

    for (i, &b) in bytes.iter().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            c if c == open => depth += 1,
            c if c == close => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(&s[..=i]);
                }
            }
            _ => {}
        }
    }
    None
}

fn parse_track_array(arr: &[Value]) -> Vec<CaptionTrack> {
    let mut tracks = Vec::new();
    for item in arr {
        let Some(base_url) = item.get("baseUrl").and_then(Value::as_str) else {
            continue;
        };
        let base_url = base_url.trim();
        if base_url.is_empty() || is_po_token_restricted_url(base_url) {
            continue;
        }
        let language_code = item
            .get("languageCode")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let kind = item.get("kind").and_then(Value::as_str);
        let vss_id = item.get("vssId").and_then(Value::as_str);
        let is_auto = kind == Some("asr") || vss_id.is_some_and(|v| v.starts_with("a."));
        let name = extract_track_name(item.get("name"));

        tracks.push(CaptionTrack {
            base_url: base_url.to_string(),
            language_code,
            is_auto,
            name,
        });
    }
    tracks
}

fn extract_track_name(name_val: Option<&Value>) -> Option<String> {
    let v = name_val?;
    if let Some(simple) = v.get("simpleText").and_then(Value::as_str) {
        let trimmed = simple.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(runs) = v.get("runs").and_then(Value::as_array) {
        let joined: String = runs
            .iter()
            .filter_map(|r| r.get("text").and_then(Value::as_str))
            .collect();
        let trimmed = joined.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// Select the best available caption track.
///
/// Priority:
/// 1. Manual captions are always preferred over auto-generated (`asr`) captions.
/// 2. Within the same tier (manual or auto), match `preferred_lang` by exact
///    normalized language (`en` == `en`) or primary subtag (`zh` matches `zh-Hans`).
/// 3. Within the same tier, prefer the detected original audio language.
/// 4. Fall back to English (`en` / `en-*`), then the first available track.
pub fn select_best_track<'a>(
    tracks: &'a [CaptionTrack],
    preferred_lang: Option<&str>,
) -> Option<&'a CaptionTrack> {
    select_best_track_with_original(tracks, preferred_lang, None)
}

fn select_best_track_with_original<'a>(
    tracks: &'a [CaptionTrack],
    preferred_lang: Option<&str>,
    original_lang: Option<&str>,
) -> Option<&'a CaptionTrack> {
    let pref = preferred_lang
        .map(normalize_lang_tag)
        .filter(|s| !s.is_empty());
    let orig = original_lang
        .map(normalize_lang_tag)
        .filter(|s| !s.is_empty());

    tracks
        .iter()
        .enumerate()
        .min_by_key(|(idx, track)| {
            (
                track_priority(track, pref.as_deref(), orig.as_deref()),
                *idx,
            )
        })
        .map(|(_, track)| track)
}

fn lang_match_rank(track_lang: &str, target_lang: &str) -> Option<u8> {
    if track_lang == target_lang {
        return Some(0);
    }
    if primary_lang_subtag(track_lang) == primary_lang_subtag(target_lang) {
        // For Chinese (`zh`), slightly prefer Simplified (`zh-hans` / `zh-cn`)
        // when the preference is bare `zh`.
        if target_lang == "zh" && matches!(track_lang, "zh-hans" | "zh-cn") {
            return Some(1);
        }
        return Some(2);
    }
    None
}

fn track_priority(track: &CaptionTrack, pref: Option<&str>, orig: Option<&str>) -> (u8, u8, u8) {
    let auto_rank = if track.is_auto { 1 } else { 0 };
    let lang = normalize_lang_tag(&track.language_code);

    let (lang_tier, sub_rank) = if let Some(sub_rank) = pref.and_then(|p| lang_match_rank(&lang, p))
    {
        (0, sub_rank)
    } else if let Some(sub_rank) = orig.and_then(|o| lang_match_rank(&lang, o)) {
        (1, sub_rank)
    } else {
        let fallback_lang_rank = if lang == "en" {
            0
        } else if primary_lang_subtag(&lang) == "en" {
            1
        } else {
            2
        };
        (2, fallback_lang_rank)
    };

    (auto_rank, lang_tier, sub_rank)
}

fn normalize_lang_tag(tag: &str) -> String {
    tag.trim().replace('_', "-").to_ascii_lowercase()
}

fn primary_lang_subtag(normalized_tag: &str) -> &str {
    normalized_tag.split('-').next().unwrap_or(normalized_tag)
}

/// Parse YouTube `fmt=json3` timedtext caption payload into cues.
pub fn parse_json3_captions(json: &str) -> AppResult<Vec<CaptionCue>> {
    let root: Value = serde_json::from_str(json)
        .map_err(|e| AppError::other(format!("youtube json3 parse: {e}")))?;
    let Some(events) = root.get("events").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };

    let mut cues = Vec::new();
    for ev in events {
        let Some(segs) = ev.get("segs").and_then(Value::as_array) else {
            continue;
        };
        let mut raw = String::new();
        for seg in segs {
            if let Some(piece) = seg.get("utf8").and_then(Value::as_str) {
                raw.push_str(piece);
            }
        }
        let cleaned = clean_cue_text(&decode_entities(&raw));
        if cleaned.is_empty() {
            continue;
        }
        let start_ms = ev.get("tStartMs").and_then(Value::as_u64).unwrap_or(0);
        let dur_ms = ev.get("dDurationMs").and_then(Value::as_u64).unwrap_or(0);
        cues.push(CaptionCue {
            start_ms,
            dur_ms,
            text: cleaned,
        });
    }
    Ok(cues)
}

/// Parse YouTube XML timedtext payloads — supports both classic
/// `<transcript><text start="1.2" dur="3.4">...</text></transcript>` and SRV3
/// `<timedtext format="3"><body><p t="1200" d="3400"><s>...</s></p></body></timedtext>`.
pub fn parse_xml_captions(xml: &str) -> AppResult<Vec<CaptionCue>> {
    let trimmed = xml.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let doc = Html::parse_fragment(trimmed);

    // Try classic `<transcript><text start="..." dur="...">` first.
    let mut cues = Vec::new();
    for el in doc.select(&XML_TEXT_SELECTOR) {
        let Some(start_str) = el.value().attr("start") else {
            continue;
        };
        let start_secs: f64 = start_str.trim().parse::<f64>().unwrap_or(0.0).max(0.0);
        let dur_secs: f64 = el
            .value()
            .attr("dur")
            .and_then(|d| d.trim().parse::<f64>().ok())
            .unwrap_or(0.0)
            .max(0.0);
        let raw: String = el.text().collect();
        // `scraper` decodes the outer XML layer; `decode_entities` handles
        // YouTube's classic double-encoded entities (e.g. `&amp;#39;` -> `&#39;` -> `'`).
        let cleaned = clean_cue_text(&decode_entities(&raw));
        if cleaned.is_empty() {
            continue;
        }
        cues.push(CaptionCue {
            start_ms: (start_secs * 1000.0).round() as u64,
            dur_ms: (dur_secs * 1000.0).round() as u64,
            text: cleaned,
        });
    }
    if !cues.is_empty() {
        return Ok(cues);
    }

    // Fallback: SRV3 `<timedtext><body><p t="..." d="...">...</p></body></timedtext>`.
    for el in doc.select(&SRV3_P_SELECTOR) {
        let Some(t_str) = el.value().attr("t") else {
            continue;
        };
        let Ok(start_ms) = t_str.trim().parse::<u64>() else {
            continue;
        };
        let dur_ms = el
            .value()
            .attr("d")
            .and_then(|d| d.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let raw: String = el.text().collect();
        let cleaned = clean_cue_text(&decode_entities(&raw));
        if cleaned.is_empty() {
            continue;
        }
        cues.push(CaptionCue {
            start_ms,
            dur_ms,
            text: cleaned,
        });
    }

    Ok(cues)
}

/// Decode common named and numeric (decimal/hex) HTML/XML entities.
pub fn decode_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        let Some(semi_idx) = after_amp.find(';') else {
            out.push('&');
            rest = after_amp;
            continue;
        };
        // Guard against scanning across whitespace or absurdly long tokens.
        let token = &after_amp[..semi_idx];
        if token.is_empty() || token.len() > 16 || token.contains(char::is_whitespace) {
            out.push('&');
            rest = after_amp;
            continue;
        }

        if let Some(decoded) = decode_single_entity(token) {
            out.push_str(&decoded);
            rest = &after_amp[semi_idx + 1..];
        } else {
            out.push('&');
            rest = after_amp;
        }
    }
    out.push_str(rest);
    out
}

fn decode_single_entity(token: &str) -> Option<String> {
    if let Some(num) = token.strip_prefix('#') {
        let code = if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
            u32::from_str_radix(hex, 16).ok()?
        } else {
            num.parse::<u32>().ok()?
        };
        return char::from_u32(code).map(|c| c.to_string());
    }
    let s = match token {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "mdash" => "—",
        "ndash" => "–",
        "hellip" => "…",
        "lsquo" => "‘",
        "rsquo" => "’",
        "ldquo" => "“",
        "rdquo" => "”",
        _ => return None,
    };
    Some(s.to_string())
}

pub(crate) fn clean_cue_text(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Timestamp abstraction for shared cue grouping so YouTube can preserve exact
/// `u64` millisecond arithmetic while Podcast uses `f64` seconds.
pub(crate) trait CueTime: Copy + PartialOrd {
    fn saturating_delta(self, earlier: Self) -> Self;
    fn max_time(self, other: Self) -> Self;
}

impl CueTime for u64 {
    fn saturating_delta(self, earlier: Self) -> Self {
        self.saturating_sub(earlier)
    }

    fn max_time(self, other: Self) -> Self {
        self.max(other)
    }
}

impl CueTime for f64 {
    fn saturating_delta(self, earlier: Self) -> Self {
        (self - earlier).max(0.0)
    }

    fn max_time(self, other: Self) -> Self {
        self.max(other)
    }
}

pub(crate) struct CueGroupingConfig<T> {
    pub gap_break: T,
    pub soft_char_limit: usize,
    pub soft_duration: T,
    pub hard_char_limit: usize,
    pub hard_duration: T,
    pub break_on_speaker_change: bool,
}

pub(crate) struct GroupableCue<'a, T> {
    pub start: T,
    pub end: T,
    pub speaker: Option<&'a str>,
    pub text: &'a str,
}

pub(crate) struct GroupedCue<T> {
    pub start: T,
    pub end: T,
    pub speaker: Option<String>,
    pub text: String,
}

/// Group short transcript cues into readable timestamped blocks according to
/// pause-gap, soft/hard length and duration limits, optional speaker-change
/// breaks, and CJK-aware spacing.
pub(crate) fn group_cues<'a, T: CueTime>(
    cues: impl IntoIterator<Item = GroupableCue<'a, T>>,
    config: &CueGroupingConfig<T>,
) -> Vec<GroupedCue<T>> {
    let mut out: Vec<GroupedCue<T>> = Vec::new();
    let mut cur: Option<GroupedCue<T>> = None;
    let mut prev_text = String::new();

    for cue in cues {
        let text = cue.text.trim();
        if text.is_empty() {
            continue;
        }
        // Auto-captions occasionally emit consecutive identical cues.
        if !prev_text.is_empty() && text == prev_text {
            if let Some(ref mut active) = cur {
                active.end = active.end.max_time(cue.end);
            }
            continue;
        }

        let should_break = match cur.as_ref() {
            None => false,
            Some(active) => {
                let speaker_changed = config.break_on_speaker_change
                    && match (active.speaker.as_deref(), cue.speaker) {
                        (Some(a), Some(b)) => a != b,
                        (None, Some(_)) => true,
                        // If a subsequent cue omits speaker in WebVTT, keep current speaker
                        // unless there's a long pause.
                        _ => false,
                    };
                let gap = cue.start.saturating_delta(active.end);
                let elapsed = cue.start.saturating_delta(active.start);
                let chars = active.text.chars().count();
                let ends_sentence = ends_with_sentence_punct(&active.text);

                speaker_changed
                    || gap >= config.gap_break
                    || (ends_sentence
                        && (chars >= config.soft_char_limit || elapsed >= config.soft_duration))
                    || chars >= config.hard_char_limit
                    || elapsed >= config.hard_duration
            }
        };

        if should_break {
            if let Some(finished) = cur.take() {
                out.push(finished);
            }
        }

        match cur.as_mut() {
            None => {
                cur = Some(GroupedCue {
                    start: cue.start,
                    end: cue.end.max_time(cue.start),
                    speaker: cue.speaker.map(str::to_owned),
                    text: text.to_string(),
                });
            }
            Some(active) => {
                if needs_space_between(&active.text, text) {
                    active.text.push(' ');
                }
                active.text.push_str(text);
                active.end = active.end.max_time(cue.end);
            }
        }
        prev_text.clear();
        prev_text.push_str(text);
    }

    if let Some(finished) = cur {
        out.push(finished);
    }
    out
}

/// Group short caption cues into readable timestamped paragraphs.
pub fn group_cues_into_paragraphs(cues: &[CaptionCue]) -> Vec<TranscriptParagraph> {
    const CONFIG: CueGroupingConfig<u64> = CueGroupingConfig {
        gap_break: 2_000,
        soft_char_limit: 240,
        soft_duration: 35_000,
        hard_char_limit: 480,
        hard_duration: 60_000,
        break_on_speaker_change: false,
    };

    group_cues(
        cues.iter().map(|cue| GroupableCue {
            start: cue.start_ms,
            end: cue.start_ms.saturating_add(cue.dur_ms),
            speaker: None,
            text: &cue.text,
        }),
        &CONFIG,
    )
    .into_iter()
    .map(|g| TranscriptParagraph {
        start_sec: ms_to_sec(g.start),
        text: g.text,
    })
    .collect()
}

fn ms_to_sec(ms: u64) -> u32 {
    (ms / 1000).min(u32::MAX as u64) as u32
}

pub(crate) fn ends_with_sentence_punct(s: &str) -> bool {
    let trimmed = s.trim_end_matches(['"', '\'', '”', '’', ')', ']', '」', '』']);
    trimmed.ends_with(['.', '!', '?', '。', '！', '？'])
}

pub(crate) fn needs_space_between(left: &str, right: &str) -> bool {
    let Some(last) = left.chars().last() else {
        return false;
    };
    let Some(first) = right.chars().next() else {
        return false;
    };
    !(is_cjk(last) && is_cjk(first))
}

pub(crate) fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x3000..=0x303F
            | 0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0x4E00..=0x9FFF
            | 0xFF00..=0xFFEF
    )
}

/// Format an integer second offset as `M:SS` (under 1 hour) or `H:MM:SS`.
pub fn format_timestamp(seconds: u32) -> String {
    let h = seconds / 3600;
    let m = (seconds % 3600) / 60;
    let s = seconds % 60;
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

/// Render grouped transcript paragraphs into sanitized semantic HTML.
pub fn render_transcript_html(paragraphs: &[TranscriptParagraph]) -> String {
    let mut raw = String::from(r#"<section class="yt-transcript">"#);
    for p in paragraphs {
        let ts = format_timestamp(p.start_sec);
        let text = sanitize::escape_html(&p.text);
        raw.push_str(&format!(
            r#"<p class="yt-cue"><button type="button" class="yt-ts" data-yt-start="{}">{}</button> <span class="yt-cue-text">{}</span></p>"#,
            p.start_sec, ts, text
        ));
    }
    raw.push_str("</section>");
    sanitize::sanitize_transcript(&raw)
}

fn with_json3_format(base_url: &str) -> Option<String> {
    let mut url = Url::parse(base_url).ok()?;
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(k, _)| k != "fmt")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    {
        let mut q = url.query_pairs_mut();
        q.clear();
        for (k, v) in pairs {
            q.append_pair(&k, &v);
        }
        q.append_pair("fmt", "json3");
    }
    Some(url.to_string())
}

/// Raw subtitle cue extracted from a WebVTT or SRT payload before pipeline-specific
/// tag stripping, speaker extraction, or HTML entity decoding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawSubtitleCue {
    pub(crate) start_ms: u64,
    pub(crate) end_ms: u64,
    pub(crate) raw_text: String,
}

fn starts_with_ignore_ascii_case(s: &str, prefix: &str) -> bool {
    s.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

/// Parse WebVTT or SRT subtitle blocks into raw timed cues.
///
/// Strips UTF-8 BOM, normalizes `\r\n` and isolated `\r` line endings, splits
/// on blank lines, optionally skips case-insensitive WebVTT metadata headers
/// (`WEBVTT`, `NOTE`, `STYLE`, `REGION`), and validates timestamps strictly.
pub(crate) fn parse_raw_subtitle_blocks(
    input: &str,
    skip_vtt_headers: bool,
) -> Vec<RawSubtitleCue> {
    let normalized = input
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut cues = Vec::new();

    for block in normalized.split("\n\n") {
        let lines: Vec<&str> = block
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }
        if skip_vtt_headers {
            let first = lines[0];
            if starts_with_ignore_ascii_case(first, "WEBVTT")
                || starts_with_ignore_ascii_case(first, "NOTE")
                || starts_with_ignore_ascii_case(first, "STYLE")
                || starts_with_ignore_ascii_case(first, "REGION")
            {
                continue;
            }
        }

        let Some(ts_idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let Some((start_ms, end_ms)) = parse_vtt_timestamp_line(lines[ts_idx]) else {
            continue;
        };
        if ts_idx + 1 >= lines.len() {
            continue;
        }
        let raw_text = lines[ts_idx + 1..].join(" ");
        cues.push(RawSubtitleCue {
            start_ms,
            end_ms,
            raw_text,
        });
    }

    cues
}

/// Parse WebVTT caption payloads into timed cues.
fn parse_vtt_captions(vtt: &str) -> AppResult<Vec<CaptionCue>> {
    let mut cues = Vec::new();
    for raw in parse_raw_subtitle_blocks(vtt, true) {
        let stripped = strip_vtt_tags(&raw.raw_text);
        let cleaned = clean_cue_text(&decode_entities(&stripped));
        if cleaned.is_empty() {
            continue;
        }
        cues.push(CaptionCue {
            start_ms: raw.start_ms,
            dur_ms: raw.end_ms.saturating_sub(raw.start_ms),
            text: cleaned,
        });
    }
    Ok(cues)
}

fn parse_vtt_timestamp_line(line: &str) -> Option<(u64, u64)> {
    let (left, right) = line.split_once("-->")?;
    let start_token = left.split_whitespace().next()?;
    let end_token = right.split_whitespace().next()?;
    let start_ms = parse_vtt_timestamp(start_token)?;
    let end_ms = parse_vtt_timestamp(end_token)?;
    Some((start_ms, end_ms))
}

pub(crate) fn parse_vtt_timestamp(token: &str) -> Option<u64> {
    let normalized = token.trim().replace(',', ".");
    let (hms, frac) = match normalized.split_once('.') {
        Some((h, f)) => (h, f),
        None => (normalized.as_str(), "0"),
    };
    let parts: Vec<&str> = hms.split(':').collect();
    let (hours, minutes, seconds) = match parts.as_slice() {
        [m, s] => (0u64, parse_vtt_digits(m)?, parse_vtt_digits(s)?),
        [h, m, s] => (
            parse_vtt_digits(h)?,
            parse_vtt_digits(m)?,
            parse_vtt_digits(s)?,
        ),
        _ => return None,
    };
    if !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let digits: String = frac.chars().take(3).collect();
    let ms = match digits.len() {
        0 => 0,
        1 => parse_vtt_digits(&digits)? * 100,
        2 => parse_vtt_digits(&digits)? * 10,
        _ => parse_vtt_digits(&digits)?,
    };
    Some(
        hours
            .saturating_mul(3_600_000)
            .saturating_add(minutes.saturating_mul(60_000))
            .saturating_add(seconds.saturating_mul(1_000))
            .saturating_add(ms),
    )
}

fn parse_vtt_digits(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse::<u64>().ok()
}

pub(crate) fn strip_vtt_tags(input: &str) -> String {
    if !input.contains('<') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

/// Parse an `#EXTM3U` HLS playlist and resolve up to `MAX_HLS_SEGMENTS` media
/// segment URLs against `base_url`.
#[cfg(test)]
fn parse_hls_playlist_urls(playlist: &str, base_url: &str) -> Vec<String> {
    parse_hls_playlist_urls_limited(playlist, base_url, MAX_HLS_SEGMENTS)
}

fn parse_hls_playlist_urls_limited(playlist: &str, base_url: &str, limit: usize) -> Vec<String> {
    if limit == 0 {
        return Vec::new();
    }
    let base = Url::parse(base_url).ok();
    let mut urls = Vec::new();
    for line in playlist.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let resolved = if let Some(ref b) = base {
            b.join(trimmed)
                .map(|u| u.to_string())
                .unwrap_or_else(|_| trimmed.to_string())
        } else {
            trimmed.to_string()
        };
        urls.push(resolved);
        if urls.len() >= limit {
            break;
        }
    }
    urls
}

#[derive(Debug, Default)]
struct HlsBudget {
    segments_fetched: usize,
    bytes_fetched: usize,
    cues_added: usize,
    duration_ms: u64,
    hard_stop: bool,
}

impl HlsBudget {
    fn new() -> Self {
        Self::default()
    }

    fn exhausted(&self) -> bool {
        self.hard_stop
            || self.segments_fetched >= MAX_HLS_SEGMENTS
            || self.bytes_fetched >= MAX_HLS_BYTES
            || self.cues_added >= MAX_HLS_CUES
            || self.duration_ms >= MAX_HLS_DURATION_MS
    }

    fn remaining_segments(&self) -> usize {
        MAX_HLS_SEGMENTS.saturating_sub(self.segments_fetched)
    }

    fn try_charge_segment(&mut self) -> bool {
        if self.segments_fetched >= MAX_HLS_SEGMENTS {
            return false;
        }
        self.segments_fetched += 1;
        true
    }

    fn charge_bytes(&mut self, bytes: usize) -> bool {
        let next = self.bytes_fetched.saturating_add(bytes);
        if next > MAX_HLS_BYTES {
            self.bytes_fetched = MAX_HLS_BYTES;
            self.hard_stop = true;
            return false;
        }
        self.bytes_fetched = next;
        true
    }

    fn try_add_cue(&mut self, cue: &CaptionCue) -> bool {
        if self.cues_added >= MAX_HLS_CUES {
            self.hard_stop = true;
            return false;
        }
        let next_duration = self.duration_ms.saturating_add(cue.dur_ms);
        if next_duration > MAX_HLS_DURATION_MS {
            self.hard_stop = true;
            return false;
        }
        self.cues_added += 1;
        self.duration_ms = next_duration;
        true
    }
}

fn redact_url_for_log(raw_url: &str) -> String {
    match Url::parse(raw_url) {
        Ok(mut parsed) => {
            parsed.set_query(None);
            parsed.set_fragment(None);
            parsed.to_string()
        }
        Err(_) => raw_url
            .split(['?', '#'])
            .next()
            .unwrap_or_default()
            .to_string(),
    }
}

fn is_retryable_status(status: StatusCode) -> bool {
    status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error()
}

fn is_retryable_error(err: &AppError) -> bool {
    match err {
        AppError::Http(e) => {
            if let Some(status) = e.status() {
                is_retryable_status(status)
            } else {
                e.is_timeout() || e.is_connect()
            }
        }
        _ => false,
    }
}

fn is_http_auth_status(err: &AppError) -> bool {
    match err {
        AppError::Http(e) => matches!(
            e.status(),
            Some(StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
        ),
        _ => false,
    }
}

async fn fetch_innertube_player(
    http: &Client,
    endpoint: &str,
    client: &InnerTubeClient,
    video_id: &str,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<Value> {
    let body = build_innertube_player_request(video_id, client);
    let ua = if client.name == "WEB" {
        auth.and_then(YoutubeAuthContext::user_agent)
            .unwrap_or(client.user_agent)
    } else {
        client.user_agent
    };
    let mut req = http
        .post(endpoint)
        .header(USER_AGENT, ua)
        .header(CONTENT_TYPE, "application/json")
        .header("X-YouTube-Client-Name", client.client_name_header)
        .header("X-YouTube-Client-Version", client.version)
        .header(ORIGIN, YOUTUBE_ORIGIN);

    if let Some(ctx) = auth {
        if innertube_endpoint_accepts_auth(endpoint) {
            req = req
                .header(COOKIE, ctx.cookie_header())
                .header("X-Origin", YOUTUBE_ORIGIN)
                .header("X-Goog-AuthUser", "0");
            if let Some(auth_hdr) = ctx.sapisidhash_header(YOUTUBE_ORIGIN) {
                req = req.header(AUTHORIZATION, auth_hdr);
            }
        }
    }

    let resp = req.json(&body).send().await?.error_for_status()?;
    let bytes = fetch::read_capped(resp).await?;
    serde_json::from_slice(&bytes)
        .map_err(|e| AppError::other(format!("youtube innertube json parse: {e}")))
}

/// Perform a GET request for a YouTube URL, attaching the authenticated
/// `Cookie` header only when `auth` is provided and every request goes to an
/// exact YouTube host ([`can_send_youtube_auth_to_url`]). Falls back to
/// [`fetch::get`] when unauthenticated or the URL is not admitted.
///
/// Callers passing `auth` should supply a jar-less client
/// ([`fetch::build_client_no_cookies`] / [`fetch::build_client_no_cookies_from_settings`])
/// so response `Set-Cookie` headers are not stored and replayed anonymously.
async fn get_youtube_url(
    http: &Client,
    url: &str,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<(Vec<u8>, Option<String>, String)> {
    let Some(ctx) = auth.filter(|_| can_send_youtube_auth_to_url(url)) else {
        return fetch::get(http, url).await;
    };

    let mut current = Url::parse(url)?;
    for _ in 0..5 {
        // Every hop gets the same untrusted-fetch validation as `fetch::get`:
        // a redirect must not lead this walker to a non-public host.
        current = fetch::validate_fetch_url(current.as_str())?;
        let mut req = http.get(current.as_str());
        if let Some(ua) = ctx.user_agent() {
            req = req.header(USER_AGENT, ua);
        }
        if can_send_youtube_auth_to_url(current.as_str()) {
            req = req.header(COOKIE, ctx.cookie_header());
        }
        let resp = req.send().await?;
        if fetch::is_redirect_status(resp.status()) {
            let Some(loc) = fetch::extract_redirect_location(resp.headers()) else {
                return Err(AppError::other("youtube redirect missing Location header"));
            };
            let next = current.join(loc)?;
            current = next;
            continue;
        }
        let resp = resp.error_for_status()?;
        let ct = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(String::from);
        let final_url = resp.url().to_string();
        let bytes = fetch::read_capped(resp).await?;
        return Ok((bytes, ct, final_url));
    }
    Err(AppError::other("too many redirects fetching YouTube URL"))
}

/// Fetch a YouTube page (e.g. `@handle` / `/c/` / `/user/` channel page for
/// channel ID resolution), retrying with `auth` if the anonymous fetch fails
/// with an auth/bot wall or yields no recognizable channel markup.
///
/// Callers passing `auth` should supply a jar-less client
/// ([`fetch::build_client_no_cookies_from_settings`]) so rotated session
/// cookies never enter the shared cookie jar.
pub async fn fetch_youtube_page_with_auth(
    http: &Client,
    page_url: &str,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<String> {
    let anon = fetch::get(http, page_url).await;
    let should_retry_with_auth = match &anon {
        Ok((bytes, ct, _)) => {
            let html = fetch::decode_html(bytes, ct.as_deref());
            if crate::ingestion::sources::extract_channel_id(&html).is_some() {
                return Ok(html);
            }
            auth.is_some_and(YoutubeAuthContext::has_auth_session)
        }
        Err(err) => {
            (is_http_auth_status(err) || is_bot_or_login_reason(&err.to_string()))
                && auth.is_some_and(YoutubeAuthContext::has_auth_session)
        }
    };

    if should_retry_with_auth {
        if let Ok((bytes, ct, _)) = get_youtube_url(http, page_url, auth).await {
            return Ok(fetch::decode_html(&bytes, ct.as_deref()));
        }
    }

    let (bytes, ct, _) = anon?;
    Ok(fetch::decode_html(&bytes, ct.as_deref()))
}

async fn fetch_text_with_retry(
    http: &Client,
    url: &str,
    max_retries: usize,
    base_delay_ms: u64,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<String> {
    fetch_text_with_retry_budget(http, url, max_retries, base_delay_ms, None, auth).await
}

async fn fetch_text_with_retry_budget(
    http: &Client,
    url: &str,
    max_retries: usize,
    base_delay_ms: u64,
    mut budget: Option<&mut HlsBudget>,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<String> {
    let mut last_err: Option<AppError> = None;

    for attempt in 0..=max_retries {
        if let Some(b) = budget.as_mut() {
            if !b.try_charge_segment() {
                return Err(AppError::other("youtube HLS segment budget exhausted"));
            }
        }
        match get_youtube_url(http, url, auth).await {
            Ok((bytes, ct, _)) => {
                if let Some(b) = budget.as_mut() {
                    if !b.charge_bytes(bytes.len()) {
                        return Err(AppError::other("youtube HLS byte budget exhausted"));
                    }
                }
                let text = fetch::decode_html(&bytes, ct.as_deref());
                if !text.trim().is_empty() {
                    return Ok(text);
                }
                if attempt == max_retries {
                    return Ok(text);
                }
                log::debug!(
                    "youtube track fetch returned empty body (attempt {}/{}) for {}",
                    attempt + 1,
                    max_retries + 1,
                    redact_url_for_log(url)
                );
            }
            Err(err) => {
                let retryable = is_retryable_error(&err);
                if !retryable || attempt == max_retries {
                    return Err(err);
                }
                log::debug!(
                    "youtube track fetch transient error (attempt {}/{}): {}",
                    attempt + 1,
                    max_retries + 1,
                    err
                );
                last_err = Some(err);
            }
        }

        let backoff_ms = base_delay_ms.saturating_mul(1u64 << attempt);
        if backoff_ms > 0 {
            tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
        }
    }

    Err(last_err.unwrap_or_else(|| AppError::code("youtubeNoCaptions")))
}

/// Fetch a YouTube video's best available caption track and return sanitized
/// transcript HTML along with an optional lead image URL.
///
/// Tries YouTube's InnerTube multi-client chain (`ANDROID`, `IOS`, `ANDROID_VR`)
/// first, then falls back to scraping the `watch?v=` HTML page. Returns
/// `AppError::code("youtubeNoCaptions")` when the video is playable but has no
/// usable captions, or a coded `youtubeSignInRequired` / `youtubeUnplayable` /
/// `youtubeLiveOffline` / `youtubeUnavailable` error with the playability reason
/// when the video is explicitly unplayable.
/// A successful transcript extraction. `auth_used` is `true` only when the
/// signed-in session is what produced it — the anonymous pass failed and the
/// authenticated retry succeeded — so callers can tell a proven-working
/// session from the anonymous fast path, which succeeds even when the stored
/// session is stale.
#[derive(Debug, Clone)]
pub struct ExtractedTranscript {
    pub html: String,
    pub image_url: Option<String>,
    pub auth_used: bool,
}

/// What a transcript extraction outcome means for the persisted
/// `needs_reauth` flag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReauthAction {
    /// Nothing proven either way: leave the flag as it is.
    None,
    /// YouTube rejected the signed-in session itself.
    MarkRequired,
    /// An extraction that really used the signed-in session succeeded.
    Clear,
}

/// Decide what a transcript extraction outcome means for the persisted
/// `needs_reauth` flag. Only a session YouTube actually rejected
/// ([`CODE_AUTH_INVALID`]) marks it: the anonymous [`CODE_SIGN_IN_REQUIRED`]
/// (never signed in, or a private video) says nothing about a stored session.
/// It is cleared only by an extraction that really used the session
/// ([`ExtractedTranscript::auth_used`]) — the anonymous fast path succeeds
/// even when the stored session is stale.
pub fn youtube_reauth_action(ok: bool, err_code: Option<&str>, auth_used: bool) -> ReauthAction {
    if ok {
        return if auth_used {
            ReauthAction::Clear
        } else {
            ReauthAction::None
        };
    }
    match err_code {
        Some(CODE_AUTH_INVALID) => ReauthAction::MarkRequired,
        _ => ReauthAction::None,
    }
}

pub async fn fetch_and_extract_transcript(
    http: &Client,
    url: &str,
    preferred_lang: Option<&str>,
) -> AppResult<(String, Option<String>)> {
    let extracted = fetch_and_extract_transcript_with_auth(http, url, preferred_lang, None).await?;
    Ok((extracted.html, extracted.image_url))
}

/// Auth-aware variant of [`fetch_and_extract_transcript`].
///
/// Tries the unauthenticated fast path first; if YouTube returns
/// `LOGIN_REQUIRED`, bot verification, or HTTP 401/403 and `auth` carries an
/// authenticated session, automatically retries once using the `WEB` InnerTube
/// client (`Cookie` + `SAPISIDHASH`) and authenticated `watch?v=` fallback.
/// If the authenticated retry is still rejected with a login/bot error, returns
/// `youtubeAuthInvalid` instead of looping. [`ExtractedTranscript::auth_used`]
/// reports whether the session is what produced a successful result.
///
/// Callers passing `auth` should supply a jar-less client
/// ([`fetch::build_client_no_cookies_from_settings`]) so rotated session
/// cookies never enter the shared cookie jar.
pub async fn fetch_and_extract_transcript_with_auth(
    http: &Client,
    url: &str,
    preferred_lang: Option<&str>,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<ExtractedTranscript> {
    fetch_and_extract_transcript_with_endpoints_and_auth(
        http,
        url,
        preferred_lang,
        INNERTUBE_PLAYER_ENDPOINT,
        None,
        RETRY_BASE_DELAY_MS,
        auth,
    )
    .await
}

#[cfg(test)]
async fn fetch_and_extract_transcript_with_endpoints(
    http: &Client,
    url: &str,
    preferred_lang: Option<&str>,
    innertube_endpoint: &str,
    watch_fallback_override: Option<&str>,
    retry_base_delay_ms: u64,
) -> AppResult<(String, Option<String>)> {
    let extracted = fetch_and_extract_transcript_with_endpoints_and_auth(
        http,
        url,
        preferred_lang,
        innertube_endpoint,
        watch_fallback_override,
        retry_base_delay_ms,
        None,
    )
    .await?;
    Ok((extracted.html, extracted.image_url))
}

async fn fetch_and_extract_transcript_with_endpoints_and_auth(
    http: &Client,
    url: &str,
    preferred_lang: Option<&str>,
    innertube_endpoint: &str,
    watch_fallback_override: Option<&str>,
    retry_base_delay_ms: u64,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<ExtractedTranscript> {
    // The session is only ever spent on a real video: every authenticated
    // request then targets YouTube's constant InnerTube endpoint, the canonical
    // watch page built from the video id, or caption URLs YouTube itself
    // returned. Without a parseable video id the watch-page fallback GETs the
    // raw article URL, so `auth` must not be in play at all.
    let auth = auth.filter(|ctx| ctx.has_auth_session() && extract_video_id(url).is_some());

    let anon_res = run_transcript_extraction_pass(
        http,
        url,
        preferred_lang,
        innertube_endpoint,
        watch_fallback_override,
        retry_base_delay_ms,
        None,
    )
    .await;

    match anon_res {
        // The anonymous fast path succeeded: whatever `auth` was offered, the
        // session played no part, so it is not proven to work.
        Ok((html, image_url)) => Ok(ExtractedTranscript {
            html,
            image_url,
            auth_used: false,
        }),
        Err(err) => {
            let needs_auth_retry = is_youtube_auth_error_code(err.code_str())
                || is_http_auth_status(&err)
                || is_bot_or_login_reason(&err.to_string());
            if needs_auth_retry && auth.is_some() {
                log::info!(
                    "youtube transcript hit auth/bot gate ({}); retrying with signed-in session",
                    err.code_str()
                );
                let (html, image_url) = run_transcript_extraction_pass(
                    http,
                    url,
                    preferred_lang,
                    innertube_endpoint,
                    watch_fallback_override,
                    retry_base_delay_ms,
                    auth,
                )
                .await?;
                return Ok(ExtractedTranscript {
                    html,
                    image_url,
                    auth_used: true,
                });
            }
            Err(err)
        }
    }
}

async fn run_transcript_extraction_pass(
    http: &Client,
    url: &str,
    preferred_lang: Option<&str>,
    innertube_endpoint: &str,
    watch_fallback_override: Option<&str>,
    retry_base_delay_ms: u64,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<(String, Option<String>)> {
    let used_auth = auth.is_some_and(YoutubeAuthContext::has_auth_session);
    let video_id = extract_video_id(url);
    let mut lead_image: Option<String> = None;
    let mut original_audio_lang: Option<(u8, String)> = None;
    let mut saw_playable = false;
    let mut playability_failure: Option<PlayabilityStatus> = None;
    let mut http_auth_failure = false;

    let clients: &[InnerTubeClient] = if used_auth {
        std::slice::from_ref(&WEB_INNERTUBE_CLIENT)
    } else {
        INNERTUBE_CLIENTS
    };

    if let Some(ref vid) = video_id {
        for client in clients {
            let player_response =
                match fetch_innertube_player(http, innertube_endpoint, client, vid, auth).await {
                    Ok(v) => v,
                    Err(e) => {
                        if is_http_auth_status(&e) {
                            http_auth_failure = true;
                        }
                        log::debug!(
                            "youtube innertube {} failed for {}: {}",
                            client.name,
                            vid,
                            e
                        );
                        continue;
                    }
                };

            if lead_image.is_none() {
                lead_image = extract_best_thumbnail(&player_response);
            }
            merge_original_audio_language(
                &mut original_audio_lang,
                extract_original_audio_language_ranked(&player_response),
            );

            if let Some(status) = parse_playability_status(&player_response) {
                match status {
                    PlayabilityStatus::Ok => saw_playable = true,
                    other => {
                        if playability_failure.is_none() {
                            playability_failure = Some(other);
                        }
                    }
                }
            }

            let tracks = parse_tracks_from_player_response(&player_response);
            let Some(track) = select_best_track_with_original(
                &tracks,
                preferred_lang,
                original_audio_lang.as_ref().map(|(_, lang)| lang.as_str()),
            ) else {
                continue;
            };

            match fetch_track_cues_with_backoff_auth(
                http,
                &track.base_url,
                retry_base_delay_ms,
                auth,
            )
            .await
            {
                Ok(cues) => {
                    let paragraphs = group_cues_into_paragraphs(&cues);
                    if !paragraphs.is_empty() {
                        let html = render_transcript_html(&paragraphs);
                        let image = lead_image.or_else(|| Some(fallback_thumbnail_url(vid)));
                        return Ok((html, image));
                    }
                }
                Err(e) => {
                    log::debug!(
                        "youtube track fetch failed for client {} on {}: {}",
                        client.name,
                        vid,
                        e
                    );
                }
            }
        }
    }

    // Fallback to watch page HTML scraping.
    let target = if let Some(override_url) = watch_fallback_override {
        override_url.to_string()
    } else if let Some(ref vid) = video_id {
        format!("https://www.youtube.com/watch?v={vid}&hl=en")
    } else {
        watch_url(url)
    };

    let watch_result = get_youtube_url(http, &target, auth).await;
    match watch_result {
        Ok((bytes, ct, final_url)) => {
            let watch_html = fetch::decode_html(&bytes, ct.as_deref());
            if let Some(player_response) = extract_player_response_from_html(&watch_html) {
                if lead_image.is_none() {
                    lead_image = extract_best_thumbnail(&player_response);
                }
                merge_original_audio_language(
                    &mut original_audio_lang,
                    extract_original_audio_language_ranked(&player_response),
                );
                if let Some(status) = parse_playability_status(&player_response) {
                    match status {
                        PlayabilityStatus::Ok => saw_playable = true,
                        other => {
                            if playability_failure.is_none() {
                                playability_failure = Some(other);
                            }
                        }
                    }
                }
            }
            if lead_image.is_none() {
                lead_image = extraction::lead_image(&watch_html, &final_url);
            }
            if lead_image.is_none() {
                if let Some(ref vid) = video_id {
                    lead_image = Some(fallback_thumbnail_url(vid));
                }
            }

            let tracks = parse_caption_tracks(&watch_html);
            if let Some(track) = select_best_track_with_original(
                &tracks,
                preferred_lang,
                original_audio_lang.as_ref().map(|(_, lang)| lang.as_str()),
            ) {
                let cues = fetch_track_cues_with_backoff_auth(
                    http,
                    &track.base_url,
                    retry_base_delay_ms,
                    auth,
                )
                .await?;
                let paragraphs = group_cues_into_paragraphs(&cues);
                if !paragraphs.is_empty() {
                    let html = render_transcript_html(&paragraphs);
                    return Ok((html, lead_image));
                }
            }
        }
        Err(watch_err) => {
            if !saw_playable {
                if let Some(ref status) = playability_failure {
                    return Err(playability_error_with_auth(status, used_auth));
                }
                if is_http_auth_status(&watch_err) || http_auth_failure {
                    return Err(AppError::code(if used_auth {
                        CODE_AUTH_INVALID
                    } else {
                        CODE_SIGN_IN_REQUIRED
                    }));
                }
            }
            return Err(watch_err);
        }
    }

    if !saw_playable {
        if let Some(ref status) = playability_failure {
            return Err(playability_error_with_auth(status, used_auth));
        }
        if http_auth_failure {
            return Err(AppError::code(if used_auth {
                CODE_AUTH_INVALID
            } else {
                CODE_SIGN_IN_REQUIRED
            }));
        }
    }

    Err(AppError::code("youtubeNoCaptions"))
}

#[cfg(test)]
async fn fetch_track_cues_with_backoff(
    http: &Client,
    base_url: &str,
    retry_base_delay_ms: u64,
) -> AppResult<Vec<CaptionCue>> {
    fetch_track_cues_with_backoff_auth(http, base_url, retry_base_delay_ms, None).await
}

async fn fetch_track_cues_with_backoff_auth(
    http: &Client,
    base_url: &str,
    retry_base_delay_ms: u64,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<Vec<CaptionCue>> {
    if let Some(json3_url) = with_json3_format(base_url) {
        if let Ok(body) = fetch_text_with_retry(
            http,
            &json3_url,
            MAX_TRACK_FETCH_RETRIES,
            retry_base_delay_ms,
            auth,
        )
        .await
        {
            if let Ok(cues) =
                parse_caption_body(http, &json3_url, &body, retry_base_delay_ms, 0, auth).await
            {
                if !cues.is_empty() {
                    return Ok(cues);
                }
            }
        }
    }

    let body = fetch_text_with_retry(
        http,
        base_url,
        MAX_TRACK_FETCH_RETRIES,
        retry_base_delay_ms,
        auth,
    )
    .await?;
    parse_caption_body(http, base_url, &body, retry_base_delay_ms, 0, auth).await
}

async fn parse_caption_body(
    http: &Client,
    source_url: &str,
    body: &str,
    retry_base_delay_ms: u64,
    hls_depth: u8,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<Vec<CaptionCue>> {
    let trimmed = body.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if trimmed.starts_with("#EXTM3U") {
        let mut budget = HlsBudget::new();
        return fetch_hls_vtt_cues(
            http,
            source_url,
            trimmed,
            retry_base_delay_ms,
            hls_depth,
            &mut budget,
            auth,
        )
        .await;
    }
    if trimmed.starts_with('{') {
        return parse_json3_captions(trimmed);
    }
    if trimmed.starts_with("WEBVTT") {
        return parse_vtt_captions(trimmed);
    }
    parse_xml_captions(trimmed)
}

async fn fetch_hls_vtt_cues(
    http: &Client,
    playlist_url: &str,
    playlist_body: &str,
    retry_base_delay_ms: u64,
    hls_depth: u8,
    budget: &mut HlsBudget,
    auth: Option<&YoutubeAuthContext>,
) -> AppResult<Vec<CaptionCue>> {
    let segment_urls =
        parse_hls_playlist_urls_limited(playlist_body, playlist_url, budget.remaining_segments());
    if segment_urls.is_empty() {
        return Ok(Vec::new());
    }

    let mut all_cues: Vec<CaptionCue> = Vec::new();
    for seg_url in segment_urls {
        if budget.exhausted() {
            break;
        }
        let seg_body = match fetch_text_with_retry_budget(
            http,
            &seg_url,
            MAX_TRACK_FETCH_RETRIES,
            retry_base_delay_ms,
            Some(budget),
            auth,
        )
        .await
        {
            Ok(b) => b,
            Err(e) => {
                log::debug!(
                    "youtube HLS segment fetch failed for {}: {}",
                    redact_url_for_log(&seg_url),
                    e
                );
                if budget.exhausted() {
                    break;
                }
                continue;
            }
        };
        let seg_trimmed = seg_body.trim_start_matches('\u{feff}').trim();
        if seg_trimmed.starts_with("#EXTM3U") {
            if hls_depth < 1 && !budget.exhausted() {
                if let Ok(nested) = Box::pin(fetch_hls_vtt_cues(
                    http,
                    &seg_url,
                    seg_trimmed,
                    retry_base_delay_ms,
                    hls_depth + 1,
                    budget,
                    auth,
                ))
                .await
                {
                    if !nested.is_empty() {
                        return Ok(nested);
                    }
                }
            }
            if budget.exhausted() {
                break;
            }
            continue;
        }

        let seg_cues = if seg_trimmed.starts_with('{') {
            parse_json3_captions(seg_trimmed).unwrap_or_default()
        } else if seg_trimmed.starts_with('<') {
            parse_xml_captions(seg_trimmed).unwrap_or_default()
        } else {
            parse_vtt_captions(seg_trimmed).unwrap_or_default()
        };

        for cue in seg_cues {
            if !budget.try_add_cue(&cue) {
                break;
            }
            let is_dup = all_cues
                .last()
                .is_some_and(|prev| prev.start_ms == cue.start_ms && prev.text == cue.text);
            if !is_dup {
                all_cues.push(cue);
            }
            if budget.exhausted() {
                break;
            }
        }
        if budget.exhausted() {
            break;
        }
    }

    Ok(all_cues)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{self, NewArticle};
    use crate::models::{ArticleQuery, SourceType};

    #[test]
    fn extracts_video_id_from_standard_url_shapes() {
        assert_eq!(
            extract_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            extract_video_id("https://youtu.be/dQw4w9WgXcQ?t=42").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            extract_video_id("https://www.youtube.com/shorts/dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            extract_video_id("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            extract_video_id("https://example.com/watch?v=dQw4w9WgXcQ"),
            None
        );
    }

    #[test]
    fn parses_caption_tracks_from_yt_initial_player_response() {
        let html = r#"
            <html><head><script>
            var ytInitialPlayerResponse = {"videoDetails":{"title":"Test {braces}"},"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[
                {"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=en","name":{"simpleText":"English"},"vssId":".en","languageCode":"en"},
                {"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr","name":{"simpleText":"English (auto-generated)"},"vssId":"a.en","languageCode":"en","kind":"asr"},
                {"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=ja","name":{"runs":[{"text":"日本語"}]},"vssId":".ja","languageCode":"ja"}
            ]}}};
            </script></head></html>
        "#;
        let tracks = parse_caption_tracks(html);
        assert_eq!(tracks.len(), 3);
        assert_eq!(tracks[0].language_code, "en");
        assert!(!tracks[0].is_auto);
        assert_eq!(tracks[0].name.as_deref(), Some("English"));
        assert!(tracks[1].is_auto);
        assert_eq!(tracks[2].language_code, "ja");
        assert_eq!(tracks[2].name.as_deref(), Some("日本語"));
    }

    #[test]
    fn parses_caption_tracks_from_inline_fallback_array() {
        let html = r#"<script>{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=1","languageCode":"zh-Hans","vssId":".zh-Hans"}]}</script>"#;
        let tracks = parse_caption_tracks(html);
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].language_code, "zh-Hans");
        assert!(!tracks[0].is_auto);
    }

    #[test]
    fn selects_manual_over_auto_and_matches_user_language() {
        let tracks = vec![
            CaptionTrack {
                base_url: "https://yt/auto-en".into(),
                language_code: "en".into(),
                is_auto: true,
                name: Some("English (auto)".into()),
            },
            CaptionTrack {
                base_url: "https://yt/manual-fr".into(),
                language_code: "fr".into(),
                is_auto: false,
                name: Some("French".into()),
            },
            CaptionTrack {
                base_url: "https://yt/manual-zh-hans".into(),
                language_code: "zh-Hans".into(),
                is_auto: false,
                name: Some("Chinese (Simplified)".into()),
            },
            CaptionTrack {
                base_url: "https://yt/manual-en".into(),
                language_code: "en".into(),
                is_auto: false,
                name: Some("English".into()),
            },
        ];

        // Prefers manual English over auto English.
        assert_eq!(
            select_best_track(&tracks, Some("en")).map(|t| t.base_url.as_str()),
            Some("https://yt/manual-en")
        );
        // Matches primary language subtag (`zh` -> `zh-Hans`).
        assert_eq!(
            select_best_track(&tracks, Some("zh")).map(|t| t.base_url.as_str()),
            Some("https://yt/manual-zh-hans")
        );
        // When user language has no match, still prefers manual English over auto.
        assert_eq!(
            select_best_track(&tracks, Some("ja")).map(|t| t.base_url.as_str()),
            Some("https://yt/manual-en")
        );

        // When only auto tracks exist, still picks matching user language.
        let auto_only = vec![
            CaptionTrack {
                base_url: "https://yt/auto-en".into(),
                language_code: "en".into(),
                is_auto: true,
                name: None,
            },
            CaptionTrack {
                base_url: "https://yt/auto-ja".into(),
                language_code: "ja".into(),
                is_auto: true,
                name: None,
            },
        ];
        assert_eq!(
            select_best_track(&auto_only, Some("ja")).map(|t| t.base_url.as_str()),
            Some("https://yt/auto-ja")
        );
    }

    #[test]
    fn parses_json3_captions_and_decodes_entities() {
        let json3 = r#"{
            "events": [
                { "tStartMs": 0, "dDurationMs": 2000, "segs": [{ "utf8": "\n" }] },
                { "tStartMs": 1500, "dDurationMs": 3200, "segs": [{ "utf8": "Tom &amp; " }, { "utf8": "Jerry&#39;s show" }] },
                { "tStartMs": 5000, "dDurationMs": 2500, "segs": [{ "utf8": "Part &quot;Two&quot;\ncontinues." }] }
            ]
        }"#;
        let cues = parse_json3_captions(json3).unwrap();
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].start_ms, 1500);
        assert_eq!(cues[0].text, "Tom & Jerry's show");
        assert_eq!(cues[1].start_ms, 5000);
        assert_eq!(cues[1].text, "Part \"Two\" continues.");
    }

    #[test]
    fn parses_classic_and_srv3_xml_captions_with_double_encoded_entities() {
        let classic = r#"<?xml version="1.0" encoding="utf-8" ?>
            <transcript>
                <text start="0.5" dur="2.5">It&amp;#39;s a &amp;quot;great&amp;quot; day &amp;amp; night.</text>
                <text start="12.2" dur="3.0">Hex &#x2014; dash.</text>
            </transcript>"#;
        let cues = parse_xml_captions(classic).unwrap();
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].start_ms, 500);
        assert_eq!(cues[0].text, "It's a \"great\" day & night.");
        assert_eq!(cues[1].start_ms, 12200);
        assert_eq!(cues[1].text, "Hex — dash.");

        let srv3 = r#"<timedtext format="3"><body>
            <p t="42000" d="3100"><s>Hello </s><s>Rustacean!</s></p>
        </body></timedtext>"#;
        let srv3_cues = parse_xml_captions(srv3).unwrap();
        assert_eq!(srv3_cues.len(), 1);
        assert_eq!(srv3_cues[0].start_ms, 42_000);
        assert_eq!(srv3_cues[0].text, "Hello Rustacean!");
    }

    #[test]
    fn groups_short_cues_into_timestamped_paragraphs_and_renders_sanitized_html() {
        let cues = vec![
            CaptionCue {
                start_ms: 0,
                dur_ms: 2000,
                text: "Welcome back everyone.".into(),
            },
            CaptionCue {
                start_ms: 2100,
                dur_ms: 2000,
                text: "Today we inspect Rust captions.".into(),
            },
            // >2s gap triggers a new paragraph at 10s.
            CaptionCue {
                start_ms: 10_000,
                dur_ms: 3000,
                text: "Now let's test <script>alert(1)</script> escaping.".into(),
            },
        ];
        let paragraphs = group_cues_into_paragraphs(&cues);
        assert_eq!(paragraphs.len(), 2);
        assert_eq!(paragraphs[0].start_sec, 0);
        assert_eq!(
            paragraphs[0].text,
            "Welcome back everyone. Today we inspect Rust captions."
        );
        assert_eq!(paragraphs[1].start_sec, 10);

        let html = render_transcript_html(&paragraphs);
        assert!(html.contains(r#"class="yt-transcript""#), "{html}");
        assert!(html.contains(r#"data-yt-start="0""#), "{html}");
        assert!(html.contains(r#"data-yt-start="10""#), "{html}");
        assert!(html.contains(">0:00</button>"), "{html}");
        assert!(html.contains(">0:10</button>"), "{html}");
        assert!(
            !html.contains("<script>"),
            "raw script tag survived: {html}"
        );
        assert!(
            html.contains("&lt;script&gt;"),
            "escaped literal text missing: {html}"
        );
    }

    #[test]
    fn formats_timestamps_under_and_over_one_hour() {
        assert_eq!(format_timestamp(0), "0:00");
        assert_eq!(format_timestamp(65), "1:05");
        assert_eq!(format_timestamp(3661), "1:01:01");
    }

    #[test]
    fn transcript_persisted_via_set_extracted_html_powers_fts5_and_article_text() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("yt_fts.db");
        let conn = db::open(&db_path).unwrap();

        let feed_id = db::insert_feed(
            &conn,
            "https://www.youtube.com/feeds/videos.xml?channel_id=UC1234567890123456789012",
            None,
            "Tech Channel",
            None,
            SourceType::Youtube,
            None,
        )
        .unwrap();

        // Simulate a YouTube RSS entry with an empty body/description.
        let article = NewArticle {
            guid: "yt:video:dQw4w9WgXcQ".into(),
            url: Some("https://www.youtube.com/watch?v=dQw4w9WgXcQ".into()),
            title: "Weekly Systems Update".into(),
            author: Some("Host".into()),
            summary: None,
            content_html: None,
            body_text: String::new(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
            ..Default::default()
        };
        db::upsert_article(&conn, feed_id, &article, false, &[]).unwrap();
        let article_id: i64 = conn
            .query_row("SELECT id FROM articles LIMIT 1", [], |r| r.get(0))
            .unwrap();

        // Before extraction, article_text is empty.
        let (_, before_body) = db::article_text(&conn, article_id).unwrap();
        assert!(before_body.trim().is_empty());

        // Persist a rendered YouTube transcript.
        let transcript_html = render_transcript_html(&[TranscriptParagraph {
            start_sec: 83,
            text: "Today we benchmarked birefringent crystalline waveguides.".into(),
        }]);
        db::set_extracted_html(&conn, article_id, &transcript_html, None).unwrap();

        // `db::article_text` now returns the spoken transcript text for AI summarization.
        let (_, after_body) = db::article_text(&conn, article_id).unwrap();
        assert!(
            after_body.contains("birefringent crystalline waveguides"),
            "article_text missing spoken transcript: {after_body}"
        );

        // FTS5 search matches a spoken word absent from the title and RSS description.
        let results = db::list_articles(
            &conn,
            &ArticleQuery::All,
            false,
            Some("birefringent"),
            false,
            20,
            0,
        )
        .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, article_id);
    }

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;

        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        loop {
            let n = stream.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            let Some(header_end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                if buf.len() > 64 * 1024 {
                    break;
                }
                continue;
            };
            let headers = String::from_utf8_lossy(&buf[..header_end]);
            let content_len = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    if !name.trim().eq_ignore_ascii_case("content-length") {
                        return None;
                    }
                    value.trim().parse::<usize>().ok()
                })
                .unwrap_or(0);
            if buf.len() >= header_end + 4 + content_len || buf.len() > 1024 * 1024 {
                break;
            }
        }
        String::from_utf8_lossy(&buf).to_string()
    }

    async fn spawn_mock_http(routes: Vec<(String, String, String)>) -> String {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _loopback_guard = fetch::allow_test_loopback_addr(addr);
        tokio::spawn(async move {
            let _guard = _loopback_guard;
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let routes = routes.clone();
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let matched = routes
                        .iter()
                        .find(|(prefix, _, _)| path.starts_with(prefix));
                    let (status, ct, body) = match matched {
                        Some((_, ct, body)) => ("200 OK", ct.as_str(), body.as_str()),
                        None => ("404 Not Found", "text/plain", "not found"),
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });
        format!("http://{}", addr)
    }

    #[tokio::test]
    async fn fetch_and_extract_transcript_extracts_captioned_and_errors_on_uncaptioned() {
        let base_placeholder = "BASE_URL";
        let watch_with_captions = format!(
            r#"<html><head><meta property="og:image" content="https://i.ytimg.com/vi/abc12345678/hqdefault.jpg"></head><body><script>var ytInitialPlayerResponse = {{"captions":{{"playerCaptionsTracklistRenderer":{{"captionTracks":[{{"baseUrl":"{base_placeholder}/timedtext?v=abc&lang=en","languageCode":"en","vssId":".en"}}]}}}}}};</script></body></html>"#
        );
        let json3_body = r#"{"events":[{"tStartMs":12000,"dDurationMs":3000,"segs":[{"utf8":"Spoken transcript cue."}]}]}"#;
        let watch_without_captions = r#"<html><body><script>var ytInitialPlayerResponse = {"videoDetails":{"title":"Live"}};</script></body></html>"#;

        // First bind to get the port, then serve routes referencing that base URL.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let _ = addr;

        // Serve uncaptioned watch page via helper.
        let uncaptioned_base = spawn_mock_http(vec![(
            "/watch".into(),
            "text/html; charset=utf-8".into(),
            watch_without_captions.into(),
        )])
        .await;

        let http = fetch::build_client(10, "none");
        let err = fetch_and_extract_transcript(
            &http,
            &format!("{uncaptioned_base}/watch?v=none"),
            Some("en"),
        )
        .await
        .unwrap_err();
        assert_eq!(err.to_string(), "youtubeNoCaptions");

        // Serve captioned watch page + timedtext JSON3.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cap_addr = listener.local_addr().unwrap();
        let _cap_loopback_guard = fetch::allow_test_loopback_addr(cap_addr);
        let cap_base = format!("http://{cap_addr}");
        let watch_html = watch_with_captions.replace(base_placeholder, &cap_base);
        let json3_owned = json3_body.to_string();
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let watch_html = watch_html.clone();
                let json3_owned = json3_owned.clone();
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let (ct, body) = if path.starts_with("/timedtext") {
                        ("application/json; charset=utf-8", json3_owned.as_str())
                    } else {
                        ("text/html; charset=utf-8", watch_html.as_str())
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let (html, image) =
            fetch_and_extract_transcript(&http, &format!("{cap_base}/watch?v=abc"), Some("en"))
                .await
                .unwrap();
        assert!(html.contains(r#"data-yt-start="12""#), "{html}");
        assert!(html.contains("Spoken transcript cue."), "{html}");
        assert_eq!(
            image.as_deref(),
            Some("https://i.ytimg.com/vi/abc12345678/hqdefault.jpg")
        );
    }

    #[test]
    fn group_cues_handles_cjk_spacing_and_deduplicates_consecutive_cues() {
        let cues = vec![
            CaptionCue {
                start_ms: 0,
                dur_ms: 1_000,
                text: "   ".into(),
            },
            CaptionCue {
                start_ms: 1_000,
                dur_ms: 1_500,
                text: "今天我们来".into(),
            },
            // Consecutive duplicate extends previous end from 2_500ms to 4_500ms.
            CaptionCue {
                start_ms: 2_600,
                dur_ms: 1_900,
                text: "今天我们来".into(),
            },
            // Starts at 5_500ms (gap = 1_000ms < 2_000ms thanks to dedup end extension).
            CaptionCue {
                start_ms: 5_500,
                dur_ms: 1_500,
                text: "聊聊Rust".into(),
            },
            CaptionCue {
                start_ms: 7_100,
                dur_ms: 1_500,
                text: "编译器".into(),
            },
        ];

        let paragraphs = group_cues_into_paragraphs(&cues);
        assert_eq!(paragraphs.len(), 1);
        assert_eq!(paragraphs[0].start_sec, 1);
        // CJK + CJK joins without space; Latin ('t') + CJK ('编') inserts a space.
        assert_eq!(paragraphs[0].text, "今天我们来聊聊Rust 编译器");
    }

    #[test]
    fn group_cues_respects_soft_and_hard_char_and_duration_limits() {
        // Soft char limit (240) breaks on sentence-ending punctuation (including closing quote).
        let soft_sentence = format!("{}。」", "汉".repeat(238));
        assert_eq!(soft_sentence.chars().count(), 240);
        let soft_cues = vec![
            CaptionCue {
                start_ms: 0,
                dur_ms: 1_000,
                text: soft_sentence.clone(),
            },
            CaptionCue {
                start_ms: 1_200,
                dur_ms: 1_000,
                text: "下一段开始。".into(),
            },
        ];
        let soft_paragraphs = group_cues_into_paragraphs(&soft_cues);
        assert_eq!(soft_paragraphs.len(), 2);
        assert_eq!(soft_paragraphs[0].text, soft_sentence);
        assert_eq!(soft_paragraphs[1].start_sec, 1);
        assert_eq!(soft_paragraphs[1].text, "下一段开始。");

        // Without sentence punctuation, stays merged past soft limit until hard char limit (480).
        let mid_chunk = "a".repeat(250);
        let second_chunk = "b".repeat(235);
        let hard_cues = vec![
            CaptionCue {
                start_ms: 0,
                dur_ms: 1_000,
                text: mid_chunk.clone(),
            },
            CaptionCue {
                start_ms: 1_100,
                dur_ms: 1_000,
                text: second_chunk.clone(),
            },
            CaptionCue {
                start_ms: 2_200,
                dur_ms: 1_000,
                text: "overflow".into(),
            },
        ];
        let hard_paragraphs = group_cues_into_paragraphs(&hard_cues);
        assert_eq!(hard_paragraphs.len(), 2);
        assert_eq!(
            hard_paragraphs[0].text,
            format!("{mid_chunk} {second_chunk}")
        );
        assert_eq!(hard_paragraphs[1].start_sec, 2);
        assert_eq!(hard_paragraphs[1].text, "overflow");

        // Soft duration limit (35_000ms) breaks on sentence end; hard duration (60_000ms) breaks without it.
        let dur_cues = vec![
            CaptionCue {
                start_ms: 0,
                dur_ms: 35_000,
                text: "First sentence.".into(),
            },
            CaptionCue {
                start_ms: 35_000,
                dur_ms: 1_000,
                text: "No punctuation yet".into(),
            },
            CaptionCue {
                start_ms: 95_000,
                dur_ms: 1_000,
                text: "Forced break".into(),
            },
        ];
        let dur_paragraphs = group_cues_into_paragraphs(&dur_cues);
        assert_eq!(dur_paragraphs.len(), 3);
        assert_eq!(dur_paragraphs[0].start_sec, 0);
        assert_eq!(dur_paragraphs[0].text, "First sentence.");
        assert_eq!(dur_paragraphs[1].start_sec, 35);
        assert_eq!(dur_paragraphs[1].text, "No punctuation yet");
        assert_eq!(dur_paragraphs[2].start_sec, 95);
        assert_eq!(dur_paragraphs[2].text, "Forced break");
    }

    #[test]
    fn builds_innertube_player_requests_for_all_clients() {
        assert_eq!(INNERTUBE_CLIENTS.len(), 3);
        let names: Vec<&str> = INNERTUBE_CLIENTS.iter().map(|c| c.name).collect();
        assert_eq!(names, vec!["ANDROID", "IOS", "ANDROID_VR"]);

        for client in INNERTUBE_CLIENTS {
            let body = build_innertube_player_request("dQw4w9WgXcQ", client);
            assert_eq!(body["videoId"], "dQw4w9WgXcQ");
            assert_eq!(body["context"]["client"]["clientName"], client.name);
            assert_eq!(body["context"]["client"]["clientVersion"], client.version);
            assert_eq!(body["context"]["client"]["hl"], "en");
            assert_eq!(body["contentCheckOk"], true);
            assert_eq!(body["racyCheckOk"], true);
        }

        let ios_body = build_innertube_player_request("dQw4w9WgXcQ", &INNERTUBE_CLIENTS[1]);
        assert_eq!(ios_body["context"]["client"]["deviceMake"], "Apple");
        assert!(ios_body["context"]["client"]
            .get("androidSdkVersion")
            .is_none());

        let android_body = build_innertube_player_request("dQw4w9WgXcQ", &INNERTUBE_CLIENTS[0]);
        assert_eq!(android_body["context"]["client"]["androidSdkVersion"], 34);
    }

    #[test]
    fn parses_playability_status_variants_and_maps_error_codes() {
        let ok = json!({"playabilityStatus": {"status": "OK"}});
        assert_eq!(parse_playability_status(&ok), Some(PlayabilityStatus::Ok));

        let login = json!({
            "playabilityStatus": {
                "status": "LOGIN_REQUIRED",
                "reason": "Sign in to confirm your age"
            }
        });
        let login_status = parse_playability_status(&login).unwrap();
        assert_eq!(
            login_status,
            PlayabilityStatus::LoginRequired(Some("Sign in to confirm your age".into()))
        );
        let login_err = playability_error(&login_status);
        assert_eq!(login_err.code_str(), "youtubeSignInRequired");
        assert!(login_err
            .to_string()
            .contains("Sign in to confirm your age"));

        let unplayable = json!({
            "playabilityStatus": {
                "status": "UNPLAYABLE",
                "messages": ["Join this channel to get access to members-only content."]
            }
        });
        let unplayable_status = parse_playability_status(&unplayable).unwrap();
        assert_eq!(
            unplayable_status,
            PlayabilityStatus::Unplayable(Some(
                "Join this channel to get access to members-only content.".into()
            ))
        );
        let unplayable_err = playability_error(&unplayable_status);
        assert_eq!(unplayable_err.code_str(), "youtubeUnplayable");
        assert!(unplayable_err.to_string().contains("members-only"));

        let offline = json!({
            "playabilityStatus": {
                "status": "LIVE_STREAM_OFFLINE",
                "errorScreen": {
                    "playerErrorMessageRenderer": {
                        "subreason": {"simpleText": "Premieres in 2 hours"}
                    }
                }
            }
        });
        let offline_status = parse_playability_status(&offline).unwrap();
        assert_eq!(
            offline_status,
            PlayabilityStatus::LiveStreamOffline(Some("Premieres in 2 hours".into()))
        );
        let offline_err = playability_error(&offline_status);
        assert_eq!(offline_err.code_str(), "youtubeLiveOffline");
        assert!(offline_err.to_string().contains("Premieres in 2 hours"));

        let error = json!({
            "playabilityStatus": {
                "status": "ERROR",
                "reason": "Video unavailable"
            }
        });
        let err_status = parse_playability_status(&error).unwrap();
        assert_eq!(
            err_status,
            PlayabilityStatus::Error(Some("Video unavailable".into()))
        );
        let unavailable_err = playability_error(&err_status);
        assert_eq!(unavailable_err.code_str(), "youtubeUnavailable");
        assert!(unavailable_err.to_string().contains("Video unavailable"));

        let no_reason = PlayabilityStatus::LoginRequired(None);
        let no_reason_err = playability_error(&no_reason);
        assert_eq!(no_reason_err.code_str(), "youtubeSignInRequired");
        assert_eq!(no_reason_err.to_string(), "youtubeSignInRequired");
    }

    #[test]
    fn extracts_highest_resolution_thumbnail_and_fallback() {
        let resp = json!({
            "videoDetails": {
                "thumbnail": {
                    "thumbnails": [
                        {"url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/default.jpg", "width": 120, "height": 90},
                        {"url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg", "width": 1280, "height": 720},
                        {"url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", "width": 480, "height": 360}
                    ]
                }
            }
        });
        assert_eq!(
            extract_best_thumbnail(&resp).as_deref(),
            Some("https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg")
        );
        assert_eq!(extract_best_thumbnail(&json!({})), None);
        assert_eq!(
            fallback_thumbnail_url("dQw4w9WgXcQ"),
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"
        );
    }

    #[test]
    fn filters_po_token_restricted_exp_xpe_tracks() {
        assert!(is_po_token_restricted_url(
            "https://www.youtube.com/api/timedtext?v=abc&lang=en&exp=xpe"
        ));
        assert!(is_po_token_restricted_url(
            "https://www.youtube.com/api/timedtext?v=abc&exp=foo,xpe,bar&lang=en"
        ));
        assert!(!is_po_token_restricted_url(
            "https://www.youtube.com/api/timedtext?v=abc&lang=en&exp=other"
        ));
        assert!(!is_po_token_restricted_url(
            "https://www.youtube.com/api/timedtext?v=abc&lang=en"
        ));

        let html = r#"<script>var ytInitialPlayerResponse = {"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[
            {"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=en&exp=xpe","languageCode":"en","vssId":".en"},
            {"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=ja&exp=other,xpe","languageCode":"ja","vssId":".ja"},
            {"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=en","languageCode":"en","vssId":"a.en","kind":"asr"}
        ]}}};</script>"#;
        let tracks = parse_caption_tracks(html);
        assert_eq!(tracks.len(), 1);
        assert_eq!(
            tracks[0].base_url,
            "https://www.youtube.com/api/timedtext?v=abc&lang=en"
        );
        assert!(tracks[0].is_auto);
    }

    #[test]
    fn detects_original_audio_language_and_prioritizes_original_track() {
        let player_resp = json!({
            "streamingData": {
                "adaptiveFormats": [
                    {
                        "mimeType": "audio/mp4",
                        "audioTrack": {
                            "id": "en-US.10",
                            "displayName": "English (US) (auto-dubbed)",
                            "audioIsDefault": true,
                            "isAutoDubbed": true
                        }
                    },
                    {
                        "mimeType": "audio/mp4",
                        "audioTrack": {
                            "id": "ja.4",
                            "displayName": "Japanese original",
                            "audioIsDefault": false,
                            "isAutoDubbed": false
                        }
                    }
                ]
            }
        });
        assert_eq!(
            extract_original_audio_language(&player_resp).as_deref(),
            Some("ja")
        );

        let tracks = vec![
            CaptionTrack {
                base_url: "https://yt/manual-en".into(),
                language_code: "en".into(),
                is_auto: false,
                name: Some("English".into()),
            },
            CaptionTrack {
                base_url: "https://yt/auto-ja".into(),
                language_code: "ja".into(),
                is_auto: true,
                name: Some("Japanese (auto)".into()),
            },
            CaptionTrack {
                base_url: "https://yt/manual-ja".into(),
                language_code: "ja".into(),
                is_auto: false,
                name: Some("Japanese".into()),
            },
        ];

        // Without preferred_lang, chooses manual original audio track (`ja`) over English.
        assert_eq!(
            select_best_track_with_original(&tracks, None, Some("ja")).map(|t| t.base_url.as_str()),
            Some("https://yt/manual-ja")
        );

        // Manual captions always beat auto-generated captions, even when the
        // auto track matches the original audio language.
        let tracks_auto_orig = vec![
            CaptionTrack {
                base_url: "https://yt/manual-en".into(),
                language_code: "en".into(),
                is_auto: false,
                name: Some("English".into()),
            },
            CaptionTrack {
                base_url: "https://yt/auto-ja".into(),
                language_code: "ja".into(),
                is_auto: true,
                name: Some("Japanese (auto)".into()),
            },
        ];
        assert_eq!(
            select_best_track_with_original(&tracks_auto_orig, None, Some("ja"))
                .map(|t| t.base_url.as_str()),
            Some("https://yt/manual-en")
        );

        // A preferred auto track still loses to a manual track in another language.
        let tracks_auto_pref = vec![
            CaptionTrack {
                base_url: "https://yt/auto-en".into(),
                language_code: "en".into(),
                is_auto: true,
                name: Some("English (auto)".into()),
            },
            CaptionTrack {
                base_url: "https://yt/manual-ja".into(),
                language_code: "ja".into(),
                is_auto: false,
                name: Some("Japanese".into()),
            },
        ];
        assert_eq!(
            select_best_track_with_original(&tracks_auto_pref, Some("en"), Some("ja"))
                .map(|t| t.base_url.as_str()),
            Some("https://yt/manual-ja")
        );

        // Within the manual tier, explicit preferred_lang overrides original audio.
        assert_eq!(
            select_best_track_with_original(&tracks, Some("en"), Some("ja"))
                .map(|t| t.base_url.as_str()),
            Some("https://yt/manual-en")
        );

        // Across client responses, a better original-audio rank replaces a
        // weaker default-language guess, but a worse rank never regresses it.
        let default_en = json!({
            "streamingData": {
                "adaptiveFormats": [{
                    "audioTrack": {
                        "id": "en-US.1",
                        "displayName": "English",
                        "audioIsDefault": true
                    }
                }]
            }
        });
        let mut best = extract_original_audio_language_ranked(&default_en);
        assert_eq!(best.as_ref().map(|(_, lang)| lang.as_str()), Some("en-US"));
        merge_original_audio_language(
            &mut best,
            extract_original_audio_language_ranked(&player_resp),
        );
        assert_eq!(best.as_ref().map(|(_, lang)| lang.as_str()), Some("ja"));
        merge_original_audio_language(
            &mut best,
            extract_original_audio_language_ranked(&default_en),
        );
        assert_eq!(best.as_ref().map(|(_, lang)| lang.as_str()), Some("ja"));
    }

    #[test]
    fn parses_webvtt_and_hls_playlist_with_segment_cap() {
        let vtt = "\u{feff}WEBVTT\nKind: captions\nLanguage: en\n\nNOTE ignore this --> comment\n\n1\n00:00:01.250 --> 00:00:03.750 align:start position:0%\n<c>Hello</c> <00:00:02.000><c>Tom &amp; Jerry</c>\n\n01:02.500 --> 01:05.000\nSecond cue\nline two\n";
        let cues = parse_vtt_captions(vtt).unwrap();
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].start_ms, 1250);
        assert_eq!(cues[0].dur_ms, 2500);
        assert_eq!(cues[0].text, "Hello Tom & Jerry");
        assert_eq!(cues[1].start_ms, 62_500);
        assert_eq!(cues[1].dur_ms, 2500);
        assert_eq!(cues[1].text, "Second cue line two");

        let mut playlist = String::from("#EXTM3U\n#EXT-X-VERSION:3\n");
        for i in 0..(MAX_HLS_SEGMENTS + 20) {
            playlist.push_str(&format!("#EXTINF:5.0,\nseg_{i}.vtt\n"));
        }
        let urls = parse_hls_playlist_urls(&playlist, "https://cdn.example.com/hls/index.m3u8");
        assert_eq!(urls.len(), MAX_HLS_SEGMENTS);
        assert_eq!(urls[0], "https://cdn.example.com/hls/seg_0.vtt");
        assert_eq!(
            urls[MAX_HLS_SEGMENTS - 1],
            format!(
                "https://cdn.example.com/hls/seg_{}.vtt",
                MAX_HLS_SEGMENTS - 1
            )
        );
    }

    #[test]
    fn rejects_malformed_webvtt_timestamps_without_panicking() {
        let vtt = "WEBVTT\n\n\
            00:00:01.abé --> 00:00:03.000\n\
            Broken multi-byte fraction\n\n\
            00:00:01.1２3 --> 00:00:03.000\n\
            Broken non-ASCII digit\n\n\
            00:00:05.1234 --> 00:00:07.999\n\
            Valid cue\n";
        let cues = parse_vtt_captions(vtt).unwrap();
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].start_ms, 5_123);
        assert_eq!(cues[0].dur_ms, 2_876);
        assert_eq!(cues[0].text, "Valid cue");
        assert_eq!(parse_vtt_timestamp("00:00:01.abé"), None);
        assert_eq!(parse_vtt_timestamp("00:00:01.+12"), None);
    }

    #[test]
    fn detects_po_token_restricted_urls_including_encoded_forms() {
        assert!(is_po_token_restricted_url(
            "https://www.youtube.com/api/timedtext?v=1&exp=xpe"
        ));
        assert!(is_po_token_restricted_url(
            "https://www.youtube.com/api/timedtext?v=1&exp=xpe%2Cfoo"
        ));
        assert!(is_po_token_restricted_url(
            "https://www.youtube.com/api/timedtext?v=1&exp%3Dxpe"
        ));
        assert!(is_po_token_restricted_url("not a valid url?exp=xpe"));
        assert!(is_po_token_restricted_url("not a valid url?exp%3Dxpe"));
        assert!(!is_po_token_restricted_url(
            "https://www.youtube.com/api/timedtext?v=1&exp=other"
        ));
    }

    #[test]
    fn redacts_signed_urls_in_logs() {
        assert_eq!(
            redact_url_for_log("https://cdn.example.com/hls/seg.vtt?sig=secret&expire=123#frag"),
            "https://cdn.example.com/hls/seg.vtt"
        );
        assert_eq!(
            redact_url_for_log("not a valid url?exp=xpe"),
            "not a valid url"
        );
    }

    #[test]
    fn hls_budget_enforces_segment_byte_cue_and_duration_limits() {
        let mut budget = HlsBudget::new();
        for _ in 0..MAX_HLS_SEGMENTS {
            assert!(budget.try_charge_segment());
        }
        assert!(budget.exhausted());
        assert!(!budget.try_charge_segment());

        let mut budget = HlsBudget::new();
        assert!(budget.charge_bytes(MAX_HLS_BYTES));
        assert!(budget.exhausted());
        assert!(!budget.charge_bytes(1));

        let mut budget = HlsBudget::new();
        for idx in 0..MAX_HLS_CUES {
            assert!(budget.try_add_cue(&CaptionCue {
                start_ms: idx as u64,
                dur_ms: 0,
                text: "cue".into(),
            }));
        }
        assert!(budget.exhausted());
        assert!(!budget.try_add_cue(&CaptionCue {
            start_ms: 0,
            dur_ms: 0,
            text: "overflow".into(),
        }));

        let mut budget = HlsBudget::new();
        assert!(budget.try_add_cue(&CaptionCue {
            start_ms: 0,
            dur_ms: MAX_HLS_DURATION_MS / 2 + 1,
            text: "first".into(),
        }));
        assert!(!budget.try_add_cue(&CaptionCue {
            start_ms: 0,
            dur_ms: MAX_HLS_DURATION_MS / 2 + 1,
            text: "second".into(),
        }));
        assert!(budget.exhausted());
    }

    #[test]
    fn classifies_retryable_http_statuses() {
        assert!(is_retryable_status(StatusCode::TOO_MANY_REQUESTS));
        assert!(is_retryable_status(StatusCode::INTERNAL_SERVER_ERROR));
        assert!(is_retryable_status(StatusCode::BAD_GATEWAY));
        assert!(is_retryable_status(StatusCode::SERVICE_UNAVAILABLE));
        assert!(is_retryable_status(StatusCode::GATEWAY_TIMEOUT));
        assert!(!is_retryable_status(StatusCode::OK));
        assert!(!is_retryable_status(StatusCode::BAD_REQUEST));
        assert!(!is_retryable_status(StatusCode::FORBIDDEN));
        assert!(!is_retryable_status(StatusCode::NOT_FOUND));
    }

    #[tokio::test]
    async fn innertube_multi_client_fallback_watch_fallback_and_playability_errors() {
        use std::sync::{Arc, Mutex};
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        // Scenario 1: ANDROID fails with 500, IOS returns only exp=xpe track,
        // ANDROID_VR returns valid original-audio Japanese track + thumbnail.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _guard = fetch::allow_test_loopback_addr(addr);
        let base = format!("http://{addr}");
        let seen_clients: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_clients_srv = Arc::clone(&seen_clients);
        let base_srv = base.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let seen_clients_srv = Arc::clone(&seen_clients_srv);
                let base_srv = base_srv.clone();
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    let first_line = req.lines().next().unwrap_or("");
                    let path = first_line.split_whitespace().nth(1).unwrap_or("/");

                    let (status, ct, body) = if path.starts_with("/youtubei/v1/player") {
                        let req_body = req.split("\r\n\r\n").nth(1).unwrap_or("");
                        let parsed: Value = serde_json::from_str(req_body).unwrap_or_default();
                        let client_name = parsed
                            .pointer("/context/client/clientName")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        seen_clients_srv.lock().unwrap().push(client_name.clone());

                        match client_name.as_str() {
                            "ANDROID" => ("500 Internal Server Error", "text/plain", "err".to_string()),
                            "IOS" => (
                                "200 OK",
                                "application/json",
                                json!({
                                    "playabilityStatus": {"status": "OK"},
                                    "captions": {
                                        "playerCaptionsTracklistRenderer": {
                                            "captionTracks": [
                                                {
                                                    "baseUrl": format!("{base_srv}/timedtext?lang=en&exp=xpe"),
                                                    "languageCode": "en",
                                                    "vssId": ".en"
                                                }
                                            ]
                                        }
                                    }
                                })
                                .to_string(),
                            ),
                            "ANDROID_VR" => (
                                "200 OK",
                                "application/json",
                                json!({
                                    "playabilityStatus": {"status": "OK"},
                                    "videoDetails": {
                                        "thumbnail": {
                                            "thumbnails": [
                                                {"url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", "width": 480, "height": 360},
                                                {"url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg", "width": 1280, "height": 720}
                                            ]
                                        }
                                    },
                                    "streamingData": {
                                        "adaptiveFormats": [
                                            {
                                                "audioTrack": {
                                                    "id": "ja.4",
                                                    "displayName": "Japanese original",
                                                    "isAutoDubbed": false
                                                }
                                            }
                                        ]
                                    },
                                    "captions": {
                                        "playerCaptionsTracklistRenderer": {
                                            "captionTracks": [
                                                {
                                                    "baseUrl": format!("{base_srv}/timedtext?lang=en"),
                                                    "languageCode": "en",
                                                    "vssId": ".en"
                                                },
                                                {
                                                    "baseUrl": format!("{base_srv}/timedtext?lang=ja"),
                                                    "languageCode": "ja",
                                                    "vssId": ".ja"
                                                }
                                            ]
                                        }
                                    }
                                })
                                .to_string(),
                            ),
                            _ => ("404 Not Found", "text/plain", "unknown".to_string()),
                        }
                    } else if path.contains("lang=ja") {
                        (
                            "200 OK",
                            "application/json",
                            r#"{"events":[{"tStartMs":4000,"dDurationMs":2000,"segs":[{"utf8":"原声日文字幕"}]}]}"#
                                .to_string(),
                        )
                    } else {
                        (
                            "200 OK",
                            "application/json",
                            r#"{"events":[{"tStartMs":4000,"dDurationMs":2000,"segs":[{"utf8":"Dubbed English"}]}]}"#
                                .to_string(),
                        )
                    };

                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let http = fetch::build_client(10, "none");
        let (html, image) = fetch_and_extract_transcript_with_endpoints(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            None,
            &format!("{base}/youtubei/v1/player?prettyPrint=false"),
            Some(&format!("{base}/watch?v=dQw4w9WgXcQ&hl=en")),
            1,
        )
        .await
        .unwrap();

        assert_eq!(
            *seen_clients.lock().unwrap(),
            vec!["ANDROID", "IOS", "ANDROID_VR"]
        );
        assert!(html.contains("原声日文字幕"), "{html}");
        assert_eq!(
            image.as_deref(),
            Some("https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg")
        );

        // Scenario 2: All InnerTube clients return LOGIN_REQUIRED and watch HTML has no captions.
        let unplayable_base = spawn_mock_http(vec![
            (
                "/youtubei/v1/player".into(),
                "application/json".into(),
                json!({
                    "playabilityStatus": {
                        "status": "LOGIN_REQUIRED",
                        "reason": "Sign in to confirm you're not a bot"
                    }
                })
                .to_string(),
            ),
            (
                "/watch".into(),
                "text/html; charset=utf-8".into(),
                "<html><body>consent wall</body></html>".into(),
            ),
        ])
        .await;

        let err = fetch_and_extract_transcript_with_endpoints(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            Some("en"),
            &format!("{unplayable_base}/youtubei/v1/player?prettyPrint=false"),
            Some(&format!("{unplayable_base}/watch?v=dQw4w9WgXcQ&hl=en")),
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code_str(), "youtubeSignInRequired");
        assert!(
            err.to_string()
                .contains("Sign in to confirm you're not a bot"),
            "{err}"
        );

        // Scenario 3: All InnerTube clients return empty tracks -> falls back to watch HTML
        // and uses hqdefault.jpg fallback when neither InnerTube nor watch HTML supplies a thumbnail.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fb_addr = listener.local_addr().unwrap();
        let _fb_guard = fetch::allow_test_loopback_addr(fb_addr);
        let fb_base = format!("http://{fb_addr}");
        let fb_base_srv = fb_base.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let fb_base_srv = fb_base_srv.clone();
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let (ct, body) = if path.starts_with("/youtubei/v1/player") {
                        (
                            "application/json",
                            json!({"playabilityStatus": {"status": "OK"}}).to_string(),
                        )
                    } else if path.starts_with("/watch") {
                        (
                            "text/html; charset=utf-8",
                            format!(
                                r#"<html><body><script>var ytInitialPlayerResponse = {{"captions":{{"playerCaptionsTracklistRenderer":{{"captionTracks":[{{"baseUrl":"{fb_base_srv}/timedtext?v=fb","languageCode":"en","vssId":".en"}}]}}}}}};</script></body></html>"#
                            ),
                        )
                    } else {
                        (
                            "application/xml; charset=utf-8",
                            r#"<transcript><text start="2.0" dur="3.0">Watch fallback cue.</text></transcript>"#
                                .to_string(),
                        )
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let (fb_html, fb_image) = fetch_and_extract_transcript_with_endpoints(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            Some("en"),
            &format!("{fb_base}/youtubei/v1/player?prettyPrint=false"),
            Some(&format!("{fb_base}/watch?v=dQw4w9WgXcQ&hl=en")),
            1,
        )
        .await
        .unwrap();
        assert!(fb_html.contains("Watch fallback cue."), "{fb_html}");
        assert_eq!(
            fb_image.as_deref(),
            Some("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg")
        );
    }

    #[tokio::test]
    async fn innertube_later_client_can_override_default_audio_language_with_original() {
        use std::sync::{Arc, Mutex};
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _guard = fetch::allow_test_loopback_addr(addr);
        let base = format!("http://{addr}");
        let seen_clients: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_clients_srv = Arc::clone(&seen_clients);
        let base_srv = base.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let seen_clients_srv = Arc::clone(&seen_clients_srv);
                let base_srv = base_srv.clone();
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    let first_line = req.lines().next().unwrap_or("");
                    let path = first_line.split_whitespace().nth(1).unwrap_or("/");

                    let (status, ct, body) = if path.starts_with("/youtubei/v1/player") {
                        let req_body = req.split("\r\n\r\n").nth(1).unwrap_or("");
                        let parsed: Value = serde_json::from_str(req_body).unwrap_or_default();
                        let client_name = parsed
                            .pointer("/context/client/clientName")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        seen_clients_srv.lock().unwrap().push(client_name.clone());

                        match client_name.as_str() {
                            "ANDROID" => (
                                "200 OK",
                                "application/json",
                                json!({
                                    "playabilityStatus": {"status": "OK"},
                                    "streamingData": {
                                        "adaptiveFormats": [{
                                            "audioTrack": {
                                                "id": "en-US.1",
                                                "displayName": "English",
                                                "audioIsDefault": true
                                            }
                                        }]
                                    },
                                    "captions": {
                                        "playerCaptionsTracklistRenderer": {"captionTracks": []}
                                    }
                                })
                                .to_string(),
                            ),
                            "IOS" => (
                                "200 OK",
                                "application/json",
                                json!({
                                    "playabilityStatus": {"status": "OK"},
                                    "streamingData": {
                                        "adaptiveFormats": [{
                                            "audioTrack": {
                                                "id": "ja.4",
                                                "displayName": "Japanese original",
                                                "isAutoDubbed": false
                                            }
                                        }]
                                    },
                                    "captions": {
                                        "playerCaptionsTracklistRenderer": {
                                            "captionTracks": [
                                                {
                                                    "baseUrl": format!("{base_srv}/timedtext?lang=en"),
                                                    "languageCode": "en",
                                                    "vssId": ".en"
                                                },
                                                {
                                                    "baseUrl": format!("{base_srv}/timedtext?lang=ja"),
                                                    "languageCode": "ja",
                                                    "vssId": ".ja"
                                                }
                                            ]
                                        }
                                    }
                                })
                                .to_string(),
                            ),
                            _ => ("500 Internal Server Error", "text/plain", "unexpected".to_string()),
                        }
                    } else if path.contains("lang=ja") {
                        (
                            "200 OK",
                            "application/json",
                            r#"{"events":[{"tStartMs":1000,"dDurationMs":2000,"segs":[{"utf8":"原声日文字幕"}]}]}"#
                                .to_string(),
                        )
                    } else if path.contains("lang=en") {
                        (
                            "200 OK",
                            "application/json",
                            r#"{"events":[{"tStartMs":1000,"dDurationMs":2000,"segs":[{"utf8":"Dubbed English"}]}]}"#
                                .to_string(),
                        )
                    } else {
                        ("404 Not Found", "text/plain", "not found".to_string())
                    };

                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let http = fetch::build_client(10, "none");
        let (html, _) = fetch_and_extract_transcript_with_endpoints(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            None,
            &format!("{base}/youtubei/v1/player?prettyPrint=false"),
            Some(&format!("{base}/watch?v=dQw4w9WgXcQ&hl=en")),
            1,
        )
        .await
        .unwrap();

        assert_eq!(*seen_clients.lock().unwrap(), vec!["ANDROID", "IOS"]);
        assert!(html.contains("原声日文字幕"), "{html}");
        assert!(!html.contains("Dubbed English"), "{html}");
    }

    #[tokio::test]
    async fn nested_hls_playlists_share_global_fetch_budget() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _guard = fetch::allow_test_loopback_addr(addr);
        let base = format!("http://{addr}");
        let requests = Arc::new(AtomicUsize::new(0));
        let requests_srv = Arc::clone(&requests);

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let requests_srv = Arc::clone(&requests_srv);
                tokio::spawn(async move {
                    requests_srv.fetch_add(1, Ordering::SeqCst);
                    let req = read_http_request(&mut stream).await;
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let (status, ct, body) = if let Some(rest) = path.strip_prefix("/hls/nested_") {
                        let idx = rest.trim_end_matches(".m3u8");
                        let mut playlist = String::from("#EXTM3U\n");
                        for seg in 0..20 {
                            playlist.push_str(&format!("#EXTINF:5.0,\nseg_{idx}_{seg}.vtt\n"));
                        }
                        ("200 OK", "application/vnd.apple.mpegurl", playlist)
                    } else if path.starts_with("/hls/seg_") {
                        ("200 OK", "text/vtt", "WEBVTT\n\n".to_string())
                    } else {
                        ("404 Not Found", "text/plain", "not found".to_string())
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mut root = String::from("#EXTM3U\n");
        for idx in 0..10 {
            root.push_str(&format!("#EXTINF:5.0,\nnested_{idx}.m3u8\n"));
        }

        let http = fetch::build_client(10, "none");
        let mut budget = HlsBudget::new();
        let cues = fetch_hls_vtt_cues(
            &http,
            &format!("{base}/hls/root.m3u8"),
            &root,
            1,
            0,
            &mut budget,
            None,
        )
        .await
        .unwrap();

        assert!(cues.is_empty());
        assert!(budget.exhausted());
        assert_eq!(budget.segments_fetched, MAX_HLS_SEGMENTS);
        assert_eq!(requests.load(Ordering::SeqCst), MAX_HLS_SEGMENTS);
        assert!(requests.load(Ordering::SeqCst) < 10 * 20);
    }

    #[tokio::test]
    async fn fetch_track_cues_retries_on_429_5xx_empty_and_parses_hls_vtt() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _guard = fetch::allow_test_loopback_addr(addr);
        let base = format!("http://{addr}");

        let json3_hits = Arc::new(AtomicUsize::new(0));
        let raw_hits = Arc::new(AtomicUsize::new(0));
        let seg1_hits = Arc::new(AtomicUsize::new(0));

        let json3_hits_srv = Arc::clone(&json3_hits);
        let raw_hits_srv = Arc::clone(&raw_hits);
        let seg1_hits_srv = Arc::clone(&seg1_hits);

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let json3_hits_srv = Arc::clone(&json3_hits_srv);
                let raw_hits_srv = Arc::clone(&raw_hits_srv);
                let seg1_hits_srv = Arc::clone(&seg1_hits_srv);
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/");

                    let (status, ct, body): (&str, &str, &str) = if path.contains("fmt=json3") {
                        let hit = json3_hits_srv.fetch_add(1, Ordering::SeqCst);
                        match hit {
                            0 => ("429 Too Many Requests", "text/plain", "rate limited"),
                            1 => ("503 Service Unavailable", "text/plain", "busy"),
                            _ => ("200 OK", "application/json", ""),
                        }
                    } else if path.starts_with("/timedtext") {
                        let hit = raw_hits_srv.fetch_add(1, Ordering::SeqCst);
                        if hit == 0 {
                            // First attempt returns 200 empty body -> triggers retry.
                            ("200 OK", "text/plain", "   ")
                        } else {
                            (
                                "200 OK",
                                "application/vnd.apple.mpegurl",
                                "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:5.0,\n/hls/seg1.vtt\n#EXTINF:5.0,\n/hls/seg2.vtt\n",
                            )
                        }
                    } else if path == "/hls/seg1.vtt" {
                        let hit = seg1_hits_srv.fetch_add(1, Ordering::SeqCst);
                        if hit == 0 {
                            ("503 Service Unavailable", "text/plain", "retry me")
                        } else {
                            (
                                "200 OK",
                                "text/vtt",
                                "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nFirst HLS cue.\n",
                            )
                        }
                    } else if path == "/hls/seg2.vtt" {
                        (
                            "200 OK",
                            "text/vtt",
                            "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nFirst HLS cue.\n\n00:00:06.000 --> 00:00:08.500\nSecond HLS cue.\n",
                        )
                    } else {
                        ("404 Not Found", "text/plain", "not found")
                    };

                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let http = fetch::build_client(10, "none");
        let cues = fetch_track_cues_with_backoff(&http, &format!("{base}/timedtext?v=abc"), 1)
            .await
            .unwrap();

        assert_eq!(json3_hits.load(Ordering::SeqCst), 3);
        assert_eq!(raw_hits.load(Ordering::SeqCst), 2);
        assert_eq!(seg1_hits.load(Ordering::SeqCst), 2);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].start_ms, 1000);
        assert_eq!(cues[0].text, "First HLS cue.");
        assert_eq!(cues[1].start_ms, 6000);
        assert_eq!(cues[1].text, "Second HLS cue.");
    }

    #[test]
    fn sha1_matches_fips_180_4_test_vectors() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            sha1_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "84983e441c3bd26ebaae4aa1f95129e5e54670f1"
        );
    }

    #[test]
    fn compute_sapisidhash_formats_expected_header() {
        let header =
            compute_sapisidhash("my_sapisid_value", "https://www.youtube.com", 1_700_000_000);
        let expected_digest = sha1_hex(b"1700000000 my_sapisid_value https://www.youtube.com");
        assert_eq!(header, format!("SAPISIDHASH 1700000000_{expected_digest}"));
    }

    #[test]
    fn youtube_auth_context_filters_domains_allowlist_and_redacts_debug() {
        let ctx = YoutubeAuthContext::from_cookie_entries(
            [
                (Some(".google.com"), "SAPISID", "google_sapisid"),
                (Some(".youtube.com"), "SAPISID", "yt_sapisid"),
                (Some(".youtube.com"), "__Secure-3PAPISID", "sec3_sapisid"),
                (Some(".youtube.com"), "SID", "sid_secret_val"),
                (Some(".youtube.com"), "UNRELATED_TRACKER", "drop_me"),
                (Some("evil.example.com"), "SID", "evil_sid"),
                (Some(".youtube.com"), "LOGIN_INFO", "   "),
            ],
            Some("Mozilla/5.0 Test".into()),
        )
        .unwrap();

        assert!(ctx.has_auth_session());
        // __Secure-3PAPISID takes precedence over SAPISID.
        assert_eq!(ctx.sapisid(), Some("sec3_sapisid"));
        // .youtube.com overrides .google.com on SAPISID; unrelated & foreign cookies dropped.
        assert!(ctx.cookie_header().contains("SAPISID=yt_sapisid"));
        assert!(!ctx.cookie_header().contains("google_sapisid"));
        assert!(ctx.cookie_header().contains("SID=sid_secret_val"));
        assert!(!ctx.cookie_header().contains("UNRELATED_TRACKER"));
        assert!(!ctx.cookie_header().contains("evil_sid"));
        assert!(!ctx.cookie_header().contains("LOGIN_INFO"));

        // Debug output must never leak secrets.
        let dbg = format!("{ctx:?}");
        assert!(!dbg.contains("sid_secret_val"));
        assert!(!dbg.contains("sec3_sapisid"));
        assert!(dbg.contains("has_auth_session: true"));
    }

    #[test]
    fn bot_and_login_reason_detection_matches_variants() {
        assert!(is_bot_or_login_reason(
            "Sign in to confirm you're not a bot"
        ));
        assert!(is_bot_or_login_reason(
            "Sign in to confirm you’re not a bot"
        ));
        assert!(is_bot_or_login_reason("Sign in to confirm your age"));
        assert!(!is_bot_or_login_reason("Video unavailable"));
        assert!(is_youtube_auth_error_code(CODE_SIGN_IN_REQUIRED));
        assert!(is_youtube_auth_error_code(CODE_AUTH_INVALID));
        assert!(is_youtube_auth_error_code("youtubeAuthRequired"));
        assert!(!is_youtube_auth_error_code("youtubeNoCaptions"));
    }

    #[tokio::test]
    async fn authenticated_retry_succeeds_after_anonymous_bot_gate_with_sapisidhash() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // The authenticated walker validates every hop like an untrusted
        // fetch; admit this mock's loopback address.
        let _loopback = fetch::allow_test_loopback_addr(listener.local_addr().unwrap());
        let base = format!("http://127.0.0.1:{port}");
        let base_srv = base.clone();

        let authed_hits = Arc::new(AtomicUsize::new(0));
        let authed_hits_srv = Arc::clone(&authed_hits);

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let base_conn = base_srv.clone();
                let authed_hits_conn = Arc::clone(&authed_hits_srv);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let raw = String::from_utf8_lossy(&buf[..n]);
                    let first_line = raw.lines().next().unwrap_or("");
                    let path = first_line.split_whitespace().nth(1).unwrap_or("/");
                    let lower = raw.to_ascii_lowercase();
                    let has_cookie = lower.contains("cookie:") && lower.contains("sid=secret_sid");
                    let has_sapisidhash = lower.contains("authorization: sapisidhash ");

                    let (status, ct, body) = if path.starts_with("/youtubei/v1/player") {
                        if has_cookie && has_sapisidhash {
                            authed_hits_conn.fetch_add(1, Ordering::SeqCst);
                            let json = format!(
                                r#"{{"playabilityStatus":{{"status":"OK"}},"captions":{{"playerCaptionsTracklistRenderer":{{"captionTracks":[{{"baseUrl":"{base_conn}/timedtext?v=abc","languageCode":"en"}}]}}}}}}"#
                            );
                            ("200 OK", "application/json", json)
                        } else {
                            (
                                "200 OK",
                                "application/json",
                                r#"{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you're not a bot"}}"#.to_string(),
                            )
                        }
                    } else if path.starts_with("/timedtext") {
                        (
                            "200 OK",
                            "application/json",
                            r#"{"events":[{"tStartMs":1000,"dDurationMs":2000,"segs":[{"utf8":"Authenticated transcript works."}]}]}"#.to_string(),
                        )
                    } else {
                        ("200 OK", "text/html", "<html></html>".to_string())
                    };

                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let http = fetch::build_client(10, "none");
        let auth = YoutubeAuthContext::from_cookie_entries(
            [
                (Some(".youtube.com"), "SID", "secret_sid"),
                (Some(".youtube.com"), "SAPISID", "secret_sapisid"),
            ],
            None,
        )
        .unwrap();

        let extracted = fetch_and_extract_transcript_with_endpoints_and_auth(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            Some("en"),
            &format!("{base}/youtubei/v1/player"),
            Some(&format!("{base}/watch?v=dQw4w9WgXcQ")),
            1,
            Some(&auth),
        )
        .await
        .unwrap();

        assert_eq!(authed_hits.load(Ordering::SeqCst), 1);
        assert!(extracted.auth_used);
        assert!(extracted.html.contains("Authenticated transcript works."));
    }

    #[test]
    fn reauth_flag_follows_the_session_not_the_anonymous_path() {
        use ReauthAction::{Clear, MarkRequired, None as Leave};

        // YouTube rejected the signed-in session itself: ask for a re-auth.
        assert_eq!(
            youtube_reauth_action(false, Some(CODE_AUTH_INVALID), false),
            MarkRequired
        );
        // An anonymous failure (never signed in, private video, …) says
        // nothing about a stored session and must not prompt for one.
        assert_eq!(
            youtube_reauth_action(false, Some(CODE_SIGN_IN_REQUIRED), false),
            Leave
        );
        assert_eq!(
            youtube_reauth_action(false, Some("youtubeUnplayable"), false),
            Leave
        );
        assert_eq!(youtube_reauth_action(false, None, false), Leave);
        // Cleared only by an extraction that really used the session.
        assert_eq!(youtube_reauth_action(true, None, true), Clear);
        assert_eq!(youtube_reauth_action(true, None, false), Leave);
    }

    #[tokio::test]
    async fn expired_session_returns_youtube_auth_invalid_without_looping() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}");

        let authed_hits = Arc::new(AtomicUsize::new(0));
        let authed_hits_srv = Arc::clone(&authed_hits);

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let authed_hits_conn = Arc::clone(&authed_hits_srv);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let raw = String::from_utf8_lossy(&buf[..n]);
                    let first_line = raw.lines().next().unwrap_or("");
                    let path = first_line.split_whitespace().nth(1).unwrap_or("/");
                    if path.starts_with("/youtubei/v1/player")
                        && raw
                            .to_ascii_lowercase()
                            .contains("authorization: sapisidhash ")
                    {
                        authed_hits_conn.fetch_add(1, Ordering::SeqCst);
                    }
                    let body = r#"{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you're not a bot"}}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let http = fetch::build_client(10, "none");
        let auth = YoutubeAuthContext::from_cookie_entries(
            [
                (Some(".youtube.com"), "SID", "expired_sid"),
                (Some(".youtube.com"), "SAPISID", "expired_sapisid"),
            ],
            None,
        )
        .unwrap();

        let err = fetch_and_extract_transcript_with_endpoints_and_auth(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            Some("en"),
            &format!("{base}/youtubei/v1/player"),
            Some(&format!("{base}/watch?v=dQw4w9WgXcQ")),
            1,
            Some(&auth),
        )
        .await
        .unwrap_err();

        assert_eq!(authed_hits.load(Ordering::SeqCst), 1);
        assert_eq!(err.code_str(), CODE_AUTH_INVALID);
    }

    /// Loopback HTTP mock for the authenticated-flow tests. `respond` gets
    /// `(base, raw_request)` and returns `(status, content_type, body, extra
    /// raw header lines)`; every captured request is returned for assertions.
    /// The address is registered with `fetch` so the anonymous `fetch::get`
    /// path can reach it too.
    async fn auth_mock_server<F>(
        respond: F,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>)
    where
        F: Fn(&str, &str) -> (&'static str, &'static str, String, Option<String>)
            + Send
            + Sync
            + 'static,
    {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let loopback = fetch::allow_test_loopback_addr(addr);
        let base = format!("http://{addr}");
        let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let (captured_srv, respond, base_srv) = (
            std::sync::Arc::clone(&captured),
            std::sync::Arc::new(respond),
            base.clone(),
        );
        tokio::spawn(async move {
            // Keep the loopback allowance alive for as long as the server runs.
            let _loopback = loopback;
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let (captured_conn, respond, base) = (
                    std::sync::Arc::clone(&captured_srv),
                    std::sync::Arc::clone(&respond),
                    base_srv.clone(),
                );
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    captured_conn.lock().unwrap().push(req.clone());
                    let (status, content_type, body, extra) = respond(&base, &req);
                    // `extra` carries raw header lines, each ending in CRLF.
                    let mut resp = format!("HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\n");
                    if let Some(extra) = extra {
                        resp.push_str(&extra);
                    }
                    resp.push_str(&format!(
                        "Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    ));
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });
        (base, captured)
    }

    /// Value of header `name` in a captured raw request, if present.
    fn request_header<'a>(req: &'a str, name: &str) -> Option<&'a str> {
        req.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
        })
    }

    /// A context with a usable signed-in session (SID + SAPISID).
    fn test_auth_session() -> YoutubeAuthContext {
        YoutubeAuthContext::from_cookie_entries(
            [
                (Some(".youtube.com"), "SID", "secret_sid"),
                (Some(".youtube.com"), "SAPISID", "secret_sapisid"),
            ],
            None,
        )
        .unwrap()
    }

    #[test]
    fn auth_egress_gate_is_an_exact_host_allowlist() {
        // Session cookies are spent on YouTube itself only — an exact host
        // match, so neither other Google properties (Apps Script, Docs, Mail),
        // unrelated subdomains, lookalike registrable domains, nor plaintext
        // http qualify.
        for url in [
            "https://script.google.com/macros/s/DEPLOYMENT_ID/exec",
            "https://docs.google.com/document/d/x",
            "https://mail.google.com/",
            "https://www.google.com/",
            "https://some-unrelated-subdomain.youtube.com/",
            "https://youtube.com.evil.tld/watch?v=x",
            "https://notyoutube.com/watch?v=x",
            "https://www.youtube.com.evil.tld/watch?v=x",
            "http://www.youtube.com/watch?v=x",
        ] {
            assert!(!can_send_youtube_auth_to_url(url), "{url}");
        }
        for url in [
            "https://www.youtube.com/watch?v=x",
            "https://youtube.com/@handle",
            "https://m.youtube.com/@handle",
        ] {
            assert!(can_send_youtube_auth_to_url(url), "{url}");
        }
    }

    #[test]
    fn sapisidhash_only_goes_to_the_innertube_player_endpoint() {
        // `Authorization: SAPISIDHASH` (with the session `Cookie` on a POST)
        // belongs to YouTube's constant InnerTube player endpoint and nowhere
        // else.
        assert!(innertube_endpoint_accepts_auth(INNERTUBE_PLAYER_ENDPOINT));
        for endpoint in [
            "https://www.youtube.com/watch?v=x",
            "https://www.youtube.com/youtubei/v1/next",
            "https://script.google.com/macros/s/exec",
            "https://www.youtube.com.evil.tld/youtubei/v1/player",
        ] {
            assert!(!innertube_endpoint_accepts_auth(endpoint), "{endpoint}");
        }
    }

    #[tokio::test]
    async fn auth_cookies_never_follow_a_non_video_article_url() {
        // Without a parseable video id the watch-page fallback GETs the raw
        // article URL. An auth/bot status there used to trigger the
        // authenticated retry, which sent the user's session cookies to a URL
        // taken from article content.
        let (base, requests) =
            auth_mock_server(|_, _| ("403 Forbidden", "text/plain", "nope".to_string(), None))
                .await;
        let http = fetch::build_client(10, "none");
        let _ = fetch_and_extract_transcript_with_endpoints_and_auth(
            &http,
            &format!("{base}/attacker/chosen/path"),
            Some("en"),
            &format!("{base}/youtubei/v1/player"),
            None,
            1,
            Some(&test_auth_session()),
        )
        .await;

        let requests = requests.lock().unwrap();
        assert!(!requests.is_empty(), "the anonymous pass must still run");
        for req in requests.iter() {
            assert!(request_header(req, "cookie").is_none(), "{req}");
            assert!(request_header(req, "authorization").is_none(), "{req}");
        }
    }

    #[tokio::test]
    async fn anonymous_fast_path_does_not_claim_the_session_was_used() {
        // A session context is supplied, but the anonymous pass succeeds on
        // its own. The result is no proof that the stored session still works,
        // so it must not be reported as having used it.
        let (base, requests) = auth_mock_server(|base, req| {
            if req.starts_with("POST /youtubei/v1/player") {
                let json = format!(
                    r#"{{"playabilityStatus":{{"status":"OK"}},"captions":{{"playerCaptionsTracklistRenderer":{{"captionTracks":[{{"baseUrl":"{base}/timedtext?v=abc","languageCode":"en"}}]}}}}}}"#
                );
                ("200 OK", "application/json", json, None)
            } else if req.starts_with("GET /timedtext") {
                (
                    "200 OK",
                    "application/json",
                    r#"{"events":[{"tStartMs":1000,"dDurationMs":2000,"segs":[{"utf8":"Anonymous transcript."}]}]}"#
                        .to_string(),
                    None,
                )
            } else {
                ("200 OK", "text/html", "<html></html>".to_string(), None)
            }
        })
        .await;
        let http = fetch::build_client(10, "none");
        let extracted = fetch_and_extract_transcript_with_endpoints_and_auth(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            Some("en"),
            &format!("{base}/youtubei/v1/player"),
            Some(&format!("{base}/watch?v=dQw4w9WgXcQ")),
            1,
            Some(&test_auth_session()),
        )
        .await
        .unwrap_or_else(|err| {
            panic!(
                "anonymous extraction failed: {err}; requests={:?}",
                requests.lock().unwrap()
            )
        });

        assert!(extracted.html.contains("Anonymous transcript."));
        assert!(!extracted.auth_used);
        let requests = requests.lock().unwrap();
        assert!(
            requests
                .iter()
                .all(|r| request_header(r, "cookie").is_none()),
            "{requests:?}"
        );
    }

    #[tokio::test]
    async fn private_video_with_valid_session_is_not_reported_as_auth_invalid() {
        // `LOGIN_REQUIRED` is also what a private / members-only / removed
        // video returns. With a working session that is not a rejected
        // session, so it must neither be coded `youtubeAuthInvalid` nor
        // prompt for a re-authentication.
        let (base, requests) = auth_mock_server(|_, req| {
            let body = if request_header(req, "authorization")
                .is_some_and(|v| v.starts_with("SAPISIDHASH "))
            {
                r#"{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"This video is private"}}"#
            } else {
                r#"{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you're not a bot"}}"#
            };
            ("200 OK", "application/json", body.to_string(), None)
        })
        .await;
        let http = fetch::build_client(10, "none");
        let err = fetch_and_extract_transcript_with_endpoints_and_auth(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            Some("en"),
            &format!("{base}/youtubei/v1/player"),
            Some(&format!("{base}/watch?v=dQw4w9WgXcQ")),
            1,
            Some(&test_auth_session()),
        )
        .await
        .unwrap_err();

        let requests = requests.lock().unwrap();
        assert!(
            requests.iter().any(|r| request_header(r, "authorization")
                .is_some_and(|v| v.starts_with("SAPISIDHASH "))),
            "the authenticated retry must have run; err={err}; requests={requests:?}"
        );
        assert_eq!(err.code_str(), "youtubeUnplayable");
        assert_eq!(
            youtube_reauth_action(false, Some(err.code_str()), false),
            ReauthAction::None
        );
    }

    #[test]
    fn cookie_entries_with_delimiters_or_non_ascii_are_dropped() {
        let ctx = YoutubeAuthContext::from_cookie_entries(
            [
                (Some(".youtube.com"), "PREF", "hl=en; SID=smuggled"),
                (Some(".youtube.com"), "GPS", "a\r\nX-Injected: 1"),
                (Some(".youtube.com"), "YSC", "café"),
                (Some(".youtube.com"), "SID", "real_sid"),
            ],
            None,
        )
        .unwrap();
        let header = ctx.cookie_header();
        assert!(header.contains("SID=real_sid"));
        for smuggled in ["SID=smuggled", "\r", "X-Injected", "PREF", "GPS", "YSC"] {
            assert!(
                !header.contains(smuggled),
                "{header:?} contains {smuggled:?}"
            );
        }
    }

    #[tokio::test]
    async fn authed_redirect_walker_refuses_a_non_public_hop() {
        // A 302 to a non-public host: the cookie is withheld, and the walker
        // must refuse the hop altogether rather than follow it anonymously.
        let (base, requests) = auth_mock_server(|base, req| {
            if req.starts_with("GET /start") {
                let target = base.replacen("127.0.0.1", "0.0.0.0", 1);
                (
                    "302 Found",
                    "text/plain",
                    String::new(),
                    Some(format!("Location: {target}/hop-evil\r\n")),
                )
            } else {
                ("200 OK", "text/html", "<html>evil</html>".to_string(), None)
            }
        })
        .await;
        let http = fetch::build_client(10, "none");
        let result =
            get_youtube_url(&http, &format!("{base}/start"), Some(&test_auth_session())).await;

        assert!(
            result.is_err(),
            "a hop to a non-public host must be refused: {result:?}"
        );
        let requests = requests.lock().unwrap();
        assert!(requests.iter().any(|r| r.starts_with("GET /start")));
        assert!(
            requests.iter().all(|r| !r.starts_with("GET /hop-evil")),
            "{requests:?}"
        );
    }

    #[tokio::test]
    async fn authed_redirect_walker_handles_non_redirect_3xx_and_location_sanitization() {
        let (base, requests) = auth_mock_server(|_base, req| {
            let path = req.split_whitespace().nth(1).unwrap_or_default();
            match path {
                "/status-304" => ("304 Not Modified", "text/plain", String::new(), None),
                "/status-300" => (
                    "300 Multiple Choices",
                    "text/html",
                    "<html>choices</html>".to_string(),
                    None,
                ),
                "/redir-missing" => ("302 Found", "text/plain", String::new(), None),
                "/redir-tab" => (
                    "302 Found",
                    "text/plain",
                    String::new(),
                    Some("Location: /final/\tbad\r\n".to_string()),
                ),
                "/redir-utf8" => (
                    "302 Found",
                    "text/plain",
                    String::new(),
                    Some("location:   /final/视频  \r\n".to_string()),
                ),
                "/final/%E8%A7%86%E9%A2%91" => (
                    "200 OK",
                    "text/html",
                    "<html>utf8-ok</html>".to_string(),
                    None,
                ),
                _ => ("404 Not Found", "text/plain", String::new(), None),
            }
        })
        .await;
        let http = fetch::build_client_no_cookies(10, "none");
        let auth = test_auth_session();

        // 304 and 300 without Location must not fail with missing-Location error.
        let (b304, _, _) = get_youtube_url(&http, &format!("{base}/status-304"), Some(&auth))
            .await
            .expect("304 without Location must not fail as missing Location");
        assert!(b304.is_empty());

        let (b300, _, _) = get_youtube_url(&http, &format!("{base}/status-300"), Some(&auth))
            .await
            .expect("300 without Location must not fail as missing Location");
        assert_eq!(b300, b"<html>choices</html>");

        // 302 missing Location or containing interior control character must fail cleanly.
        for path in ["/redir-missing", "/redir-tab"] {
            let err = get_youtube_url(&http, &format!("{base}{path}"), Some(&auth))
                .await
                .expect_err(&format!("{path} must fail"))
                .to_string();
            assert!(
                err.contains("youtube redirect missing Location header"),
                "unexpected error for {path}: {err}"
            );
        }

        // Trimmed lowercase UTF-8 Location header must be followed.
        let (butf8, _, final_url) =
            get_youtube_url(&http, &format!("{base}/redir-utf8"), Some(&auth))
                .await
                .expect("trimmed UTF-8 Location should succeed");
        assert_eq!(butf8, b"<html>utf8-ok</html>");
        assert!(
            final_url.ends_with("/final/%E8%A7%86%E9%A2%91"),
            "unexpected final_url: {final_url}"
        );

        let reqs = requests.lock().unwrap();
        assert!(reqs
            .iter()
            .any(|r| r.starts_with("GET /final/%E8%A7%86%E9%A2%91 ")));
    }

    #[test]
    fn sha1_reference_vectors() {
        // Digests computed independently with `printf 'a'*n | shasum -a 1`;
        // the lengths straddle SHA-1's 64-byte block padding boundaries.
        for (len, digest) in [
            (0_usize, "da39a3ee5e6b4b0d3255bfef95601890afd80709"),
            (3, "7e240de74fb1ed08fa08d38063f6a6a91462a815"),
            (55, "c1c8bbdc22796e28c0e15163d20899b65621d65a"),
            (56, "c2db330f6083854c99d4b5bfb6e8f29f201be699"),
            (63, "03f09f5b158a7a8cdad920bddc29b81c18a551f5"),
            (64, "0098ba824b5c16427bd7a1122a5a442a25ec644d"),
            (65, "11655326c708d70319be2610e8a57d9a5b959d3b"),
            (119, "ee971065aaa017e0632a8ca6c77bb3bf8b1dfc56"),
            (120, "f34c1488385346a55709ba056ddd08280dd4c6d6"),
            (121, "fa6b5a6f8ac27182f838fe7841ec6d2aef3ade29"),
            (128, "ad5b3fdbcb526778c2839d2f151ea753995e26a0"),
            (1_000_000, "34aa973cd4c4daa4f61eeb2bdbad27316534016f"),
        ] {
            assert_eq!(sha1_hex(&vec![b'a'; len]), digest, "length {len}");
        }
        // SAPISIDHASH hashes the payload `<timestamp> <sapisid> <origin>`.
        assert_eq!(
            compute_sapisidhash("my_sapisid_value", "https://www.youtube.com", 1_700_000_000),
            "SAPISIDHASH 1700000000_ed3d9f788365ee6e9b6c51d61e352e24301ed6c4"
        );
        assert_eq!(
            compute_sapisidhash(
                "1769000000AbC_123-x/9~",
                "https://www.youtube.com",
                1_769_000_000
            ),
            "SAPISIDHASH 1769000000_bd8ee5b0eb915560535469bdf7fc120f51d94d8a"
        );
    }

    #[tokio::test]
    async fn authed_response_cookies_do_not_reach_later_anonymous_requests() {
        let (base, reqs) = auth_mock_server(|_, req| {
            if req.starts_with("GET /authed") {
                (
                    "200 OK",
                    "text/html",
                    "<html>a</html>".into(),
                    Some("Set-Cookie: SIDCC=rotated; Path=/\r\n".into()),
                )
            } else {
                ("200 OK", "text/html", "<html>b</html>".into(), None)
            }
        })
        .await;
        let anon_http = fetch::build_client(10, "none");
        let authed_http = fetch::build_client_no_cookies(10, "none");
        get_youtube_url(
            &authed_http,
            &format!("{base}/authed"),
            Some(&test_auth_session()),
        )
        .await
        .unwrap();
        get_youtube_url(&authed_http, &format!("{base}/anon-same"), None)
            .await
            .unwrap();
        get_youtube_url(&anon_http, &format!("{base}/anon"), None)
            .await
            .unwrap();
        for path in ["GET /anon-same", "GET /anon"] {
            let anon = reqs
                .lock()
                .unwrap()
                .iter()
                .find(|r| r.starts_with(path))
                .cloned()
                .unwrap();
            assert!(
                request_header(&anon, "cookie").is_none(),
                "anonymous request ({path}) leaked cookie from authenticated response: {anon}"
            );
        }
    }

    #[tokio::test]
    async fn no_session_context_is_byte_identical_to_anonymous() {
        let (base, reqs) = auth_mock_server(|_, _| {
            (
                "200 OK",
                "application/json",
                r#"{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you're not a bot"}}"#.to_string(),
                None,
            )
        })
        .await;
        let http = fetch::build_client(10, "none");
        let non_session = YoutubeAuthContext::from_cookie_entries(
            [(Some(".youtube.com"), "PREF", "hl=en")],
            None,
        )
        .unwrap();
        assert!(!non_session.has_auth_session());

        let anon_err = fetch_and_extract_transcript_with_endpoints_and_auth(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            Some("en"),
            &format!("{base}/youtubei/v1/player"),
            Some(&format!("{base}/watch?v=dQw4w9WgXcQ")),
            1,
            None,
        )
        .await
        .unwrap_err();
        let anon_reqs = std::mem::take(&mut *reqs.lock().unwrap());

        let non_session_err = fetch_and_extract_transcript_with_endpoints_and_auth(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            Some("en"),
            &format!("{base}/youtubei/v1/player"),
            Some(&format!("{base}/watch?v=dQw4w9WgXcQ")),
            1,
            Some(&non_session),
        )
        .await
        .unwrap_err();
        let non_session_reqs = std::mem::take(&mut *reqs.lock().unwrap());

        assert_eq!(anon_err.code_str(), CODE_SIGN_IN_REQUIRED);
        assert_eq!(non_session_err.code_str(), CODE_SIGN_IN_REQUIRED);
        assert_eq!(anon_reqs.len(), non_session_reqs.len());
        assert!(!anon_reqs.is_empty());
        for req in anon_reqs.iter().chain(non_session_reqs.iter()) {
            assert!(request_header(req, "cookie").is_none(), "{req}");
            assert!(request_header(req, "authorization").is_none(), "{req}");
        }
    }

    #[tokio::test]
    async fn web_innertube_request_is_consistent() {
        let (base, reqs) = auth_mock_server(|_, req| {
            let body = if request_header(req, "authorization")
                .is_some_and(|v| v.starts_with("SAPISIDHASH "))
            {
                r#"{"playabilityStatus":{"status":"OK"},"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[]}}}"#
            } else {
                r#"{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you're not a bot"}}"#
            };
            ("200 OK", "application/json", body.to_string(), None)
        })
        .await;
        let http = fetch::build_client_no_cookies(10, "none");
        let _ = fetch_and_extract_transcript_with_endpoints_and_auth(
            &http,
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            Some("en"),
            &format!("{base}/youtubei/v1/player"),
            Some(&format!("{base}/watch?v=dQw4w9WgXcQ")),
            1,
            Some(&test_auth_session()),
        )
        .await;

        let reqs = reqs.lock().unwrap();
        let authed = reqs
            .iter()
            .find(|r| {
                r.starts_with("POST /youtubei/v1/player")
                    && request_header(r, "authorization")
                        .is_some_and(|v| v.starts_with("SAPISIDHASH "))
            })
            .unwrap_or_else(|| panic!("no authenticated WEB innertube request: {reqs:?}"));
        let (_, body) = authed.split_once("\r\n\r\n").unwrap();
        let json: Value = serde_json::from_str(body).unwrap();
        let client_version = json["context"]["client"]["clientVersion"].as_str().unwrap();

        assert_eq!(request_header(authed, "x-youtube-client-name"), Some("1"));
        assert_eq!(
            request_header(authed, "x-youtube-client-version"),
            Some("2.20250312.04.00")
        );
        assert_eq!(client_version, "2.20250312.04.00");
        assert_eq!(json["context"]["client"]["clientName"], "WEB");
        assert_eq!(
            request_header(authed, "origin"),
            Some("https://www.youtube.com")
        );
        assert_eq!(
            request_header(authed, "x-origin"),
            Some("https://www.youtube.com")
        );
        assert_eq!(request_header(authed, "x-goog-authuser"), Some("0"));
    }

    #[test]
    fn youtube_or_google_cookie_domain_rejects_lookalikes() {
        for allowed in [
            ".youtube.com",
            "youtube.com",
            "www.youtube.com",
            "m.youtube.com",
            ".google.com",
            "google.com",
            "accounts.google.com",
        ] {
            assert!(
                is_youtube_or_google_cookie_domain(Some(allowed)),
                "{allowed} should be allowed"
            );
        }
        for rejected in [
            "youtube.com.evil.tld",
            "xyoutube.com",
            "notyoutube.com",
            "google.company",
            "youtube.com.",
            ".youtube.com.",
            "google.com.",
            "",
        ] {
            assert!(
                !is_youtube_or_google_cookie_domain(Some(rejected)),
                "{rejected} should be rejected"
            );
        }
        assert!(!is_youtube_or_google_cookie_domain(None));
    }

    #[test]
    fn parse_vtt_captions_handles_isolated_cr_lowercase_headers_and_invalid_timestamps() {
        let vtt = "\u{feff}webvtt\r\rnote\rignored comment\r\rStyle\r::cue { color: white; }\r\rregion\rid:r1\r\r-00:01.000 --> 00:02.000\rnegative start\r\r00:01.000 --> NaN\rnon-finite end\r\r00:02.500 --> 00:05.000 align:start\r<c>Hello &amp; world</c>\r";
        let cues = parse_vtt_captions(vtt).unwrap();
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].start_ms, 2_500);
        assert_eq!(cues[0].dur_ms, 2_500);
        assert_eq!(cues[0].text, "Hello & world");
        assert!(parse_vtt_timestamp("-00:01.000").is_none());
        assert!(parse_vtt_timestamp("00:NaN").is_none());
        assert!(parse_vtt_timestamp("00:inf").is_none());
        assert!(parse_vtt_timestamp("00:01.abc").is_none());
        assert_eq!(parse_vtt_timestamp("01:02.5"), Some(62_500));
        assert_eq!(parse_vtt_timestamp("01:02.34"), Some(62_340));
        assert_eq!(parse_vtt_timestamp("01:02.3459"), Some(62_345));
    }
}

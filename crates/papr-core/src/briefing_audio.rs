//! Spoken AI briefing audio synthesis and pure-Rust WAV export.
//!
//! Converts a saved AI briefing's Markdown into ordered spoken sections,
//! synthesizes each section via a configured OpenAI-compatible TTS endpoint or
//! OS speech fallback (`say` on macOS, `espeak-ng`/`espeak`/`pico2wave` on
//! Linux, PowerShell `System.Speech` on Windows), stitches all segments with
//! audible silence pauses between sections, and writes a standard RIFF WAVE
//! file with `LIST`/`INFO` metadata and `cue ` + `LIST`/`adtl`/`labl` chapter
//! markers — without requiring an external FFmpeg binary.

use crate::db;
use crate::error::{AppError, AppResult};
use crate::podcast_asr::{
    decode_media_source_to_mono_f32, f32_to_pcm_i16, finish_riff_wav, resample_mono_f32,
    start_mono_pcm16_wav, write_riff_chunk,
};

#[path = "local_tts.rs"]
pub mod local_tts;
use reqwest::Client;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeSet;
use std::error::Error as _;
use std::future::Future;
use std::io::Cursor;
use std::path::Path;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

/// Target sample rate for stitched mono 16-bit PCM WAV output.
pub const EXPORT_SAMPLE_RATE: u32 = 22_050;
/// Silence pause inserted between top-level briefing sections (milliseconds).
pub const SECTION_PAUSE_MS: u32 = 850;
/// Shorter pause between a section heading and its body (milliseconds).
pub const HEADING_PAUSE_MS: u32 = 350;
/// Maximum concurrent in-flight cloud TTS HTTP requests.
const CLOUD_TTS_CONCURRENCY: usize = 4;
/// Maximum concurrent OS speech synthesizer subprocesses.
const OS_TTS_CONCURRENCY: usize = 2;

/// One logical spoken section parsed from a briefing's Markdown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BriefingSection {
    pub heading: Option<String>,
    pub body: String,
}

/// TTS engine selection mode resolved from settings (`tts_mode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BriefingTtsMode {
    /// Use cloud TTS when an API key is available, else ready local NeuTTS, otherwise OS speech.
    #[default]
    Auto,
    /// Require cloud TTS; fail cleanly if no API key is configured.
    Cloud,
    /// Require local neural TTS (NeuTTS Mini 1); fail cleanly if assets are not installed.
    Local,
    /// Always use host OS speech synthesis.
    Os,
}

impl BriefingTtsMode {
    pub fn from_setting(raw: Option<&str>) -> Self {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("cloud") => Self::Cloud,
            Some("local") => Self::Local,
            Some("os") => Self::Os,
            _ => Self::Auto,
        }
    }
}

/// Default OpenAI-compatible Cloud TTS base URL.
pub const OPENAI_TTS_DEFAULT_BASE_URL: &str = "https://api.openai.com/v1";
/// Default Fish Audio native API base URL.
pub const FISH_AUDIO_DEFAULT_BASE_URL: &str = "https://api.fish.audio/v1";
/// Default Fish Audio engine model sent in the `model` HTTP header.
pub const FISH_AUDIO_DEFAULT_MODEL: &str = "s1";
/// Built-in Fish Audio TTS engine models supported by `/v1/tts` via the `model` header.
pub const FISH_AUDIO_ENGINE_MODELS: &[&str] = &["s1", "speech-1.6", "speech-1.5"];
/// Default connect timeout for Cloud TTS HTTP requests.
const CLOUD_TTS_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Default whole-request timeout floor for Cloud TTS synthesis requests.
pub const CLOUD_TTS_SYNTH_TIMEOUT_SECS: u64 = 120;
/// Default whole-request timeout for Cloud TTS model/voice list requests.
pub const CLOUD_TTS_MODELS_TIMEOUT_SECS: u64 = 30;

/// Cloud TTS provider selection resolved from settings (`tts_cloud_provider`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudTtsProvider {
    /// OpenAI-compatible `/audio/speech` + `/models` provider.
    #[default]
    OpenaiCompat,
    /// Fish Audio native `/v1/tts` + `/model` provider.
    FishAudio,
}

impl CloudTtsProvider {
    pub fn from_setting(raw: Option<&str>) -> Option<Self> {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("openai_compat" | "openai-compat" | "openai") => Some(Self::OpenaiCompat),
            Some("fish_audio" | "fish-audio" | "fish") => Some(Self::FishAudio),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenaiCompat => "openai_compat",
            Self::FishAudio => "fish_audio",
        }
    }

    /// Detect whether a legacy `tts_base_url` (stored before `tts_cloud_provider`
    /// existed) targeted Fish Audio so existing users migrate cleanly without
    /// breaking their saved settings.
    pub fn infer_from_legacy_base_url(base_url: Option<&str>) -> Self {
        let Some(raw) = base_url.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self::OpenaiCompat;
        };
        if reqwest::Url::parse(raw)
            .ok()
            .and_then(|u| {
                u.host_str()
                    .map(|h| h.eq_ignore_ascii_case("api.fish.audio"))
            })
            .unwrap_or(false)
        {
            Self::FishAudio
        } else {
            Self::OpenaiCompat
        }
    }
}

/// Returns `true` when a legacy `tts_base_url` points to Fish Audio's
/// OpenAI-compatible `/compat` or `/audio/speech` path rather than native `/v1`.
pub fn is_legacy_fish_compat_url(base_url: &str) -> bool {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.to_ascii_lowercase().ends_with("/audio/speech") {
        return true;
    }
    reqwest::Url::parse(trimmed).ok().is_some_and(|u| {
        u.path_segments()
            .into_iter()
            .flatten()
            .any(|seg| seg.eq_ignore_ascii_case("compat"))
    })
}

/// Returns `true` if `voice` is one of OpenAI's built-in preset names and
/// therefore should not be migrated into a Fish Audio `reference_id`.
pub fn is_openai_voice_preset(voice: &str) -> bool {
    matches!(
        voice.trim().to_ascii_lowercase().as_str(),
        "alloy" | "ash" | "coral" | "echo" | "fable" | "nova" | "onyx" | "sage" | "shimmer"
    )
}

/// Returns `true` if `model` is a well-known OpenAI TTS model name and
/// therefore should not be migrated into a Fish Audio `model` header.
pub fn is_openai_tts_model(model: &str) -> bool {
    matches!(
        model.trim().to_ascii_lowercase().as_str(),
        "tts-1" | "tts-1-hd" | "gpt-4o-mini-tts"
    )
}

/// Build a dedicated HTTP client for Cloud TTS synthesis and model-list
/// requests.
///
/// Unlike the feed ingestion client (`state.http()`), this client:
/// - Does NOT attach `UserEndpointDnsResolver` or any SSRF IP/host blocks, so
///   TUN/Fake-IP proxies (e.g. `198.18.0.0/15`), VPNs, and local/LAN reverse
///   proxies work reliably without `error sending request for url`.
/// - Follows up to 10 HTTP redirects (`Policy::limited(10)`).
/// - Disables the cookie jar (`cookie_store(false)`).
/// - Uses `rustls` with OS native root certificates (`use_rustls_tls`).
/// - Honours Papr's `net_proxy` setting (`"system"`, `"none"`, or proxy URL).
pub fn build_cloud_tts_client(proxy: &str, timeout_secs: u64) -> Client {
    let mut builder = Client::builder()
        .use_rustls_tls()
        .cookie_store(false)
        .redirect(reqwest::redirect::Policy::limited(10))
        .connect_timeout(CLOUD_TTS_CONNECT_TIMEOUT)
        .timeout(Duration::from_secs(timeout_secs.clamp(10, 300)));
    match proxy.trim() {
        "system" | "" => {}
        "none" => {
            builder = builder.no_proxy();
        }
        custom => {
            if let Ok(p) = reqwest::Proxy::all(custom) {
                builder = builder.proxy(p);
            }
        }
    }
    builder
        .build()
        .expect("failed to build cloud TTS HTTP client")
}

/// Build the dedicated Cloud TTS HTTP client using the persisted `net_proxy`
/// and `net_timeout_sec` settings.
pub fn build_cloud_tts_client_from_settings(conn: &Connection, min_timeout_secs: u64) -> Client {
    let net_timeout = db::setting_parsed::<u64>(conn, "net_timeout_sec", 30);
    let proxy = db::get_setting(conn, "net_proxy")
        .ok()
        .flatten()
        .unwrap_or_else(|| "system".to_string());
    build_cloud_tts_client(&proxy, net_timeout.max(min_timeout_secs))
}

/// Format a `reqwest::Error` together with its error category flags and full
/// `std::error::Error::source()` chain so transport, DNS, TLS, proxy, timeout,
/// and request-builder failures are actionable instead of showing only a
/// generic `error sending request for url (...)`.
pub fn format_reqwest_error_chain(err: &reqwest::Error) -> String {
    let mut categories: Vec<&'static str> = Vec::new();
    if err.is_builder() {
        categories.push("builder");
    }
    if err.is_timeout() {
        categories.push("timeout");
    }
    if err.is_connect() {
        categories.push("connect");
    }
    if err.is_request() {
        categories.push("request");
    }
    if err.is_redirect() {
        categories.push("redirect");
    }
    if err.is_body() {
        categories.push("body");
    }
    if err.is_decode() {
        categories.push("decode");
    }
    if err.is_status() {
        categories.push("status");
    }

    let mut chain: Vec<String> = Vec::new();
    let root = err
        .to_string()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if !root.is_empty() {
        chain.push(root);
    }
    let mut current = err.source();
    while let Some(cause) = current {
        let msg = cause
            .to_string()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if !msg.is_empty() && chain.last().is_none_or(|prev| prev != &msg) {
            chain.push(msg);
        }
        current = cause.source();
    }

    let joined = chain.join(" -> ");
    if categories.is_empty() {
        joined
    } else {
        format!("[{}] {}", categories.join("/"), joined)
    }
}

/// Optional cloud / local TTS provider configuration resolved from settings.
#[derive(Debug, Clone, Default)]
pub struct BriefingTtsConfig {
    pub mode: BriefingTtsMode,
    pub provider: CloudTtsProvider,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub voice: Option<String>,
    pub local: Option<local_tts::LocalTtsRuntimeConfig>,
}

/// Decoded mono 16-bit PCM audio segment.
#[derive(Debug, Clone)]
pub struct PcmSegment {
    pub label: String,
    pub sample_rate: u32,
    pub samples: Vec<i16>,
}

/// Parse briefing Markdown into ordered spoken sections, stripping Markdown
/// syntax (`[label](url)` -> `label`, bold/italic/code markers, citation links)
/// so TTS reads natural prose.
pub fn parse_briefing_sections(title: &str, markdown: &str) -> Vec<BriefingSection> {
    let mut sections: Vec<BriefingSection> = Vec::new();
    let mut current_heading: Option<String> = None;
    let mut current_lines: Vec<String> = Vec::new();
    let mut in_code_fence = false;

    let flush =
        |heading: &mut Option<String>, lines: &mut Vec<String>, out: &mut Vec<BriefingSection>| {
            let body = lines
                .iter()
                .map(|l| l.trim())
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let h = heading.take();
            lines.clear();
            if h.is_some() || !body.is_empty() {
                out.push(BriefingSection { heading: h, body });
            }
        };

    for raw_line in markdown.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") {
            in_code_fence = !in_code_fence;
            continue;
        }
        if in_code_fence {
            continue;
        }
        if trimmed.is_empty()
            || trimmed
                .chars()
                .all(|c| c == '-' || c == '*' || c == '_' || c == ' ')
                && trimmed.len() >= 3
        {
            continue;
        }
        if let Some(heading_text) = strip_markdown_heading(trimmed) {
            flush(&mut current_heading, &mut current_lines, &mut sections);
            let cleaned = clean_markdown_inline(&heading_text);
            if !cleaned.is_empty() {
                current_heading = Some(cleaned);
            }
            continue;
        }
        let cleaned = clean_markdown_inline(trimmed);
        if !cleaned.is_empty() {
            current_lines.push(cleaned);
        }
    }
    flush(&mut current_heading, &mut current_lines, &mut sections);

    if sections.is_empty() && !title.trim().is_empty() {
        sections.push(BriefingSection {
            heading: Some(title.trim().to_string()),
            body: String::new(),
        });
    } else if let Some(first) = sections.first_mut() {
        if first.heading.is_none() && !title.trim().is_empty() {
            first.heading = Some(title.trim().to_string());
        }
    }

    sections
}

fn strip_markdown_heading(line: &str) -> Option<String> {
    let hashes = line.bytes().take_while(|&b| b == b'#').count();
    if (1..=6).contains(&hashes) {
        let rest = line[hashes..].trim();
        if !rest.is_empty() {
            return Some(rest.trim_end_matches('#').trim().to_string());
        }
    }
    None
}

/// Convert inline Markdown (`[text](url)`, `**bold**`, `*em*`, `` `code` ``,
/// leading bullets/blockquotes) to clean spoken plain text.
pub fn clean_markdown_inline(input: &str) -> String {
    // Strip leading blockquote / bullet / ordered-list markers.
    let mut s = input.trim().to_string();
    while let Some(rest) = s
        .strip_prefix("> ")
        .or_else(|| s.strip_prefix("- "))
        .or_else(|| s.strip_prefix("* "))
        .or_else(|| s.strip_prefix("• "))
    {
        s = rest.trim_start().to_string();
    }
    // Strip leading numbered list prefix like "1. " or "12) "
    if let Some(pos) = s.find(['.', ')']) {
        if pos > 0 && pos <= 3 && s[..pos].bytes().all(|b| b.is_ascii_digit()) {
            let after = &s[pos + 1..];
            if after.starts_with(' ') {
                s = after.trim_start().to_string();
            }
        }
    }

    // Replace Markdown links `[label](href)` and images `![alt](src)` with their label.
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '!' && i + 1 < chars.len() && chars[i + 1] == '[' {
            // Skip image alt text entirely.
            if let Some(close_bracket) = chars[i + 2..].iter().position(|&c| c == ']') {
                let after_bracket = i + 2 + close_bracket + 1;
                if after_bracket < chars.len() && chars[after_bracket] == '(' {
                    if let Some(close_paren) =
                        chars[after_bracket + 1..].iter().position(|&c| c == ')')
                    {
                        i = after_bracket + 1 + close_paren + 1;
                        continue;
                    }
                }
            }
        }
        if chars[i] == '[' {
            if let Some(close_bracket) = chars[i + 1..].iter().position(|&c| c == ']') {
                let after_bracket = i + 1 + close_bracket + 1;
                if after_bracket < chars.len() && chars[after_bracket] == '(' {
                    if let Some(close_paren) =
                        chars[after_bracket + 1..].iter().position(|&c| c == ')')
                    {
                        for &c in &chars[i + 1..i + 1 + close_bracket] {
                            out.push(c);
                        }
                        i = after_bracket + 1 + close_paren + 1;
                        continue;
                    }
                }
            }
        }
        let c = chars[i];
        if matches!(c, '*' | '_' | '`' | '~') {
            i += 1;
            continue;
        }
        out.push(c);
        i += 1;
    }

    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Decode WAV, MP3, or other Symphonia-supported audio bytes into mono `i16` PCM
/// at `target_rate` Hz using the shared box-filtered resampler.
pub fn decode_audio_to_mono_pcm(
    bytes: Vec<u8>,
    ext_hint: Option<&str>,
    target_rate: u32,
) -> AppResult<Vec<i16>> {
    if bytes.is_empty() {
        return Err(AppError::other("empty audio buffer"));
    }
    let mono_f32 =
        decode_media_source_to_mono_f32(Box::new(Cursor::new(bytes)), ext_hint, target_rate, false)
            .map_err(AppError::other)?;
    Ok(mono_f32.into_iter().map(f32_to_pcm_i16).collect())
}

/// Stitch multiple mono 16-bit PCM segments with silence pauses between them
/// and encode a standard RIFF WAVE file containing:
/// - `fmt ` chunk (PCM, mono, 16-bit)
/// - `data` chunk (interleaved samples + inter-section silence)
/// - `cue ` chunk (sample offsets for each section)
/// - `LIST`/`adtl`/`labl` chunk (human-readable section titles at each cue)
/// - `LIST`/`INFO` chunk (`INAM` title, `IART` = `"Papr"`, `ICMT` section summary)
pub fn stitch_wav_with_pauses_and_markers(
    title: &str,
    segments: &[PcmSegment],
    sample_rate: u32,
    pause_ms: u32,
) -> AppResult<Vec<u8>> {
    if segments.is_empty() {
        return Err(AppError::other("no audio segments to export"));
    }

    let pause_samples = ((sample_rate as u64 * pause_ms as u64) / 1000) as usize;
    let mut pcm: Vec<i16> = Vec::new();
    let mut markers: Vec<(u32, String)> = Vec::with_capacity(segments.len());

    for (idx, seg) in segments.iter().enumerate() {
        if idx > 0 && pause_samples > 0 {
            pcm.resize(pcm.len() + pause_samples, 0);
        }
        let sample_offset = pcm.len() as u32;
        markers.push((sample_offset, seg.label.clone()));

        if seg.sample_rate == sample_rate {
            pcm.extend_from_slice(&seg.samples);
        } else {
            let as_f32: Vec<f32> = seg
                .samples
                .iter()
                .map(|&s| s as f32 / i16::MAX as f32)
                .collect();
            let resampled = resample_mono_f32(&as_f32, seg.sample_rate, sample_rate);
            pcm.extend(resampled.into_iter().map(f32_to_pcm_i16));
        }
    }

    Ok(encode_wav_with_metadata(title, &pcm, sample_rate, &markers))
}

/// Encode mono 16-bit PCM samples into a RIFF WAVE byte buffer with INFO and cue/labl chunks.
pub fn encode_wav_with_metadata(
    title: &str,
    pcm: &[i16],
    sample_rate: u32,
    markers: &[(u32, String)],
) -> Vec<u8> {
    // Build `cue ` chunk payload: 4-byte count + 24 bytes per cue point.
    let mut cue_payload = Vec::new();
    if !markers.is_empty() {
        cue_payload.extend_from_slice(&(markers.len() as u32).to_le_bytes());
        for (idx, (sample_offset, _)) in markers.iter().enumerate() {
            let cue_id = (idx as u32) + 1;
            cue_payload.extend_from_slice(&cue_id.to_le_bytes());
            cue_payload.extend_from_slice(&sample_offset.to_le_bytes()); // dwPosition
            cue_payload.extend_from_slice(b"data"); // fccChunk
            cue_payload.extend_from_slice(&0u32.to_le_bytes()); // dwChunkStart
            cue_payload.extend_from_slice(&0u32.to_le_bytes()); // dwBlockStart
            cue_payload.extend_from_slice(&sample_offset.to_le_bytes()); // dwSampleOffset
        }
    }

    // Build `LIST`/`adtl` chunk with `labl` subchunks for each cue point.
    let mut adtl_payload = Vec::new();
    if !markers.is_empty() {
        adtl_payload.extend_from_slice(b"adtl");
        for (idx, (_, label)) in markers.iter().enumerate() {
            let cue_id = (idx as u32) + 1;
            let mut sub = Vec::with_capacity(4 + label.len() + 1);
            sub.extend_from_slice(&cue_id.to_le_bytes());
            sub.extend_from_slice(label.as_bytes());
            sub.push(0); // null-terminated string
            write_riff_chunk(&mut adtl_payload, *b"labl", &sub);
        }
    }

    // Build `LIST`/`INFO` chunk with title, artist, and chapter summary.
    let mut info_payload = Vec::new();
    info_payload.extend_from_slice(b"INFO");
    write_info_subchunk(&mut info_payload, *b"INAM", title);
    write_info_subchunk(&mut info_payload, *b"IART", "Papr");
    if !markers.is_empty() {
        let summary = markers
            .iter()
            .map(|(_, label)| label.as_str())
            .collect::<Vec<_>>()
            .join(" | ");
        write_info_subchunk(&mut info_payload, *b"ICMT", &summary);
    }

    let mut wav = start_mono_pcm16_wav(sample_rate, pcm.len(), 128);
    for &sample in pcm {
        wav.extend_from_slice(&sample.to_le_bytes());
    }

    if !cue_payload.is_empty() {
        write_riff_chunk(&mut wav, *b"cue ", &cue_payload);
        write_riff_chunk(&mut wav, *b"LIST", &adtl_payload);
    }
    write_riff_chunk(&mut wav, *b"LIST", &info_payload);
    finish_riff_wav(&mut wav);
    wav
}

fn write_info_subchunk(buf: &mut Vec<u8>, id: [u8; 4], text: &str) {
    let mut bytes = text.as_bytes().to_vec();
    bytes.push(0);
    write_riff_chunk(buf, id, &bytes);
}

/// Raw synthesized audio bytes and MIME type returned by cloud TTS endpoints.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SynthesizedAudio {
    pub bytes: Vec<u8>,
    pub mime_type: String,
}

/// One model or voice item returned by [`fetch_cloud_tts_models`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudTtsModelItem {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Models and (for Fish Audio) selectable voice reference IDs fetched for a
/// Cloud TTS provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudTtsModelsResult {
    pub provider: CloudTtsProvider,
    pub models: Vec<CloudTtsModelItem>,
    pub voices: Vec<CloudTtsModelItem>,
}

#[derive(Debug, Clone, PartialEq)]
struct CloudTtsRequestSpec {
    endpoint: String,
    model_header: Option<String>,
    payload: serde_json::Value,
}

fn build_fish_audio_tts_endpoint(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with("/tts") {
        return trimmed.to_string();
    }
    let has_path = reqwest::Url::parse(trimmed)
        .ok()
        .map(|u| !u.path().trim_matches('/').is_empty())
        .unwrap_or(false);
    if has_path {
        format!("{trimmed}/tts")
    } else {
        format!("{trimmed}/v1/tts")
    }
}

fn build_cloud_tts_request_spec(
    cfg: &BriefingTtsConfig,
    text: &str,
    response_format: &str,
) -> CloudTtsRequestSpec {
    match cfg.provider {
        CloudTtsProvider::FishAudio => {
            let base = cfg
                .base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(FISH_AUDIO_DEFAULT_BASE_URL)
                .trim_end_matches('/');
            let endpoint = build_fish_audio_tts_endpoint(base);
            let model_header = Some(
                cfg.model
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(FISH_AUDIO_DEFAULT_MODEL)
                    .to_string(),
            );
            let mut obj = serde_json::Map::new();
            obj.insert("text".to_string(), json!(text));
            obj.insert("format".to_string(), json!(response_format));
            if let Some(reference_id) = cfg
                .voice
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                obj.insert("reference_id".to_string(), json!(reference_id));
            }
            CloudTtsRequestSpec {
                endpoint,
                model_header,
                payload: serde_json::Value::Object(obj),
            }
        }
        CloudTtsProvider::OpenaiCompat => {
            let base = cfg
                .base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(OPENAI_TTS_DEFAULT_BASE_URL)
                .trim_end_matches('/');
            let endpoint = if base.to_ascii_lowercase().ends_with("/audio/speech") {
                base.to_string()
            } else {
                format!("{base}/audio/speech")
            };
            let model = cfg
                .model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("tts-1");
            let voice = cfg
                .voice
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("alloy");

            CloudTtsRequestSpec {
                endpoint,
                model_header: None,
                payload: json!({
                    "model": model,
                    "voice": voice,
                    "input": text,
                    "response_format": response_format,
                }),
            }
        }
    }
}

/// Build the model/voice list endpoint URL for a given Cloud TTS provider.
pub fn build_cloud_tts_models_url(provider: CloudTtsProvider, base_url: Option<&str>) -> String {
    match provider {
        CloudTtsProvider::OpenaiCompat => {
            let raw = base_url
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(OPENAI_TTS_DEFAULT_BASE_URL)
                .trim_end_matches('/');
            let lower = raw.to_ascii_lowercase();
            let stripped = if lower.ends_with("/audio/speech") {
                &raw[..raw.len() - "/audio/speech".len()]
            } else if lower.ends_with("/models") {
                &raw[..raw.len() - "/models".len()]
            } else {
                raw
            };
            format!("{}/models", stripped.trim_end_matches('/'))
        }
        CloudTtsProvider::FishAudio => {
            let raw = base_url
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(FISH_AUDIO_DEFAULT_BASE_URL)
                .trim_end_matches('/');
            let mut base = raw;
            loop {
                let lower = base.to_ascii_lowercase();
                if lower.ends_with("/tts") {
                    base = base[..base.len() - "/tts".len()].trim_end_matches('/');
                } else if lower.ends_with("/audio/speech") {
                    base = base[..base.len() - "/audio/speech".len()].trim_end_matches('/');
                } else if lower.ends_with("/model") {
                    base = base[..base.len() - "/model".len()].trim_end_matches('/');
                } else if lower.ends_with("/v1") {
                    base = base[..base.len() - "/v1".len()].trim_end_matches('/');
                } else {
                    break;
                }
            }
            format!("{base}/model?page_size=30&sort_by=task_count")
        }
    }
}

fn validate_header_value(name: &str, value: &str) -> AppResult<()> {
    reqwest::header::HeaderValue::from_str(value).map_err(|_| {
        AppError::coded_detail(
            "ttsCloudFailed",
            format!("invalid {name} header value (contains unsupported characters)"),
        )
    })?;
    Ok(())
}

/// Fetch available models (and for Fish Audio, selectable voice `reference_id`s)
/// from the configured Cloud TTS provider.
pub async fn fetch_cloud_tts_models(
    client: &Client,
    cfg: &BriefingTtsConfig,
) -> AppResult<CloudTtsModelsResult> {
    let url = build_cloud_tts_models_url(cfg.provider, cfg.base_url.as_deref());
    let mut req = client.get(&url);
    if let Some(api_key) = cfg
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_header_value("Authorization", &format!("Bearer {api_key}")).map_err(|_| {
            AppError::coded_detail(
                "ttsCloudModelsFailed",
                "invalid Authorization header value (contains unsupported characters)",
            )
        })?;
        req = req.bearer_auth(api_key);
    }

    let resp = req.send().await.map_err(|e| {
        AppError::coded_detail("ttsCloudModelsFailed", format_reqwest_error_chain(&e))
    })?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let snippet = sanitize_cloud_tts_error_body(&body);
        let detail = if snippet.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {snippet}")
        };
        return Err(AppError::coded_detail("ttsCloudModelsFailed", detail));
    }

    let body = resp.text().await.map_err(|e| {
        AppError::coded_detail(
            "ttsCloudModelsFailed",
            format!("read body failed: {}", format_reqwest_error_chain(&e)),
        )
    })?;
    let json_val: serde_json::Value = serde_json::from_str(&body).map_err(|e| {
        AppError::coded_detail(
            "ttsCloudModelsFailed",
            format!("invalid JSON response: {e}"),
        )
    })?;

    match cfg.provider {
        CloudTtsProvider::OpenaiCompat => {
            let mut ids: BTreeSet<String> = BTreeSet::new();
            let raw_items = json_val
                .get("data")
                .and_then(|v| v.as_array())
                .or_else(|| json_val.get("models").and_then(|v| v.as_array()))
                .or_else(|| json_val.as_array());
            if let Some(items) = raw_items {
                for item in items {
                    let id = item
                        .get("id")
                        .and_then(|v| v.as_str())
                        .or_else(|| item.get("name").and_then(|v| v.as_str()))
                        .or_else(|| item.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if let Some(id) = id {
                        ids.insert(id.to_string());
                    }
                }
            }
            let models = ids
                .into_iter()
                .map(|id| CloudTtsModelItem {
                    label: id.clone(),
                    id,
                    detail: None,
                })
                .collect();
            Ok(CloudTtsModelsResult {
                provider: CloudTtsProvider::OpenaiCompat,
                models,
                voices: Vec::new(),
            })
        }
        CloudTtsProvider::FishAudio => {
            let models: Vec<CloudTtsModelItem> = FISH_AUDIO_ENGINE_MODELS
                .iter()
                .map(|&m| CloudTtsModelItem {
                    id: m.to_string(),
                    label: m.to_string(),
                    detail: None,
                })
                .collect();
            let mut voices: Vec<CloudTtsModelItem> = Vec::new();
            let mut seen: BTreeSet<String> = BTreeSet::new();
            let raw_items = json_val
                .get("items")
                .and_then(|v| v.as_array())
                .or_else(|| json_val.get("data").and_then(|v| v.as_array()))
                .or_else(|| json_val.as_array());
            if let Some(items) = raw_items {
                for item in items {
                    let Some(id) = item
                        .get("_id")
                        .and_then(|v| v.as_str())
                        .or_else(|| item.get("id").and_then(|v| v.as_str()))
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    if !seen.insert(id.to_string()) {
                        continue;
                    }
                    let title = item
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(id);
                    let langs = item
                        .get("languages")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|x| x.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .collect::<Vec<_>>()
                                .join(", ")
                        })
                        .filter(|s| !s.is_empty());
                    let author = item
                        .get("author")
                        .and_then(|a| a.get("nickname"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let detail = match (langs, author) {
                        (Some(l), Some(a)) => Some(format!("{l} · {a}")),
                        (Some(l), None) => Some(l),
                        (None, Some(a)) => Some(a.to_string()),
                        (None, None) => None,
                    };
                    voices.push(CloudTtsModelItem {
                        id: id.to_string(),
                        label: title.to_string(),
                        detail,
                    });
                }
            }
            Ok(CloudTtsModelsResult {
                provider: CloudTtsProvider::FishAudio,
                models,
                voices,
            })
        }
    }
}

const MAX_CLOUD_TTS_ERROR_CHARS: usize = 200;

/// Extract a concise, single-line error summary from a Cloud TTS HTTP error
/// response body (JSON error object or raw text/HTML) so it stays readable in
/// compact UI surfaces without raw newlines or oversized payloads.
fn sanitize_cloud_tts_error_body(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let extracted = serde_json::from_str::<serde_json::Value>(trimmed)
        .ok()
        .and_then(|val| {
            val.get("error")
                .and_then(|e| {
                    e.get("message")
                        .and_then(|v| v.as_str())
                        .or_else(|| e.as_str())
                })
                .or_else(|| val.get("message").and_then(|v| v.as_str()))
                .or_else(|| val.get("detail").and_then(|v| v.as_str()))
                .map(str::to_string)
        });

    let source = extracted.as_deref().unwrap_or(trimmed);
    let collapsed = source.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return String::new();
    }

    let mut chars = collapsed.chars();
    let truncated: String = chars.by_ref().take(MAX_CLOUD_TTS_ERROR_CHARS).collect();
    if chars.next().is_some() {
        format!("{truncated}…")
    } else {
        truncated
    }
}

/// Synthesize a single utterance via the configured cloud TTS provider,
/// returning raw audio bytes and MIME type (e.g. `audio/mpeg` or `audio/wav`).
///
/// Explicitly routes by `cfg.provider`:
/// - `CloudTtsProvider::OpenaiCompat`: `POST {base}/audio/speech` with OpenAI JSON payload.
/// - `CloudTtsProvider::FishAudio`: `POST {base}/tts` (default `https://api.fish.audio/v1/tts`)
///   with `Authorization: Bearer <api_key>`, `model` header, and `{ text, format, reference_id? }`.
pub async fn synthesize_cloud_tts_bytes(
    client: &Client,
    cfg: &BriefingTtsConfig,
    text: &str,
    response_format: &str,
) -> AppResult<SynthesizedAudio> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(AppError::coded_detail("ttsCloudFailed", "empty text"));
    }
    let api_key = cfg
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::code("ttsCloudKeyMissing"))?;

    validate_header_value("Authorization", &format!("Bearer {api_key}"))?;

    let spec = build_cloud_tts_request_spec(cfg, trimmed, response_format);
    let mut req = client
        .post(&spec.endpoint)
        .bearer_auth(api_key)
        .json(&spec.payload);
    if let Some(model_header) = spec.model_header.as_deref() {
        validate_header_value("model", model_header)?;
        req = req.header("model", model_header);
    }

    let resp = req.send().await.map_err(|e| {
        AppError::coded_detail(
            "ttsCloudFailed",
            format!("HTTP request failed: {}", format_reqwest_error_chain(&e)),
        )
    })?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let snippet = sanitize_cloud_tts_error_body(&body);
        let detail = if snippet.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {snippet}")
        };
        return Err(AppError::coded_detail("ttsCloudFailed", detail));
    }

    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.to_ascii_lowercase().starts_with("audio/"))
        .map(|s| s.to_ascii_lowercase());
    let mime_type = ct.unwrap_or_else(|| {
        if response_format.eq_ignore_ascii_case("wav") {
            "audio/wav".to_string()
        } else {
            "audio/mpeg".to_string()
        }
    });

    let bytes = resp.bytes().await.map_err(|e| {
        AppError::coded_detail(
            "ttsCloudFailed",
            format!("read body failed: {}", format_reqwest_error_chain(&e)),
        )
    })?;
    if bytes.is_empty() {
        return Err(AppError::coded_detail(
            "ttsCloudFailed",
            "empty audio response",
        ));
    }

    Ok(SynthesizedAudio {
        bytes: bytes.to_vec(),
        mime_type,
    })
}

/// Synthesize a single text chunk via the configured cloud TTS endpoint into mono PCM.
async fn synthesize_openai_tts(
    client: &Client,
    cfg: &BriefingTtsConfig,
    text: &str,
) -> AppResult<Vec<i16>> {
    let audio = synthesize_cloud_tts_bytes(client, cfg, text, "wav").await?;
    let ext = if audio.mime_type.contains("mpeg") || audio.mime_type.contains("mp3") {
        Some("mp3")
    } else {
        Some("wav")
    };
    decode_audio_to_mono_pcm(audio.bytes, ext, EXPORT_SAMPLE_RATE)
        .map_err(|e| AppError::coded_detail("ttsCloudFailed", e.to_string()))
}

/// Synthesize a single text chunk using the host OS speech synthesizer into mono PCM.
async fn synthesize_os_tts(text: &str, temp_dir: &Path, idx: usize) -> AppResult<Vec<i16>> {
    static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = TEMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let out_wav = temp_dir.join(format!(
        "papr-briefing-seg-{}-{idx}-{seq}.wav",
        std::process::id()
    ));
    let text_owned = text.to_string();
    let wav_path = out_wav.clone();

    let status_res = tokio::task::spawn_blocking(move || -> AppResult<Vec<u8>> {
        let run_result = run_os_speech_to_wav(&text_owned, &wav_path);
        let bytes = match run_result {
            Ok(()) => std::fs::read(&wav_path)
                .map_err(|e| AppError::other(format!("read synthesized wav: {e}"))),
            Err(e) => Err(e),
        };
        let _ = std::fs::remove_file(&wav_path);
        bytes
    })
    .await
    .map_err(|e| AppError::other(format!("OS TTS worker failed: {e}")))??;

    decode_audio_to_mono_pcm(status_res, Some("wav"), EXPORT_SAMPLE_RATE)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn run_command_with_stdin(
    cmd: &mut std::process::Command,
    input: &[u8],
) -> std::io::Result<std::process::ExitStatus> {
    use std::io::Write;
    use std::process::Stdio;

    let mut child = cmd.stdin(Stdio::piped()).spawn()?;
    let write_res = if let Some(mut stdin) = child.stdin.take() {
        let res = stdin.write_all(input);
        drop(stdin);
        res
    } else {
        Ok(())
    };
    let status = child.wait()?;
    match write_res {
        Ok(()) => Ok(status),
        Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => {
            if status.success() {
                Err(err)
            } else {
                Ok(status)
            }
        }
        Err(err) => Err(err),
    }
}

#[cfg(any(target_os = "macos", test))]
fn build_macos_say_command(out_wav: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new("say");
    cmd.arg("-o")
        .arg(out_wav)
        .arg("--file-format=WAVE")
        .arg("--data-format=LEI16@22050")
        .arg("-f")
        .arg("-");
    cmd
}

#[cfg(any(target_os = "linux", test))]
fn build_linux_espeak_command(bin: &str, out_wav: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new(bin);
    cmd.arg("-w").arg(out_wav).arg("--stdin");
    cmd
}

#[cfg(any(target_os = "linux", test))]
fn sanitize_pico2wave_text(text: &str) -> std::borrow::Cow<'_, str> {
    if text.starts_with('-') {
        std::borrow::Cow::Owned(format!(" {text}"))
    } else {
        std::borrow::Cow::Borrowed(text)
    }
}

#[cfg(any(target_os = "linux", test))]
fn build_linux_pico2wave_command(text: &str, out_wav: &Path) -> std::process::Command {
    let safe_text = sanitize_pico2wave_text(text);
    let mut cmd = std::process::Command::new("pico2wave");
    cmd.arg("-w").arg(out_wav).arg("--").arg(safe_text.as_ref());
    cmd
}

#[cfg(target_os = "macos")]
fn run_os_speech_to_wav(text: &str, out_wav: &Path) -> AppResult<()> {
    let mut cmd = build_macos_say_command(out_wav);
    let status = run_command_with_stdin(&mut cmd, text.as_bytes())
        .map_err(|e| AppError::other(format!("macOS `say` failed: {e}")))?;
    if !status.success() {
        return Err(AppError::other(format!("macOS `say` exited with {status}")));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn run_os_speech_to_wav(text: &str, out_wav: &Path) -> AppResult<()> {
    for bin in ["espeak-ng", "espeak"] {
        let mut cmd = build_linux_espeak_command(bin, out_wav);
        if let Ok(status) = run_command_with_stdin(&mut cmd, text.as_bytes()) {
            if status.success() {
                return Ok(());
            }
        }
    }
    if let Ok(status) = build_linux_pico2wave_command(text, out_wav).status() {
        if status.success() {
            return Ok(());
        }
    }
    Err(AppError::code("ttsNoOsEngine"))
}

#[cfg(target_os = "windows")]
fn run_os_speech_to_wav(text: &str, out_wav: &Path) -> AppResult<()> {
    let ps_script = r#"
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.SetOutputToWaveFile($env:PAPR_TTS_OUT)
$synth.Speak($env:PAPR_TTS_TEXT)
$synth.Dispose()
"#;
    let status = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", ps_script])
        .env("PAPR_TTS_OUT", out_wav)
        .env("PAPR_TTS_TEXT", text)
        .status()
        .map_err(|e| AppError::other(format!("Windows SpeechSynthesizer failed: {e}")))?;
    if !status.success() {
        return Err(AppError::other(format!(
            "Windows SpeechSynthesizer exited with {status}"
        )));
    }
    Ok(())
}

/// Synthesize a complete AI briefing into a stitched RIFF WAVE byte buffer with
/// audible pauses between sections and embedded RIFF INFO + cue/labl metadata.
pub async fn synthesize_briefing_wav(
    client: &Client,
    title: &str,
    markdown: &str,
    tts_cfg: Option<&BriefingTtsConfig>,
) -> AppResult<Vec<u8>> {
    synthesize_briefing_wav_with_progress(client, title, markdown, tts_cfg, |_, _| {}).await
}

/// Synthesize all non-empty heading/body parts across `sections` with bounded
/// concurrency, reassembling PCM segments in strict `(section_idx, part_idx)`
/// order and invoking `on_progress(completed_sections, total_sections)` on the
/// main task as each section completes.
async fn synthesize_sections_concurrent<F, SynthFn, Fut>(
    sections: &[BriefingSection],
    concurrency: usize,
    synth_part: SynthFn,
    mut on_progress: F,
) -> AppResult<Vec<PcmSegment>>
where
    F: FnMut(usize, usize),
    SynthFn: Fn(usize, usize, String) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = AppResult<Vec<i16>>> + Send + 'static,
{
    let total_sections = sections.len();
    let heading_pause_samples =
        ((EXPORT_SAMPLE_RATE as u64 * HEADING_PAUSE_MS as u64) / 1000) as usize;

    let mut section_slots: Vec<Vec<Option<Vec<i16>>>> = Vec::with_capacity(total_sections);
    let mut remaining_parts: Vec<usize> = Vec::with_capacity(total_sections);
    let mut tasks: Vec<(usize, usize, String)> = Vec::new();
    let mut completed_sections: usize = 0;

    for (s_idx, sec) in sections.iter().enumerate() {
        let parts: Vec<String> = [sec.heading.as_deref(), Some(sec.body.as_str())]
            .into_iter()
            .flatten()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        let part_count = parts.len();
        section_slots.push(vec![None; part_count]);
        remaining_parts.push(part_count);
        if part_count == 0 {
            completed_sections += 1;
            on_progress(completed_sections, total_sections);
        } else {
            for (p_idx, text) in parts.into_iter().enumerate() {
                tasks.push((s_idx, p_idx, text));
            }
        }
    }

    let semaphore = Arc::new(Semaphore::new(concurrency.max(1)));
    let synth_part = Arc::new(synth_part);
    let mut join_set: JoinSet<AppResult<(usize, usize, Vec<i16>)>> = JoinSet::new();

    for (section_idx, part_idx, text) in tasks {
        let sem = Arc::clone(&semaphore);
        let synth = Arc::clone(&synth_part);
        join_set.spawn(async move {
            let _permit = sem
                .acquire_owned()
                .await
                .map_err(|e| AppError::other(format!("TTS semaphore closed: {e}")))?;
            let samples = synth(section_idx, part_idx, text).await?;
            Ok((section_idx, part_idx, samples))
        });
    }

    while let Some(joined) = join_set.join_next().await {
        match joined {
            Ok(Ok((section_idx, part_idx, samples))) => {
                section_slots[section_idx][part_idx] = Some(samples);
                remaining_parts[section_idx] -= 1;
                if remaining_parts[section_idx] == 0 {
                    completed_sections += 1;
                    on_progress(completed_sections, total_sections);
                }
            }
            Ok(Err(err)) => {
                join_set.abort_all();
                return Err(err);
            }
            Err(join_err) => {
                join_set.abort_all();
                return Err(AppError::other(format!(
                    "TTS worker task failed: {join_err}"
                )));
            }
        }
    }

    let mut segments: Vec<PcmSegment> = Vec::with_capacity(total_sections);
    for (idx, (sec, slots)) in sections.iter().zip(section_slots).enumerate() {
        let label = sec
            .heading
            .clone()
            .unwrap_or_else(|| format!("Section {}", idx + 1));
        let mut seg_samples: Vec<i16> = Vec::new();
        for (p_idx, maybe_samples) in slots.into_iter().enumerate() {
            if p_idx > 0 && heading_pause_samples > 0 {
                seg_samples.resize(seg_samples.len() + heading_pause_samples, 0);
            }
            if let Some(samples) = maybe_samples {
                seg_samples.extend(samples);
            }
        }
        if !seg_samples.is_empty() {
            segments.push(PcmSegment {
                label,
                sample_rate: EXPORT_SAMPLE_RATE,
                samples: seg_samples,
            });
        }
    }

    Ok(segments)
}

/// Synthesize a complete AI briefing into a stitched RIFF WAVE byte buffer,
/// reporting `(current_section, total_sections)` (1-based) as each section is
/// processed.
pub async fn synthesize_briefing_wav_with_progress<F>(
    client: &Client,
    title: &str,
    markdown: &str,
    tts_cfg: Option<&BriefingTtsConfig>,
    on_progress: F,
) -> AppResult<Vec<u8>>
where
    F: FnMut(usize, usize),
{
    let sections = parse_briefing_sections(title, markdown);
    if sections.is_empty() {
        return Err(AppError::other("briefing has no spoken content to export"));
    }

    let mode = tts_cfg.map(|c| c.mode).unwrap_or_default();
    let has_cloud_key = tts_cfg
        .and_then(|c| c.api_key.as_deref())
        .map(str::trim)
        .is_some_and(|k| !k.is_empty());
    let local_cfg_ready = tts_cfg
        .and_then(|c| c.local.as_ref())
        .filter(|local| local_tts::is_local_tts_ready(local));

    enum ResolvedEngine {
        Cloud,
        Local,
        Os,
    }

    let engine = match mode {
        BriefingTtsMode::Os => ResolvedEngine::Os,
        BriefingTtsMode::Cloud => {
            if !has_cloud_key {
                return Err(AppError::code("ttsCloudKeyMissing"));
            }
            ResolvedEngine::Cloud
        }
        BriefingTtsMode::Local => {
            if local_cfg_ready.is_none() {
                return Err(AppError::other(
                    "Local NeuTTS runtime or model weights are missing. Download them in Settings → AI.",
                ));
            }
            ResolvedEngine::Local
        }
        BriefingTtsMode::Auto => {
            if has_cloud_key {
                ResolvedEngine::Cloud
            } else if local_cfg_ready.is_some() {
                ResolvedEngine::Local
            } else {
                ResolvedEngine::Os
            }
        }
    };

    let segments = match engine {
        ResolvedEngine::Cloud => {
            // Fail cleanly on cloud TTS errors instead of silently mixing
            // cloud and OS speech voices inside the same exported WAV.
            let client_owned = client.clone();
            let cfg_owned = Arc::new(tts_cfg.expect("cloud TTS requires config").clone());
            synthesize_sections_concurrent(
                &sections,
                CLOUD_TTS_CONCURRENCY,
                move |_section_idx, _part_idx, chunk| {
                    let client = client_owned.clone();
                    let cfg = Arc::clone(&cfg_owned);
                    async move { synthesize_openai_tts(&client, &cfg, &chunk).await }
                },
                on_progress,
            )
            .await?
        }
        ResolvedEngine::Local => {
            let local_owned = Arc::new(
                local_cfg_ready
                    .expect("local TTS requires ready config")
                    .clone(),
            );
            synthesize_sections_concurrent(
                &sections,
                1,
                move |_section_idx, _part_idx, chunk| {
                    let local = Arc::clone(&local_owned);
                    async move { local_tts::synthesize_local_tts_pcm(&local, &chunk).await }
                },
                on_progress,
            )
            .await?
        }
        ResolvedEngine::Os => {
            let temp_dir = Arc::new(std::env::temp_dir());
            synthesize_sections_concurrent(
                &sections,
                OS_TTS_CONCURRENCY,
                move |section_idx, part_idx, chunk| {
                    let dir = Arc::clone(&temp_dir);
                    async move { synthesize_os_tts(&chunk, &dir, section_idx * 10 + part_idx).await }
                },
                on_progress,
            )
            .await?
        }
    };

    stitch_wav_with_pauses_and_markers(title, &segments, EXPORT_SAMPLE_RATE, SECTION_PAUSE_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Body can arrive in a later packet than the header (HTTP/2 prior knowledge
    /// sends headers first), so wait for the full Content-Length before asserting.
    async fn read_http_request<S: tokio::io::AsyncRead + Unpin>(stream: &mut S) -> String {
        use tokio::io::AsyncReadExt;
        let mut raw = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = stream.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&chunk[..n]);
            let Some(headers_end) = raw.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
            else {
                continue;
            };
            let content_length = String::from_utf8_lossy(&raw[..headers_end])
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
        String::from_utf8_lossy(&raw).to_string()
    }

    /// Loopback must not go through the machine's HTTP proxy.
    fn loopback_client() -> Client {
        Client::builder().no_proxy().build().unwrap()
    }

    #[test]
    fn parses_briefing_markdown_into_clean_spoken_sections() {
        let md = r#"
## Top Stories
- **Rust 2026** landed with [faster compiles](papr://article/42).
- `papr` now supports spoken briefings.

---

### AI & Research
> A concise summary with *emphasis* and ![ignored](https://example.com/a.png) image.
"#;
        let sections = parse_briefing_sections("Daily Briefing", md);
        assert_eq!(sections.len(), 2);
        assert_eq!(sections[0].heading.as_deref(), Some("Top Stories"));
        assert_eq!(
            sections[0].body,
            "Rust 2026 landed with faster compiles. papr now supports spoken briefings."
        );
        assert_eq!(sections[1].heading.as_deref(), Some("AI & Research"));
        assert_eq!(
            sections[1].body,
            "A concise summary with emphasis and image."
        );
    }

    #[test]
    fn stitches_wav_with_section_pauses_and_riff_metadata_markers() {
        let s1 = PcmSegment {
            label: "Intro".to_string(),
            sample_rate: 22_050,
            samples: vec![1000; 2205], // 100ms
        };
        let s2 = PcmSegment {
            label: "Deep Dive".to_string(),
            sample_rate: 22_050,
            samples: vec![-1000; 2205], // 100ms
        };

        let wav =
            stitch_wav_with_pauses_and_markers("Morning Briefing", &[s1, s2], 22_050, 500).unwrap();

        // Standard RIFF WAVE header
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");

        // Embedded cue & label & INFO metadata chunks
        assert!(wav.windows(4).any(|w| w == b"cue "));
        assert!(wav.windows(4).any(|w| w == b"adtl"));
        assert!(wav.windows(4).any(|w| w == b"labl"));
        assert!(wav.windows(4).any(|w| w == b"INAM"));
        assert!(wav
            .windows("Morning Briefing".len())
            .any(|w| w == b"Morning Briefing"));
        assert!(wav.windows("Deep Dive".len()).any(|w| w == b"Deep Dive"));

        // Round-trip decode via Symphonia verifies the output is valid playable WAV
        // with exact pause length: 2205 + 11025 (500ms) + 2205 = 15435 samples.
        let decoded = decode_audio_to_mono_pcm(wav, Some("wav"), 22_050).unwrap();
        assert_eq!(decoded.len(), 2205 + 11_025 + 2205);
        // Middle pause window must be silent (0)
        assert!(decoded[2500..13_000].iter().all(|&s| s == 0));
    }

    #[test]
    fn parses_tts_mode_setting() {
        assert_eq!(BriefingTtsMode::from_setting(None), BriefingTtsMode::Auto);
        assert_eq!(
            BriefingTtsMode::from_setting(Some("")),
            BriefingTtsMode::Auto
        );
        assert_eq!(
            BriefingTtsMode::from_setting(Some("cloud")),
            BriefingTtsMode::Cloud
        );
        assert_eq!(
            BriefingTtsMode::from_setting(Some("local")),
            BriefingTtsMode::Local
        );
        assert_eq!(
            BriefingTtsMode::from_setting(Some(" LOCAL ")),
            BriefingTtsMode::Local
        );
        assert_eq!(
            BriefingTtsMode::from_setting(Some(" OS ")),
            BriefingTtsMode::Os
        );
    }

    #[tokio::test]
    async fn local_mode_without_installed_assets_returns_structured_error() {
        let client = loopback_client();
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Local,
            ..Default::default()
        };
        let err = synthesize_briefing_wav(&client, "Daily", "## News\nHello world.", Some(&cfg))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("Local NeuTTS"));
    }

    #[tokio::test]
    async fn cloud_mode_without_api_key_returns_structured_error() {
        let client = loopback_client();
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            provider: CloudTtsProvider::OpenaiCompat,
            api_key: None,
            base_url: None,
            model: None,
            voice: None,
            local: None,
        };
        let err = synthesize_briefing_wav(&client, "Daily", "## News\nHello world.", Some(&cfg))
            .await
            .unwrap_err();
        assert_eq!(err.code_str(), "ttsCloudKeyMissing");
    }

    #[tokio::test]
    async fn cloud_tts_error_fails_cleanly_without_os_fallback_and_reports_progress() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let seg = PcmSegment {
            label: "ok".to_string(),
            sample_rate: EXPORT_SAMPLE_RATE,
            samples: vec![500; 441],
        };
        let valid_wav =
            stitch_wav_with_pauses_and_markers("Test", &[seg], EXPORT_SAMPLE_RATE, 0).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for req_idx in 0..3 {
                // abort_all() can drop a connected socket before it sends a
                // request, so skip connections that carry no data.
                let mut stream = loop {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        return;
                    };
                    if !read_http_request(&mut stream).await.is_empty() {
                        break stream;
                    }
                };
                if req_idx < 2 {
                    // Section 1 heading + body succeed with valid WAV
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        valid_wav.len()
                    );
                    stream.write_all(header.as_bytes()).await.unwrap();
                    stream.write_all(&valid_wav).await.unwrap();
                } else {
                    // Section 2 fails with HTTP 500
                    let body = "quota exceeded";
                    let header = format!(
                        "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    stream.write_all(header.as_bytes()).await.unwrap();
                    stream.write_all(body.as_bytes()).await.unwrap();
                }
            }
        });

        let client = loopback_client();
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Auto,
            provider: CloudTtsProvider::OpenaiCompat,
            api_key: Some("sk-test".to_string()),
            base_url: Some(format!("http://{addr}/v1")),
            model: Some("tts-1".to_string()),
            voice: Some("alloy".to_string()),
            local: None,
        };
        let md = "## First\nAlpha.\n\n## Second\nBeta.";
        let mut progress = Vec::new();
        let err = synthesize_briefing_wav_with_progress(
            &client,
            "Daily",
            md,
            Some(&cfg),
            |cur, total| progress.push((cur, total)),
        )
        .await
        .unwrap_err();

        server.await.unwrap();
        assert_eq!(err.code_str(), "ttsCloudFailed");
        assert!(
            err.to_string().contains("500") || err.to_string().contains("error sending request"),
            "unexpected error: {err}"
        );
        // Bounded concurrent synthesis makes which section completes first racy;
        // assert the reported shape instead of an exact arrival order.
        assert!(
            progress
                .iter()
                .all(|&(cur, total)| total == 2 && (1..=2).contains(&cur)),
            "unexpected progress before cloud failure: {progress:?}"
        );
    }

    #[test]
    fn builds_openai_and_fish_audio_request_specs() {
        let openai_cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            provider: CloudTtsProvider::OpenaiCompat,
            api_key: Some("sk-test".to_string()),
            base_url: Some("https://api.siliconflow.cn/v1".to_string()),
            model: Some("fishaudio/fish-speech-1.5".to_string()),
            voice: Some("fishaudio/fish-speech-1.5:alex".to_string()),
            local: None,
        };
        let openai_spec = build_cloud_tts_request_spec(&openai_cfg, "Hello", "mp3");
        assert_eq!(
            openai_spec.endpoint,
            "https://api.siliconflow.cn/v1/audio/speech"
        );
        assert_eq!(openai_spec.model_header, None);
        assert_eq!(openai_spec.payload["model"], "fishaudio/fish-speech-1.5");
        assert_eq!(
            openai_spec.payload["voice"],
            "fishaudio/fish-speech-1.5:alex"
        );
        assert_eq!(openai_spec.payload["input"], "Hello");
        assert_eq!(openai_spec.payload["response_format"], "mp3");

        // Fish Audio provider: default base URL -> https://api.fish.audio/v1/tts,
        // default model header -> s1, optional reference_id omitted when empty.
        let fish_default_cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            provider: CloudTtsProvider::FishAudio,
            api_key: Some("fish-key".to_string()),
            base_url: None,
            model: None,
            voice: None,
            local: None,
        };
        let fish_default_spec = build_cloud_tts_request_spec(&fish_default_cfg, "Hi", "mp3");
        assert_eq!(fish_default_spec.endpoint, "https://api.fish.audio/v1/tts");
        assert_eq!(fish_default_spec.model_header.as_deref(), Some("s1"));
        assert_eq!(fish_default_spec.payload["text"], "Hi");
        assert_eq!(fish_default_spec.payload["format"], "mp3");
        assert!(fish_default_spec.payload.get("reference_id").is_none());
        assert!(fish_default_spec.payload.get("voice").is_none());
        assert!(fish_default_spec.payload.get("input").is_none());

        // Fish Audio native URLs (default, root, /v1, /v1/tts, custom reverse proxy)
        // route cleanly to /tts without double-appending or injecting OpenAI fields.
        for (input_base, expected_endpoint) in [
            ("https://api.fish.audio", "https://api.fish.audio/v1/tts"),
            ("https://api.fish.audio/", "https://api.fish.audio/v1/tts"),
            ("https://api.fish.audio/v1", "https://api.fish.audio/v1/tts"),
            (
                "https://api.fish.audio/v1/",
                "https://api.fish.audio/v1/tts",
            ),
            (
                "https://api.fish.audio/v1/tts",
                "https://api.fish.audio/v1/tts",
            ),
            (
                "https://api.fish.audio/v1/tts/",
                "https://api.fish.audio/v1/tts",
            ),
            (
                "https://proxy.example.com/fish/v1",
                "https://proxy.example.com/fish/v1/tts",
            ),
        ] {
            let native_cfg = BriefingTtsConfig {
                mode: BriefingTtsMode::Cloud,
                provider: CloudTtsProvider::FishAudio,
                api_key: Some("fish-key".to_string()),
                base_url: Some(input_base.to_string()),
                model: Some("speech-1.6".to_string()),
                voice: Some("ref-abc".to_string()),
                local: None,
            };
            let native_spec = build_cloud_tts_request_spec(&native_cfg, "Hello native", "mp3");
            assert_eq!(
                native_spec.endpoint, expected_endpoint,
                "unexpected native endpoint for {input_base}"
            );
            assert_eq!(native_spec.model_header.as_deref(), Some("speech-1.6"));
            assert_eq!(native_spec.payload["text"], "Hello native");
            assert_eq!(native_spec.payload["reference_id"], "ref-abc");
            assert_eq!(native_spec.payload["format"], "mp3");
            assert!(native_spec.payload.get("voice").is_none());
        }

        // OpenAI / custom providers with full `/audio/speech` URL (with or without
        // trailing slash) must never double-append `/audio/speech`.
        for full_oai_url in [
            "https://api.openai.com/v1/audio/speech",
            "https://api.openai.com/v1/audio/speech/",
            "https://custom.tts.example/v1/audio/speech",
        ] {
            let full_oai_cfg = BriefingTtsConfig {
                mode: BriefingTtsMode::Cloud,
                provider: CloudTtsProvider::OpenaiCompat,
                api_key: Some("sk-test".to_string()),
                base_url: Some(full_oai_url.to_string()),
                model: Some("tts-1".to_string()),
                voice: Some("alloy".to_string()),
                local: None,
            };
            let full_oai_spec = build_cloud_tts_request_spec(&full_oai_cfg, "Hello", "mp3");
            assert_eq!(
                full_oai_spec.endpoint,
                full_oai_url.trim_end_matches('/'),
                "must not double-append /audio/speech for {full_oai_url}"
            );
            assert_eq!(full_oai_spec.model_header, None);
            assert_eq!(full_oai_spec.payload["model"], "tts-1");
            assert_eq!(full_oai_spec.payload["voice"], "alloy");
            assert_eq!(full_oai_spec.payload["input"], "Hello");
            assert_eq!(full_oai_spec.payload["response_format"], "mp3");
        }
    }

    #[test]
    fn builds_cloud_tts_models_urls_for_openai_and_fish_audio() {
        assert_eq!(
            build_cloud_tts_models_url(CloudTtsProvider::OpenaiCompat, None),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            build_cloud_tts_models_url(
                CloudTtsProvider::OpenaiCompat,
                Some("https://api.openai.com/v1/audio/speech/")
            ),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            build_cloud_tts_models_url(
                CloudTtsProvider::OpenaiCompat,
                Some("https://api.siliconflow.cn/v1/models")
            ),
            "https://api.siliconflow.cn/v1/models"
        );
        assert_eq!(
            build_cloud_tts_models_url(CloudTtsProvider::FishAudio, None),
            "https://api.fish.audio/model?page_size=30&sort_by=task_count"
        );
        assert_eq!(
            build_cloud_tts_models_url(
                CloudTtsProvider::FishAudio,
                Some("https://api.fish.audio/v1/tts")
            ),
            "https://api.fish.audio/model?page_size=30&sort_by=task_count"
        );
        assert_eq!(
            build_cloud_tts_models_url(
                CloudTtsProvider::FishAudio,
                Some("https://proxy.example.com/fish/v1/")
            ),
            "https://proxy.example.com/fish/model?page_size=30&sort_by=task_count"
        );
    }

    #[tokio::test]
    async fn fetch_cloud_tts_models_parses_openai_and_fish_audio_lists() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        // 1. OpenAI-compatible GET /v1/models
        let oai_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let oai_addr = oai_listener.local_addr().unwrap();
        let oai_server = tokio::spawn(async move {
            let (mut stream, _) = oai_listener.accept().await.unwrap();
            let req = read_http_request(&mut stream).await;
            assert!(req.starts_with("GET /v1/models "), "req={req}");
            assert!(
                req.contains("authorization: Bearer sk-oai")
                    || req.contains("Authorization: Bearer sk-oai")
            );
            let body = r#"{"data":[{"id":"tts-1-hd"},{"id":"tts-1"},{"id":"tts-1"}]}"#;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(header.as_bytes()).await.unwrap();
            stream.write_all(body.as_bytes()).await.unwrap();
        });

        let client = build_cloud_tts_client("none", 30);
        let oai_cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            provider: CloudTtsProvider::OpenaiCompat,
            api_key: Some("sk-oai".to_string()),
            base_url: Some(format!("http://{oai_addr}/v1/audio/speech")),
            ..Default::default()
        };
        let oai_res = fetch_cloud_tts_models(&client, &oai_cfg).await.unwrap();
        oai_server.await.unwrap();
        assert_eq!(oai_res.provider, CloudTtsProvider::OpenaiCompat);
        assert_eq!(
            oai_res
                .models
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["tts-1", "tts-1-hd"]
        );
        assert!(oai_res.voices.is_empty());

        // 2. Fish Audio GET /model?page_size=30&sort_by=task_count
        let fish_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fish_addr = fish_listener.local_addr().unwrap();
        let fish_server = tokio::spawn(async move {
            let (mut stream, _) = fish_listener.accept().await.unwrap();
            let req = read_http_request(&mut stream).await;
            assert!(
                req.starts_with("GET /model?page_size=30&sort_by=task_count "),
                "req={req}"
            );
            let body = r#"{"items":[{"_id":"voice-1","title":"Narrator CN","languages":["zh"],"author":{"nickname":"Fish"}},{"_id":"voice-2","title":"News EN","languages":["en"]}]}"#;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(header.as_bytes()).await.unwrap();
            stream.write_all(body.as_bytes()).await.unwrap();
        });

        let fish_cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            provider: CloudTtsProvider::FishAudio,
            api_key: Some("fish-key".to_string()),
            base_url: Some(format!("http://{fish_addr}/v1")),
            ..Default::default()
        };
        let fish_res = fetch_cloud_tts_models(&client, &fish_cfg).await.unwrap();
        fish_server.await.unwrap();
        assert_eq!(fish_res.provider, CloudTtsProvider::FishAudio);
        assert_eq!(
            fish_res
                .models
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["s1", "speech-1.6", "speech-1.5"]
        );
        assert_eq!(fish_res.voices.len(), 2);
        assert_eq!(fish_res.voices[0].id, "voice-1");
        assert_eq!(fish_res.voices[0].label, "Narrator CN");
        assert_eq!(fish_res.voices[0].detail.as_deref(), Some("zh · Fish"));
        assert_eq!(fish_res.voices[1].id, "voice-2");
        assert_eq!(fish_res.voices[1].detail.as_deref(), Some("en"));
    }

    #[tokio::test]
    async fn format_reqwest_error_chain_includes_category_and_underlying_source() {
        use tokio::net::TcpListener;

        // Bind and immediately drop a loopback listener so the port refuses connections.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = listener.local_addr().unwrap();
        drop(listener);

        let client = build_cloud_tts_client("none", 10);
        let err = client
            .get(format!("http://{closed_addr}/v1/models"))
            .send()
            .await
            .unwrap_err();
        let formatted = format_reqwest_error_chain(&err);
        assert!(
            formatted.contains("[connect"),
            "expected [connect] category in formatted error: {formatted}"
        );
        assert!(
            formatted.contains(" -> "),
            "expected source() cause chain separated by ' -> ': {formatted}"
        );
    }

    #[tokio::test]
    #[ignore = "requires live internet access to api.fish.audio"]
    async fn live_fish_audio_native_v1_route_probe() {
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            provider: CloudTtsProvider::FishAudio,
            api_key: None,
            base_url: Some(FISH_AUDIO_DEFAULT_BASE_URL.to_string()),
            model: Some(FISH_AUDIO_DEFAULT_MODEL.to_string()),
            voice: None,
            local: None,
        };
        let spec = build_cloud_tts_request_spec(&cfg, "Hello from Papr", "mp3");
        assert_eq!(spec.endpoint, "https://api.fish.audio/v1/tts");
        assert_eq!(spec.model_header.as_deref(), Some("s1"));

        let client = build_cloud_tts_client("system", CLOUD_TTS_MODELS_TIMEOUT_SECS);
        let mut req = client.post(&spec.endpoint).json(&spec.payload);
        if let Some(model_header) = spec.model_header.as_deref() {
            req = req.header("model", model_header);
        }
        let resp = req
            .send()
            .await
            .expect("live probe to Fish Audio native endpoint should connect");
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        println!(
            "LIVE_FISH_NATIVE_TTS_PROBE_OK endpoint={} status={} body={}",
            spec.endpoint,
            status.as_u16(),
            body
        );
        assert_eq!(
            status,
            reqwest::StatusCode::UNAUTHORIZED,
            "expected HTTP 401 (valid route, missing key) rather than 404 or transport error; got {status}: {body}"
        );
    }

    #[tokio::test]
    #[ignore = "requires live internet access to api.fish.audio"]
    async fn live_fish_audio_model_list_probe() {
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            provider: CloudTtsProvider::FishAudio,
            api_key: None,
            base_url: Some(FISH_AUDIO_DEFAULT_BASE_URL.to_string()),
            model: Some(FISH_AUDIO_DEFAULT_MODEL.to_string()),
            voice: None,
            local: None,
        };
        let client = build_cloud_tts_client("system", CLOUD_TTS_MODELS_TIMEOUT_SECS);
        let result = fetch_cloud_tts_models(&client, &cfg)
            .await
            .expect("live probe to Fish Audio /model endpoint should succeed");
        println!(
            "LIVE_FISH_MODEL_LIST_PROBE_OK models={} voices={} first_voice={:?}",
            result.models.len(),
            result.voices.len(),
            result.voices.first()
        );
        assert_eq!(result.provider, CloudTtsProvider::FishAudio);
        assert!(result.models.iter().any(|m| m.id == "s1"));
        assert!(
            !result.voices.is_empty(),
            "expected at least one Fish Audio voice from live /model endpoint"
        );
    }

    #[tokio::test]
    async fn synthesize_cloud_tts_bytes_returns_audio_and_mime_type() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let fake_mp3 = b"ID3\x03\x00\x00\x00\x00\x00\x00fake-mp3-bytes".to_vec();
        let expected = fake_mp3.clone();

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let req = read_http_request(&mut stream).await;
            assert!(req.starts_with("POST /v1/audio/speech "));
            assert!(req.contains("fishaudio/fish-speech-1.5"));
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg; charset=binary\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                fake_mp3.len()
            );
            stream.write_all(header.as_bytes()).await.unwrap();
            stream.write_all(&fake_mp3).await.unwrap();
        });

        let client = loopback_client();
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            provider: CloudTtsProvider::OpenaiCompat,
            api_key: Some("sk-fish".to_string()),
            base_url: Some(format!("http://{addr}/v1")),
            model: Some("fishaudio/fish-speech-1.5".to_string()),
            voice: Some("alex".to_string()),
            local: None,
        };
        let audio = synthesize_cloud_tts_bytes(&client, &cfg, "Hello world", "mp3")
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(audio.mime_type, "audio/mpeg");
        assert_eq!(audio.bytes, expected);
    }

    #[test]
    fn sanitizes_cloud_tts_error_bodies() {
        assert_eq!(
            sanitize_cloud_tts_error_body(
                r#"{"error":{"message":"Incorrect API key\n  provided.","type":"invalid_request_error"}}"#
            ),
            "Incorrect API key provided."
        );
        assert_eq!(
            sanitize_cloud_tts_error_body(r#"{"message":"  Rate limit\texceeded  "}"#),
            "Rate limit exceeded"
        );
        assert_eq!(
            sanitize_cloud_tts_error_body(r#"{"detail":"Invalid reference_id"}"#),
            "Invalid reference_id"
        );
        assert_eq!(sanitize_cloud_tts_error_body("   \n\t  "), "");

        let long_html = format!("<html>\n<body>{}</body>\n</html>", "error ".repeat(80));
        let cleaned = sanitize_cloud_tts_error_body(&long_html);
        assert!(!cleaned.contains('\n'));
        assert!(!cleaned.contains('\r'));
        assert!(cleaned.ends_with('…'));
        assert_eq!(cleaned.chars().count(), MAX_CLOUD_TTS_ERROR_CHARS + 1);
    }

    #[tokio::test]
    async fn synthesize_cloud_tts_bytes_sanitizes_non_2xx_json_error() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut stream).await;
            let body = "{\n  \"error\": {\n    \"message\": \"Invalid   API\\nkey\"\n  }\n}";
            let header = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(header.as_bytes()).await.unwrap();
            stream.write_all(body.as_bytes()).await.unwrap();
        });

        let client = loopback_client();
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            provider: CloudTtsProvider::OpenaiCompat,
            api_key: Some("bad-key".to_string()),
            base_url: Some(format!("http://{addr}/v1")),
            model: Some("tts-1".to_string()),
            voice: Some("alloy".to_string()),
            local: None,
        };
        let err = synthesize_cloud_tts_bytes(&client, &cfg, "Hello", "mp3")
            .await
            .unwrap_err();
        server.await.unwrap();
        assert_eq!(err.code_str(), "ttsCloudFailed");
        let msg = err.to_string();
        assert!(msg.contains("HTTP 401 Unauthorized: Invalid API key"));
        assert!(!msg.contains('\n'));
    }

    #[tokio::test]
    async fn concurrent_synthesis_respects_concurrency_limit_and_reassembles_in_order() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let sections = vec![
            BriefingSection {
                heading: Some("Chapter One".to_string()),
                body: "Body one".to_string(),
            },
            BriefingSection {
                heading: Some("Chapter Two".to_string()),
                body: "Body two".to_string(),
            },
            BriefingSection {
                heading: Some("Chapter Three".to_string()),
                body: "Body three".to_string(),
            },
            BriefingSection {
                heading: Some("Chapter Four".to_string()),
                body: "Body four".to_string(),
            },
        ];

        let active = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));
        let active_c = Arc::clone(&active);
        let max_seen_c = Arc::clone(&max_seen);

        let mut progress_events: Vec<(usize, usize)> = Vec::new();
        let segments = synthesize_sections_concurrent(
            &sections,
            CLOUD_TTS_CONCURRENCY,
            move |s_idx, p_idx, _text| {
                let active = Arc::clone(&active_c);
                let max_seen = Arc::clone(&max_seen_c);
                async move {
                    let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_seen.fetch_max(cur, Ordering::SeqCst);
                    // Reverse delays so later sections/parts complete before earlier ones.
                    let delay_ms = ((4 - s_idx) * 15 + (2 - p_idx) * 10) as u64;
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    let marker = ((s_idx as i16 + 1) * 100) + (p_idx as i16 + 1);
                    Ok(vec![marker; 8])
                }
            },
            |done, total| progress_events.push((done, total)),
        )
        .await
        .expect("concurrent synthesis should succeed");

        let peak = max_seen.load(Ordering::SeqCst);
        assert!(
            (2..=CLOUD_TTS_CONCURRENCY).contains(&peak),
            "expected concurrency in 2..={CLOUD_TTS_CONCURRENCY}, got {peak}"
        );
        assert_eq!(progress_events, vec![(1, 4), (2, 4), (3, 4), (4, 4)]);

        let heading_pause_samples =
            ((EXPORT_SAMPLE_RATE as u64 * HEADING_PAUSE_MS as u64) / 1000) as usize;
        assert_eq!(segments.len(), 4);
        for (s_idx, seg) in segments.iter().enumerate() {
            assert_eq!(seg.label, sections[s_idx].heading.as_deref().unwrap());
            let mut expected = vec![((s_idx as i16 + 1) * 100) + 1; 8];
            expected.resize(expected.len() + heading_pause_samples, 0);
            expected.extend(vec![((s_idx as i16 + 1) * 100) + 2; 8]);
            assert_eq!(seg.samples, expected);
        }

        // Verify stitched WAV matches serial assembly byte-for-byte.
        let wav_concurrent = stitch_wav_with_pauses_and_markers(
            "Daily Briefing",
            &segments,
            EXPORT_SAMPLE_RATE,
            SECTION_PAUSE_MS,
        )
        .unwrap();
        let serial_segments = synthesize_sections_concurrent(
            &sections,
            1,
            |s_idx, p_idx, _text| async move {
                let marker = ((s_idx as i16 + 1) * 100) + (p_idx as i16 + 1);
                Ok(vec![marker; 8])
            },
            |_, _| {},
        )
        .await
        .unwrap();
        let wav_serial = stitch_wav_with_pauses_and_markers(
            "Daily Briefing",
            &serial_segments,
            EXPORT_SAMPLE_RATE,
            SECTION_PAUSE_MS,
        )
        .unwrap();
        assert_eq!(wav_concurrent, wav_serial);
    }

    #[tokio::test]
    async fn concurrent_synthesis_respects_os_concurrency_bound() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let sections: Vec<BriefingSection> = (0..4)
            .map(|i| BriefingSection {
                heading: Some(format!("Sec {i}")),
                body: format!("Body {i}"),
            })
            .collect();

        let active = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));
        let active_c = Arc::clone(&active);
        let max_seen_c = Arc::clone(&max_seen);

        let _ = synthesize_sections_concurrent(
            &sections,
            OS_TTS_CONCURRENCY,
            move |_, _, _| {
                let active = Arc::clone(&active_c);
                let max_seen = Arc::clone(&max_seen_c);
                async move {
                    let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_seen.fetch_max(cur, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(vec![1i16; 4])
                }
            },
            |_, _| {},
        )
        .await
        .unwrap();

        let peak = max_seen.load(Ordering::SeqCst);
        assert!(
            peak <= OS_TTS_CONCURRENCY,
            "OS TTS concurrency exceeded bound {OS_TTS_CONCURRENCY}: {peak}"
        );
    }

    #[tokio::test]
    async fn concurrent_synthesis_aborts_remaining_tasks_on_first_error() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let sections: Vec<BriefingSection> = (0..4)
            .map(|i| BriefingSection {
                heading: Some(format!("Section {i}")),
                body: format!("Body {i}"),
            })
            .collect();

        let finished = Arc::new(AtomicUsize::new(0));
        let finished_c = Arc::clone(&finished);

        let err = synthesize_sections_concurrent(
            &sections,
            CLOUD_TTS_CONCURRENCY,
            move |s_idx, p_idx, _| {
                let finished = Arc::clone(&finished_c);
                async move {
                    if s_idx == 1 && p_idx == 0 {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        return Err(AppError::coded_detail("ttsCloudFailed", "HTTP 500"));
                    }
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    finished.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![42i16; 4])
                }
            },
            |_, _| {},
        )
        .await
        .unwrap_err();

        assert_eq!(err.code_str(), "ttsCloudFailed");
        assert_eq!(finished.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn macos_say_command_reads_text_from_stdin_only() {
        let out_wav = Path::new("/tmp/briefing-test.wav");
        let cmd = build_macos_say_command(out_wav);
        assert_eq!(cmd.get_program(), "say");
        let args: Vec<&std::ffi::OsStr> = cmd.get_args().collect();
        assert_eq!(
            args,
            vec![
                std::ffi::OsStr::new("-o"),
                out_wav.as_os_str(),
                std::ffi::OsStr::new("--file-format=WAVE"),
                std::ffi::OsStr::new("--data-format=LEI16@22050"),
                std::ffi::OsStr::new("-f"),
                std::ffi::OsStr::new("-"),
            ]
        );
    }

    #[test]
    fn linux_espeak_commands_use_stdin_only() {
        let out_wav = Path::new("/tmp/briefing-test.wav");
        for bin in ["espeak-ng", "espeak"] {
            let cmd = build_linux_espeak_command(bin, out_wav);
            assert_eq!(cmd.get_program(), bin);
            let args: Vec<&std::ffi::OsStr> = cmd.get_args().collect();
            assert_eq!(
                args,
                vec![
                    std::ffi::OsStr::new("-w"),
                    out_wav.as_os_str(),
                    std::ffi::OsStr::new("--stdin"),
                ]
            );
        }
    }

    #[test]
    fn linux_pico2wave_command_terminates_options_and_prefixes_leading_dash() {
        let out_wav = Path::new("/tmp/briefing-test.wav");
        let dash_payloads = [
            "-f/tmp/marker.txt",
            "-o/tmp/out.wav",
            "-w/tmp/out.wav",
            "--help",
            "--stdin",
        ];

        for payload in dash_payloads {
            let cmd = build_linux_pico2wave_command(payload, out_wav);
            assert_eq!(cmd.get_program(), "pico2wave");
            let args: Vec<String> = cmd
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert_eq!(
                args,
                vec![
                    "-w".to_string(),
                    out_wav.to_string_lossy().into_owned(),
                    "--".to_string(),
                    format!(" {payload}"),
                ]
            );
            // Verify no argument before "--" starts with "-" and carries the payload.
            let sep_idx = args.iter().position(|a| a == "--").unwrap();
            for opt in &args[..sep_idx] {
                assert!(!opt.contains(payload));
            }
            assert!(args[sep_idx + 1].starts_with(" -"));
        }

        let normal_cmd = build_linux_pico2wave_command("Daily briefing summary", out_wav);
        let normal_args: Vec<String> = normal_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            normal_args,
            vec![
                "-w".to_string(),
                out_wav.to_string_lossy().into_owned(),
                "--".to_string(),
                "Daily briefing summary".to_string(),
            ]
        );
    }

    #[cfg(target_os = "linux")]
    mod linux_os_tts_arg_isolation_tests {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        static PATH_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

        struct ScopedPathOverride {
            _lock: tokio::sync::MutexGuard<'static, ()>,
            previous_path: Option<std::ffi::OsString>,
        }

        impl ScopedPathOverride {
            fn apply_with_guard(lock: tokio::sync::MutexGuard<'static, ()>, dir: &Path) -> Self {
                let previous_path = std::env::var_os("PATH");
                let mut new_path = std::ffi::OsString::from(dir.as_os_str());
                if let Some(ref prev) = previous_path {
                    new_path.push(":");
                    new_path.push(prev);
                }
                std::env::set_var("PATH", &new_path);
                Self {
                    _lock: lock,
                    previous_path,
                }
            }

            fn prepend(dir: &Path) -> Self {
                Self::apply_with_guard(PATH_ENV_LOCK.blocking_lock(), dir)
            }

            async fn prepend_async(dir: &Path) -> Self {
                Self::apply_with_guard(PATH_ENV_LOCK.lock().await, dir)
            }
        }

        impl Drop for ScopedPathOverride {
            fn drop(&mut self) {
                match &self.previous_path {
                    Some(prev) => std::env::set_var("PATH", prev),
                    None => std::env::remove_var("PATH"),
                }
            }
        }

        fn write_executable(path: &Path, script: &str) {
            std::fs::write(path, script).unwrap();
            let mut perms = std::fs::metadata(path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(path, perms).unwrap();
        }

        fn sample_valid_wav() -> Vec<u8> {
            let seg = PcmSegment {
                label: "stub".to_string(),
                sample_rate: EXPORT_SAMPLE_RATE,
                samples: vec![120; 441],
            };
            stitch_wav_with_pauses_and_markers("Stub", &[seg], EXPORT_SAMPLE_RATE, 0).unwrap()
        }

        #[tokio::test]
        async fn synthesize_briefing_wav_isolates_dash_prefixed_headings_and_bodies_via_stdin() {
            let tmp = tempfile::tempdir().unwrap();
            let sample_wav = tmp.path().join("sample.wav");
            std::fs::write(&sample_wav, sample_valid_wav()).unwrap();
            let log_dir = tmp.path().join("logs");
            std::fs::create_dir(&log_dir).unwrap();

            let stub_script = format!(
                r#"#!/bin/sh
set -eu
out=""
seen_sep=0
idx=0
out_log="$(mktemp "{log_dir}/call.XXXXXX")"
stdin_log="${{out_log}}.stdin"
cat > "$stdin_log"
for arg in "$@"; do
    printf '%s\n' "$arg" >> "$out_log"
    if [ "$seen_sep" -eq 0 ] && [ "$arg" = "--" ]; then
        seen_sep=1
        continue
    fi
    if [ "$idx" -eq 1 ]; then
        out="$arg"
    fi
    idx=$((idx + 1))
done
cp "{sample_wav}" "$out"
"#,
                log_dir = log_dir.display(),
                sample_wav = sample_wav.display(),
            );
            write_executable(&tmp.path().join("espeak-ng"), &stub_script);

            let _path_guard = ScopedPathOverride::prepend_async(tmp.path()).await;

            let payloads = [
                "-f/tmp/marker.txt",
                "-o/tmp/out.wav",
                "-w/tmp/out.wav",
                "--help",
                "--stdin",
            ];
            let markdown = format!(
                "## {}\n{}\n\n## {}\n{}\n\n## {}\n{}\n",
                payloads[0], payloads[1], payloads[2], payloads[3], payloads[4], payloads[0]
            );

            let client = loopback_client();
            let wav = synthesize_briefing_wav(&client, "Daily Briefing", &markdown, None)
                .await
                .unwrap();
            assert_eq!(&wav[0..4], b"RIFF");
            assert_eq!(&wav[8..12], b"WAVE");

            let mut captured_stdin: Vec<String> = Vec::new();
            let mut call_count = 0usize;
            for entry in std::fs::read_dir(&log_dir).unwrap() {
                let path = entry.unwrap().path();
                if path.extension().and_then(|e| e.to_str()) == Some("stdin") {
                    captured_stdin.push(std::fs::read_to_string(&path).unwrap());
                    continue;
                }
                call_count += 1;
                let argv: Vec<String> = std::fs::read_to_string(&path)
                    .unwrap()
                    .lines()
                    .map(ToOwned::to_owned)
                    .collect();
                assert_eq!(
                    argv.len(),
                    3,
                    "expected [-w, out_wav, --stdin], got {argv:?}"
                );
                assert_eq!(argv[0], "-w");
                assert_eq!(argv[2], "--stdin");
                for payload in payloads {
                    if payload != "--stdin" {
                        assert!(
                            !argv.iter().any(|a| a.contains(payload)),
                            "payload {payload} leaked into argv: {argv:?}"
                        );
                    }
                }
            }

            assert_eq!(call_count, 6);
            for payload in payloads {
                assert!(
                    captured_stdin.iter().any(|s| s == payload),
                    "expected stdin to receive {payload:?}, captured: {captured_stdin:?}"
                );
            }
        }

        #[test]
        fn run_os_speech_to_wav_falls_back_from_espeak_ng_to_espeak_via_stdin() {
            let tmp = tempfile::tempdir().unwrap();
            let sample_wav = tmp.path().join("sample.wav");
            std::fs::write(&sample_wav, sample_valid_wav()).unwrap();
            let argv_log = tmp.path().join("espeak.argv");
            let stdin_log = tmp.path().join("espeak.stdin");

            write_executable(&tmp.path().join("espeak-ng"), "#!/bin/sh\nexit 1\n");
            let espeak_script = format!(
                r#"#!/bin/sh
set -eu
cat > "{stdin_log}"
for arg in "$@"; do
    printf '%s\n' "$arg" >> "{argv_log}"
done
cp "{sample_wav}" "$2"
"#,
                stdin_log = stdin_log.display(),
                argv_log = argv_log.display(),
                sample_wav = sample_wav.display(),
            );
            write_executable(&tmp.path().join("espeak"), &espeak_script);

            let _path_guard = ScopedPathOverride::prepend(tmp.path());

            let out_wav = tmp.path().join("out.wav");
            let payload = "-o/tmp/out.wav";
            run_os_speech_to_wav(payload, &out_wav).unwrap();

            let argv: Vec<String> = std::fs::read_to_string(&argv_log)
                .unwrap()
                .lines()
                .map(ToOwned::to_owned)
                .collect();
            assert_eq!(
                argv,
                vec![
                    "-w".to_string(),
                    out_wav.to_string_lossy().into_owned(),
                    "--stdin".to_string(),
                ]
            );
            assert_eq!(std::fs::read_to_string(&stdin_log).unwrap(), payload);
        }

        #[test]
        fn run_os_speech_to_wav_handles_broken_pipe_and_falls_back_to_pico2wave_safely() {
            let tmp = tempfile::tempdir().unwrap();
            let sample_wav = tmp.path().join("sample.wav");
            std::fs::write(&sample_wav, sample_valid_wav()).unwrap();
            let pico_argv_log = tmp.path().join("pico2wave.argv");

            // Exit immediately without reading stdin to trigger BrokenPipe on large writes.
            write_executable(&tmp.path().join("espeak-ng"), "#!/bin/sh\nexit 1\n");
            write_executable(&tmp.path().join("espeak"), "#!/bin/sh\nexit 1\n");
            let pico_script = format!(
                r#"#!/bin/sh
set -eu
for arg in "$@"; do
    printf '%s\n' "$arg" >> "{pico_argv_log}"
done
cp "{sample_wav}" "$2"
"#,
                pico_argv_log = pico_argv_log.display(),
                sample_wav = sample_wav.display(),
            );
            write_executable(&tmp.path().join("pico2wave"), &pico_script);

            let _path_guard = ScopedPathOverride::prepend(tmp.path());

            let out_wav = tmp.path().join("out.wav");
            // Exceed typical 64 KiB Linux pipe capacity so write_all hits BrokenPipe,
            // while staying below Linux's 128 KiB MAX_ARG_STRLEN for pico2wave argv fallback.
            let large_dash_payload = format!("-f/tmp/marker.txt {}", "a".repeat(96 * 1024));
            run_os_speech_to_wav(&large_dash_payload, &out_wav).unwrap();

            let argv: Vec<String> = std::fs::read_to_string(&pico_argv_log)
                .unwrap()
                .lines()
                .map(ToOwned::to_owned)
                .collect();
            assert_eq!(argv.len(), 4);
            assert_eq!(argv[0], "-w");
            assert_eq!(argv[1], out_wav.to_string_lossy());
            assert_eq!(argv[2], "--");
            assert_eq!(argv[3], format!(" {large_dash_payload}"));
        }
    }
}

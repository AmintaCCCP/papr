//! Spoken AI briefing audio synthesis and pure-Rust WAV export.
//!
//! Converts a saved AI briefing's Markdown into ordered spoken sections,
//! synthesizes each section via a configured OpenAI-compatible TTS endpoint or
//! OS speech fallback (`say` on macOS, `espeak-ng`/`espeak`/`pico2wave` on
//! Linux, PowerShell `System.Speech` on Windows), stitches all segments with
//! audible silence pauses between sections, and writes a standard RIFF WAVE
//! file with `LIST`/`INFO` metadata and `cue ` + `LIST`/`adtl`/`labl` chapter
//! markers — without requiring an external FFmpeg binary.

use crate::error::{AppError, AppResult};
use crate::podcast_asr::{
    decode_media_source_to_mono_f32, f32_to_pcm_i16, finish_riff_wav, resample_mono_f32,
    start_mono_pcm16_wav, write_riff_chunk,
};
use reqwest::Client;
use serde_json::json;
use std::io::Cursor;
use std::path::Path;
use std::sync::atomic::AtomicU64;

/// Target sample rate for stitched mono 16-bit PCM WAV output.
pub const EXPORT_SAMPLE_RATE: u32 = 22_050;
/// Silence pause inserted between top-level briefing sections (milliseconds).
pub const SECTION_PAUSE_MS: u32 = 850;
/// Shorter pause between a section heading and its body (milliseconds).
pub const HEADING_PAUSE_MS: u32 = 350;

/// One logical spoken section parsed from a briefing's Markdown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BriefingSection {
    pub heading: Option<String>,
    pub body: String,
}

/// TTS engine selection mode resolved from settings (`tts_mode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BriefingTtsMode {
    /// Use cloud TTS when an API key is available, otherwise OS speech.
    #[default]
    Auto,
    /// Require cloud TTS; fail cleanly if no API key is configured.
    Cloud,
    /// Always use host OS speech synthesis.
    Os,
}

impl BriefingTtsMode {
    pub fn from_setting(raw: Option<&str>) -> Self {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("cloud") => Self::Cloud,
            Some("os") => Self::Os,
            _ => Self::Auto,
        }
    }
}

/// Optional cloud TTS provider configuration resolved from settings.
#[derive(Debug, Clone, Default)]
pub struct BriefingTtsConfig {
    pub mode: BriefingTtsMode,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub voice: Option<String>,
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

#[derive(Debug, Clone, PartialEq)]
struct CloudTtsRequestSpec {
    endpoint: String,
    model_header: Option<String>,
    payload: serde_json::Value,
}

fn is_fish_audio_native_base(base: &str) -> bool {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.to_ascii_lowercase().ends_with("/audio/speech") {
        return false;
    }
    reqwest::Url::parse(trimmed)
        .ok()
        .and_then(|u| {
            u.host_str()
                .map(|h| h.eq_ignore_ascii_case("api.fish.audio"))
        })
        .unwrap_or(false)
}

fn build_cloud_tts_request_spec(
    cfg: &BriefingTtsConfig,
    text: &str,
    response_format: &str,
) -> CloudTtsRequestSpec {
    let base = cfg
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://api.openai.com/v1")
        .trim_end_matches('/');

    if is_fish_audio_native_base(base) {
        let lower = base.to_ascii_lowercase();
        let endpoint = if lower.ends_with("/tts") {
            base.to_string()
        } else {
            let has_path = reqwest::Url::parse(base)
                .ok()
                .map(|u| {
                    let p = u.path().trim_matches('/');
                    !p.is_empty()
                })
                .unwrap_or(false);
            if has_path {
                format!("{base}/tts")
            } else {
                format!("{base}/v1/tts")
            }
        };
        let model_header = cfg
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let mut obj = serde_json::Map::new();
        obj.insert("text".to_string(), json!(text));
        obj.insert("format".to_string(), json!(response_format));
        if let Some(voice) = cfg
            .voice
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            obj.insert("reference_id".to_string(), json!(voice));
        }
        return CloudTtsRequestSpec {
            endpoint,
            model_header,
            payload: serde_json::Value::Object(obj),
        };
    }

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
/// Supports both OpenAI-compatible `{base}/audio/speech` endpoints (OpenAI,
/// SiliconFlow, OneAPI/NewAPI hosting Fish Audio models, etc.) and Fish
/// Audio's native `{base}/tts` endpoint when `base_url` targets
/// `api.fish.audio`.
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

    let spec = build_cloud_tts_request_spec(cfg, trimmed, response_format);
    let mut req = client
        .post(&spec.endpoint)
        .bearer_auth(api_key)
        .json(&spec.payload);
    if let Some(model_header) = spec.model_header.as_deref() {
        req = req.header("model", model_header);
    }

    let resp = req.send().await.map_err(|e| {
        AppError::coded_detail("ttsCloudFailed", format!("HTTP request failed: {e}"))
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

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| AppError::coded_detail("ttsCloudFailed", format!("read body failed: {e}")))?;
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

#[cfg(target_os = "macos")]
fn run_os_speech_to_wav(text: &str, out_wav: &Path) -> AppResult<()> {
    let status = std::process::Command::new("say")
        .arg("-o")
        .arg(out_wav)
        .arg("--file-format=WAVE")
        .arg("--data-format=LEI16@22050")
        .arg(text)
        .status()
        .map_err(|e| AppError::other(format!("macOS `say` failed: {e}")))?;
    if !status.success() {
        return Err(AppError::other(format!("macOS `say` exited with {status}")));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn run_os_speech_to_wav(text: &str, out_wav: &Path) -> AppResult<()> {
    for bin in ["espeak-ng", "espeak"] {
        if let Ok(status) = std::process::Command::new(bin)
            .arg("-w")
            .arg(out_wav)
            .arg(text)
            .status()
        {
            if status.success() {
                return Ok(());
            }
        }
    }
    if let Ok(status) = std::process::Command::new("pico2wave")
        .arg("-w")
        .arg(out_wav)
        .arg(text)
        .status()
    {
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

/// Synthesize a complete AI briefing into a stitched RIFF WAVE byte buffer,
/// reporting `(current_section, total_sections)` (1-based) as each section is
/// processed.
pub async fn synthesize_briefing_wav_with_progress<F>(
    client: &Client,
    title: &str,
    markdown: &str,
    tts_cfg: Option<&BriefingTtsConfig>,
    mut on_progress: F,
) -> AppResult<Vec<u8>>
where
    F: FnMut(usize, usize),
{
    let sections = parse_briefing_sections(title, markdown);
    if sections.is_empty() {
        return Err(AppError::other("briefing has no spoken content to export"));
    }

    let temp_dir = std::env::temp_dir();
    let total_sections = sections.len();
    let mut segments: Vec<PcmSegment> = Vec::with_capacity(total_sections);
    let heading_pause_samples =
        ((EXPORT_SAMPLE_RATE as u64 * HEADING_PAUSE_MS as u64) / 1000) as usize;

    let mode = tts_cfg.map(|c| c.mode).unwrap_or_default();
    let has_cloud_key = tts_cfg
        .and_then(|c| c.api_key.as_deref())
        .map(str::trim)
        .is_some_and(|k| !k.is_empty());
    let use_cloud_tts = match mode {
        BriefingTtsMode::Os => false,
        BriefingTtsMode::Cloud => {
            if !has_cloud_key {
                return Err(AppError::code("ttsCloudKeyMissing"));
            }
            true
        }
        BriefingTtsMode::Auto => has_cloud_key,
    };

    for (idx, sec) in sections.iter().enumerate() {
        on_progress(idx + 1, total_sections);
        let label = sec
            .heading
            .clone()
            .unwrap_or_else(|| format!("Section {}", idx + 1));

        let mut seg_samples: Vec<i16> = Vec::new();
        let parts: Vec<&str> = [sec.heading.as_deref(), Some(sec.body.as_str())]
            .into_iter()
            .flatten()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();

        for (p_idx, chunk) in parts.iter().enumerate() {
            if p_idx > 0 && heading_pause_samples > 0 {
                seg_samples.resize(seg_samples.len() + heading_pause_samples, 0);
            }
            let synthesized = if use_cloud_tts {
                // Fail cleanly on cloud TTS errors instead of silently mixing
                // cloud and OS speech voices inside the same exported WAV.
                synthesize_openai_tts(client, tts_cfg.unwrap(), chunk).await?
            } else {
                synthesize_os_tts(chunk, &temp_dir, idx * 10 + p_idx).await?
            };
            seg_samples.extend(synthesized);
        }

        if !seg_samples.is_empty() {
            segments.push(PcmSegment {
                label,
                sample_rate: EXPORT_SAMPLE_RATE,
                samples: seg_samples,
            });
        }
    }

    stitch_wav_with_pauses_and_markers(title, &segments, EXPORT_SAMPLE_RATE, SECTION_PAUSE_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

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
            BriefingTtsMode::from_setting(Some(" OS ")),
            BriefingTtsMode::Os
        );
    }

    #[tokio::test]
    async fn cloud_mode_without_api_key_returns_structured_error() {
        let client = Client::new();
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            api_key: None,
            base_url: None,
            model: None,
            voice: None,
        };
        let err = synthesize_briefing_wav(&client, "Daily", "## News\nHello world.", Some(&cfg))
            .await
            .unwrap_err();
        assert_eq!(err.code_str(), "ttsCloudKeyMissing");
    }

    #[tokio::test]
    async fn cloud_tts_error_fails_cleanly_without_os_fallback_and_reports_progress() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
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
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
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

        let client = Client::new();
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Auto,
            api_key: Some("sk-test".to_string()),
            base_url: Some(format!("http://{addr}/v1")),
            model: Some("tts-1".to_string()),
            voice: Some("alloy".to_string()),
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
        assert!(err.to_string().contains("500"));
        assert_eq!(progress, vec![(1, 2), (2, 2)]);
    }

    #[test]
    fn builds_openai_and_fish_audio_request_specs() {
        let openai_cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            api_key: Some("sk-test".to_string()),
            base_url: Some("https://api.siliconflow.cn/v1".to_string()),
            model: Some("fishaudio/fish-speech-1.5".to_string()),
            voice: Some("fishaudio/fish-speech-1.5:alex".to_string()),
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

        let fish_v1_cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            api_key: Some("fish-key".to_string()),
            base_url: Some("https://api.fish.audio/v1".to_string()),
            model: Some("s1".to_string()),
            voice: Some("ref-123".to_string()),
        };
        let fish_spec = build_cloud_tts_request_spec(&fish_v1_cfg, "Hi there", "mp3");
        assert_eq!(fish_spec.endpoint, "https://api.fish.audio/v1/tts");
        assert_eq!(fish_spec.model_header.as_deref(), Some("s1"));
        assert_eq!(fish_spec.payload["text"], "Hi there");
        assert_eq!(fish_spec.payload["reference_id"], "ref-123");
        assert_eq!(fish_spec.payload["format"], "mp3");

        let fish_root_cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            api_key: Some("fish-key".to_string()),
            base_url: Some("https://api.fish.audio".to_string()),
            model: None,
            voice: None,
        };
        let fish_root_spec = build_cloud_tts_request_spec(&fish_root_cfg, "Hi", "mp3");
        assert_eq!(fish_root_spec.endpoint, "https://api.fish.audio/v1/tts");
        assert_eq!(fish_root_spec.model_header, None);
        assert!(fish_root_spec.payload.get("reference_id").is_none());

        let fish_openai_path_cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            api_key: Some("fish-key".to_string()),
            base_url: Some("https://api.fish.audio/v1/audio/speech".to_string()),
            model: Some("fish-speech-1.5".to_string()),
            voice: Some("alex".to_string()),
        };
        let fish_oai_spec = build_cloud_tts_request_spec(&fish_openai_path_cfg, "Hi", "mp3");
        assert_eq!(
            fish_oai_spec.endpoint,
            "https://api.fish.audio/v1/audio/speech"
        );
        assert_eq!(fish_oai_spec.model_header, None);
        assert_eq!(fish_oai_spec.payload["input"], "Hi");
    }

    #[tokio::test]
    async fn synthesize_cloud_tts_bytes_returns_audio_and_mime_type() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let fake_mp3 = b"ID3\x03\x00\x00\x00\x00\x00\x00fake-mp3-bytes".to_vec();
        let expected = fake_mp3.clone();

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /v1/audio/speech "));
            assert!(req.contains("fishaudio/fish-speech-1.5"));
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg; charset=binary\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                fake_mp3.len()
            );
            stream.write_all(header.as_bytes()).await.unwrap();
            stream.write_all(&fake_mp3).await.unwrap();
        });

        let client = Client::new();
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            api_key: Some("sk-fish".to_string()),
            base_url: Some(format!("http://{addr}/v1")),
            model: Some("fishaudio/fish-speech-1.5".to_string()),
            voice: Some("alex".to_string()),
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
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let body = "{\n  \"error\": {\n    \"message\": \"Invalid   API\\nkey\"\n  }\n}";
            let header = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(header.as_bytes()).await.unwrap();
            stream.write_all(body.as_bytes()).await.unwrap();
        });

        let client = Client::new();
        let cfg = BriefingTtsConfig {
            mode: BriefingTtsMode::Cloud,
            api_key: Some("bad-key".to_string()),
            base_url: Some(format!("http://{addr}/v1")),
            model: Some("tts-1".to_string()),
            voice: Some("alloy".to_string()),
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
}

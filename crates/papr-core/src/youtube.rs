//! Native Rust YouTube caption extractor and transcript formatter.
//!
//! Fetches a YouTube watch page, parses `ytInitialPlayerResponse` caption
//! tracks, selects the best available track (preferring manual captions over
//! auto-generated ASR tracks and matching the user's preferred language),
//! fetches and parses `timedtext` payloads (JSON3 or XML), groups short cues
//! into readable timestamped paragraphs, and emits sanitized semantic HTML
//! ready for `db::set_extracted_html`, FTS5 search, AI summarization, and
//! jump-to-time playback in the reader.

use crate::error::{AppError, AppResult};
use crate::extraction;
use crate::ingestion::fetch;
use crate::sanitize;
use reqwest::Client;
use scraper::{Html, Selector};
use serde_json::Value;
use std::sync::LazyLock;
use url::Url;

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

fn extract_tracks_from_player_response(html: &str) -> Option<Vec<CaptionTrack>> {
    const MARKER: &str = "ytInitialPlayerResponse";
    let mut search_from = 0;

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
        let Some(arr) = val
            .pointer("/captions/playerCaptionsTracklistRenderer/captionTracks")
            .and_then(Value::as_array)
        else {
            continue;
        };
        return Some(parse_track_array(arr));
    }
    None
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
        if base_url.is_empty() {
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
/// 2. Within the same tier (manual or auto), match `preferred_lang`:
///    - Exact normalized language match (e.g. `en` == `en`, `zh-cn` == `zh-cn`)
///    - Primary subtag match (e.g. `zh` matches `zh-Hans` / `zh-CN`, `en` matches `en-US`)
///    - English (`en` / `en-*`) fallback when `preferred_lang` is absent or unmatched
///    - First available track in that tier
pub fn select_best_track<'a>(
    tracks: &'a [CaptionTrack],
    preferred_lang: Option<&str>,
) -> Option<&'a CaptionTrack> {
    let pref = preferred_lang
        .map(normalize_lang_tag)
        .filter(|s| !s.is_empty());

    tracks
        .iter()
        .enumerate()
        .min_by_key(|(idx, track)| (track_priority(track, pref.as_deref()), *idx))
        .map(|(_, track)| track)
}

fn track_priority(track: &CaptionTrack, pref: Option<&str>) -> (u8, u8) {
    let auto_rank = if track.is_auto { 1 } else { 0 };
    let lang = normalize_lang_tag(&track.language_code);
    let lang_rank = match pref {
        Some(p) if lang == p => 0,
        Some(p) if primary_lang_subtag(&lang) == primary_lang_subtag(p) => {
            // For Chinese (`zh`), slightly prefer Simplified (`zh-hans` / `zh-cn`)
            // when the preference is bare `zh`.
            if p == "zh" && matches!(lang.as_str(), "zh-hans" | "zh-cn") {
                1
            } else {
                2
            }
        }
        _ if lang == "en" => 3,
        _ if primary_lang_subtag(&lang) == "en" => 4,
        _ => 5,
    };
    (auto_rank, lang_rank)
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

/// Fetch a YouTube video's best available caption track and return sanitized
/// transcript HTML along with an optional lead image URL.
///
/// Returns `AppError::code("youtubeNoCaptions")` when the video has no caption
/// tracks or the fetched track contains no usable cues.
pub async fn fetch_and_extract_transcript(
    http: &Client,
    url: &str,
    preferred_lang: Option<&str>,
) -> AppResult<(String, Option<String>)> {
    let target = watch_url(url);
    let (bytes, ct, final_url) = fetch::get(http, &target).await?;
    let watch_html = fetch::decode_html(&bytes, ct.as_deref());
    let lead_image = extraction::lead_image(&watch_html, &final_url);

    let tracks = parse_caption_tracks(&watch_html);
    let Some(track) = select_best_track(&tracks, preferred_lang) else {
        return Err(AppError::code("youtubeNoCaptions"));
    };

    let cues = fetch_track_cues(http, &track.base_url).await?;
    let paragraphs = group_cues_into_paragraphs(&cues);
    if paragraphs.is_empty() {
        return Err(AppError::code("youtubeNoCaptions"));
    }

    let html = render_transcript_html(&paragraphs);
    Ok((html, lead_image))
}

async fn fetch_track_cues(http: &Client, base_url: &str) -> AppResult<Vec<CaptionCue>> {
    if let Some(json3_url) = with_json3_format(base_url) {
        if let Ok((bytes, ct, _)) = fetch::get(http, &json3_url).await {
            let body = fetch::decode_html(&bytes, ct.as_deref());
            let trimmed = body.trim();
            if trimmed.starts_with('{') {
                if let Ok(cues) = parse_json3_captions(trimmed) {
                    if !cues.is_empty() {
                        return Ok(cues);
                    }
                }
            } else if trimmed.starts_with('<') {
                if let Ok(cues) = parse_xml_captions(trimmed) {
                    if !cues.is_empty() {
                        return Ok(cues);
                    }
                }
            }
        }
    }

    let (bytes, ct, _) = fetch::get(http, base_url).await?;
    let body = fetch::decode_html(&bytes, ct.as_deref());
    let trimmed = body.trim();
    if trimmed.starts_with('{') {
        parse_json3_captions(trimmed)
    } else {
        parse_xml_captions(trimmed)
    }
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

    async fn spawn_mock_http(routes: Vec<(String, String, String)>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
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
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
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
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let watch_html = watch_html.clone();
                let json3_owned = json3_owned.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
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
}

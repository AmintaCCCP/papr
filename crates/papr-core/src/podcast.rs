//! Podcast discovery, platform URL resolution, Podcasting 2.0 RSS metadata
//! extraction, and transcript fetching/parsing (WebVTT, SRT, Podcasting 2.0 JSON).
//!
//! Pure parsing functions are separated from network calls so every parser can
//! be thoroughly unit-tested offline.

use crate::db::NewArticle;
use crate::error::{AppError, AppResult};
use crate::ingestion::fetch;
use crate::ingestion::parse::ParsedFeed;
use crate::models::{Enclosure, PodcastChapter, PodcastSearchResult, PodcastTranscriptCue};
use crate::sanitize;
use crate::youtube::{
    clean_cue_text, decode_entities, format_timestamp, group_cues, CueGroupingConfig, GroupableCue,
};
use reqwest::Client;
use scraper::{Html, Selector};
use serde_json::Value;
use std::sync::LazyLock;
use url::Url;

/// Storefront fallback order for Apple Podcasts iTunes Lookup API.
pub const APPLE_STOREFRONT_FALLBACKS: &[&str] = &["us", "cn", "hk", "tw", "jp", "gb"];

static NEXT_DATA_SELECTOR: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(r#"script#__NEXT_DATA__"#).expect("__NEXT_DATA__ selector is valid")
});

/// Podcast-specific schemes that normalize to `https://` (or preserve an inner
/// `http://`/`https://` URL when double-wrapped like `feed://https://...`).
const PODCAST_SCHEMES: &[&str] = &[
    "feed://",
    "feeds://",
    "podcast://",
    "podcasts://",
    "pcast://",
    "itpc://",
];

/// Normalize `feed://`, `feeds://`, `podcast://`, `podcasts://`, `pcast://`,
/// and `itpc://` URLs to `https://`. Returns `None` if `input` does not start
/// with one of those schemes.
pub fn normalize_podcast_scheme(input: &str) -> Option<String> {
    let trimmed = input.trim();
    for scheme in PODCAST_SCHEMES {
        if let Some(prefix) = trimmed.get(..scheme.len()) {
            if prefix.eq_ignore_ascii_case(scheme) {
                let rest = trimmed[scheme.len()..].trim();
                if rest.is_empty() {
                    return None;
                }
                if rest
                    .get(..7)
                    .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
                    || rest
                        .get(..8)
                        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
                {
                    return Some(rest.to_string());
                }
                return Some(format!("https://{rest}"));
            }
        }
    }
    None
}

// ─────────────────────────── Apple Podcasts ───────────────────────────

/// Parsed Apple Podcasts show reference from `podcasts.apple.com/.../id<num>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplePodcastRef {
    pub id: String,
    pub country: Option<String>,
}

/// Extract an Apple Podcasts numeric show ID and optional 2-letter storefront
/// country code from a `podcasts.apple.com` (or `itunes.apple.com`) URL.
pub fn parse_apple_podcasts_url(url: &Url) -> Option<ApplePodcastRef> {
    let host = url.host_str()?.to_ascii_lowercase();
    if host != "podcasts.apple.com"
        && !host.ends_with(".podcasts.apple.com")
        && host != "itunes.apple.com"
    {
        return None;
    }

    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return None;
    }

    let country = segments
        .first()
        .filter(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_alphabetic()))
        .map(|s| s.to_ascii_lowercase());

    // Look for an `id<digits>` segment anywhere in the path.
    let id = segments.iter().rev().find_map(|seg| {
        let digits = seg.strip_prefix("id").or_else(|| seg.strip_prefix("ID"))?;
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            Some(digits.to_string())
        } else {
            None
        }
    })?;

    Some(ApplePodcastRef { id, country })
}

/// Build a canonical Apple Podcasts show URL (`https://podcasts.apple.com/{cc}/podcast/id{id}`).
pub fn canonical_apple_podcasts_url(id: &str, country: Option<&str>) -> String {
    match country
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_alphabetic()))
    {
        Some(cc) => format!("https://podcasts.apple.com/{cc}/podcast/id{id}"),
        None => format!("https://podcasts.apple.com/podcast/id{id}"),
    }
}

/// True when `raw_url` points at Xiaoyuzhou's `xyzfm.space` RSS hosting domain
/// (e.g. `https://feed.xyzfm.space/49cgd8grgrnf`), which may enforce IP ACLs
/// that redirect non-whitelisted clients to a 200 OK HTML 403 error page.
pub fn is_xyzfm_feed_url(raw_url: &str) -> bool {
    let Ok(url) = Url::parse(raw_url.trim()) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    lower == "xyzfm.space" || lower.ends_with(".xyzfm.space")
}

/// Parsed result of an Apple Podcasts iTunes Lookup (`entity=podcastEpisode`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplePodcastLookup {
    /// Primary RSS `feedUrl` reported by iTunes, if present.
    pub feed_url: Option<String>,
    /// Canonical Xiaoyuzhou SSR podcast page (`https://www.xiaoyuzhoufm.com/podcast/<24-hex>`)
    /// inferred from episode media URLs when the show is hosted on Xiaoyuzhou.
    pub xiaoyuzhou_page_url: Option<String>,
}

/// Parse the `feedUrl` from an iTunes Lookup API JSON response.
pub fn parse_itunes_lookup_feed_url(json: &str) -> Option<String> {
    parse_itunes_lookup_target(json).and_then(|t| t.feed_url)
}

/// Parse both the RSS `feedUrl` and any Xiaoyuzhou podcast page fallback from
/// an iTunes Lookup API JSON response (`entity=podcast` or `entity=podcastEpisode`).
pub fn parse_itunes_lookup_target(json: &str) -> Option<ApplePodcastLookup> {
    let root: Value = serde_json::from_str(json).ok()?;
    let results = root.get("results")?.as_array()?;
    let mut feed_url: Option<String> = None;
    let mut xiaoyuzhou_page_url: Option<String> = None;

    for item in results {
        if feed_url.is_none() {
            if let Some(u) = item
                .get("feedUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                feed_url = Some(u.to_string());
            }
        }
        if xiaoyuzhou_page_url.is_none() {
            for field in ["episodeUrl", "previewUrl"] {
                if let Some(pid) = item
                    .get(field)
                    .and_then(Value::as_str)
                    .and_then(extract_xiaoyuzhou_podcast_id_from_media_url)
                {
                    xiaoyuzhou_page_url = Some(canonical_xiaoyuzhou_url(&pid));
                    break;
                }
            }
        }
        if feed_url.is_some() && xiaoyuzhou_page_url.is_some() {
            break;
        }
    }

    if feed_url.is_none() && xiaoyuzhou_page_url.is_none() {
        return None;
    }
    Some(ApplePodcastLookup {
        feed_url,
        xiaoyuzhou_page_url,
    })
}

/// Build the ordered storefront fallback sequence for an Apple Podcasts lookup.
pub fn apple_storefront_sequence(preferred_country: Option<&str>) -> Vec<String> {
    let mut seq = Vec::with_capacity(APPLE_STOREFRONT_FALLBACKS.len() + 1);
    if let Some(cc) = preferred_country
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_alphabetic()))
    {
        seq.push(cc);
    }
    for &fallback in APPLE_STOREFRONT_FALLBACKS {
        if !seq.iter().any(|c| c == fallback) {
            seq.push(fallback.to_string());
        }
    }
    seq
}

/// Resolve an Apple Podcasts show ID to its RSS `feedUrl` and optional
/// Xiaoyuzhou podcast page fallback via the iTunes Lookup API, trying the
/// requested country first and falling back across major storefronts.
pub async fn resolve_apple_podcasts_target(
    client: &Client,
    id: &str,
    country: Option<&str>,
) -> AppResult<ApplePodcastLookup> {
    let countries = apple_storefront_sequence(country);
    let mut best_without_fallback: Option<ApplePodcastLookup> = None;
    let mut best_storefront: Option<String> = None;

    for cc in countries {
        let lookup_url = format!(
            "https://itunes.apple.com/lookup?id={id}&entity=podcastEpisode&country={cc}&limit=3"
        );
        let Ok((bytes, ct, _)) = fetch::get(client, &lookup_url).await else {
            continue;
        };
        let body = fetch::decode_html(&bytes, ct.as_deref());
        let Some(target) = parse_itunes_lookup_target(&body) else {
            continue;
        };
        let needs_xyz_fallback = target.xiaoyuzhou_page_url.is_none()
            && target.feed_url.as_deref().is_some_and(is_xyzfm_feed_url);
        if !needs_xyz_fallback {
            return Ok(target);
        }
        if best_without_fallback.is_none() {
            best_without_fallback = Some(target);
            best_storefront = Some(cc);
        }
    }

    if let Some(mut target) = best_without_fallback {
        // Last-resort check: scrape the Apple Podcasts web page for an embedded
        // Xiaoyuzhou podcast ID (for shows whose iTunes lookup omitted episodes).
        let page_url = canonical_apple_podcasts_url(id, best_storefront.as_deref());
        if let Ok((bytes, ct, _)) = fetch::get(client, &page_url).await {
            let html = fetch::decode_html(&bytes, ct.as_deref());
            if let Some(pid) = extract_xiaoyuzhou_podcast_id_from_text(&html) {
                target.xiaoyuzhou_page_url = Some(canonical_xiaoyuzhou_url(&pid));
            }
        }
        return Ok(target);
    }

    Err(AppError::code("podcastFeedNotFound"))
}

/// Resolve an Apple Podcasts show ID to its RSS `feedUrl` via iTunes Lookup API,
/// trying the requested country first and falling back across major storefronts.
pub async fn resolve_apple_podcasts_feed(
    client: &Client,
    id: &str,
    country: Option<&str>,
) -> AppResult<String> {
    let target = resolve_apple_podcasts_target(client, id, country).await?;
    target
        .feed_url
        .or(target.xiaoyuzhou_page_url)
        .ok_or_else(|| AppError::code("podcastFeedNotFound"))
}

// ─────────────────────────── Ximalaya (喜马拉雅) ───────────────────────────

/// Recognize a Ximalaya album URL (`ximalaya.com/album/<id>`) and resolve it
/// to its RSS XML endpoint `https://www.ximalaya.com/album/<id>.xml`.
pub fn normalize_ximalaya_url(url: &Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    if host != "ximalaya.com" && !host.ends_with(".ximalaya.com") {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    if segments.len() >= 2 && segments[0].eq_ignore_ascii_case("album") {
        let raw_id = segments[1].trim_end_matches(".xml");
        if !raw_id.is_empty() && raw_id.bytes().all(|b| b.is_ascii_digit()) {
            return Some(format!("https://www.ximalaya.com/album/{raw_id}.xml"));
        }
    }
    None
}

// ─────────────────────────── Xiaoyuzhou (小宇宙) ───────────────────────────

/// Extract the 24-hex podcast ID from a Xiaoyuzhou podcast URL
/// (`xiaoyuzhoufm.com/podcast/<24-hex>`).
pub fn parse_xiaoyuzhou_podcast_id(url: &Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    if host != "xiaoyuzhoufm.com" && !host.ends_with(".xiaoyuzhoufm.com") {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    if segments.len() >= 2 && segments[0].eq_ignore_ascii_case("podcast") {
        let id = segments[1];
        if id.len() == 24 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(id.to_ascii_lowercase());
        }
    }
    None
}

/// True when `raw_url` is a Xiaoyuzhou podcast page URL.
pub fn is_xiaoyuzhou_podcast_url(raw_url: &str) -> bool {
    Url::parse(raw_url)
        .ok()
        .and_then(|u| parse_xiaoyuzhou_podcast_id(&u))
        .is_some()
}

/// Build the canonical Xiaoyuzhou podcast page URL for a 24-hex podcast ID.
pub fn canonical_xiaoyuzhou_url(id: &str) -> String {
    format!("https://www.xiaoyuzhoufm.com/podcast/{id}")
}

fn is_24_hex(s: &str) -> bool {
    s.len() == 24 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Extract a 24-hex Xiaoyuzhou podcast ID from an episode media/tracking URL
/// such as `https://dts-api.xiaoyuzhoufm.com/track/<pid>/<eid>/...`,
/// `https://media.xyzcdn.net/<pid>/<file>.m4a`, or a direct podcast page URL.
pub fn extract_xiaoyuzhou_podcast_id_from_media_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).ok()?;
    if let Some(pid) = parse_xiaoyuzhou_podcast_id(&parsed) {
        return Some(pid);
    }

    let host = parsed.host_str()?.to_ascii_lowercase();
    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|it| it.filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();

    if host == "dts-api.xiaoyuzhoufm.com" || host.ends_with(".dts-api.xiaoyuzhoufm.com") {
        // Common shape: `/track/<24-hex-pid>/<24-hex-eid>/media.xyzcdn.net/<24-hex-pid>/...`
        if segments.len() >= 2
            && segments[0].eq_ignore_ascii_case("track")
            && is_24_hex(segments[1])
        {
            return Some(segments[1].to_ascii_lowercase());
        }
        // Fallback: unwrap redirect/embedded URL and inspect that.
        let unwrapped = unwrap_xiaoyuzhou_audio_url(trimmed);
        if unwrapped != trimmed {
            if let Some(pid) = extract_xiaoyuzhou_podcast_id_from_media_url(&unwrapped) {
                return Some(pid);
            }
        }
    }

    if host == "media.xyzcdn.net" || host.ends_with(".xyzcdn.net") {
        if let Some(first) = segments.first().copied().filter(|s| is_24_hex(s)) {
            return Some(first.to_ascii_lowercase());
        }
    }

    None
}

/// Scan an HTML or text payload (such as an Apple Podcasts web page) for an
/// embedded Xiaoyuzhou podcast ID (`xiaoyuzhoufm.com/podcast/<24-hex>` or
/// `media.xyzcdn.net/<24-hex>/`).
pub fn extract_xiaoyuzhou_podcast_id_from_text(text: &str) -> Option<String> {
    for needle in ["xiaoyuzhoufm.com/podcast/", "media.xyzcdn.net/"] {
        let mut search_from = 0;
        while let Some(rel) = text[search_from..].find(needle) {
            let start = search_from + rel + needle.len();
            if let Some(candidate) = text.get(start..start + 24) {
                let boundary_ok = text
                    .as_bytes()
                    .get(start + 24)
                    .is_none_or(|b| !b.is_ascii_hexdigit());
                if is_24_hex(candidate) && boundary_ok {
                    return Some(candidate.to_ascii_lowercase());
                }
            }
            search_from = start;
        }
    }
    None
}

/// Unwrap Xiaoyuzhou `dts-api.xiaoyuzhoufm.com` tracking/proxy audio URLs to
/// the underlying direct audio URL when present.
pub fn unwrap_xiaoyuzhou_audio_url(raw: &str) -> String {
    let trimmed = raw.trim();
    let Ok(parsed) = Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if !host.contains("dts-api.xiaoyuzhoufm.com") {
        return trimmed.to_string();
    }

    // Check common redirect query parameters first (`url`, `target`, `redirect`).
    for key in ["url", "target", "redirect", "src"] {
        if let Some((_, val)) = parsed.query_pairs().find(|(k, _)| k == key) {
            let candidate = val.trim();
            if candidate.starts_with("http://") || candidate.starts_with("https://") {
                return candidate.to_string();
            }
        }
    }

    // Check embedded target URL in the path (e.g. `https://dts-api.xiaoyuzhoufm.com/.../https://media.xyzcdn.net/...`).
    let after_scheme = &trimmed[parsed.scheme().len() + 3..];
    if let Some(idx) = after_scheme
        .find("https://")
        .or_else(|| after_scheme.find("http://"))
    {
        return after_scheme[idx..].to_string();
    }
    if let Some(idx) = after_scheme
        .find("https%3A%2F%2F")
        .or_else(|| after_scheme.find("http%3A%2F%2F"))
        .or_else(|| after_scheme.find("https%3a%2f%2f"))
        .or_else(|| after_scheme.find("http%3a%2f%2f"))
    {
        if let Ok(decoded) =
            url::form_urlencoded::parse(format!("u={}", &after_scheme[idx..]).as_bytes())
                .find(|(k, _)| k == "u")
                .map(|(_, v)| v.into_owned())
                .ok_or(())
        {
            if decoded.starts_with("http://") || decoded.starts_with("https://") {
                return decoded;
            }
        }
    }

    trimmed.to_string()
}

/// Parse a Xiaoyuzhou SSR podcast page (`__NEXT_DATA__`) into a [`ParsedFeed`].
pub fn parse_xiaoyuzhou_html(html: &str, page_url: &str) -> AppResult<ParsedFeed> {
    let doc = Html::parse_document(html);
    let script = doc
        .select(&NEXT_DATA_SELECTOR)
        .next()
        .ok_or_else(|| AppError::code("podcastFeedNotFound"))?;
    let json_text: String = script.text().collect();
    let root: Value = serde_json::from_str(json_text.trim())
        .map_err(|e| AppError::other(format!("xiaoyuzhou __NEXT_DATA__ parse: {e}")))?;

    let podcast = root
        .pointer("/props/pageProps/podcast")
        .ok_or_else(|| AppError::code("podcastFeedNotFound"))?;

    let title = podcast
        .get("title")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let description = podcast
        .get("description")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let author = podcast
        .get("author")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let icon = extract_xiaoyuzhou_image(podcast.get("image"));

    let episodes = podcast
        .get("episodes")
        .and_then(Value::as_array)
        .or_else(|| {
            root.pointer("/props/pageProps/episodes")
                .and_then(Value::as_array)
        })
        .cloned()
        .unwrap_or_default();

    let sanitizer = sanitize::FeedSanitizer::new(Some(page_url));
    let mut articles = Vec::with_capacity(episodes.len());
    let mut has_audio_enclosure = false;

    for ep in &episodes {
        let Some(eid) = ep
            .get("eid")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let ep_title = ep
            .get("title")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "(untitled)".to_string());
        let ep_url = Some(format!("https://www.xiaoyuzhoufm.com/episode/{eid}"));
        let raw_notes = ep
            .get("shownotes")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| ep.get("description").and_then(Value::as_str))
            .unwrap_or("");
        let content_html = if raw_notes.trim().is_empty() {
            None
        } else if raw_notes.contains('<') && raw_notes.contains('>') {
            Some(sanitizer.sanitize(raw_notes))
        } else {
            // Plain-text show notes: convert paragraphs/line breaks to `<p>` HTML.
            let html_notes = plain_text_to_html(raw_notes);
            Some(sanitizer.sanitize(&html_notes))
        };
        let body_text = if raw_notes.trim().is_empty() {
            String::new()
        } else {
            sanitize::html_to_text(raw_notes)
        };
        let summary = ep
            .get("description")
            .and_then(Value::as_str)
            .map(sanitize::html_to_text)
            .filter(|s| !s.is_empty())
            .or_else(|| (!body_text.is_empty()).then(|| body_text.clone()));

        let published_at = ep
            .get("pubDate")
            .and_then(Value::as_str)
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| crate::ingestion::parse::clamp_publish_date(dt.with_timezone(&chrono::Utc)))
            .map(|dt| dt.to_rfc3339());

        let duration_secs = ep
            .get("duration")
            .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)))
            .filter(|&d| d > 0);

        let image_url = extract_xiaoyuzhou_image(ep.get("image")).or_else(|| icon.clone());

        let raw_audio = ep
            .pointer("/enclosure/url")
            .and_then(Value::as_str)
            .or_else(|| ep.pointer("/media/source/url").and_then(Value::as_str))
            .or_else(|| ep.get("mediaKey").and_then(Value::as_str));

        let mut enclosures = Vec::new();
        if let Some(audio) = raw_audio.filter(|s| !s.trim().is_empty()) {
            let unwrapped = unwrap_xiaoyuzhou_audio_url(audio);
            let mime = infer_audio_mime(&unwrapped).to_string();
            let length = ep.pointer("/media/size").and_then(Value::as_i64);
            enclosures.push(Enclosure {
                url: unwrapped,
                mime_type: Some(mime),
                length,
            });
            has_audio_enclosure = true;
        }

        articles.push(NewArticle {
            guid: format!("xiaoyuzhou:{eid}"),
            url: ep_url,
            title: ep_title,
            author: author.clone(),
            summary,
            content_html,
            body_text,
            image_url,
            published_at,
            enclosures,
            duration_secs,
            transcript_url: None,
            transcript_type: None,
            chapters_url: None,
            chapters_json: None,
        });
    }

    Ok(ParsedFeed {
        title,
        site_url: Some(page_url.to_string()),
        description,
        icon,
        articles,
        has_audio_enclosure: has_audio_enclosure || !episodes.is_empty(),
    })
}

fn extract_xiaoyuzhou_image(val: Option<&Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        let t = s.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    for key in [
        "picUrl",
        "largePicUrl",
        "middlePicUrl",
        "smallPicUrl",
        "thumbnailUrl",
    ] {
        if let Some(s) = v.get(key).and_then(Value::as_str) {
            let t = s.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

fn infer_audio_mime(url: &str) -> &'static str {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "m4a" | "aac" => "audio/aac",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        _ => "audio/mpeg",
    }
}

fn plain_text_to_html(text: &str) -> String {
    let mut out = String::new();
    for para in text.split("\n\n") {
        let trimmed = para.trim();
        if trimmed.is_empty() {
            continue;
        }
        out.push_str("<p>");
        for (i, line) in trimmed.lines().enumerate() {
            if i > 0 {
                out.push_str("<br>");
            }
            out.push_str(&sanitize::escape_html(line.trim()));
        }
        out.push_str("</p>");
    }
    out
}

// ─────────────────────────── iTunes Podcast Search ───────────────────────────

/// Parse an iTunes Search API JSON response into [`PodcastSearchResult`] items.
pub fn parse_itunes_search_results(json: &str) -> AppResult<Vec<PodcastSearchResult>> {
    let root: Value = serde_json::from_str(json)
        .map_err(|e| AppError::other(format!("itunes search parse: {e}")))?;
    let Some(results) = root.get("results").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    for item in results {
        let Some(raw_feed_url) = item
            .get("feedUrl")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        // `feed.xyzfm.space` (Xiaoyuzhou RSS hosting) enforces an IP ACL that
        // redirects non-whitelisted clients to an HTTP 200 HTML 403 page. When
        // iTunes also provides the show's Apple Podcasts ID / view URL, pass
        // that canonical Apple Podcasts URL so `add_feed` can try the RSS feed
        // and transparently fall back to the Xiaoyuzhou SSR page if blocked.
        let feed_url = if is_xyzfm_feed_url(raw_feed_url) {
            let apple_ref = item
                .get("collectionViewUrl")
                .or_else(|| item.get("trackViewUrl"))
                .and_then(Value::as_str)
                .and_then(|u| Url::parse(u.trim()).ok())
                .and_then(|u| parse_apple_podcasts_url(&u));
            if let Some(r) = apple_ref {
                canonical_apple_podcasts_url(&r.id, r.country.as_deref())
            } else if let Some(cid) = item
                .get("collectionId")
                .or_else(|| item.get("trackId"))
                .and_then(Value::as_u64)
            {
                canonical_apple_podcasts_url(&cid.to_string(), None)
            } else {
                raw_feed_url.to_string()
            }
        } else {
            raw_feed_url.to_string()
        };
        let title = item
            .get("collectionName")
            .or_else(|| item.get("trackName"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&feed_url)
            .to_string();
        let author = item
            .get("artistName")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let artwork_url = item
            .get("artworkUrl600")
            .or_else(|| item.get("artworkUrl100"))
            .or_else(|| item.get("artworkUrl60"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let genre = item
            .get("primaryGenreName")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let track_count = item.get("trackCount").and_then(Value::as_i64);
        let description = item
            .get("genres")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|g| *g != "Podcasts")
                    .collect::<Vec<_>>()
                    .join(" · ")
            })
            .filter(|s| !s.is_empty());

        out.push(PodcastSearchResult {
            title,
            author,
            artwork_url,
            feed_url,
            genre,
            description,
            track_count,
        });
    }
    Ok(out)
}

/// Map a UI language tag (e.g. `"zh-CN"`, `"ja"`, `"en"`) to a default iTunes
/// storefront country code.
pub fn country_for_lang(lang: Option<&str>) -> &'static str {
    let primary = lang
        .unwrap_or("en")
        .split(['-', '_'])
        .next()
        .unwrap_or("en")
        .to_ascii_lowercase();
    match primary.as_str() {
        "zh" => "cn",
        "ja" => "jp",
        _ => "us",
    }
}

/// Search podcasts by name via the iTunes Search API.
pub async fn search_itunes_podcasts(
    client: &Client,
    term: &str,
    country: Option<&str>,
    limit: usize,
) -> AppResult<Vec<PodcastSearchResult>> {
    let q = term.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let cc = country.unwrap_or("us");
    let mut url =
        Url::parse("https://itunes.apple.com/search").expect("itunes search URL is valid");
    url.query_pairs_mut()
        .append_pair("media", "podcast")
        .append_pair("entity", "podcast")
        .append_pair("term", q)
        .append_pair("country", cc)
        .append_pair("limit", &limit.clamp(1, 50).to_string());

    let (bytes, ct, _) = fetch::get(client, url.as_str()).await?;
    let body = fetch::decode_html(&bytes, ct.as_deref());
    parse_itunes_search_results(&body)
}

// ─────────────────────────── Podcasting 2.0 XML Metadata ───────────────────────────

/// Podcasting 2.0 / iTunes metadata extracted for a single RSS `<item>`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PodcastItemMeta {
    pub guid: Option<String>,
    pub enclosure_url: Option<String>,
    pub duration_secs: Option<i64>,
    pub image_url: Option<String>,
    pub transcript_url: Option<String>,
    pub transcript_type: Option<String>,
    pub chapters_url: Option<String>,
    pub chapters_json: Option<String>,
}

/// Podcasting 2.0 / iTunes metadata extracted from a raw RSS XML document.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PodcastXmlMeta {
    pub channel_image: Option<String>,
    pub items: Vec<PodcastItemMeta>,
}

/// Parse an `<itunes:duration>` string into integer seconds.
/// Supports `HH:MM:SS`, `MM:SS`, and raw seconds (`"3600"`, `"123.5"`).
pub fn parse_itunes_duration(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains(':') {
        let parts: Vec<&str> = trimmed.split(':').collect();
        match parts.as_slice() {
            [m, s] => {
                let mins: i64 = m.trim().parse().ok()?;
                let secs: f64 = s.trim().parse().ok()?;
                if mins < 0 || secs < 0.0 || !secs.is_finite() {
                    return None;
                }
                let total = mins.saturating_mul(60).saturating_add(secs.round() as i64);
                (total > 0).then_some(total)
            }
            [h, m, s] => {
                let hrs: i64 = h.trim().parse().ok()?;
                let mins: i64 = m.trim().parse().ok()?;
                let secs: f64 = s.trim().parse().ok()?;
                if hrs < 0 || mins < 0 || secs < 0.0 || !secs.is_finite() {
                    return None;
                }
                let total = hrs
                    .saturating_mul(3600)
                    .saturating_add(mins.saturating_mul(60))
                    .saturating_add(secs.round() as i64);
                (total > 0).then_some(total)
            }
            _ => None,
        }
    } else {
        let secs: f64 = trimmed.parse().ok()?;
        if secs <= 0.0 || !secs.is_finite() {
            return None;
        }
        Some(secs.round() as i64)
    }
}

/// Rank a `<podcast:transcript>` format so WebVTT > SRT/SubRip > Podcasting 2.0 JSON.
pub fn rank_transcript_format(mime: Option<&str>, url: &str) -> u8 {
    let m = mime.unwrap_or("").trim().to_ascii_lowercase();
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    if m.contains("vtt") || path.ends_with(".vtt") {
        3
    } else if m.contains("subrip") || m.contains("srt") || path.ends_with(".srt") {
        2
    } else if m.contains("json") || path.ends_with(".json") {
        1
    } else {
        0
    }
}

/// Lightweight, allocation-conscious scanner for Podcasting 2.0 & iTunes XML
/// tags (`<itunes:duration>`, `<itunes:image>`, `<podcast:transcript>`) that
/// `feed-rs` does not expose.
pub fn extract_podcast_xml_metadata(bytes: &[u8]) -> PodcastXmlMeta {
    let Ok(xml) = std::str::from_utf8(bytes) else {
        let lossy = String::from_utf8_lossy(bytes);
        return extract_podcast_xml_metadata_str(&lossy);
    };
    extract_podcast_xml_metadata_str(xml)
}

fn extract_podcast_xml_metadata_str(xml: &str) -> PodcastXmlMeta {
    let lower = xml.to_ascii_lowercase();
    let mut meta = PodcastXmlMeta::default();

    // Channel header sits before the first `<item` tag.
    let first_item = find_tag_start(&lower, "item", 0);
    let header_slice = match first_item {
        Some(idx) => &xml[..idx],
        None => xml,
    };
    meta.channel_image = extract_itunes_image(header_slice);

    let mut cursor = match first_item {
        Some(idx) => idx,
        None => return meta,
    };

    while let Some(item_start) = find_tag_start(&lower, "item", cursor) {
        let Some(open_end_rel) = lower[item_start..].find('>') else {
            break;
        };
        let body_start = item_start + open_end_rel + 1;
        let Some(close_rel) = lower[body_start..].find("</item>") else {
            break;
        };
        let body_end = body_start + close_rel;
        let item_xml = &xml[body_start..body_end];
        let item_lower = &lower[body_start..body_end];

        let guid = extract_tag_text(item_xml, item_lower, "guid").map(|s| decode_entities(&s));
        let enclosure_url =
            extract_tag_attr(item_xml, item_lower, "enclosure", "url").map(|s| decode_entities(&s));
        let duration_secs = extract_tag_text(item_xml, item_lower, "itunes:duration")
            .and_then(|s| parse_itunes_duration(&s));
        let image_url = extract_itunes_image(item_xml);
        let (transcript_url, transcript_type) = extract_best_transcript(item_xml, item_lower);
        let chapters_url = extract_best_chapters_url(item_xml, item_lower);
        let psc_chapters = extract_psc_chapters(item_xml, item_lower);
        let chapters_json = if psc_chapters.is_empty() {
            None
        } else {
            serde_json::to_string(&psc_chapters).ok()
        };

        meta.items.push(PodcastItemMeta {
            guid,
            enclosure_url,
            duration_secs,
            image_url,
            transcript_url,
            transcript_type,
            chapters_url,
            chapters_json,
        });

        cursor = body_end + "</item>".len();
    }

    meta
}

fn find_tag_start(lower: &str, tag_name: &str, from: usize) -> Option<usize> {
    let needle = format!("<{tag_name}");
    let mut pos = from;
    while let Some(rel) = lower[pos..].find(&needle) {
        let abs = pos + rel;
        let next_byte = lower.as_bytes().get(abs + needle.len()).copied();
        if matches!(next_byte, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/')) {
            return Some(abs);
        }
        pos = abs + needle.len();
    }
    None
}

fn extract_tag_text(xml: &str, lower: &str, tag_name: &str) -> Option<String> {
    let start = find_tag_start(lower, tag_name, 0)?;
    let open_end = start + lower[start..].find('>')? + 1;
    let close_needle = format!("</{tag_name}>");
    let close_pos = open_end + lower[open_end..].find(&close_needle)?;
    let raw = xml[open_end..close_pos].trim();
    let stripped = strip_cdata(raw).trim();
    (!stripped.is_empty()).then(|| stripped.to_string())
}

fn strip_cdata(s: &str) -> &str {
    s.strip_prefix("<![CDATA[")
        .and_then(|r| r.strip_suffix("]]>"))
        .unwrap_or(s)
}

fn extract_tag_attr(xml: &str, lower: &str, tag_name: &str, attr_name: &str) -> Option<String> {
    let start = find_tag_start(lower, tag_name, 0)?;
    let end = start + lower[start..].find('>')? + 1;
    parse_xml_attr(&xml[start..end], attr_name)
}

fn extract_itunes_image(slice: &str) -> Option<String> {
    let lower = slice.to_ascii_lowercase();
    let start = find_tag_start(&lower, "itunes:image", 0)?;
    let end = start + lower[start..].find('>')? + 1;
    let tag = &slice[start..end];
    parse_xml_attr(tag, "href")
        .or_else(|| parse_xml_attr(tag, "url"))
        .map(|s| decode_entities(&s))
        .filter(|s| !s.is_empty())
}

fn extract_best_transcript(item_xml: &str, item_lower: &str) -> (Option<String>, Option<String>) {
    let mut best_rank = 0u8;
    let mut best: (Option<String>, Option<String>) = (None, None);
    let mut cursor = 0;

    while let Some(start) = find_tag_start(item_lower, "podcast:transcript", cursor) {
        let Some(end_rel) = item_lower[start..].find('>') else {
            break;
        };
        let end = start + end_rel + 1;
        let tag = &item_xml[start..end];
        if let Some(url) = parse_xml_attr(tag, "url")
            .map(|s| decode_entities(&s))
            .filter(|s| !s.trim().is_empty())
        {
            let mime = parse_xml_attr(tag, "type").map(|s| s.trim().to_ascii_lowercase());
            let rank = rank_transcript_format(mime.as_deref(), &url);
            if rank > best_rank {
                best_rank = rank;
                best = (Some(url.trim().to_string()), mime);
            }
        }
        cursor = end;
    }

    best
}

fn rank_chapters_format(mime: Option<&str>, url: &str) -> u8 {
    let m = mime.unwrap_or("").trim().to_ascii_lowercase();
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    if m.contains("json+chapters") {
        3
    } else if m.contains("json") || path.ends_with(".json") {
        2
    } else {
        1
    }
}

/// Extract the best `<podcast:chapters url="..." type="...">` link in an RSS `<item>`.
fn extract_best_chapters_url(item_xml: &str, item_lower: &str) -> Option<String> {
    let mut best_rank = 0u8;
    let mut best: Option<String> = None;
    let mut cursor = 0;

    while let Some(start) = find_tag_start(item_lower, "podcast:chapters", cursor) {
        let Some(end_rel) = item_lower[start..].find('>') else {
            break;
        };
        let end = start + end_rel + 1;
        let tag = &item_xml[start..end];
        if let Some(url) = parse_xml_attr(tag, "url")
            .map(|s| decode_entities(&s))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            let mime = parse_xml_attr(tag, "type");
            let rank = rank_chapters_format(mime.as_deref(), &url);
            if rank > best_rank {
                best_rank = rank;
                best = Some(url);
            }
        }
        cursor = end;
    }

    best
}

/// Parse a Podlove Simple Chapters / NPT timestamp (`HH:MM:SS.mmm`, `MM:SS.mmm`,
/// `SS.mmm`, or `HH:MM:SS`) into non-negative seconds.
pub fn parse_chapter_timestamp(raw: &str) -> Option<f64> {
    let trimmed = raw.trim().replace(',', ".");
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains(':') {
        let parts: Vec<&str> = trimmed.split(':').collect();
        let secs = match parts.as_slice() {
            [m, s] => {
                let mins: f64 = m.trim().parse().ok()?;
                let s_val: f64 = s.trim().parse().ok()?;
                mins * 60.0 + s_val
            }
            [h, m, s] => {
                let hrs: f64 = h.trim().parse().ok()?;
                let mins: f64 = m.trim().parse().ok()?;
                let s_val: f64 = s.trim().parse().ok()?;
                hrs * 3600.0 + mins * 60.0 + s_val
            }
            _ => return None,
        };
        (secs.is_finite() && secs >= 0.0).then_some(secs)
    } else {
        let secs: f64 = trimmed.parse().ok()?;
        (secs.is_finite() && secs >= 0.0).then_some(secs)
    }
}

/// Extract inline Podlove Simple Chapters (`<psc:chapters> ... <psc:chapter ... /> ... </psc:chapters>`)
/// from an RSS `<item>`, sorted chronologically by `start_sec`.
fn extract_psc_chapters(item_xml: &str, item_lower: &str) -> Vec<PodcastChapter> {
    let Some(block_start) = find_tag_start(item_lower, "psc:chapters", 0) else {
        return Vec::new();
    };
    let Some(open_end_rel) = item_lower[block_start..].find('>') else {
        return Vec::new();
    };
    let body_start = block_start + open_end_rel + 1;
    let body_end = item_lower[body_start..]
        .find("</psc:chapters>")
        .map(|rel| body_start + rel)
        .unwrap_or(item_xml.len());

    let slice_xml = &item_xml[body_start..body_end];
    let slice_lower = &item_lower[body_start..body_end];
    let mut chapters = Vec::new();
    let mut cursor = 0;

    while let Some(start) = find_tag_start(slice_lower, "psc:chapter", cursor) {
        let Some(end_rel) = slice_lower[start..].find('>') else {
            break;
        };
        let end = start + end_rel + 1;
        let tag = &slice_xml[start..end];
        if let (Some(raw_start), Some(raw_title)) =
            (parse_xml_attr(tag, "start"), parse_xml_attr(tag, "title"))
        {
            let title = decode_entities(&raw_title).trim().to_string();
            if !title.is_empty() {
                if let Some(start_sec) = parse_chapter_timestamp(&raw_start) {
                    let url = parse_xml_attr(tag, "href")
                        .map(|s| decode_entities(&s).trim().to_string())
                        .filter(|s| !s.is_empty());
                    let img = parse_xml_attr(tag, "image")
                        .map(|s| decode_entities(&s).trim().to_string())
                        .filter(|s| !s.is_empty());
                    chapters.push(PodcastChapter {
                        start_sec,
                        title,
                        url,
                        img,
                    });
                }
            }
        }
        cursor = end;
    }

    chapters.sort_by(|a, b| {
        a.start_sec
            .partial_cmp(&b.start_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    chapters
}

fn parse_xml_attr(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let needle = attr_name.to_ascii_lowercase();
    let mut pos = 0;

    while let Some(rel) = lower[pos..].find(&needle) {
        let abs = pos + rel;
        let prev_ok = abs == 0 || matches!(bytes[abs - 1], b' ' | b'\t' | b'\r' | b'\n' | b'<');
        let after_name = abs + needle.len();
        if prev_ok {
            let rest = &tag[after_name..];
            let trimmed = rest.trim_start();
            if let Some(after_eq) = trimmed.strip_prefix('=') {
                let after_eq = after_eq.trim_start();
                if let Some(quote) = after_eq.chars().next().filter(|&c| c == '"' || c == '\'') {
                    let val_rest = &after_eq[1..];
                    if let Some(end_q) = val_rest.find(quote) {
                        return Some(val_rest[..end_q].to_string());
                    }
                }
            }
        }
        pos = after_name;
    }
    None
}

// ─────────────────────────── Transcript Parsing ───────────────────────────

/// Parse a WebVTT (`text/vtt`) transcript into cues, preserving `<v Speaker>`
/// voice tags and stripping inline timestamps (`<00:01:23.456>`) and styling tags.
pub fn parse_vtt(input: &str) -> Vec<PodcastTranscriptCue> {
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
        let first_upper = lines[0].to_ascii_uppercase();
        if first_upper.starts_with("WEBVTT")
            || first_upper.starts_with("NOTE")
            || first_upper.starts_with("STYLE")
            || first_upper.starts_with("REGION")
        {
            continue;
        }

        let Some(ts_idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let Some((start_sec, end_sec)) = parse_cue_timing(lines[ts_idx]) else {
            continue;
        };
        let payload = lines[ts_idx + 1..].join(" ");
        let (speaker, text) = extract_vtt_speaker_and_text(&payload);
        if text.is_empty() {
            continue;
        }
        cues.push(PodcastTranscriptCue {
            start_sec,
            end_sec,
            speaker,
            text,
        });
    }
    cues
}

/// Parse an SRT / SubRip transcript into cues.
pub fn parse_srt(input: &str) -> Vec<PodcastTranscriptCue> {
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
        let Some(ts_idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let Some((start_sec, end_sec)) = parse_cue_timing(lines[ts_idx]) else {
            continue;
        };
        let payload = lines[ts_idx + 1..].join(" ");
        let cleaned = clean_cue_text(&strip_inline_tags(&decode_entities(&payload)));
        if cleaned.is_empty() {
            continue;
        }
        cues.push(PodcastTranscriptCue {
            start_sec,
            end_sec,
            speaker: None,
            text: cleaned,
        });
    }
    cues
}

/// Parse a Podcasting 2.0 JSON transcript
/// (`{ "segments": [{ "startTime": 0.0, "endTime": 4.2, "body": "...", "speaker": "..." }] }`).
pub fn parse_podcast_json(input: &str) -> AppResult<Vec<PodcastTranscriptCue>> {
    let root: Value = serde_json::from_str(input.trim_start_matches('\u{feff}'))
        .map_err(|e| AppError::other(format!("podcast json transcript parse: {e}")))?;

    let segments = root
        .get("segments")
        .and_then(Value::as_array)
        .or_else(|| root.as_array())
        .ok_or_else(|| AppError::code("podcastNoTranscript"))?;

    let mut cues = Vec::with_capacity(segments.len());
    for seg in segments {
        let start_sec =
            json_time_secs(seg.get("startTime").or_else(|| seg.get("start"))).unwrap_or(0.0);
        let end_sec =
            json_time_secs(seg.get("endTime").or_else(|| seg.get("end"))).unwrap_or(start_sec);
        let raw_text = seg
            .get("body")
            .or_else(|| seg.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let text = clean_cue_text(&strip_inline_tags(&decode_entities(raw_text)));
        if text.is_empty() {
            continue;
        }
        let speaker = seg
            .get("speaker")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        cues.push(PodcastTranscriptCue {
            start_sec: start_sec.max(0.0),
            end_sec: end_sec.max(start_sec),
            speaker,
            text,
        });
    }
    Ok(cues)
}

fn json_time_secs(val: Option<&Value>) -> Option<f64> {
    let v = val?;
    if let Some(f) = v.as_f64() {
        return f.is_finite().then_some(f);
    }
    if let Some(s) = v.as_str() {
        return s
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|f| f.is_finite())
            .or_else(|| parse_timestamp_token(s));
    }
    None
}

/// Auto-detect and parse a podcast transcript body (WebVTT, SRT, or Podcasting 2.0 JSON).
pub fn parse_transcript_auto(
    body: &str,
    mime_type: Option<&str>,
    url: &str,
) -> AppResult<Vec<PodcastTranscriptCue>> {
    let trimmed = body.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let rank = rank_transcript_format(mime_type, url);
    if trimmed.starts_with('{') || trimmed.starts_with('[') || rank == 1 {
        if let Ok(cues) = parse_podcast_json(trimmed) {
            if !cues.is_empty() {
                return Ok(cues);
            }
        }
    }
    if trimmed.starts_with("WEBVTT") || rank == 3 {
        let cues = parse_vtt(trimmed);
        if !cues.is_empty() {
            return Ok(cues);
        }
    }
    let srt_cues = parse_srt(trimmed);
    if !srt_cues.is_empty() {
        return Ok(srt_cues);
    }
    Ok(parse_vtt(trimmed))
}

fn parse_cue_timing(line: &str) -> Option<(f64, f64)> {
    let (left, right) = line.split_once("-->")?;
    let start = parse_timestamp_token(left.trim())?;
    // Trailing cue settings (e.g. `align:start position:0%`) follow the end timestamp.
    let end_tok = right.split_whitespace().next()?;
    let end = parse_timestamp_token(end_tok)?;
    Some((start, end.max(start)))
}

fn parse_timestamp_token(token: &str) -> Option<f64> {
    let clean = token.trim().replace(',', ".");
    let parts: Vec<&str> = clean.split(':').collect();
    match parts.as_slice() {
        [m, s] => {
            let mins: f64 = m.parse().ok()?;
            let secs: f64 = s.parse().ok()?;
            Some(mins * 60.0 + secs)
        }
        [h, m, s] => {
            let hrs: f64 = h.parse().ok()?;
            let mins: f64 = m.parse().ok()?;
            let secs: f64 = s.parse().ok()?;
            Some(hrs * 3600.0 + mins * 60.0 + secs)
        }
        _ => None,
    }
}

fn extract_vtt_speaker_and_text(raw: &str) -> (Option<String>, String) {
    let mut speaker: Option<String> = None;
    let trimmed = raw.trim();
    if let Some(v_start) = trimmed.find("<v").or_else(|| trimmed.find("<V")) {
        let after = &trimmed[v_start + 2..];
        if let Some(gt) = after.find('>') {
            let tag_inner = &after[..gt];
            // `<v.class Speaker Name>` or `<v Speaker Name>`
            let name = tag_inner
                .split_once(' ')
                .map(|(_, n)| n.trim())
                .unwrap_or("")
                .trim();
            if !name.is_empty() {
                speaker = Some(decode_entities(name));
            }
        }
    }
    let stripped = strip_inline_tags(&decode_entities(trimmed));
    (speaker, clean_cue_text(&stripped))
}

fn strip_inline_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

/// Resegment short transcript cues into clean, readable timestamped blocks
/// while preserving speaker turns.
pub fn group_transcript_cues(cues: &[PodcastTranscriptCue]) -> Vec<PodcastTranscriptCue> {
    const CONFIG: CueGroupingConfig<f64> = CueGroupingConfig {
        gap_break: 2.0,
        soft_char_limit: 220,
        soft_duration: 30.0,
        hard_char_limit: 440,
        hard_duration: 55.0,
        break_on_speaker_change: true,
    };

    group_cues(
        cues.iter().map(|cue| GroupableCue {
            start: cue.start_sec,
            end: cue.end_sec,
            speaker: cue.speaker.as_deref(),
            text: &cue.text,
        }),
        &CONFIG,
    )
    .into_iter()
    .map(|g| PodcastTranscriptCue {
        start_sec: g.start,
        end_sec: g.end,
        speaker: g.speaker,
        text: g.text,
    })
    .collect()
}

/// Render grouped podcast transcript cues into sanitized semantic HTML compatible
/// with FTS5 search, AI summarization, and Papr's block-level bilingual translation.
pub fn render_transcript_html(cues: &[PodcastTranscriptCue]) -> String {
    let mut raw = String::from(r#"<section class="podcast-transcript">"#);
    for cue in cues {
        let start_int = cue.start_sec.max(0.0).floor() as u32;
        let ts = format_timestamp(start_int);
        let text = sanitize::escape_html(&cue.text);
        raw.push_str(&format!(
            r#"<p class="podcast-cue" data-start="{:.2}" data-end="{:.2}"><button type="button" class="podcast-ts" data-podcast-start="{}">{}</button>"#,
            cue.start_sec.max(0.0),
            cue.end_sec.max(cue.start_sec.max(0.0)),
            start_int,
            ts
        ));
        if let Some(speaker) = cue.speaker.as_deref().filter(|s| !s.trim().is_empty()) {
            raw.push_str(&format!(
                r#" <span class="podcast-speaker">{}</span>"#,
                sanitize::escape_html(speaker)
            ));
        }
        raw.push_str(&format!(
            r#" <span class="podcast-cue-text">{}</span></p>"#,
            text
        ));
    }
    raw.push_str("</section>");
    sanitize::sanitize_transcript(&raw)
}

/// Fetch a `<podcast:transcript>` URL, parse it (VTT/SRT/Podcasting 2.0 JSON),
/// resegment cues into readable blocks, and render sanitized HTML.
pub async fn fetch_and_parse_transcript(
    client: &Client,
    url: &str,
    mime_type: Option<&str>,
) -> AppResult<(String, Vec<PodcastTranscriptCue>)> {
    let (bytes, ct, _) = fetch::get(client, url).await?;
    let body = fetch::decode_html(&bytes, ct.as_deref());
    let effective_mime = mime_type.or(ct.as_deref());
    let raw_cues = parse_transcript_auto(&body, effective_mime, url)?;
    let grouped = group_transcript_cues(&raw_cues);
    if grouped.is_empty() {
        return Err(AppError::code("podcastNoTranscript"));
    }
    let html = render_transcript_html(&grouped);
    Ok((html, grouped))
}

/// Parse a Podcasting 2.0 JSON chapters document
/// (`{ "version": "1.2.0", "chapters": [{ "startTime": 0, "title": "Intro", ... }] }`)
/// or a canonical array of `PodcastChapter` objects.
/// Chapters with `"toc": false` are omitted per the Podcasting 2.0 specification.
pub fn parse_podcast_chapters_json(input: &str) -> AppResult<Vec<PodcastChapter>> {
    let v: Value = serde_json::from_str(input.trim_start_matches('\u{feff}'))
        .map_err(|e| AppError::other(format!("invalid chapters JSON: {e}")))?;

    let items = v
        .get("chapters")
        .and_then(Value::as_array)
        .or_else(|| v.as_array())
        .ok_or_else(|| AppError::other("chapters JSON missing 'chapters' array"))?;

    let mut chapters = Vec::with_capacity(items.len());
    for item in items {
        if item.get("toc").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let start_sec = item
            .get("startTime")
            .or_else(|| item.get("startSec"))
            .or_else(|| item.get("start"))
            .and_then(|val| {
                val.as_f64()
                    .filter(|s| s.is_finite() && *s >= 0.0)
                    .or_else(|| val.as_str().and_then(parse_chapter_timestamp))
            });
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (Some(start_sec), Some(title)) = (start_sec, title) else {
            continue;
        };
        let url = item
            .get("url")
            .or_else(|| item.get("href"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let img = item
            .get("img")
            .or_else(|| item.get("image"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        chapters.push(PodcastChapter {
            start_sec,
            title: title.to_string(),
            url,
            img,
        });
    }

    chapters.sort_by(|a, b| {
        a.start_sec
            .partial_cmp(&b.start_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(chapters)
}

/// Fetch an external Podcasting 2.0 `<podcast:chapters>` JSON document and return
/// both the canonical serialized JSON string and the parsed chapters list.
pub async fn fetch_and_parse_chapters(
    client: &Client,
    chapters_url: &str,
) -> AppResult<(String, Vec<PodcastChapter>)> {
    let (bytes, ct, _) = fetch::get(client, chapters_url).await?;
    let body = fetch::decode_html(&bytes, ct.as_deref());
    let chapters = parse_podcast_chapters_json(&body)?;
    let canonical_json = serde_json::to_string(&chapters)
        .map_err(|e| AppError::other(format!("serialize chapters: {e}")))?;
    Ok((canonical_json, chapters))
}

/// Build grounded plain-text context for AI Episode Guide (导读) and Deep Read (精读)
/// prompts by combining episode metadata, show notes, and `[mm:ss]`-stamped
/// transcript lines. Truncates safely on UTF-8 char boundaries at `max_chars`.
pub fn format_podcast_study_context(
    title: &str,
    feed_title: &str,
    show_notes_html: Option<&str>,
    transcript_html: Option<&str>,
    max_chars: usize,
) -> String {
    let mut sections = Vec::new();
    if !feed_title.trim().is_empty() {
        sections.push(format!("Podcast: {}", feed_title.trim()));
    }
    if !title.trim().is_empty() {
        sections.push(format!("Episode: {}", title.trim()));
    }

    if let Some(notes) = show_notes_html
        .map(sanitize::html_to_text)
        .filter(|s| !s.trim().is_empty())
    {
        let trimmed: String = notes.trim().chars().take(4_000).collect();
        sections.push(format!("Show Notes:\n{trimmed}"));
    }

    if let Some(tr_html) = transcript_html.filter(|s| !s.trim().is_empty()) {
        let transcript_text = if tr_html.contains("podcast-transcript") {
            let doc = scraper::Html::parse_fragment(tr_html);
            let cue_sel = scraper::Selector::parse("p.podcast-cue").ok();
            let ts_sel = scraper::Selector::parse(".podcast-ts").ok();
            let spk_sel = scraper::Selector::parse(".podcast-speaker").ok();
            let txt_sel = scraper::Selector::parse(".podcast-cue-text").ok();
            let mut lines = Vec::new();
            if let Some(cue_sel) = cue_sel {
                for p in doc.select(&cue_sel) {
                    let ts = ts_sel
                        .as_ref()
                        .and_then(|s| p.select(s).next())
                        .map(|el| el.text().collect::<String>())
                        .unwrap_or_default();
                    let ts = ts.trim();
                    let speaker = spk_sel
                        .as_ref()
                        .and_then(|s| p.select(s).next())
                        .map(|el| el.text().collect::<String>())
                        .unwrap_or_default();
                    let speaker = speaker.trim();
                    let body = txt_sel
                        .as_ref()
                        .and_then(|s| p.select(s).next())
                        .map(|el| el.text().collect::<String>())
                        .unwrap_or_else(|| p.text().collect::<String>());
                    let body = body.split_whitespace().collect::<Vec<_>>().join(" ");
                    if body.is_empty() {
                        continue;
                    }
                    let mut line = String::new();
                    if !ts.is_empty() {
                        line.push('[');
                        line.push_str(ts);
                        line.push_str("] ");
                    }
                    if !speaker.is_empty() {
                        line.push_str(speaker);
                        line.push_str(": ");
                    }
                    line.push_str(&body);
                    lines.push(line);
                }
            }
            if lines.is_empty() {
                sanitize::html_to_text(tr_html)
            } else {
                lines.join("\n")
            }
        } else {
            sanitize::html_to_text(tr_html)
        };
        if !transcript_text.trim().is_empty() {
            sections.push(format!("Transcript:\n{}", transcript_text.trim()));
        }
    }

    let joined = sections.join("\n\n");
    if max_chars == 0 || joined.chars().count() <= max_chars {
        joined
    } else {
        joined.chars().take(max_chars).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_study_context_with_timestamps_and_show_notes() {
        let cues = vec![
            PodcastTranscriptCue {
                start_sec: 15.0,
                end_sec: 45.0,
                speaker: Some("Host".into()),
                text: "Welcome to the show.".into(),
            },
            PodcastTranscriptCue {
                start_sec: 95.0,
                end_sec: 130.0,
                speaker: Some("Guest".into()),
                text: "Thanks for having me.".into(),
            },
        ];
        let tr_html = render_transcript_html(&cues);
        let ctx = format_podcast_study_context(
            "Episode 42",
            "Tech Talk",
            Some("<p>Show notes overview</p>"),
            Some(&tr_html),
            10_000,
        );
        assert!(ctx.contains("Podcast: Tech Talk"));
        assert!(ctx.contains("Episode: Episode 42"));
        assert!(ctx.contains("Show Notes:\nShow notes overview"));
        assert!(ctx.contains("[0:15] Host: Welcome to the show."));
        assert!(ctx.contains("[1:35] Guest: Thanks for having me."));
    }

    #[test]
    fn normalizes_all_podcast_schemes() {
        assert_eq!(
            normalize_podcast_scheme("feed://example.com/rss.xml").as_deref(),
            Some("https://example.com/rss.xml")
        );
        assert_eq!(
            normalize_podcast_scheme("feeds://example.com/rss.xml").as_deref(),
            Some("https://example.com/rss.xml")
        );
        assert_eq!(
            normalize_podcast_scheme("podcast://example.com/feed").as_deref(),
            Some("https://example.com/feed")
        );
        assert_eq!(
            normalize_podcast_scheme("podcasts://example.com/feed").as_deref(),
            Some("https://example.com/feed")
        );
        assert_eq!(
            normalize_podcast_scheme("pcast://example.com/feed").as_deref(),
            Some("https://example.com/feed")
        );
        assert_eq!(
            normalize_podcast_scheme("ITPC://example.com/feed").as_deref(),
            Some("https://example.com/feed")
        );
        assert_eq!(
            normalize_podcast_scheme("feed://https://example.com/feed").as_deref(),
            Some("https://example.com/feed")
        );
        assert_eq!(normalize_podcast_scheme("https://example.com/feed"), None);
    }

    #[test]
    fn parses_apple_podcasts_urls_and_storefronts() {
        let u1 = Url::parse("https://podcasts.apple.com/us/podcast/atp/id617416468").unwrap();
        assert_eq!(
            parse_apple_podcasts_url(&u1),
            Some(ApplePodcastRef {
                id: "617416468".into(),
                country: Some("us".into()),
            })
        );
        let u2 = Url::parse("https://podcasts.apple.com/cn/podcast/some-show/id123456789?i=100065")
            .unwrap();
        assert_eq!(
            parse_apple_podcasts_url(&u2),
            Some(ApplePodcastRef {
                id: "123456789".into(),
                country: Some("cn".into()),
            })
        );
        let u3 = Url::parse("https://podcasts.apple.com/podcast/id999").unwrap();
        assert_eq!(
            parse_apple_podcasts_url(&u3),
            Some(ApplePodcastRef {
                id: "999".into(),
                country: None,
            })
        );
        assert_eq!(
            apple_storefront_sequence(Some("cn")),
            vec!["cn", "us", "hk", "tw", "jp", "gb"]
        );
    }

    #[test]
    fn parses_itunes_lookup_and_search_payloads() {
        let lookup = r#"{"resultCount":1,"results":[{"feedUrl":"https://atp.fm/rss"}]}"#;
        assert_eq!(
            parse_itunes_lookup_feed_url(lookup).as_deref(),
            Some("https://atp.fm/rss")
        );

        let search = r#"{
            "resultCount": 2,
            "results": [
                {
                    "collectionName": "Accidental Tech Podcast",
                    "artistName": "Marco Arment, Casey Liss, John Siracusa",
                    "artworkUrl600": "https://img.example/atp.jpg",
                    "feedUrl": "https://atp.fm/rss",
                    "primaryGenreName": "Technology",
                    "genres": ["Technology", "Podcasts"],
                    "trackCount": 580
                },
                {
                    "collectionName": "Missing Feed URL"
                }
            ]
        }"#;
        let items = parse_itunes_search_results(search).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "Accidental Tech Podcast");
        assert_eq!(items[0].feed_url, "https://atp.fm/rss");
        assert_eq!(items[0].track_count, Some(580));
        assert_eq!(items[0].genre.as_deref(), Some("Technology"));
    }

    #[test]
    fn rewrites_xyzfm_search_result_to_apple_podcasts_url_and_extracts_xiaoyuzhou_fallback() {
        assert!(is_xyzfm_feed_url("https://feed.xyzfm.space/49cgd8grgrnf"));
        assert!(!is_xyzfm_feed_url("https://atp.fm/rss"));

        // Reproduces the real iTunes search payload for "人民公园说AI".
        let search = r#"{
            "resultCount": 1,
            "results": [
                {
                    "collectionId": 1716905432,
                    "collectionName": "人民公园说AI",
                    "artistName": "JustSayAI",
                    "collectionViewUrl": "https://podcasts.apple.com/cn/podcast/%E4%BA%BA%E6%B0%91%E5%85%AC%E5%9B%AD%E8%AF%B4ai/id1716905432?uo=4",
                    "feedUrl": "https://feed.xyzfm.space/49cgd8grgrnf",
                    "artworkUrl600": "https://is1-ssl.mzstatic.com/image/thumb/cover.jpg",
                    "primaryGenreName": "商务",
                    "genres": ["商务", "播客", "科技"],
                    "trackCount": 159
                }
            ]
        }"#;
        let items = parse_itunes_search_results(search).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "人民公园说AI");
        assert_eq!(
            items[0].feed_url,
            "https://podcasts.apple.com/cn/podcast/id1716905432"
        );

        // Reproduces the iTunes `entity=podcastEpisode` lookup payload for id1716905432.
        let lookup = r#"{
            "resultCount": 2,
            "results": [
                {
                    "wrapperType": "track",
                    "collectionId": 1716905432,
                    "feedUrl": "https://feed.xyzfm.space/49cgd8grgrnf"
                },
                {
                    "wrapperType": "podcastEpisode",
                    "feedUrl": "https://feed.xyzfm.space/49cgd8grgrnf",
                    "episodeUrl": "https://dts-api.xiaoyuzhoufm.com/track/65257ff6e8ce9deaf70a65e9/6b26c6f0ee39310e2e053c80/media.xyzcdn.net/65257ff6e8ce9deaf70a65e9/nuSqMhFSEyKPlDXg8qWWV_CB4qqu.m4a"
                }
            ]
        }"#;
        let target = parse_itunes_lookup_target(lookup).expect("lookup should parse");
        assert_eq!(
            target,
            ApplePodcastLookup {
                feed_url: Some("https://feed.xyzfm.space/49cgd8grgrnf".into()),
                xiaoyuzhou_page_url: Some(
                    "https://www.xiaoyuzhoufm.com/podcast/65257ff6e8ce9deaf70a65e9".into()
                ),
            }
        );

        // Direct media.xyzcdn.net URL and HTML text extraction.
        assert_eq!(
            extract_xiaoyuzhou_podcast_id_from_media_url(
                "https://media.xyzcdn.net/65257ff6e8ce9deaf70a65e9/ep.m4a"
            )
            .as_deref(),
            Some("65257ff6e8ce9deaf70a65e9")
        );
        assert_eq!(
            extract_xiaoyuzhou_podcast_id_from_text(
                r#"<a href="https://www.xiaoyuzhoufm.com/podcast/65257ff6e8ce9deaf70a65e9">show</a>"#
            )
            .as_deref(),
            Some("65257ff6e8ce9deaf70a65e9")
        );
    }

    #[test]
    fn normalizes_ximalaya_album_url() {
        let u = Url::parse("https://www.ximalaya.com/album/12345678").unwrap();
        assert_eq!(
            normalize_ximalaya_url(&u).as_deref(),
            Some("https://www.ximalaya.com/album/12345678.xml")
        );
        let m = Url::parse("https://m.ximalaya.com/album/98765/").unwrap();
        assert_eq!(
            normalize_ximalaya_url(&m).as_deref(),
            Some("https://www.ximalaya.com/album/98765.xml")
        );
    }

    #[test]
    fn parses_xiaoyuzhou_url_unwraps_dts_and_extracts_next_data() {
        let u =
            Url::parse("https://www.xiaoyuzhoufm.com/podcast/6021f949a789fca4eff4492c").unwrap();
        assert_eq!(
            parse_xiaoyuzhou_podcast_id(&u).as_deref(),
            Some("6021f949a789fca4eff4492c")
        );

        assert_eq!(
            unwrap_xiaoyuzhou_audio_url(
                "https://dts-api.xiaoyuzhoufm.com/track/https://media.xyzcdn.net/ep1.m4a"
            ),
            "https://media.xyzcdn.net/ep1.m4a"
        );
        assert_eq!(
            unwrap_xiaoyuzhou_audio_url(
                "https://dts-api.xiaoyuzhoufm.com/redirect?url=https%3A%2F%2Fmedia.xyzcdn.net%2Fep2.mp3"
            ),
            "https://media.xyzcdn.net/ep2.mp3"
        );

        let html = r#"<!doctype html><html><body>
            <script id="__NEXT_DATA__" type="application/json">{
                "props": {
                    "pageProps": {
                        "podcast": {
                            "pid": "6021f949a789fca4eff4492c",
                            "title": "科技早知道",
                            "description": "硅谷前沿科技播客",
                            "author": "声动活泼",
                            "image": { "picUrl": "https://img.xyzcdn.net/cover.jpg" },
                            "episodes": [
                                {
                                    "eid": "6600112233445566778899aa",
                                    "title": "第 100 期：AI Agent 时代",
                                    "shownotes": "<p>01:20 开场</p><p>12:30 核心讨论</p>",
                                    "pubDate": "2025-05-01T08:00:00.000Z",
                                    "duration": 2450,
                                    "enclosure": {
                                        "url": "https://dts-api.xiaoyuzhoufm.com/track/https://media.xyzcdn.net/ep100.m4a"
                                    }
                                }
                            ]
                        }
                    }
                }
            }</script>
        </body></html>"#;

        let parsed = parse_xiaoyuzhou_html(
            html,
            "https://www.xiaoyuzhoufm.com/podcast/6021f949a789fca4eff4492c",
        )
        .unwrap();
        assert_eq!(parsed.title.as_deref(), Some("科技早知道"));
        assert!(parsed.has_audio_enclosure);
        assert_eq!(parsed.articles.len(), 1);
        assert_eq!(parsed.articles[0].duration_secs, Some(2450));
        assert_eq!(
            parsed.articles[0].enclosures[0].url,
            "https://media.xyzcdn.net/ep100.m4a"
        );
    }

    #[test]
    fn extracts_podcasting_2_0_xml_metadata_with_ranked_transcripts() {
        let rss = br#"<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0">
          <channel>
            <title>Test Podcast</title>
            <itunes:image href="https://example.com/show.jpg" />
            <item>
              <guid>ep-1</guid>
              <title>Episode 1</title>
              <enclosure url="https://example.com/ep1.mp3" type="audio/mpeg" length="12345" />
              <itunes:duration>01:02:03</itunes:duration>
              <itunes:image href="https://example.com/ep1.jpg" />
              <podcast:transcript url="https://example.com/ep1.json" type="application/json" />
              <podcast:transcript url="https://example.com/ep1.srt" type="application/x-subrip" />
              <podcast:transcript url="https://example.com/ep1.vtt" type="text/vtt" />
            </item>
            <item>
              <guid>ep-2</guid>
              <title>Episode 2</title>
              <itunes:duration>1845</itunes:duration>
              <podcast:transcript url="https://example.com/ep2.json" type="application/json" />
              <podcast:transcript url="https://example.com/ep2.srt" type="application/srt" />
            </item>
          </channel>
        </rss>"#;

        let meta = extract_podcast_xml_metadata(rss);
        assert_eq!(
            meta.channel_image.as_deref(),
            Some("https://example.com/show.jpg")
        );
        assert_eq!(meta.items.len(), 2);
        assert_eq!(meta.items[0].duration_secs, Some(3723));
        assert_eq!(
            meta.items[0].image_url.as_deref(),
            Some("https://example.com/ep1.jpg")
        );
        assert_eq!(
            meta.items[0].transcript_url.as_deref(),
            Some("https://example.com/ep1.vtt")
        );
        assert_eq!(meta.items[0].transcript_type.as_deref(), Some("text/vtt"));

        assert_eq!(meta.items[1].duration_secs, Some(1845));
        assert_eq!(
            meta.items[1].transcript_url.as_deref(),
            Some("https://example.com/ep2.srt")
        );
    }

    #[test]
    fn parses_vtt_srt_and_podcasting_2_0_json_transcripts() {
        let vtt = "WEBVTT\n\nNOTE ignore me\n\n00:00:01.000 --> 00:00:04.500\n<v Alice>Hello <00:00:02.000>world!</v>\n\n00:00:05.000 --> 00:00:09.000\n<v Bob>Welcome to the show.</v>\n";
        let vtt_cues = parse_vtt(vtt);
        assert_eq!(vtt_cues.len(), 2);
        assert_eq!(vtt_cues[0].speaker.as_deref(), Some("Alice"));
        assert_eq!(vtt_cues[0].text, "Hello world!");
        assert_eq!(vtt_cues[1].speaker.as_deref(), Some("Bob"));

        let grouped = group_transcript_cues(&vtt_cues);
        assert_eq!(grouped.len(), 2); // speaker change preserves boundary
        let html = render_transcript_html(&grouped);
        assert!(html.contains("podcast-transcript"));
        assert!(html.contains(r#"data-podcast-start="1""#));
        assert!(html.contains("Alice"));

        let srt = "1\n00:00:10,000 --> 00:00:13,500\nFirst <i>line</i>.\n\n2\n00:00:14,000 --> 00:00:18,000\nSecond line.\n";
        let srt_cues = parse_srt(srt);
        assert_eq!(srt_cues.len(), 2);
        assert_eq!(srt_cues[0].start_sec, 10.0);
        assert_eq!(srt_cues[0].text, "First line.");

        let json = r#"{"version":"1.0.0","segments":[{"startTime":12.5,"endTime":17.0,"speaker":"Host","body":"Today we talk about Rust."}]}"#;
        let json_cues = parse_podcast_json(json).unwrap();
        assert_eq!(json_cues.len(), 1);
        assert_eq!(json_cues[0].start_sec, 12.5);
        assert_eq!(json_cues[0].speaker.as_deref(), Some("Host"));
        assert_eq!(json_cues[0].text, "Today we talk about Rust.");
    }

    #[test]
    fn extracts_podcast_chapters_url_and_inline_psc_chapters() {
        let rss = br#"<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"
             xmlns:podcast="https://podcastindex.org/namespace/1.0"
             xmlns:psc="http://podlove.org/simple-chapters">
          <channel>
            <title>Chapters Show</title>
            <item>
              <guid>ep-json-chapters</guid>
              <title>External Chapters</title>
              <podcast:chapters url="https://example.com/ep1.chapters.json" type="application/json+chapters" />
            </item>
            <item>
              <guid>ep-psc-chapters</guid>
              <title>Inline Podlove Chapters</title>
              <psc:chapters version="1.2">
                <psc:chapter start="00:05:30.500" title="Deep Dive &amp; Demo" href="https://example.com/demo" image="https://example.com/demo.png" />
                <psc:chapter start="00:00:00" title="Intro" />
                <psc:chapter start="01:02:03" title="Outro" />
              </psc:chapters>
            </item>
          </channel>
        </rss>"#;

        let meta = extract_podcast_xml_metadata(rss);
        assert_eq!(meta.items.len(), 2);

        // Item 0: Podcasting 2.0 external JSON chapters link
        assert_eq!(
            meta.items[0].chapters_url.as_deref(),
            Some("https://example.com/ep1.chapters.json")
        );
        assert!(meta.items[0].chapters_json.is_none());

        // Item 1: Inline Podlove Simple Chapters sorted chronologically
        assert!(meta.items[1].chapters_url.is_none());
        let raw_json = meta.items[1]
            .chapters_json
            .as_deref()
            .expect("psc:chapters serialized to json");
        let parsed: Vec<PodcastChapter> = serde_json::from_str(raw_json).unwrap();
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].start_sec, 0.0);
        assert_eq!(parsed[0].title, "Intro");
        assert_eq!(parsed[1].start_sec, 330.5);
        assert_eq!(parsed[1].title, "Deep Dive & Demo");
        assert_eq!(parsed[1].url.as_deref(), Some("https://example.com/demo"));
        assert_eq!(
            parsed[1].img.as_deref(),
            Some("https://example.com/demo.png")
        );
        assert_eq!(parsed[2].start_sec, 3723.0);
        assert_eq!(parsed[2].title, "Outro");
    }

    #[test]
    fn parses_podcasting_2_0_chapters_json_and_filters_hidden_toc() {
        let json = r#"{
            "version": "1.2.0",
            "chapters": [
                { "startTime": 120.5, "title": "Main Topic", "url": "https://example.com/topic" },
                { "startTime": 60, "title": "Ad Read", "toc": false },
                { "startTime": 0, "title": "Welcome", "img": "https://example.com/intro.jpg" }
            ]
        }"#;
        let chapters = parse_podcast_chapters_json(json).unwrap();
        assert_eq!(chapters.len(), 2);
        assert_eq!(chapters[0].start_sec, 0.0);
        assert_eq!(chapters[0].title, "Welcome");
        assert_eq!(
            chapters[0].img.as_deref(),
            Some("https://example.com/intro.jpg")
        );
        assert_eq!(chapters[1].start_sec, 120.5);
        assert_eq!(chapters[1].title, "Main Topic");
        assert_eq!(
            chapters[1].url.as_deref(),
            Some("https://example.com/topic")
        );
    }

    #[test]
    fn group_transcript_cues_handles_cjk_spacing_and_deduplicates_consecutive_cues() {
        let cues = vec![
            PodcastTranscriptCue {
                start_sec: 0.0,
                end_sec: 0.5,
                speaker: None,
                text: "   ".into(),
            },
            PodcastTranscriptCue {
                start_sec: 1.0,
                end_sec: 2.5,
                speaker: Some("Host".into()),
                text: "欢迎收听".into(),
            },
            // Consecutive duplicate extends active end_sec to 4.2.
            PodcastTranscriptCue {
                start_sec: 2.6,
                end_sec: 4.2,
                speaker: Some("Host".into()),
                text: "欢迎收听".into(),
            },
            // Gap is 5.0 - 4.2 = 0.8s < 2.0s.
            PodcastTranscriptCue {
                start_sec: 5.0,
                end_sec: 6.5,
                speaker: Some("Host".into()),
                text: "本期Papr".into(),
            },
            PodcastTranscriptCue {
                start_sec: 6.8,
                end_sec: 8.0,
                speaker: Some("Host".into()),
                text: "播客".into(),
            },
        ];

        let grouped = group_transcript_cues(&cues);
        assert_eq!(grouped.len(), 1);
        assert_eq!(grouped[0].start_sec, 1.0);
        assert_eq!(grouped[0].end_sec, 8.0);
        assert_eq!(grouped[0].speaker.as_deref(), Some("Host"));
        assert_eq!(grouped[0].text, "欢迎收听本期Papr 播客");
    }

    #[test]
    fn group_transcript_cues_respects_soft_and_hard_limits() {
        // Soft char limit (220) breaks on sentence punctuation.
        let soft_sentence = format!("{}.", "x".repeat(219));
        let soft_cues = vec![
            PodcastTranscriptCue {
                start_sec: 0.0,
                end_sec: 2.0,
                speaker: None,
                text: soft_sentence.clone(),
            },
            PodcastTranscriptCue {
                start_sec: 2.5,
                end_sec: 4.0,
                speaker: None,
                text: "Next block.".into(),
            },
        ];
        let soft_grouped = group_transcript_cues(&soft_cues);
        assert_eq!(soft_grouped.len(), 2);
        assert_eq!(soft_grouped[0].text, soft_sentence);
        assert_eq!(soft_grouped[1].text, "Next block.");

        // Hard char limit (440) breaks without sentence punctuation, while staying merged past 220.
        let part1 = "a".repeat(230);
        let part2 = "b".repeat(215);
        let hard_cues = vec![
            PodcastTranscriptCue {
                start_sec: 0.0,
                end_sec: 1.0,
                speaker: None,
                text: part1.clone(),
            },
            PodcastTranscriptCue {
                start_sec: 1.2,
                end_sec: 2.0,
                speaker: None,
                text: part2.clone(),
            },
            PodcastTranscriptCue {
                start_sec: 2.2,
                end_sec: 3.0,
                speaker: None,
                text: "tail".into(),
            },
        ];
        let hard_grouped = group_transcript_cues(&hard_cues);
        assert_eq!(hard_grouped.len(), 2);
        assert_eq!(hard_grouped[0].text, format!("{part1} {part2}"));
        assert_eq!(hard_grouped[1].text, "tail");

        // Soft duration (30.0s) breaks on sentence end; hard duration (55.0s) breaks without it.
        let dur_cues = vec![
            PodcastTranscriptCue {
                start_sec: 0.0,
                end_sec: 29.5,
                speaker: None,
                text: "Done here.".into(),
            },
            PodcastTranscriptCue {
                start_sec: 30.0,
                end_sec: 84.5,
                speaker: None,
                text: "Running long without punct".into(),
            },
            PodcastTranscriptCue {
                start_sec: 85.0,
                end_sec: 86.0,
                speaker: None,
                text: "Hard duration break".into(),
            },
        ];
        let dur_grouped = group_transcript_cues(&dur_cues);
        assert_eq!(dur_grouped.len(), 3);
        assert_eq!(dur_grouped[0].start_sec, 0.0);
        assert_eq!(dur_grouped[1].start_sec, 30.0);
        assert_eq!(dur_grouped[2].start_sec, 85.0);
    }

    #[test]
    fn group_transcript_cues_handles_speaker_changes_and_vtt_speaker_inheritance() {
        let cues = vec![
            PodcastTranscriptCue {
                start_sec: 0.0,
                end_sec: 1.5,
                speaker: Some("Alice".into()),
                text: "Hello everyone".into(),
            },
            // Omitted speaker within < 2.0s inherits Alice.
            PodcastTranscriptCue {
                start_sec: 2.0,
                end_sec: 3.5,
                speaker: None,
                text: "welcome back.".into(),
            },
            // Explicit speaker change breaks immediately.
            PodcastTranscriptCue {
                start_sec: 3.8,
                end_sec: 5.0,
                speaker: Some("Bob".into()),
                text: "Thanks Alice.".into(),
            },
            // Long pause (>= 2.0s) with omitted speaker starts a new speakerless block.
            PodcastTranscriptCue {
                start_sec: 7.5,
                end_sec: 9.0,
                speaker: None,
                text: "Narrator note.".into(),
            },
            // Speaker appearing after None breaks into a new block.
            PodcastTranscriptCue {
                start_sec: 9.2,
                end_sec: 10.5,
                speaker: Some("Alice".into()),
                text: "Let's dive in.".into(),
            },
        ];

        let grouped = group_transcript_cues(&cues);
        assert_eq!(grouped.len(), 4);
        assert_eq!(grouped[0].speaker.as_deref(), Some("Alice"));
        assert_eq!(grouped[0].start_sec, 0.0);
        assert_eq!(grouped[0].end_sec, 3.5);
        assert_eq!(grouped[0].text, "Hello everyone welcome back.");

        assert_eq!(grouped[1].speaker.as_deref(), Some("Bob"));
        assert_eq!(grouped[1].text, "Thanks Alice.");

        assert_eq!(grouped[2].speaker, None);
        assert_eq!(grouped[2].text, "Narrator note.");

        assert_eq!(grouped[3].speaker.as_deref(), Some("Alice"));
        assert_eq!(grouped[3].text, "Let's dive in.");
    }
}

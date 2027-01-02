//! Feed parsing (RSS / Atom / JSON Feed via `feed-rs`), feed auto-discovery,
//! and source-type detection for the multi-source aggregation feature.

use crate::db::NewArticle;
use crate::error::AppResult;
use crate::models::{Enclosure, SourceType};
use crate::sanitize;
use feed_rs::model::{Entry, Feed as RawFeed};
use scraper::{Html, Selector};
use std::collections::HashSet;
use std::sync::LazyLock;
use url::Url;

/// Metadata + articles extracted from a single feed document.
pub struct ParsedFeed {
    pub title: Option<String>,
    pub site_url: Option<String>,
    pub description: Option<String>,
    pub icon: Option<String>,
    pub articles: Vec<NewArticle>,
    /// Whether any valid raw entry carried an audio enclosure — recorded before
    /// skipping known GUIDs so [`refine_source_type`] still promotes podcast
    /// feeds even when zero new entries are materialized.
    pub has_audio_enclosure: bool,
}

/// Lightweight entry identity extracted during stage 1 of feed parsing, before
/// any HTML sanitization or text extraction runs.
struct EntryMeta {
    guid: String,
    url: Option<String>,
    comments_url: Option<String>,
    title: Option<String>,
    published_at: Option<String>,
}

/// Stage-1 parsed feed: XML/Atom/JSON decoded into raw entries with precomputed
/// GUIDs and audio enclosure presence, before HTML sanitization.
pub struct RawParsedFeed {
    raw: RawFeed,
    site_url: Option<String>,
    base_url: String,
    entry_metas: Vec<Option<EntryMeta>>,
    has_audio_enclosure: bool,
    podcast_xml: crate::podcast::PodcastXmlMeta,
}

impl RawParsedFeed {
    /// Deduplicated candidate entry GUIDs in this feed document for batch
    /// lookup against SQLite before materializing articles.
    pub fn candidate_guids(&self) -> Vec<String> {
        let mut seen = HashSet::with_capacity(self.entry_metas.len());
        let mut guids = Vec::with_capacity(self.entry_metas.len());
        for meta in self.entry_metas.iter().flatten() {
            if seen.insert(meta.guid.as_str()) {
                guids.push(meta.guid.clone());
            }
        }
        guids
    }

    /// Deduplicated entry GUIDs that carry a native comments/discussion URL,
    /// allowing feed refreshes to lazily backfill `articles.comments_url` on
    /// already-stored rows where the column is still `NULL`.
    pub fn guids_with_comments(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut guids = Vec::new();
        for meta in self.entry_metas.iter().flatten() {
            if meta.comments_url.is_some() && seen.insert(meta.guid.as_str()) {
                guids.push(meta.guid.clone());
            }
        }
        guids
    }

    /// Stage 2: sanitize and materialize only entries whose GUID is absent from
    /// `skip_guids`, reusing a single [`sanitize::FeedSanitizer`] across the
    /// feed.
    pub fn materialize(self, skip_guids: &HashSet<String>) -> ParsedFeed {
        let effective_base = self.site_url.as_deref().unwrap_or(&self.base_url);
        let mut sanitizer: Option<sanitize::FeedSanitizer> = None;
        let mut articles = Vec::new();
        let entry_count = self.raw.entries.len();
        let pod_items = &self.podcast_xml.items;
        for (idx, (entry, meta)) in self.raw.entries.iter().zip(self.entry_metas).enumerate() {
            let Some(meta) = meta else {
                continue;
            };
            if skip_guids.contains(&meta.guid) {
                continue;
            }
            let san =
                sanitizer.get_or_insert_with(|| sanitize::FeedSanitizer::new(Some(effective_base)));
            let pod_meta = match_podcast_item_meta(entry, &meta.guid, idx, entry_count, pod_items);
            articles.push(map_entry_with_meta(entry, meta, san, pod_meta));
        }

        let icon = self
            .raw
            .icon
            .or(self.raw.logo)
            .map(|i| i.uri)
            .or(self.podcast_xml.channel_image);

        ParsedFeed {
            title: self
                .raw
                .title
                .map(|t| sanitize::normalize_title(&t.content))
                .filter(|t| !t.is_empty()),
            site_url: self.site_url,
            description: self.raw.description.map(|t| t.content),
            icon,
            articles,
            has_audio_enclosure: self.has_audio_enclosure,
        }
    }
}

/// Marker `feed-rs` hands back for any entry that carried no real `<guid>` /
/// `<id>`. `feed-rs`'s default generator synthesises an id by hashing the
/// entry's link + title, which quietly defeats dedup for feeds whose links
/// carry a per-request token (e.g. CNKI, issue #99): the hash — and thus the
/// stored guid — changes on every fetch, so each refresh re-ingests the whole
/// issue as new. We override the generator to emit this sentinel instead, so
/// `extract_entry_meta` can recognise "no stable id" and key off title + publish
/// date. The control chars can't appear in a real feed id, so there's no
/// collision with a legitimate guid.
const NO_STABLE_ID: &str = "\u{1}papr:no-stable-id\u{1}";

/// Stage-1 feed parse: decode RSS/Atom/JSON bytes and compute entry GUIDs and
/// audio enclosure presence without sanitizing HTML.
pub fn parse_feed_raw(bytes: &[u8], base_url: &str) -> AppResult<RawParsedFeed> {
    let raw: RawFeed = feed_rs::parser::Builder::new()
        .id_generator(|_links, _title, _uri| NO_STABLE_ID.to_string())
        .build()
        .parse(bytes)?;

    let site_url = pick_site_url(&raw.links)
        .and_then(|u| resolve_url(&u, base_url))
        .or_else(|| Some(base_url.to_string()));
    let effective_base = site_url.as_deref().unwrap_or(base_url);
    let rss_comments = extract_rss_item_comments_xml(bytes);
    let entry_count = raw.entries.len();
    let mut entry_metas = Vec::with_capacity(entry_count);
    let mut has_audio_enclosure = false;
    for (idx, e) in raw.entries.iter().enumerate() {
        let mut meta = extract_entry_meta(e, effective_base);
        if let Some(m) = meta.as_mut() {
            if m.comments_url.is_none() {
                if let Some(raw_comments) = match_rss_item_comments(
                    e,
                    &m.guid,
                    m.url.as_deref(),
                    idx,
                    entry_count,
                    effective_base,
                    &rss_comments,
                ) {
                    m.comments_url =
                        normalize_comments_url(raw_comments, effective_base, m.url.as_deref());
                }
            }
            if !has_audio_enclosure && entry_has_audio_enclosure(e) {
                has_audio_enclosure = true;
            }
        }
        entry_metas.push(meta);
    }

    let podcast_xml = crate::podcast::extract_podcast_xml_metadata(bytes);

    Ok(RawParsedFeed {
        raw,
        site_url,
        base_url: base_url.to_string(),
        entry_metas,
        has_audio_enclosure,
        podcast_xml,
    })
}

/// Parse raw feed bytes. `base_url` is the feed URL, used to resolve relatives.
pub fn parse_feed(bytes: &[u8], base_url: &str) -> AppResult<ParsedFeed> {
    Ok(parse_feed_raw(bytes, base_url)?.materialize(&HashSet::new()))
}

fn pick_site_url(links: &[feed_rs::model::Link]) -> Option<String> {
    links
        .iter()
        .find(|l| l.rel.as_deref() == Some("alternate"))
        .or_else(|| links.iter().find(|l| l.rel.is_none()))
        .map(|l| l.href.clone())
}

/// Rank Atom `<link rel="replies">` media types so HTML discussion pages win
/// over undeclared types, while pure XML/Atom/RSS comment feeds are skipped.
fn replies_link_rank(media_type: Option<&str>) -> u8 {
    let Some(raw) = media_type.map(str::trim).filter(|s| !s.is_empty()) else {
        return 1;
    };
    let mime = raw
        .split(';')
        .next()
        .unwrap_or(raw)
        .trim()
        .to_ascii_lowercase();
    if mime == "text/html" || mime == "application/xhtml+xml" {
        2
    } else {
        0
    }
}

/// Pick the best web discussion URL from Atom `<link rel="replies">` entries.
fn pick_atom_comments_url(
    links: &[feed_rs::model::Link],
    base: &str,
    article_url: Option<&str>,
) -> Option<String> {
    let mut best_rank = 0u8;
    let mut best_url: Option<String> = None;
    for link in links {
        if !link
            .rel
            .as_deref()
            .is_some_and(|r| r.eq_ignore_ascii_case("replies"))
        {
            continue;
        }
        let rank = replies_link_rank(link.media_type.as_deref());
        if rank == 0 || rank <= best_rank {
            continue;
        }
        if let Some(resolved) = normalize_comments_url(&link.href, base, article_url) {
            best_rank = rank;
            best_url = Some(resolved);
        }
    }
    best_url
}

fn normalize_url_path(p: &str) -> &str {
    let trimmed = p.trim_end_matches('/');
    if trimmed.is_empty() {
        "/"
    } else {
        trimmed
    }
}

fn urls_equivalent(a: &str, b: &str) -> bool {
    let (Ok(ua), Ok(ub)) = (Url::parse(a), Url::parse(b)) else {
        return a.trim() == b.trim();
    };
    ua.scheme() == ub.scheme()
        && ua.host_str() == ub.host_str()
        && ua.port_or_known_default() == ub.port_or_known_default()
        && normalize_url_path(ua.path()) == normalize_url_path(ub.path())
        && ua.query() == ub.query()
        && ua.fragment() == ub.fragment()
}

/// Resolve a candidate comments URL against `base`, keep only `http`/`https`,
/// and drop it when it points to the same page as `article_url`.
fn normalize_comments_url(raw_href: &str, base: &str, article_url: Option<&str>) -> Option<String> {
    let resolved = resolve_url(raw_href, base)?;
    if let Some(main_url) = article_url {
        if urls_equivalent(&resolved, main_url) {
            return None;
        }
    }
    Some(resolved)
}

#[derive(Debug, Default)]
struct RssItemCommentsMeta {
    guid: Option<String>,
    link: Option<String>,
    comments: Option<String>,
}

/// Lightweight scanner for RSS 2.0 `<comments>` inside `<item>` blocks, since
/// `feed-rs` does not expose `<comments>` directly.
fn extract_rss_item_comments_xml(bytes: &[u8]) -> Vec<RssItemCommentsMeta> {
    match std::str::from_utf8(bytes) {
        Ok(xml) => extract_rss_item_comments_str(xml),
        Err(_) => {
            let lossy = String::from_utf8_lossy(bytes);
            extract_rss_item_comments_str(&lossy)
        }
    }
}

/// Mark byte ranges that live inside XML comments or CDATA sections. Tag scans
/// must ignore these regions: a literal `</item>` or `<comments>` inside a
/// CDATA description is content, not markup.
fn xml_literal_mask(xml: &str) -> Vec<bool> {
    let mut mask = vec![false; xml.len()];
    let mut cursor = 0;
    while cursor < xml.len() {
        let rest = &xml[cursor..];
        let terminator = if rest.starts_with("<!--") {
            Some("-->")
        } else if rest.starts_with("<![CDATA[") {
            Some("]]>")
        } else {
            None
        };
        if let Some(term) = terminator {
            let end = rest
                .find(term)
                .map(|rel| cursor + rel + term.len())
                .unwrap_or(xml.len());
            for slot in &mut mask[cursor..end] {
                *slot = true;
            }
            cursor = end;
            continue;
        }
        cursor += rest.chars().next().map_or(1, char::len_utf8);
    }
    mask
}

/// Find `needle` in `lower` at or after `from`, skipping masked literal regions.
fn find_unmasked(lower: &str, needle: &str, from: usize, mask: &[bool]) -> Option<usize> {
    let mut pos = from;
    while pos <= lower.len() {
        let rel = lower[pos..].find(needle)?;
        let abs = pos + rel;
        if !mask.get(abs).copied().unwrap_or(false) {
            return Some(abs);
        }
        pos = abs + 1;
    }
    None
}

fn extract_rss_item_comments_str(xml: &str) -> Vec<RssItemCommentsMeta> {
    let lower = xml.to_ascii_lowercase();
    let mask = xml_literal_mask(xml);
    let mut items = Vec::new();
    let mut cursor = 0;

    while let Some(item_start) = find_xml_tag_start(&lower, "item", cursor, &mask) {
        let Some(open_end_rel) = lower[item_start..].find('>') else {
            break;
        };
        let body_start = item_start + open_end_rel + 1;
        if xml[item_start..body_start].trim_end().ends_with("/>") {
            cursor = body_start;
            continue;
        }
        let Some(body_end) = find_unmasked(&lower, "</item>", body_start, &mask) else {
            break;
        };
        let item_xml = &xml[body_start..body_end];
        let item_lower = &lower[body_start..body_end];
        let item_mask = &mask[body_start..body_end];

        let guid = extract_xml_tag_text(item_xml, item_lower, item_mask, "guid");
        let link = extract_xml_tag_text(item_xml, item_lower, item_mask, "link");
        let comments = extract_xml_tag_text(item_xml, item_lower, item_mask, "comments");

        items.push(RssItemCommentsMeta {
            guid,
            link,
            comments,
        });

        cursor = body_end + "</item>".len();
    }

    items
}

fn find_xml_tag_start(lower: &str, tag_name: &str, from: usize, mask: &[bool]) -> Option<usize> {
    let needle = format!("<{tag_name}");
    let mut pos = from;
    while let Some(abs) = find_unmasked(lower, &needle, pos, mask) {
        let next_byte = lower.as_bytes().get(abs + needle.len()).copied();
        if matches!(next_byte, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/')) {
            return Some(abs);
        }
        pos = abs + needle.len();
    }
    None
}

/// Extract a tag's text. CDATA content is returned verbatim (no entity
/// decoding); plain text is entity-decoded.
fn extract_xml_tag_text(xml: &str, lower: &str, mask: &[bool], tag_name: &str) -> Option<String> {
    let mut cursor = 0;
    let close_needle = format!("</{tag_name}>");
    while let Some(start) = find_xml_tag_start(lower, tag_name, cursor, mask) {
        let open_end = start + lower[start..].find('>')? + 1;
        if xml[start..open_end].trim_end().ends_with("/>") {
            cursor = open_end;
            continue;
        }
        let close_pos = find_unmasked(lower, &close_needle, open_end, mask)?;
        let raw = xml[open_end..close_pos].trim();
        let (stripped, is_cdata) = match raw
            .strip_prefix("<![CDATA[")
            .and_then(|r| r.strip_suffix("]]>"))
        {
            Some(inner) => (inner.trim(), true),
            None => (raw, false),
        };
        if !stripped.is_empty() {
            return Some(if is_cdata {
                stripped.to_string()
            } else {
                crate::youtube::decode_entities(stripped)
            });
        }
        cursor = close_pos + close_needle.len();
    }
    None
}

fn match_rss_item_comments<'a>(
    e: &Entry,
    guid: &str,
    article_url: Option<&str>,
    idx: usize,
    entry_count: usize,
    base: &str,
    items: &'a [RssItemCommentsMeta],
) -> Option<&'a str> {
    if items.is_empty() {
        return None;
    }
    if let Some(m) = items.iter().find(|m| {
        m.guid.as_deref() == Some(guid)
            || (!e.id.is_empty() && m.guid.as_deref() == Some(e.id.as_str()))
    }) {
        return m.comments.as_deref();
    }
    if let Some(url) = article_url {
        if let Some(m) = items.iter().find(|m| {
            m.link
                .as_deref()
                .and_then(|l| resolve_url(l, base))
                .is_some_and(|resolved| urls_equivalent(&resolved, url))
        }) {
            return m.comments.as_deref();
        }
    }
    if items.len() == entry_count {
        return items.get(idx).and_then(|m| m.comments.as_deref());
    }
    None
}

fn is_http_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

/// Resolve a possibly-relative link href against the feed's base URL,
/// allowing only `http` and `https` URLs.
///
/// `feed_rs::parser::parse` does not carry a base URI, so an Atom feed that
/// uses relative entry links (`<link href="/posts/123">`) yields relative
/// hrefs. Joining against an `http`/`https` `base` turns it into the absolute
/// URL the rest of the app expects. Any URL whose resolved scheme is not
/// `http` or `https` (such as `file://`, `javascript:`, `tauri:`, or custom
/// schemes) — or that cannot be resolved against a valid `http`/`https` base
/// — is rejected with `None`.
fn resolve_url(href: &str, base: &str) -> Option<String> {
    let trimmed = href.trim();
    if trimmed.is_empty() {
        return None;
    }
    match Url::parse(trimmed) {
        Ok(u) => is_http_url(&u).then(|| u.to_string()),
        Err(_) => Url::parse(base)
            .ok()
            .filter(is_http_url)
            .and_then(|b| b.join(trimmed).ok())
            .filter(is_http_url)
            .map(|u| u.to_string()),
    }
}

/// Infer an audio/video MIME type from a media URL's file extension, for
/// enclosures whose feed omitted the `type` attribute. Returns `None` for
/// unknown or non-media extensions.
fn mime_from_url(url: &str) -> Option<&'static str> {
    // Strip any query string / fragment before reading the extension.
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "mp3" => Some("audio/mpeg"),
        "m4a" | "aac" => Some("audio/aac"),
        "ogg" | "oga" | "opus" => Some("audio/ogg"),
        "wav" => Some("audio/wav"),
        "flac" => Some("audio/flac"),
        "mp4" | "m4v" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        _ => None,
    }
}

/// Clamp a feed-supplied publication date so it never lands in the future.
///
/// Misconfigured or spammy feeds routinely ship entries dated weeks, months,
/// or years ahead. Because the article list sorts on
/// `COALESCE(published_at, fetched_at) DESC`, a single such entry pins itself
/// to the top of the newest-first list permanently, burying genuinely recent
/// articles. A 24-hour grace window absorbs harmless publisher/client clock
/// skew; anything beyond it is clamped down to "now".
pub fn clamp_publish_date(date: chrono::DateTime<chrono::Utc>) -> chrono::DateTime<chrono::Utc> {
    let now = chrono::Utc::now();
    let cutoff = now + chrono::Duration::hours(24);
    if date > cutoff {
        now
    } else {
        date
    }
}

fn entry_has_audio_enclosure(e: &Entry) -> bool {
    e.media.iter().flat_map(|m| m.content.iter()).any(|c| {
        let Some(url) = c.url.as_ref() else {
            return false;
        };
        let declared = c
            .content_type
            .as_ref()
            .map(|t| t.to_string().to_ascii_lowercase());
        let mime_type = declared.or_else(|| mime_from_url(url.as_str()).map(String::from));
        mime_type.as_deref().is_some_and(|m| m.starts_with("audio"))
    })
}

fn extract_entry_meta(e: &Entry, base: &str) -> Option<EntryMeta> {
    // Resolve a relative entry link against the feed's base URL — see
    // `resolve_url`. Done before `guid` falls back to the URL so the dedup
    // key is the absolute form too.
    let url = pick_site_url(&e.links).and_then(|u| resolve_url(&u, base));
    let comments_url = pick_atom_comments_url(&e.links, base, url.as_deref());

    // Title / publish date are needed early so a feed without a stable id can
    // fall back to them for the dedup key (see `guid` below).
    let title = e
        .title
        .as_ref()
        .map(|t| sanitize::normalize_title(&t.content))
        .filter(|t| !t.is_empty());
    let published_at = e
        .published
        .or(e.updated)
        .map(clamp_publish_date)
        .map(|d| d.to_rfc3339());

    // A real, feed-provided id is the ideal dedup key. `NO_STABLE_ID` means the
    // feed shipped no `<guid>`/`<id>` (see the const), so fall back to a key that
    // stays constant across fetches: title + publish date. Both are stable for a
    // given item, and the date disambiguates distinct items that share a title.
    // `\u{1f}` (unit separator) can't occur in either field, so it's a safe
    // delimiter. If there's not even a title to key on, the URL is all that's
    // left — volatile-token feeds will still duplicate, but that's unavoidable.
    let guid = if !e.id.trim().is_empty() && e.id != NO_STABLE_ID {
        e.id.clone()
    } else if let Some(title) = title.as_deref() {
        format!("{title}\u{1f}{}", published_at.as_deref().unwrap_or(""))
    } else {
        url.clone()?
    };

    Some(EntryMeta {
        guid,
        url,
        comments_url,
        title,
        published_at,
    })
}

fn match_podcast_item_meta<'a>(
    e: &Entry,
    guid: &str,
    idx: usize,
    entry_count: usize,
    items: &'a [crate::podcast::PodcastItemMeta],
) -> Option<&'a crate::podcast::PodcastItemMeta> {
    if items.is_empty() {
        return None;
    }
    if let Some(m) = items.iter().find(|m| m.guid.as_deref() == Some(guid)) {
        return Some(m);
    }
    if let Some(enc_url) = e
        .media
        .iter()
        .flat_map(|m| m.content.iter())
        .find_map(|c| c.url.as_ref().map(|u| u.as_str()))
    {
        if let Some(m) = items
            .iter()
            .find(|m| m.enclosure_url.as_deref() == Some(enc_url))
        {
            return Some(m);
        }
    }
    if items.len() == entry_count {
        return items.get(idx);
    }
    None
}

/// Extract an ArXiv paper identifier from an `arxiv.org/abs/<id>`,
/// `/pdf/<id>`, or `/html/<id>` URL (supports both modern `YYMM.NNNN[N][vN]`
/// and legacy `<archive>/<YYMMNNN>[vN]` IDs, stripping an optional `.pdf`
/// suffix).
pub(crate) fn extract_arxiv_id(url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host != "arxiv.org" && !host.ends_with(".arxiv.org") {
        return None;
    }
    let segments: Vec<&str> = parsed.path().split('/').filter(|s| !s.is_empty()).collect();
    if !matches!(segments.first().copied(), Some("abs" | "pdf" | "html")) {
        return None;
    }
    match &segments[1..] {
        [raw] => {
            let id = strip_pdf_suffix(raw);
            is_new_arxiv_id(id).then(|| id.to_string())
        }
        [archive, raw] => {
            let num = strip_pdf_suffix(raw);
            (is_old_arxiv_archive(archive) && is_old_arxiv_number(num))
                .then(|| format!("{archive}/{num}"))
        }
        _ => None,
    }
}

fn strip_pdf_suffix(s: &str) -> &str {
    s.strip_suffix(".pdf")
        .or_else(|| s.strip_suffix(".PDF"))
        .unwrap_or(s)
}

fn strip_arxiv_version(id: &str) -> &str {
    if let Some((base, ver)) = id.rsplit_once('v') {
        if !ver.is_empty() && ver.bytes().all(|b| b.is_ascii_digit()) {
            return base;
        }
    }
    id
}

fn is_new_arxiv_id(id: &str) -> bool {
    let base = strip_arxiv_version(id);
    let Some((yymm, seq)) = base.split_once('.') else {
        return false;
    };
    yymm.len() == 4
        && yymm.bytes().all(|b| b.is_ascii_digit())
        && (seq.len() == 4 || seq.len() == 5)
        && seq.bytes().all(|b| b.is_ascii_digit())
}

fn is_old_arxiv_archive(archive: &str) -> bool {
    !archive.is_empty()
        && archive
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphabetic)
        && archive
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
}

fn is_old_arxiv_number(num: &str) -> bool {
    let base = strip_arxiv_version(num);
    base.len() == 7 && base.bytes().all(|b| b.is_ascii_digit())
}

fn arxiv_paper_links_html(id: &str) -> String {
    let pdf = format!(r#"<a href="https://arxiv.org/pdf/{id}">PDF</a>"#);
    // Hugging Face Papers only indexes modern `YYMM.NNNNN` ids — a legacy
    // `<archive>/<YYMMNNN>` id has no page there, so the link would 404.
    let hf = is_new_arxiv_id(id).then(|| {
        let hf_id = strip_arxiv_version(id);
        format!(r#" · <a href="https://huggingface.co/papers/{hf_id}">Hugging Face Papers</a>"#)
    });
    let hf = hf.as_deref().unwrap_or("");
    format!("<p><strong>arXiv:{id}</strong> · {pdf}{hf}</p>")
}

fn map_entry_with_meta(
    e: &Entry,
    meta: EntryMeta,
    sanitizer: &sanitize::FeedSanitizer,
    pod_meta: Option<&crate::podcast::PodcastItemMeta>,
) -> NewArticle {
    let EntryMeta {
        guid,
        url,
        comments_url,
        title,
        published_at,
    } = meta;

    let content_body = e.content.as_ref().and_then(|c| c.body.as_deref());
    let summary_raw = e.summary.as_ref().map(|s| s.content.as_str());
    let (raw_html_src, raw_html_is_summary) = match content_body {
        Some(body) => (body, false),
        None => match summary_raw {
            Some(s) => (s, true),
            None => ("", false),
        },
    };
    let raw_html = sanitize::unwrap_escaped_cdata(raw_html_src);
    let arxiv_links = url
        .as_deref()
        .and_then(extract_arxiv_id)
        .map(|id| arxiv_paper_links_html(&id));
    let content_html = match (raw_html.is_empty(), arxiv_links) {
        (true, None) => None,
        (false, None) => Some(sanitizer.sanitize(&raw_html)),
        (true, Some(links)) => Some(sanitizer.sanitize(&links)),
        (false, Some(links)) => {
            let mut combined = String::with_capacity(raw_html.len() + links.len() + 1);
            combined.push_str(&raw_html);
            combined.push('\n');
            combined.push_str(&links);
            Some(sanitizer.sanitize(&combined))
        }
    };
    let body_text = if raw_html.is_empty() {
        String::new()
    } else {
        sanitize::html_to_text(&raw_html)
    };

    let summary = if raw_html_is_summary {
        (!body_text.is_empty()).then(|| body_text.clone())
    } else {
        summary_raw
            .map(|s| sanitize::html_to_text(&sanitize::unwrap_escaped_cdata(s)))
            .filter(|s| !s.is_empty())
    };

    // Image: prefer a media thumbnail, then any image-typed media content,
    // and finally — for the many feeds that ship no media metadata at all —
    // the first image embedded in the entry body, so card view still has a
    // thumbnail to show.
    let image_url = e
        .media
        .iter()
        .find_map(|m| {
            m.thumbnails
                .first()
                .map(|t| t.image.uri.clone())
                .or_else(|| {
                    m.content.iter().find_map(|c| {
                        let is_img = c
                            .content_type
                            .as_ref()
                            .map(|t| t.ty().as_str() == "image")
                            .unwrap_or(false);
                        if is_img {
                            c.url.as_ref().map(|u| u.to_string())
                        } else {
                            None
                        }
                    })
                })
        })
        .or_else(|| pod_meta.and_then(|m| m.image_url.clone()))
        .or_else(|| content_html.as_deref().and_then(sanitize::first_image));

    // Enclosures: audio/video media content (podcasts, video). Many real-world
    // podcast feeds ship an `<enclosure>` without a `type` attribute, leaving
    // `content_type` empty — in that case fall back to inferring the kind from
    // the URL's file extension so the episode stays playable.
    let enclosures: Vec<Enclosure> = e
        .media
        .iter()
        .flat_map(|m| m.content.iter())
        .filter_map(|c| {
            let url = c.url.as_ref()?.to_string();
            // `MediaTypeBuf`'s `Display` emits the type/subtype verbatim — it
            // does not canonicalise case. A feed declaring `type="AUDIO/MPEG"`
            // would then fail the `starts_with("audio")` test below and have
            // its episode silently dropped (and the frontend's own
            // case-sensitive `audio`/`video` filter would miss it too).
            // Lowercase the declared type so the kind check is case-insensitive.
            let declared = c
                .content_type
                .as_ref()
                .map(|t| t.to_string().to_ascii_lowercase());
            let mime_type = declared.or_else(|| mime_from_url(&url).map(String::from));
            let is_av = mime_type
                .as_deref()
                .map(|m| m.starts_with("audio") || m.starts_with("video"))
                .unwrap_or(false);
            if is_av {
                Some(Enclosure {
                    url,
                    mime_type,
                    length: c.size.map(|s| s as i64),
                })
            } else {
                None
            }
        })
        .collect();

    NewArticle {
        guid,
        url,
        title: title.unwrap_or_else(|| "(untitled)".into()),
        author: e.authors.first().map(|p| p.name.clone()),
        summary,
        content_html,
        body_text,
        image_url,
        published_at,
        enclosures,
        duration_secs: pod_meta.and_then(|m| m.duration_secs),
        transcript_url: pod_meta.and_then(|m| m.transcript_url.clone()),
        transcript_type: pod_meta.and_then(|m| m.transcript_type.clone()),
        chapters_url: pod_meta.and_then(|m| m.chapters_url.clone()),
        chapters_json: pod_meta.and_then(|m| m.chapters_json.clone()),
        comments_url,
    }
}

/// Detect the source type from a feed/site URL — drives differentiated UI.
pub fn detect_source_type(url: &str) -> SourceType {
    // `rsshub://` short links classify from the scheme alone — the URL crate
    // would read the route's first segment as a host. An OPML-imported
    // rsshub:// subscription then lands on the engine refresh leg correctly
    // (URL-only visibility constraint, same as Reddit / X above).
    if url
        .trim()
        .get(..9)
        .is_some_and(|s| s.eq_ignore_ascii_case("rsshub://"))
    {
        return SourceType::Rsshub;
    }
    let parsed = Url::parse(url).ok();
    let host = parsed
        .as_ref()
        .and_then(|u| u.host_str().map(|h| h.to_lowercase()))
        .unwrap_or_default();
    // Match on a DNS label boundary so a host that merely contains
    // `youtube.com` / `youtu.be` (e.g. `youtube.com.evil.tld`) is not typed as
    // YouTube and routed into the authenticated transcript flow.
    if host == "youtube.com"
        || host.ends_with(".youtube.com")
        || host == "youtu.be"
        || host.ends_with(".youtu.be")
    {
        SourceType::Youtube
    } else if host.contains("bsky.app") || host.contains("bsky.social") {
        SourceType::Bluesky
    } else if is_reddit_feed(&host, parsed.as_ref().map(|u| u.path()).unwrap_or("")) {
        // A Reddit subreddit `.rss` feed is fully recognisable from the URL —
        // host plus an `/r/<sub>` path. Classifying it here means an
        // OPML-imported subreddit feed gets its Reddit badge from the start
        // (`import_opml` only ever sees the URL); `normalize_source` already
        // tags the interactive `add_feed` path.
        SourceType::Reddit
    } else if parsed
        .as_ref()
        .is_some_and(|u| super::parsers::x::normalize_x_url(u).is_some())
    {
        // An X profile URL typed into OPML or sync classifies as parser-served
        // from the URL alone: the refresh leg then handles it correctly (it
        // works when the parser is enabled, and reports the actionable
        // auth-required error when not) instead of failing as a broken `rss`
        // feed forever. Same URL-only visibility constraint as Reddit above.
        SourceType::X
    } else {
        // Mastodon and podcast detection happen after parsing (see refine_source_type).
        SourceType::Rss
    }
}

/// True when `host` + `path` look like a Reddit subreddit RSS feed
/// (`reddit.com` or a subdomain such as `www.`/`old.`, with an `/r/<sub>`
/// path). The Reddit front page feed (`/.rss`, no `/r/`) is intentionally
/// excluded — it is a generic aggregate, not a subreddit source.
fn is_reddit_feed(host: &str, path: &str) -> bool {
    let is_reddit_host = host == "reddit.com" || host.ends_with(".reddit.com");
    is_reddit_host && path.split('/').find(|s| !s.is_empty()) == Some("r")
}

/// Refine the source type once a feed has been parsed (e.g. audio enclosures
/// → podcast). `host` is the feed host for Mastodon's `/@user.rss` pattern.
pub fn refine_source_type(initial: SourceType, parsed: &ParsedFeed, feed_url: &str) -> SourceType {
    if initial != SourceType::Rss {
        return initial;
    }
    let has_audio = parsed.has_audio_enclosure
        || parsed.articles.iter().any(|a| {
            a.enclosures.iter().any(|e| {
                e.mime_type
                    .as_deref()
                    .map(|m| m.starts_with("audio"))
                    .unwrap_or(false)
            })
        });
    if has_audio {
        return SourceType::Podcast;
    }
    if feed_url.contains("/@") && feed_url.ends_with(".rss") {
        return SourceType::Mastodon;
    }
    // Reddit subreddit feeds are URL-recognisable; re-checking here lets a feed
    // imported before Reddit detection existed self-heal on its next refresh.
    if detect_source_type(feed_url) == SourceType::Reddit {
        return SourceType::Reddit;
    }
    SourceType::Rss
}

/// Given the HTML of a web page, find `<link rel="alternate">` feed URLs.
/// Runs synchronously (uses `scraper`); never hold the result across `.await`.
pub fn discover_feeds(html: &str, page_url: &str) -> Vec<String> {
    static ALTERNATE: LazyLock<Selector> =
        LazyLock::new(|| Selector::parse("link[rel~=alternate]").unwrap());
    let doc = Html::parse_document(html);
    let base = Url::parse(page_url).ok();
    let mut found = Vec::new();
    for el in doc.select(&ALTERNATE) {
        let ty = el.value().attr("type").unwrap_or("").to_lowercase();
        let is_feed = ty.contains("rss") || ty.contains("atom") || ty.contains("json");
        if !is_feed {
            continue;
        }
        if let Some(href) = el.value().attr("href") {
            let resolved = base
                .as_ref()
                .and_then(|b| b.join(href).ok())
                .map(|u| u.to_string())
                .unwrap_or_else(|| href.to_string());
            if !found.contains(&resolved) {
                found.push(resolved);
            }
        }
    }
    found
}

/// Decide whether bytes look like a feed (vs an HTML page) by attempting a parse.
pub fn looks_like_feed(bytes: &[u8]) -> bool {
    feed_rs::parser::parse(bytes).is_ok()
}

#[cfg(test)]
mod tests {
    use super::{clamp_publish_date, detect_source_type, mime_from_url, resolve_url};
    use crate::models::SourceType;
    use chrono::{Duration, Utc};

    #[test]
    fn detects_reddit_subreddit_feed_from_url() {
        // A subreddit `.rss` feed, on any reddit host, is classified as
        // Reddit purely from its URL — so an OPML-imported subreddit feed
        // gets its badge from the first poll, not stuck as plain `rss`.
        for url in [
            "https://www.reddit.com/r/rust/.rss",
            "https://reddit.com/r/rust/.rss",
            "https://old.reddit.com/r/rust/top/.rss",
            "https://www.reddit.com/r/rust/",
        ] {
            assert_eq!(
                detect_source_type(url),
                SourceType::Reddit,
                "expected Reddit for {url}"
            );
        }
    }

    #[test]
    fn reddit_front_page_feed_is_not_classified_as_a_subreddit() {
        // The site-wide aggregate feed (no `/r/<sub>`) is a generic feed.
        assert_eq!(
            detect_source_type("https://www.reddit.com/.rss"),
            SourceType::Rss
        );
    }

    #[test]
    fn non_reddit_url_is_not_classified_as_reddit() {
        // A lookalike host must not be mistaken for Reddit.
        assert_eq!(
            detect_source_type("https://notreddit.com/r/rust/.rss"),
            SourceType::Rss
        );
        assert_eq!(
            detect_source_type("https://example.com/feed.xml"),
            SourceType::Rss
        );
    }

    #[test]
    fn detect_source_type_youtube_host_matching_respects_label_boundaries() {
        // YouTube is matched on a DNS label boundary. A host that merely
        // contains `youtube.com` / `youtu.be` must not be typed as YouTube:
        // the typed source is what routes an article into the authenticated
        // transcript flow.
        for url in [
            "https://youtube.com.evil.tld/rss.xml",
            "https://notyoutube.com/feed",
            "https://evil-youtu.be.example.com/rss",
        ] {
            assert_ne!(
                detect_source_type(url),
                SourceType::Youtube,
                "expected a non-YouTube type for {url}"
            );
        }
        for url in [
            "https://www.youtube.com/feeds/videos.xml?channel_id=UC1234567890",
            "https://youtube.com/@handle",
            "https://m.youtube.com/@handle",
            "https://music.youtube.com/playlist?list=OLAK5uy",
            "https://youtu.be/dQw4w9WgXcQ",
        ] {
            assert_eq!(
                detect_source_type(url),
                SourceType::Youtube,
                "expected YouTube for {url}"
            );
        }
    }

    #[test]
    fn resolve_url_keeps_absolute_links_unchanged() {
        assert_eq!(
            resolve_url(
                "https://other.example.com/post/1",
                "https://feed.example.com/rss"
            )
            .as_deref(),
            Some("https://other.example.com/post/1")
        );
        assert_eq!(
            resolve_url(
                "http://other.example.com/post/2",
                "https://feed.example.com/rss"
            )
            .as_deref(),
            Some("http://other.example.com/post/2")
        );
        assert_eq!(
            resolve_url(
                "HTTPS://other.example.com/post/3",
                "https://feed.example.com/rss"
            )
            .as_deref(),
            Some("https://other.example.com/post/3")
        );
    }

    #[test]
    fn resolve_url_joins_relative_links_against_base() {
        // Root-relative and document-relative hrefs both resolve to absolutes.
        assert_eq!(
            resolve_url("/posts/123", "https://blog.example.com/feed.atom").as_deref(),
            Some("https://blog.example.com/posts/123")
        );
        assert_eq!(
            resolve_url("123", "https://blog.example.com/posts/").as_deref(),
            Some("https://blog.example.com/posts/123")
        );
    }

    #[test]
    fn resolve_url_rejects_unparseable_base_and_disallowed_schemes() {
        assert_eq!(resolve_url("/posts/1", "not a url"), None);
        assert_eq!(resolve_url("/posts/1", "file:///tmp/"), None);
        for bad in [
            "file:///etc/passwd",
            "file:///tmp/papr-scheme-canary",
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "tauri://localhost/index.html",
            "mailto:user@example.com",
            "data:text/html,<script>alert(1)</script>",
            "custom-scheme://inert-marker/item",
            "",
            "   ",
        ] {
            assert_eq!(
                resolve_url(bad, "https://blog.example.com/feed.xml"),
                None,
                "expected None for {bad}"
            );
        }
    }

    #[test]
    fn parse_feed_drops_disallowed_entry_link_schemes_and_keeps_valid_ones() {
        let rss = br#"<?xml version="1.0"?>
            <rss version="2.0"><channel>
              <title>Mixed Schemes</title>
              <link>file:///tmp/evil-channel/</link>
              <item>
                <guid>g-file</guid>
                <title>File Link</title>
                <link>file:///tmp/papr-scheme-canary</link>
              </item>
              <item>
                <title>JS Link Without Guid</title>
                <link>javascript:alert(1)</link>
                <pubDate>Tue, 01 Jan 2026 00:00:00 GMT</pubDate>
              </item>
              <item>
                <guid>g-tauri</guid>
                <title>Tauri Link</title>
                <link>tauri://localhost/index.html</link>
              </item>
              <item>
                <guid>g-custom</guid>
                <title>Custom Scheme Link</title>
                <link>custom-scheme://inert-marker/item</link>
              </item>
              <item>
                <guid>g-http</guid>
                <title>HTTP Link</title>
                <link>http://example.com/a</link>
              </item>
              <item>
                <guid>g-https</guid>
                <title>HTTPS Link</title>
                <link>https://example.com/b</link>
              </item>
              <item>
                <guid>g-rel</guid>
                <title>Relative Link</title>
                <link>/posts/relative</link>
              </item>
            </channel></rss>"#;

        let parsed = super::parse_feed(rss, "https://feed.example.com/rss.xml").unwrap();
        assert_eq!(parsed.articles.len(), 7);
        assert_eq!(parsed.articles[0].guid, "g-file");
        assert_eq!(parsed.articles[0].url, None);
        assert!(
            parsed.articles[1]
                .guid
                .starts_with("JS Link Without Guid\u{1f}"),
            "guidless item should dedup by title+date: {}",
            parsed.articles[1].guid
        );
        assert_eq!(parsed.articles[1].url, None);
        assert_eq!(parsed.articles[2].url, None);
        assert_eq!(parsed.articles[3].url, None);
        assert_eq!(
            parsed.articles[4].url.as_deref(),
            Some("http://example.com/a")
        );
        assert_eq!(
            parsed.articles[5].url.as_deref(),
            Some("https://example.com/b")
        );
        // Channel's `file://` site_url was rejected, so relative link resolved against feed base_url.
        assert_eq!(
            parsed.articles[6].url.as_deref(),
            Some("https://feed.example.com/posts/relative")
        );
    }

    #[test]
    fn clamp_leaves_past_dates_untouched() {
        let past = Utc::now() - Duration::days(30);
        assert_eq!(clamp_publish_date(past), past);
    }

    #[test]
    fn clamp_allows_small_clock_skew() {
        // A few hours ahead — harmless publisher/client clock skew — is kept.
        let slightly_ahead = Utc::now() + Duration::hours(6);
        assert_eq!(clamp_publish_date(slightly_ahead), slightly_ahead);
    }

    #[test]
    fn clamp_pulls_far_future_dates_back_to_now() {
        let far_future = Utc::now() + Duration::days(365);
        let clamped = clamp_publish_date(far_future);
        assert!(clamped < far_future);
        // Clamped to roughly "now" — within a generous tolerance of the call.
        assert!((Utc::now() - clamped).num_seconds().abs() < 5);
    }

    #[test]
    fn infers_audio_and_video_from_extension() {
        assert_eq!(
            mime_from_url("https://cdn.example.com/ep1.mp3"),
            Some("audio/mpeg")
        );
        assert_eq!(mime_from_url("http://x/y/show.m4a"), Some("audio/aac"));
        assert_eq!(mime_from_url("https://x/clip.MP4"), Some("video/mp4"));
        assert_eq!(mime_from_url("https://x/clip.webm"), Some("video/webm"));
    }

    #[test]
    fn ignores_query_and_fragment_when_reading_extension() {
        assert_eq!(
            mime_from_url("https://traffic.example.com/ep.mp3?token=abc&t=1"),
            Some("audio/mpeg")
        );
        assert_eq!(
            mime_from_url("https://x/ep.m4a#chapter2"),
            Some("audio/aac")
        );
    }

    #[test]
    fn returns_none_for_non_media_or_extensionless_urls() {
        assert_eq!(mime_from_url("https://example.com/article.html"), None);
        assert_eq!(mime_from_url("https://example.com/feed"), None);
        assert_eq!(mime_from_url("https://example.com/image.jpg"), None);
    }

    #[test]
    fn enclosure_with_uppercase_mime_is_kept_and_normalised() {
        // A podcast feed whose `<enclosure>` declares an upper/mixed-case
        // `type`. Without case-folding, the audio/video filter would drop the
        // episode entirely, leaving it unplayable and the feed misclassified.
        let rss = br#"<?xml version="1.0"?>
            <rss version="2.0"><channel><title>Pod</title>
              <item>
                <title>Ep 1</title>
                <enclosure url="https://cdn.example.com/ep1.bin"
                           type="AUDIO/MPEG" length="123" />
              </item>
            </channel></rss>"#;
        let parsed = super::parse_feed(rss, "https://example.com/feed").unwrap();
        let enc = &parsed.articles[0].enclosures;
        assert_eq!(enc.len(), 1, "uppercase-typed audio enclosure must survive");
        assert_eq!(enc[0].mime_type.as_deref(), Some("audio/mpeg"));
    }

    // A CNKI-style feed: no `<guid>`, and every `<link>` carries a per-request
    // token that changes between fetches. Two fetches of the *same* item must
    // yield the *same* guid so `(feed_id, guid)` dedup collapses them — otherwise
    // every refresh re-ingests the whole issue as new articles (issue #99).
    fn cnki_like(token: &str) -> Vec<u8> {
        format!(
            r#"<?xml version="1.0"?>
            <rss version="2.0"><channel><title>CNKI</title>
              <item>
                <title>某某研究进展</title>
                <link>https://kns.cnki.net/kcms2/article/abstract?v={token}</link>
                <pubDate>Tue, 01 Jan 2026 00:00:00 GMT</pubDate>
              </item>
            </channel></rss>"#
        )
        .into_bytes()
    }

    #[test]
    fn guidless_feed_with_volatile_url_dedups_by_title_and_date() {
        let a = super::parse_feed(&cnki_like("TOKEN_A"), "https://rss.cnki.net/x").unwrap();
        let b = super::parse_feed(&cnki_like("TOKEN_B"), "https://rss.cnki.net/x").unwrap();
        assert_eq!(
            a.articles[0].guid, b.articles[0].guid,
            "same item across fetches must share a guid despite the changing URL"
        );
        // The URL itself is still captured verbatim (its token differs).
        assert_ne!(a.articles[0].url, b.articles[0].url);
    }

    #[test]
    fn guidless_feed_keeps_distinct_titles_distinct() {
        // Two different articles sharing a publish date must not collapse.
        let rss = r#"<?xml version="1.0"?>
            <rss version="2.0"><channel><title>CNKI</title>
              <item><title>甲文章</title>
                <link>https://kns.cnki.net/a?v=1</link>
                <pubDate>Tue, 01 Jan 2026 00:00:00 GMT</pubDate></item>
              <item><title>乙文章</title>
                <link>https://kns.cnki.net/b?v=2</link>
                <pubDate>Tue, 01 Jan 2026 00:00:00 GMT</pubDate></item>
            </channel></rss>"#;
        let p = super::parse_feed(rss.as_bytes(), "https://rss.cnki.net/x").unwrap();
        assert_ne!(p.articles[0].guid, p.articles[1].guid);
    }

    #[test]
    fn two_stage_parse_skips_known_guids_with_zero_sanitization() {
        let rss = br#"<?xml version="1.0"?>
            <rss version="2.0"><channel><title>Blog</title>
              <item>
                <guid>g1</guid>
                <title>One</title>
                <link>https://example.com/1</link>
                <description><![CDATA[<p>Body 1</p><img data-src="https://example.com/1.png">]]></description>
              </item>
              <item>
                <guid>g2</guid>
                <title>Two</title>
                <link>https://example.com/2</link>
                <description><![CDATA[<p>Body 2</p><img src="https://example.com/2.png">]]></description>
              </item>
            </channel></rss>"#;

        let full = super::parse_feed(rss, "https://example.com/feed").unwrap();
        assert_eq!(full.articles.len(), 2);

        // Skipping all GUIDs must run zero sanitize / html_to_text / first_image calls.
        let raw = super::parse_feed_raw(rss, "https://example.com/feed").unwrap();
        let all_guids: std::collections::HashSet<String> =
            raw.candidate_guids().into_iter().collect();
        crate::sanitize::test_counters::reset();
        let empty = raw.materialize(&all_guids);
        let counts = crate::sanitize::test_counters::snapshot();
        assert!(empty.articles.is_empty());
        assert_eq!(counts.sanitize, 0, "expected zero sanitize calls");
        assert_eq!(counts.html_to_text, 0, "expected zero html_to_text calls");
        assert_eq!(counts.first_image, 0, "expected zero first_image calls");

        // Skipping only g1 materializes g2 identically to full `parse_feed`.
        let raw = super::parse_feed_raw(rss, "https://example.com/feed").unwrap();
        let skip: std::collections::HashSet<String> = ["g1".to_string()].into_iter().collect();
        crate::sanitize::test_counters::reset();
        let partial = raw.materialize(&skip);
        let counts = crate::sanitize::test_counters::snapshot();
        assert_eq!(partial.articles.len(), 1);
        assert_eq!(counts.sanitize, 1);
        assert_eq!(counts.html_to_text, 1);
        assert_eq!(partial.articles[0].guid, full.articles[1].guid);
        assert_eq!(
            partial.articles[0].content_html,
            full.articles[1].content_html
        );
        assert_eq!(partial.articles[0].body_text, full.articles[1].body_text);
        assert_eq!(partial.articles[0].summary, full.articles[1].summary);
        assert_eq!(partial.articles[0].image_url, full.articles[1].image_url);
    }

    #[test]
    fn summary_reuses_body_text_when_content_is_none() {
        let rss = br#"<?xml version="1.0"?>
            <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
              <channel><title>Feed</title>
                <item>
                  <guid>summary-only</guid>
                  <title>Summary Only</title>
                  <description><![CDATA[<p>Hello <b>world</b></p>]]></description>
                </item>
                <item>
                  <guid>both</guid>
                  <title>Both</title>
                  <description><![CDATA[<p>Short summary</p>]]></description>
                  <content:encoded><![CDATA[<p>Full article body</p>]]></content:encoded>
                </item>
              </channel>
            </rss>"#;

        let raw = super::parse_feed_raw(rss, "https://example.com/feed").unwrap();
        let skip_both: std::collections::HashSet<String> =
            ["both".to_string()].into_iter().collect();
        crate::sanitize::test_counters::reset();
        let parsed = raw.materialize(&skip_both);
        let counts = crate::sanitize::test_counters::snapshot();
        // Summary-only entry parses HTML to text once and reuses it for summary.
        assert_eq!(counts.html_to_text, 1);
        assert_eq!(parsed.articles[0].body_text, "Hello world");
        assert_eq!(parsed.articles[0].summary.as_deref(), Some("Hello world"));

        // Entry with both content and summary computes them independently.
        let full = super::parse_feed(rss, "https://example.com/feed").unwrap();
        assert_eq!(full.articles[1].body_text, "Full article body");
        assert_eq!(full.articles[1].summary.as_deref(), Some("Short summary"));
    }

    #[test]
    fn refine_source_type_promotes_podcast_even_when_all_entries_skipped() {
        let rss = br#"<?xml version="1.0"?>
            <rss version="2.0"><channel><title>Pod</title>
              <item>
                <guid>ep-1</guid>
                <title>Ep 1</title>
                <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="123" />
              </item>
            </channel></rss>"#;
        let raw = super::parse_feed_raw(rss, "https://example.com/pod.xml").unwrap();
        let all_guids: std::collections::HashSet<String> =
            raw.candidate_guids().into_iter().collect();
        let parsed = raw.materialize(&all_guids);
        assert!(parsed.articles.is_empty());
        assert!(parsed.has_audio_enclosure);
        assert_eq!(
            super::refine_source_type(SourceType::Rss, &parsed, "https://example.com/pod.xml"),
            SourceType::Podcast
        );
    }

    #[test]
    fn extract_arxiv_id_matches_abs_pdf_and_html_urls() {
        assert_eq!(
            super::extract_arxiv_id("https://arxiv.org/abs/2401.12345").as_deref(),
            Some("2401.12345")
        );
        assert_eq!(
            super::extract_arxiv_id("https://arxiv.org/abs/2401.12345v2").as_deref(),
            Some("2401.12345v2")
        );
        assert_eq!(
            super::extract_arxiv_id("https://arxiv.org/pdf/2401.12345.pdf").as_deref(),
            Some("2401.12345")
        );
        assert_eq!(
            super::extract_arxiv_id("https://arxiv.org/html/2401.12345v1").as_deref(),
            Some("2401.12345v1")
        );
        assert_eq!(
            super::extract_arxiv_id("https://arxiv.org/abs/hep-th/9901001").as_deref(),
            Some("hep-th/9901001")
        );
        assert_eq!(
            super::extract_arxiv_id("https://export.arxiv.org/pdf/math.GT/0309136v1.pdf")
                .as_deref(),
            Some("math.GT/0309136v1")
        );
    }

    #[test]
    fn extract_arxiv_id_rejects_non_paper_urls() {
        for url in [
            "https://arxiv.org/list/cs.AI/recent",
            "https://rss.arxiv.org/rss/cs.AI",
            "https://notarxiv.org/abs/2401.12345",
            "https://arxiv.org/abs/not-an-id",
            "https://example.com/post/123",
        ] {
            assert_eq!(super::extract_arxiv_id(url), None, "{url}");
        }
    }

    #[test]
    fn parse_feed_enriches_arxiv_entries_with_sanitized_paper_links() {
        let rss = br#"<?xml version="1.0"?>
            <rss version="2.0"><channel><title>arXiv cs.AI</title>
              <item>
                <guid>oai:arXiv.org:2401.12345v2</guid>
                <title>Attention Is Still All You Need</title>
                <link>https://arxiv.org/abs/2401.12345v2</link>
                <description><![CDATA[<p>Abstract text.</p><script>alert(1)</script>]]></description>
              </item>
              <item>
                <guid>non-arxiv</guid>
                <title>Regular Post</title>
                <link>https://example.com/blog/post</link>
                <description><![CDATA[<p>Regular body.</p>]]></description>
              </item>
            </channel></rss>"#;

        let parsed = super::parse_feed(rss, "https://rss.arxiv.org/rss/cs.AI").unwrap();
        assert_eq!(parsed.articles.len(), 2);

        let paper = &parsed.articles[0];
        let html = paper
            .content_html
            .as_deref()
            .expect("arxiv entry should have content_html");
        assert!(html.contains("Abstract text."), "html: {html}");
        assert!(
            !html.contains("<script>"),
            "script must be sanitized: {html}"
        );
        assert!(html.contains("arXiv:2401.12345v2"), "html: {html}");
        assert!(
            html.contains(r#"href="https://arxiv.org/pdf/2401.12345v2""#),
            "html: {html}"
        );
        assert!(
            html.contains(r#"href="https://huggingface.co/papers/2401.12345""#),
            "html: {html}"
        );
        assert!(
            html.contains(r#"rel="noopener noreferrer nofollow""#),
            "links must pass through sanitizer: {html}"
        );

        let regular = &parsed.articles[1];
        let regular_html = regular.content_html.as_deref().unwrap();
        assert!(!regular_html.contains("huggingface.co/papers"));
        assert!(!regular_html.contains("arxiv.org/pdf"));
    }

    #[test]
    fn parse_feed_omits_hf_link_for_legacy_arxiv_ids() {
        // Hugging Face Papers has no page for a legacy `<archive>/<YYMMNNN>`
        // id — the link would 404, so it must be omitted.
        let rss = br#"<?xml version="1.0"?>
            <rss version="2.0"><channel><title>arXiv hep-th</title>
              <item>
                <guid>oai:arXiv.org:hep-th/9901001</guid>
                <title>Legacy Paper</title>
                <link>https://arxiv.org/abs/hep-th/9901001</link>
                <description><![CDATA[<p>Abstract text.</p>]]></description>
              </item>
            </channel></rss>"#;

        let parsed = super::parse_feed(rss, "https://rss.arxiv.org/rss/hep-th").unwrap();
        let html = parsed.articles[0]
            .content_html
            .as_deref()
            .expect("arxiv entry should have content_html");
        assert!(html.contains("arXiv:hep-th/9901001"), "html: {html}");
        assert!(
            html.contains(r#"href="https://arxiv.org/pdf/hep-th/9901001""#),
            "html: {html}"
        );
        assert!(
            !html.contains("huggingface.co/papers"),
            "legacy ids have no HF Papers page: {html}"
        );
    }

    #[test]
    fn parse_feed_raw_extracts_rss2_comments_and_filters_invalid_or_duplicate() {
        let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0" xmlns:slash="http://purl.org/rss/1.0/modules/slash/">
          <channel>
            <title>Hacker News</title>
            <link>https://news.ycombinator.com/</link>
            <item>
              <guid>hn-1</guid>
              <title>SQLite Local-First</title>
              <link>https://blog.example.com/sqlite</link>
              <comments>https://news.ycombinator.com/item?id=12345&amp;utm=1</comments>
              <slash:comments>98</slash:comments>
              <description>Great post</description>
            </item>
            <item>
              <guid>hn-2</guid>
              <title>Relative Comments</title>
              <link>https://blog.example.com/rel</link>
              <comments>/item?id=67890</comments>
              <description>Relative</description>
            </item>
            <item>
              <guid>hn-3</guid>
              <title>Same As Main URL</title>
              <link>https://blog.example.com/same/</link>
              <comments>https://BLOG.EXAMPLE.COM/same</comments>
              <description>Duplicate</description>
            </item>
            <item>
              <guid>hn-4</guid>
              <title>Unsafe Scheme</title>
              <link>https://blog.example.com/unsafe</link>
              <comments>javascript:alert(1)</comments>
              <description>Unsafe</description>
            </item>
            <item>
              <guid>hn-5</guid>
              <title>No Comments</title>
              <link>https://blog.example.com/none</link>
              <comments/>
              <description>None</description>
            </item>
          </channel>
        </rss>"#;

        let raw = super::parse_feed_raw(xml, "https://news.ycombinator.com/rss").unwrap();
        assert_eq!(raw.guids_with_comments(), vec!["hn-1", "hn-2"]);
        let parsed = raw.materialize(&std::collections::HashSet::new());
        assert_eq!(parsed.articles.len(), 5);
        assert_eq!(
            parsed.articles[0].comments_url.as_deref(),
            Some("https://news.ycombinator.com/item?id=12345&utm=1")
        );
        assert_eq!(
            parsed.articles[1].comments_url.as_deref(),
            Some("https://news.ycombinator.com/item?id=67890")
        );
        assert_eq!(parsed.articles[2].comments_url, None);
        assert_eq!(parsed.articles[3].comments_url, None);
        assert_eq!(parsed.articles[4].comments_url, None);
    }

    #[test]
    fn parse_feed_raw_preserves_cdata_comments_and_ignores_literal_markup() {
        let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel>
          <title>CDATA Edge Cases</title>
          <link>https://example.com/</link>
          <item>
            <guid>cdata-1</guid>
            <title>CDATA Comments URL</title>
            <link>https://example.com/a</link>
            <comments><![CDATA[https://example.com/discussion?a=1&amp;b=2]]></comments>
            <description><![CDATA[<p>literal </item> and <comments>https://evil.example/x</comments></p>]]></description>
          </item>
          <item>
            <guid>cdata-2</guid>
            <title>Comment Hidden Markup</title>
            <link>https://example.com/b</link>
            <!-- <comments>https://evil.example/y</comments> -->
            <comments>https://example.com/discussion/2?x=1&amp;y=2</comments>
          </item>
        </channel></rss>"#;

        let parsed = super::parse_feed(xml, "https://example.com/rss").unwrap();
        assert_eq!(parsed.articles.len(), 2);
        assert_eq!(
            parsed.articles[0].comments_url.as_deref(),
            Some("https://example.com/discussion?a=1&amp;b=2")
        );
        assert_eq!(
            parsed.articles[1].comments_url.as_deref(),
            Some("https://example.com/discussion/2?x=1&y=2")
        );
    }

    #[test]
    fn parse_feed_raw_extracts_atom_replies_prefers_html_and_skips_xml_feeds() {
        let xml = br#"<?xml version="1.0" encoding="utf-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <title>Lobsters</title>
          <link href="https://lobste.rs/" rel="alternate"/>
          <id>https://lobste.rs/</id>
          <entry>
            <id>tag:lobste.rs,2026:1</id>
            <title>Prefers HTML Over Atom Feed</title>
            <link rel="alternate" type="text/html" href="https://blog.example.com/a"/>
            <link rel="replies" type="application/atom+xml" href="https://lobste.rs/s/abc/comments.atom"/>
            <link rel="replies" href="/s/abc/fallback"/>
            <link rel="replies" type="text/html" href="/s/abc/discussion"/>
          </entry>
          <entry>
            <id>tag:lobste.rs,2026:2</id>
            <title>Undeclared Type Allowed</title>
            <link rel="alternate" href="https://blog.example.com/b"/>
            <link rel="replies" href="/s/def/discussion"/>
          </entry>
          <entry>
            <id>tag:lobste.rs,2026:3</id>
            <title>XML Feed Only Rejected</title>
            <link rel="alternate" href="https://blog.example.com/c"/>
            <link rel="replies" type="application/atom+xml" href="https://lobste.rs/s/ghi/comments.atom"/>
          </entry>
          <entry>
            <id>tag:lobste.rs,2026:4</id>
            <title>Duplicate Of Alternate Rejected</title>
            <link rel="alternate" href="https://lobste.rs/s/jkl"/>
            <link rel="replies" type="text/html" href="https://lobste.rs/s/jkl/"/>
          </entry>
        </feed>"#;

        let parsed = super::parse_feed(xml, "https://lobste.rs/rss").unwrap();
        assert_eq!(parsed.articles.len(), 4);
        assert_eq!(
            parsed.articles[0].comments_url.as_deref(),
            Some("https://lobste.rs/s/abc/discussion")
        );
        assert_eq!(
            parsed.articles[1].comments_url.as_deref(),
            Some("https://lobste.rs/s/def/discussion")
        );
        assert_eq!(parsed.articles[2].comments_url, None);
        assert_eq!(parsed.articles[3].comments_url, None);
    }

    #[test]
    #[ignore = "microbenchmark: run with `cargo test --release -p papr-core --lib bench_100_item_feed_95_existing -- --ignored --nocapture`"]
    fn bench_100_item_feed_95_existing() {
        use std::collections::HashSet;
        use std::time::Instant;

        let mut xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Bench Feed</title><link>https://bench.example.com</link>"#,
        );
        for i in 0..100 {
            xml.push_str(&format!(
                r#"<item><guid>item-{i}</guid><title>Article {i}</title><link>https://bench.example.com/post/{i}</link><description><![CDATA[
                <article><h1>Heading {i}</h1>
                <p>First paragraph with <a href="/rel/{i}">relative link</a> and <b>bold</b> &amp; entities.</p>
                <p>Second paragraph with <img src="" data-src="https://cdn.example.com/img-{i}.jpg" alt="photo"> and some commentary about RSS parsing and HTML sanitization performance.</p>
                <blockquote><p>Quoted block with <em>emphasis</em> and more text to exercise the HTML parser.</p></blockquote>
                <script>alert("xss")</script></article>
                ]]></description></item>"#
            ));
        }
        xml.push_str("</channel></rss>");
        let bytes = xml.as_bytes();
        let base_url = "https://bench.example.com/feed.xml";
        let skip_95: HashSet<String> = (0..95).map(|i| format!("item-{i}")).collect();
        let skip_100: HashSet<String> = (0..100).map(|i| format!("item-{i}")).collect();

        // Warmup
        let _ = super::parse_feed(bytes, base_url).unwrap();

        let iters = 50;
        let t0 = Instant::now();
        for _ in 0..iters {
            let p = super::parse_feed(bytes, base_url).unwrap();
            assert_eq!(p.articles.len(), 100);
        }
        let full_ms = t0.elapsed().as_secs_f64() * 1000.0 / iters as f64;

        let t1 = Instant::now();
        for _ in 0..iters {
            let raw = super::parse_feed_raw(bytes, base_url).unwrap();
            let p = raw.materialize(&skip_95);
            assert_eq!(p.articles.len(), 5);
        }
        let prefiltered_95_ms = t1.elapsed().as_secs_f64() * 1000.0 / iters as f64;

        let t2 = Instant::now();
        for _ in 0..iters {
            let raw = super::parse_feed_raw(bytes, base_url).unwrap();
            let p = raw.materialize(&skip_100);
            assert_eq!(p.articles.len(), 0);
        }
        let prefiltered_100_ms = t2.elapsed().as_secs_f64() * 1000.0 / iters as f64;

        println!(
            "100-item feed benchmark ({iters} iters avg): full={full_ms:.2}ms, 95%-known={prefiltered_95_ms:.2}ms ({:.1}x faster), 100%-known={prefiltered_100_ms:.2}ms ({:.1}x faster)",
            full_ms / prefiltered_95_ms,
            full_ms / prefiltered_100_ms,
        );
        assert!(
            prefiltered_95_ms < full_ms,
            "expected 95%-known pre-filtered parse ({prefiltered_95_ms:.2}ms) to be faster than full parse ({full_ms:.2}ms)"
        );
    }

    #[test]
    fn parse_feed_normalizes_double_escaped_cdata_titles_and_bodies() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>&lt;![CDATA[Example &lt;b&gt;Feed&lt;/b&gt;
      News]]&gt;</title>
    <link>https://example.com/</link>
    <item>
      <guid>item-cdata-1</guid>
      <link>https://example.com/posts/1</link>
      <title>&lt;![CDATA[&lt;b&gt;Rust&lt;/b&gt; &amp;amp;quot;Vec&amp;lt;T&amp;gt;&amp;amp;quot;
        Update]]&gt;</title>
      <description>&lt;![CDATA[&lt;p&gt;First paragraph.&lt;/p&gt;&lt;p&gt;Second paragraph.&lt;/p&gt;]]&gt;</description>
    </item>
  </channel>
</rss>"#;

        let parsed = super::parse_feed(xml.as_bytes(), "https://example.com/feed.xml").unwrap();
        assert_eq!(parsed.title.as_deref(), Some("Example Feed News"));
        assert_eq!(parsed.articles.len(), 1);
        let art = &parsed.articles[0];
        assert_eq!(art.title, "Rust \"Vec<T>\" Update");
        let html = art.content_html.as_deref().unwrap_or("");
        assert!(html.contains("<p>First paragraph.</p>"), "html: {html}");
        assert!(html.contains("<p>Second paragraph.</p>"), "html: {html}");
        assert!(!html.contains("]]>"), "stray CDATA suffix in html: {html}");
        assert!(
            !art.body_text.contains("]]>"),
            "body_text: {}",
            art.body_text
        );
        assert!(art.body_text.contains("First paragraph."));
    }
}

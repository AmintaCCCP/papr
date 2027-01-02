//! Standard RSS 2.0 and JSON Feed 1.1 serializers for Papr article streams.
//!
//! Pure functions turning a channel's metadata and a slice of [`ArticleSummary`]
//! rows into spec-compliant RSS 2.0 XML or JSON Feed 1.1 JSON so Papr's local
//! HTTP server can expose live topic, tag, and starred subscriptions to
//! external readers and automation tools.

use crate::models::ArticleSummary;
use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use serde_json::{json, Map, Value};

/// Metadata describing an exported feed channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedChannelMeta {
    pub title: String,
    pub description: String,
    pub home_page_url: String,
    pub feed_url: String,
}

const UNTITLED_FALLBACK: &str = "(Untitled)";

/// Escape text for XML 1.0 element bodies and attribute values, stripping
/// characters that are illegal in XML 1.0 (`#x00..#x08`, `#x0B`, `#x0C`,
/// `#x0E..#x1F`, `#xFFFE`, `#xFFFF`).
pub fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if is_valid_xml_char(c) => out.push(c),
            _ => {}
        }
    }
    out
}

fn is_valid_xml_char(c: char) -> bool {
    let cp = c as u32;
    matches!(
        cp,
        0x09 | 0x0A | 0x0D | 0x20..=0xD7FF | 0xE000..=0xFFFD | 0x10000..=0x10FFFF
    )
}

/// Parse stored article timestamps (RFC 3339, SQLite `YYYY-MM-DD HH:MM:SS`,
/// naive ISO-8601, RFC 2822, or date-only `YYYY-MM-DD`) into UTC.
pub fn parse_article_datetime(raw: &str) -> Option<DateTime<Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M:%S%.f",
    ] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return Some(ndt.and_utc());
        }
    }
    if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        if let Some(ndt) = date.and_hms_opt(0, 0, 0) {
            return Some(ndt.and_utc());
        }
    }
    None
}

fn non_empty_trimmed(opt: Option<&str>) -> Option<&str> {
    opt.map(str::trim).filter(|s| !s.is_empty())
}

fn article_title(article: &ArticleSummary) -> &str {
    let trimmed = article.title.trim();
    if trimmed.is_empty() {
        UNTITLED_FALLBACK
    } else {
        trimmed
    }
}

fn article_id(article: &ArticleSummary) -> (String, bool) {
    if let Some(url) = non_empty_trimmed(article.url.as_deref()) {
        (url.to_string(), true)
    } else {
        (format!("papr:article:{}", article.id), false)
    }
}

/// Serialize `articles` and `meta` into a standards-compliant RSS 2.0 XML document.
pub fn render_rss2(meta: &FeedChannelMeta, articles: &[ArticleSummary]) -> String {
    let channel_title = if meta.title.trim().is_empty() {
        "Papr Feed"
    } else {
        meta.title.trim()
    };
    let channel_desc = meta.description.trim();
    let home_url = meta.home_page_url.trim();
    let feed_url = meta.feed_url.trim();

    let latest_pub = articles
        .iter()
        .filter_map(|a| a.published_at.as_deref().and_then(parse_article_datetime))
        .max();

    let mut xml = String::with_capacity(512 + articles.len() * 320);
    xml.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    xml.push_str("<rss version=\"2.0\" xmlns:atom=\"http://www.w3.org/2005/Atom\">\n");
    xml.push_str("  <channel>\n");
    xml.push_str("    <title>");
    xml.push_str(&escape_xml(channel_title));
    xml.push_str("</title>\n");
    if !home_url.is_empty() {
        xml.push_str("    <link>");
        xml.push_str(&escape_xml(home_url));
        xml.push_str("</link>\n");
    }
    xml.push_str("    <description>");
    xml.push_str(&escape_xml(channel_desc));
    xml.push_str("</description>\n");
    xml.push_str("    <generator>Papr</generator>\n");
    if !feed_url.is_empty() {
        xml.push_str("    <atom:link href=\"");
        xml.push_str(&escape_xml(feed_url));
        xml.push_str("\" rel=\"self\" type=\"application/rss+xml\" />\n");
    }
    if let Some(dt) = latest_pub {
        xml.push_str("    <lastBuildDate>");
        xml.push_str(&dt.to_rfc2822());
        xml.push_str("</lastBuildDate>\n");
    }

    for article in articles {
        let title = article_title(article);
        let url = non_empty_trimmed(article.url.as_deref());
        let (guid, is_permalink) = article_id(article);
        let pub_date = article
            .published_at
            .as_deref()
            .and_then(parse_article_datetime);
        let author = non_empty_trimmed(article.author.as_deref());
        let description = non_empty_trimmed(article.snippet.as_deref()).unwrap_or("");

        xml.push_str("    <item>\n");
        xml.push_str("      <title>");
        xml.push_str(&escape_xml(title));
        xml.push_str("</title>\n");
        if let Some(link) = url {
            xml.push_str("      <link>");
            xml.push_str(&escape_xml(link));
            xml.push_str("</link>\n");
        }
        xml.push_str("      <guid isPermaLink=\"");
        xml.push_str(if is_permalink { "true" } else { "false" });
        xml.push_str("\">");
        xml.push_str(&escape_xml(&guid));
        xml.push_str("</guid>\n");
        if let Some(dt) = pub_date {
            xml.push_str("      <pubDate>");
            xml.push_str(&dt.to_rfc2822());
            xml.push_str("</pubDate>\n");
        }
        if let Some(author_name) = author {
            xml.push_str("      <author>");
            xml.push_str(&escape_xml(author_name));
            xml.push_str("</author>\n");
        }
        xml.push_str("      <description>");
        xml.push_str(&escape_xml(description));
        xml.push_str("</description>\n");
        xml.push_str("    </item>\n");
    }

    xml.push_str("  </channel>\n");
    xml.push_str("</rss>\n");
    xml
}

/// Serialize `articles` and `meta` into a standards-compliant JSON Feed 1.1 document.
pub fn render_json_feed(meta: &FeedChannelMeta, articles: &[ArticleSummary]) -> String {
    let channel_title = if meta.title.trim().is_empty() {
        "Papr Feed"
    } else {
        meta.title.trim()
    };

    let mut root = Map::new();
    root.insert(
        "version".to_string(),
        Value::String("https://jsonfeed.org/version/1.1".to_string()),
    );
    root.insert(
        "title".to_string(),
        Value::String(channel_title.to_string()),
    );
    if !meta.home_page_url.trim().is_empty() {
        root.insert(
            "home_page_url".to_string(),
            Value::String(meta.home_page_url.trim().to_string()),
        );
    }
    if !meta.feed_url.trim().is_empty() {
        root.insert(
            "feed_url".to_string(),
            Value::String(meta.feed_url.trim().to_string()),
        );
    }
    if !meta.description.trim().is_empty() {
        root.insert(
            "description".to_string(),
            Value::String(meta.description.trim().to_string()),
        );
    }

    let items: Vec<Value> = articles
        .iter()
        .map(|article| {
            let mut item = Map::new();
            let (id, _) = article_id(article);
            item.insert("id".to_string(), Value::String(id));
            if let Some(url) = non_empty_trimmed(article.url.as_deref()) {
                item.insert("url".to_string(), Value::String(url.to_string()));
            }
            item.insert(
                "title".to_string(),
                Value::String(article_title(article).to_string()),
            );
            if let Some(summary) = non_empty_trimmed(article.snippet.as_deref()) {
                item.insert("summary".to_string(), Value::String(summary.to_string()));
            }
            if let Some(dt) = article
                .published_at
                .as_deref()
                .and_then(parse_article_datetime)
            {
                item.insert(
                    "date_published".to_string(),
                    Value::String(dt.to_rfc3339_opts(SecondsFormat::Secs, true)),
                );
            }
            if let Some(author) = non_empty_trimmed(article.author.as_deref()) {
                item.insert("authors".to_string(), json!([{ "name": author }]));
            }
            if let Some(image) = non_empty_trimmed(article.image_url.as_deref()) {
                item.insert("image".to_string(), Value::String(image.to_string()));
            }
            Value::Object(item)
        })
        .collect();

    root.insert("items".to_string(), Value::Array(items));
    serde_json::to_string_pretty(&Value::Object(root)).unwrap_or_else(|_| "{}".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_article(id: i64) -> ArticleSummary {
        ArticleSummary {
            id,
            feed_id: 10,
            feed_title: "AI Dispatch".to_string(),
            source_type: "rss".to_string(),
            title: "Agents & Tools <2026>".to_string(),
            author: Some("Ada Lovelace".to_string()),
            snippet: Some("Summary with \"quotes\", 'apostrophes' & <tags>.".to_string()),
            image_url: Some("https://example.com/cover.png".to_string()),
            url: Some("https://example.com/posts/agents?a=1&b=2".to_string()),
            published_at: Some("2026-05-01T14:30:00Z".to_string()),
            is_read: false,
            is_starred: true,
            read_later: false,
            article_kind: "standard".to_string(),
            merged_source_count: 0,
            triage: None,
            duration_secs: None,
            comments_url: None,
            reading_time_mins: None,
        }
    }

    fn sample_meta() -> FeedChannelMeta {
        FeedChannelMeta {
            title: "AI & Agents <Topic>".to_string(),
            description: "Curated \"AI\" stream".to_string(),
            home_page_url: "http://127.0.0.1:14320/".to_string(),
            feed_url: "http://127.0.0.1:14320/feeds/topic/4.xml".to_string(),
        }
    }

    #[test]
    fn escape_xml_handles_entities_and_strips_control_chars() {
        let raw = "A & B < C > D \"E\" 'F'\x00\x07\x08\t\n\r";
        assert_eq!(
            escape_xml(raw),
            "A &amp; B &lt; C &gt; D &quot;E&quot; &apos;F&apos;\t\n\r"
        );
    }

    #[test]
    fn parse_article_datetime_supports_common_formats() {
        let rfc3339 = parse_article_datetime("2026-05-01T14:30:00Z").unwrap();
        assert_eq!(rfc3339.to_rfc2822(), "Fri, 1 May 2026 14:30:00 +0000");

        let sqlite = parse_article_datetime("2026-05-01 14:30:00").unwrap();
        assert_eq!(sqlite, rfc3339);

        let rfc2822 = parse_article_datetime("Fri, 01 May 2026 14:30:00 +0000").unwrap();
        assert_eq!(rfc2822, rfc3339);

        let date_only = parse_article_datetime("2026-05-01").unwrap();
        assert_eq!(
            date_only.to_rfc3339_opts(SecondsFormat::Secs, true),
            "2026-05-01T00:00:00Z"
        );

        assert!(parse_article_datetime("not-a-date").is_none());
        assert!(parse_article_datetime("   ").is_none());
    }

    #[test]
    fn render_rss2_escapes_xml_formats_rfc2822_and_parses_with_feed_rs() {
        let meta = sample_meta();
        let article = sample_article(42);
        let xml = render_rss2(&meta, &[article]);

        assert!(xml.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>"));
        assert!(xml.contains("<title>AI &amp; Agents &lt;Topic&gt;</title>"));
        assert!(xml.contains("<description>Curated &quot;AI&quot; stream</description>"));
        assert!(xml.contains("<title>Agents &amp; Tools &lt;2026&gt;</title>"));
        assert!(xml.contains(
            "<guid isPermaLink=\"true\">https://example.com/posts/agents?a=1&amp;b=2</guid>"
        ));
        assert!(xml.contains("<pubDate>Fri, 1 May 2026 14:30:00 +0000</pubDate>"));
        assert!(xml.contains(
            "<description>Summary with &quot;quotes&quot;, &apos;apostrophes&apos; &amp; &lt;tags&gt;.</description>"
        ));

        let parsed = feed_rs::parser::parse(xml.as_bytes()).expect("RSS 2.0 XML must parse");
        assert_eq!(
            parsed.title.as_ref().map(|t| t.content.as_str()),
            Some("AI & Agents <Topic>")
        );
        assert_eq!(parsed.entries.len(), 1);
        assert_eq!(
            parsed.entries[0].title.as_ref().map(|t| t.content.as_str()),
            Some("Agents & Tools <2026>")
        );
        assert_eq!(
            parsed.entries[0].links[0].href,
            "https://example.com/posts/agents?a=1&b=2"
        );
    }

    #[test]
    fn render_rss2_handles_empty_and_missing_fields() {
        let meta = FeedChannelMeta {
            title: "   ".to_string(),
            description: "".to_string(),
            home_page_url: "".to_string(),
            feed_url: "".to_string(),
        };
        let empty_article = ArticleSummary {
            id: 77,
            feed_id: 1,
            feed_title: "".to_string(),
            source_type: "rss".to_string(),
            title: "   ".to_string(),
            author: Some("  ".to_string()),
            snippet: None,
            image_url: None,
            url: None,
            published_at: Some("invalid-date".to_string()),
            is_read: false,
            is_starred: false,
            read_later: false,
            article_kind: "standard".to_string(),
            merged_source_count: 0,
            triage: None,
            duration_secs: None,
            comments_url: None,
            reading_time_mins: None,
        };

        let xml = render_rss2(&meta, &[empty_article]);
        assert!(xml.contains("<title>Papr Feed</title>"));
        assert!(xml.contains("<title>(Untitled)</title>"));
        assert!(xml.contains("<guid isPermaLink=\"false\">papr:article:77</guid>"));
        assert!(!xml.contains("<pubDate>"));
        assert!(!xml.contains("<author>"));
        assert!(xml.contains("<description></description>"));

        let parsed =
            feed_rs::parser::parse(xml.as_bytes()).expect("fallback RSS 2.0 XML must parse");
        assert_eq!(parsed.entries.len(), 1);
        assert_eq!(
            parsed.entries[0].title.as_ref().map(|t| t.content.as_str()),
            Some("(Untitled)")
        );
    }

    #[test]
    fn render_json_feed_produces_valid_v1_1_document() {
        let mut meta = sample_meta();
        meta.feed_url = "http://127.0.0.1:14320/feeds/topic/4.json".to_string();
        let a1 = sample_article(42);
        let mut a2 = sample_article(99);
        a2.title = "".to_string();
        a2.url = None;
        a2.author = None;
        a2.snippet = Some("  ".to_string());
        a2.image_url = None;
        a2.published_at = Some("2026-05-02 08:15:00".to_string());

        let json_str = render_json_feed(&meta, &[a1, a2]);
        let doc: Value = serde_json::from_str(&json_str).expect("JSON Feed must be valid JSON");

        assert_eq!(doc["version"], "https://jsonfeed.org/version/1.1");
        assert_eq!(doc["title"], "AI & Agents <Topic>");
        assert_eq!(doc["home_page_url"], "http://127.0.0.1:14320/");
        assert_eq!(doc["feed_url"], "http://127.0.0.1:14320/feeds/topic/4.json");
        assert_eq!(doc["description"], "Curated \"AI\" stream");

        let items = doc["items"].as_array().expect("items must be an array");
        assert_eq!(items.len(), 2);

        assert_eq!(items[0]["id"], "https://example.com/posts/agents?a=1&b=2");
        assert_eq!(items[0]["url"], "https://example.com/posts/agents?a=1&b=2");
        assert_eq!(items[0]["title"], "Agents & Tools <2026>");
        assert_eq!(
            items[0]["summary"],
            "Summary with \"quotes\", 'apostrophes' & <tags>."
        );
        assert_eq!(items[0]["date_published"], "2026-05-01T14:30:00Z");
        assert_eq!(items[0]["authors"][0]["name"], "Ada Lovelace");
        assert_eq!(items[0]["image"], "https://example.com/cover.png");

        assert_eq!(items[1]["id"], "papr:article:99");
        assert!(items[1].get("url").is_none());
        assert_eq!(items[1]["title"], "(Untitled)");
        assert!(items[1].get("summary").is_none());
        assert_eq!(items[1]["date_published"], "2026-05-02T08:15:00Z");
        assert!(items[1].get("authors").is_none());
        assert!(items[1].get("image").is_none());
    }
}

//! Rich metadata extraction:
//! - JSON-LD `@graph` parsing with `@id` reference resolution (nested nodes,
//!   author, published/modified timestamps, description, publisher/site name,
//!   lead image).
//! - OpenGraph / Twitter / standard `<meta>` fallbacks.
//! - Smart title cleaning that strips site-name suffixes/prefixes (`| Site`,
//!   ` - Site`, ` — Site`, etc.) ONLY when verified against `og:site_name`,
//!   JSON-LD `publisher`, or the page's URL domain so legitimate article titles
//!   are never truncated.

use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;
use url::Url;

static JSON_LD_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(r#"script[type="application/ld+json"]"#).expect("valid ld+json selector")
});

static META_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("meta").expect("valid meta selector"));

static TITLE_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("title").expect("valid title selector"));

static LEAD_IMAGE_SELECTORS: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(
        r#"meta[property="og:image"], meta[name="og:image"],
           meta[property="twitter:image"], meta[name="twitter:image"],
           meta[itemprop="image"], link[rel="image_src"]"#,
    )
    .expect("lead image selector is valid")
});

/// Structured metadata extracted from a web page's JSON-LD, OpenGraph, and
/// `<meta>` tags.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedMetadata {
    pub title: Option<String>,
    pub author: Option<String>,
    pub published_at: Option<String>,
    pub updated_at: Option<String>,
    pub description: Option<String>,
    pub site_name: Option<String>,
    pub lead_image: Option<String>,
}

/// Extract rich metadata from `html` for page `url`, including JSON-LD `@graph`
/// resolution and smart title site-name stripping.
pub fn extract_metadata(html: &str, url: &str) -> ExtractedMetadata {
    let doc = Html::parse_document(html);
    let mut meta = ExtractedMetadata::default();

    // 1. JSON-LD (`@graph` + `@id` resolution).
    extract_json_ld(&doc, url, &mut meta);

    // 2. OpenGraph / Twitter / standard `<meta>` fallbacks.
    let mut og_title: Option<String> = None;
    let mut og_site_name: Option<String> = None;

    for el in doc.select(&META_SEL) {
        let Some(content) = el
            .value()
            .attr("content")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let key = el
            .value()
            .attr("property")
            .or_else(|| el.value().attr("name"))
            .or_else(|| el.value().attr("itemprop"))
            .map(|s| s.trim().to_ascii_lowercase());
        let Some(key) = key else {
            continue;
        };
        match key.as_str() {
            "og:title" | "twitter:title" => {
                if og_title.is_none() {
                    og_title = Some(content.to_string());
                }
            }
            "og:site_name" | "application-name" => {
                if og_site_name.is_none() {
                    og_site_name = Some(content.to_string());
                }
            }
            "author" | "article:author" | "dc.creator" => {
                if meta.author.is_none() {
                    meta.author = Some(content.to_string());
                }
            }
            "article:published_time" | "datepublished" | "pubdate" | "dc.date.issued" => {
                if meta.published_at.is_none() {
                    meta.published_at = Some(content.to_string());
                }
            }
            "article:modified_time" | "datemodified" | "og:updated_time" => {
                if meta.updated_at.is_none() {
                    meta.updated_at = Some(content.to_string());
                }
            }
            "og:description" | "description" | "twitter:description"
                if meta.description.is_none() =>
            {
                meta.description = Some(content.to_string());
            }
            _ => {}
        }
    }

    if meta.site_name.is_none() {
        meta.site_name = og_site_name.clone();
    }
    if meta.lead_image.is_none() {
        meta.lead_image = lead_image_from_doc(&doc, url);
    }

    let raw_title = meta.title.clone().or(og_title).or_else(|| {
        doc.select(&TITLE_SEL)
            .next()
            .map(|el| el.text().collect::<String>().trim().to_string())
            .filter(|s| !s.is_empty())
    });

    if let Some(title) = raw_title {
        let mut site_candidates: Vec<&str> = Vec::new();
        if let Some(s) = meta.site_name.as_deref() {
            site_candidates.push(s);
        }
        if let Some(s) = og_site_name.as_deref() {
            if !site_candidates.contains(&s) {
                site_candidates.push(s);
            }
        }
        meta.title = Some(clean_title(&title, &site_candidates, url));
    }

    meta
}

/// Pull a page-level lead image from metadata, resolving relative URLs against
/// `base`.
pub fn lead_image(html: &str, base: &str) -> Option<String> {
    let doc = Html::parse_document(html);
    lead_image_from_doc(&doc, base)
}

/// Extract the longest `articleBody` string from `<script type="application/ld+json">`
/// blocks (supporting top-level objects, arrays, and `@graph` arrays), preferring
/// `Article` / `NewsArticle` / `BlogPosting` and related article schema types.
pub(crate) fn extract_json_ld_article_body(html: &str) -> Option<String> {
    if !html.to_ascii_lowercase().contains("ld+json") {
        return None;
    }
    let doc = Html::parse_document(html);
    let mut all_nodes: Vec<Value> = Vec::new();
    let mut id_index: HashMap<String, Value> = HashMap::new();

    for script in doc.select(&JSON_LD_SEL) {
        let raw: String = script.text().collect();
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        collect_json_ld_nodes(&val, &mut all_nodes, &mut id_index);
    }

    if all_nodes.is_empty() {
        return None;
    }

    let mut best_article: Option<String> = None;
    let mut best_other: Option<String> = None;

    for node in &all_nodes {
        let Some(body) = string_field(node, "articleBody") else {
            continue;
        };
        let target = if node_priority(node) == 0 {
            &mut best_article
        } else {
            &mut best_other
        };
        if target
            .as_ref()
            .is_none_or(|prev| body.chars().count() > prev.chars().count())
        {
            *target = Some(body);
        }
    }

    best_article.or(best_other)
}

fn lead_image_from_doc(doc: &Html, base: &str) -> Option<String> {
    doc.select(&LEAD_IMAGE_SELECTORS).find_map(|el| {
        let raw = el
            .value()
            .attr("content")
            .or_else(|| el.value().attr("href"))?
            .trim();
        resolve_http_url(raw, base)
    })
}

pub(crate) fn resolve_http_url(raw: &str, base: &str) -> Option<String> {
    if raw.is_empty() || raw.starts_with("data:") {
        return None;
    }
    let url = Url::parse(raw)
        .or_else(|_| Url::parse(base).and_then(|b| b.join(raw)))
        .ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.to_string())
}

fn extract_json_ld(doc: &Html, base_url: &str, out: &mut ExtractedMetadata) {
    let mut all_nodes: Vec<Value> = Vec::new();
    let mut id_index: HashMap<String, Value> = HashMap::new();

    for script in doc.select(&JSON_LD_SEL) {
        let raw: String = script.text().collect();
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        collect_json_ld_nodes(&val, &mut all_nodes, &mut id_index);
    }

    if all_nodes.is_empty() {
        return;
    }

    // Prioritize Article-like nodes first, then WebPage, then anything else.
    all_nodes.sort_by_key(node_priority);

    for node in &all_nodes {
        if out.title.is_none() && is_article_or_page(node) {
            out.title = string_field(node, "headline").or_else(|| string_field(node, "name"));
        }
        if out.author.is_none() {
            if let Some(author_val) = node.get("author") {
                out.author = resolve_person_or_org_names(author_val, &id_index, 0);
            }
        }
        if out.published_at.is_none() {
            out.published_at =
                string_field(node, "datePublished").or_else(|| string_field(node, "dateCreated"));
        }
        if out.updated_at.is_none() {
            out.updated_at = string_field(node, "dateModified");
        }
        if out.description.is_none() && is_article_or_page(node) {
            out.description = string_field(node, "description");
        }
        if out.site_name.is_none() {
            if let Some(pub_val) = node.get("publisher").or_else(|| node.get("isPartOf")) {
                out.site_name = resolve_person_or_org_names(pub_val, &id_index, 0);
            } else if has_type(node, "WebSite") || has_type(node, "Organization") {
                out.site_name = string_field(node, "name");
            }
        }
        if out.lead_image.is_none() && is_article_or_page(node) {
            if let Some(img_val) = node.get("image").or_else(|| node.get("thumbnailUrl")) {
                out.lead_image = resolve_image_url(img_val, &id_index, base_url, 0);
            }
        }
    }
}

fn collect_json_ld_nodes(val: &Value, out: &mut Vec<Value>, id_index: &mut HashMap<String, Value>) {
    match val {
        Value::Array(arr) => {
            for item in arr {
                collect_json_ld_nodes(item, out, id_index);
            }
        }
        Value::Object(map) => {
            if let Some(graph) = map.get("@graph") {
                collect_json_ld_nodes(graph, out, id_index);
            }
            if let Some(id) = map.get("@id").and_then(Value::as_str).map(str::trim) {
                if !id.is_empty() && map.len() > 1 {
                    id_index.insert(id.to_string(), val.clone());
                }
            }
            out.push(val.clone());
        }
        _ => {}
    }
}

fn node_priority(node: &Value) -> u8 {
    for t in [
        "Article",
        "NewsArticle",
        "BlogPosting",
        "TechArticle",
        "ScholarlyArticle",
        "Report",
        "DiscussionForumPosting",
        "SocialMediaPosting",
    ] {
        if has_type(node, t) {
            return 0;
        }
    }
    if has_type(node, "WebPage") {
        return 1;
    }
    2
}

fn is_article_or_page(node: &Value) -> bool {
    node_priority(node) <= 1
}

fn has_type(node: &Value, expected: &str) -> bool {
    match node.get("@type") {
        Some(Value::String(s)) => s.eq_ignore_ascii_case(expected),
        Some(Value::Array(arr)) => arr
            .iter()
            .any(|v| v.as_str().is_some_and(|s| s.eq_ignore_ascii_case(expected))),
        _ => false,
    }
}

fn string_field(node: &Value, key: &str) -> Option<String> {
    node.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn resolve_person_or_org_names(
    val: &Value,
    id_index: &HashMap<String, Value>,
    depth: u8,
) -> Option<String> {
    if depth > 4 {
        return None;
    }
    match val {
        Value::String(s) => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        Value::Array(arr) => {
            let names: Vec<String> = arr
                .iter()
                .filter_map(|item| resolve_person_or_org_names(item, id_index, depth + 1))
                .collect();
            (!names.is_empty()).then(|| names.join(", "))
        }
        Value::Object(map) => {
            if let Some(name) = map
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(name.to_string());
            }
            if let Some(id) = map.get("@id").and_then(Value::as_str).map(str::trim) {
                if let Some(target) = id_index.get(id) {
                    return resolve_person_or_org_names(target, id_index, depth + 1);
                }
            }
            None
        }
        _ => None,
    }
}

fn resolve_image_url(
    val: &Value,
    id_index: &HashMap<String, Value>,
    base_url: &str,
    depth: u8,
) -> Option<String> {
    if depth > 4 {
        return None;
    }
    match val {
        Value::String(s) => resolve_http_url(s.trim(), base_url),
        Value::Array(arr) => arr
            .iter()
            .find_map(|item| resolve_image_url(item, id_index, base_url, depth + 1)),
        Value::Object(map) => {
            if let Some(url) = map
                .get("url")
                .or_else(|| map.get("contentUrl"))
                .and_then(Value::as_str)
            {
                if let Some(resolved) = resolve_http_url(url.trim(), base_url) {
                    return Some(resolved);
                }
            }
            if let Some(id) = map.get("@id").and_then(Value::as_str).map(str::trim) {
                if let Some(target) = id_index.get(id) {
                    return resolve_image_url(target, id_index, base_url, depth + 1);
                }
            }
            None
        }
        _ => None,
    }
}

/// Clean a page title by stripping a trailing or leading site-name segment
/// (` | Site`, ` - Site`, ` — Site`, ` · Site`, ` :: Site`, ` » Site`, ` / Site`,
/// ` : Site`) ONLY when that segment matches one of the verified site signals
/// (`og:site_name`, JSON-LD `publisher`, or the URL's host/domain).
pub fn clean_title(raw_title: &str, site_names: &[&str], url: &str) -> String {
    let normalized = crate::sanitize::normalize_title(raw_title);
    let title = normalized.as_str();
    if title.is_empty() {
        return String::new();
    }

    let domain_tokens = extract_domain_tokens(url);
    let separators = [
        " | ", " — ", " – ", " - ", " :: ", " · ", " » ", " / ", " : ",
    ];

    for sep in separators {
        // Check suffix first (most common: `Article Title | SiteName`).
        if let Some((left, right)) = title.rsplit_once(sep) {
            let left = left.trim();
            let right = right.trim();
            if !left.is_empty()
                && !right.is_empty()
                && matches_site_signal(right, site_names, &domain_tokens)
            {
                return left.to_string();
            }
        }
        // Check prefix (`SiteName - Article Title`).
        if let Some((left, right)) = title.split_once(sep) {
            let left = left.trim();
            let right = right.trim();
            if !left.is_empty()
                && !right.is_empty()
                && matches_site_signal(left, site_names, &domain_tokens)
            {
                return right.to_string();
            }
        }
    }

    title.to_string()
}

fn normalize_token(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn extract_domain_tokens(url: &str) -> Vec<String> {
    let Ok(parsed) = Url::parse(url) else {
        return Vec::new();
    };
    let Some(host) = parsed.host_str() else {
        return Vec::new();
    };
    let host = host.trim_start_matches("www.").to_ascii_lowercase();
    let mut tokens = Vec::new();
    let full = normalize_token(&host);
    if !full.is_empty() {
        tokens.push(full);
    }
    // Also add the primary domain label (e.g. `example` from `blog.example.com`).
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() >= 2 {
        let sld = labels[labels.len() - 2];
        if sld.len() >= 3 && !matches!(sld, "com" | "org" | "net" | "edu" | "gov" | "co") {
            tokens.push(sld.to_string());
        }
    }
    tokens
}

fn matches_site_signal(candidate: &str, site_names: &[&str], domain_tokens: &[String]) -> bool {
    let cand_norm = normalize_token(candidate);
    if cand_norm.len() < 2 {
        return false;
    }
    for site in site_names {
        let site_norm = normalize_token(site);
        if site_norm.len() >= 2
            && (cand_norm == site_norm
                || (cand_norm.len() >= 4 && site_norm.contains(&cand_norm))
                || (site_norm.len() >= 4 && cand_norm.contains(&site_norm)))
        {
            return true;
        }
    }
    for dom in domain_tokens {
        if dom.len() >= 3 && (cand_norm == *dom || cand_norm.contains(dom.as_str())) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_json_ld_graph_with_id_references() {
        let html = r#"<html><head>
<title>Deep Dive into Rust Async | Acme Engineering</title>
<meta property="og:site_name" content="Acme Engineering">
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Person",
      "@id": "https://acme.test/#author-alice",
      "name": "Alice Smith"
    },
    {
      "@type": "Organization",
      "@id": "https://acme.test/#org",
      "name": "Acme Engineering"
    },
    {
      "@type": "BlogPosting",
      "headline": "Deep Dive into Rust Async | Acme Engineering",
      "description": "Understanding executors and pinning.",
      "datePublished": "2026-05-01T10:00:00Z",
      "dateModified": "2026-05-02T12:30:00Z",
      "author": { "@id": "https://acme.test/#author-alice" },
      "publisher": { "@id": "https://acme.test/#org" },
      "image": { "@type": "ImageObject", "url": "/images/hero.png" }
    }
  ]
}
</script>
</head><body></body></html>"#;

        let meta = extract_metadata(html, "https://acme.test/blog/rust-async");
        assert_eq!(meta.title.as_deref(), Some("Deep Dive into Rust Async"));
        assert_eq!(meta.author.as_deref(), Some("Alice Smith"));
        assert_eq!(meta.published_at.as_deref(), Some("2026-05-01T10:00:00Z"));
        assert_eq!(meta.updated_at.as_deref(), Some("2026-05-02T12:30:00Z"));
        assert_eq!(
            meta.description.as_deref(),
            Some("Understanding executors and pinning.")
        );
        assert_eq!(meta.site_name.as_deref(), Some("Acme Engineering"));
        assert_eq!(
            meta.lead_image.as_deref(),
            Some("https://acme.test/images/hero.png")
        );
    }

    #[test]
    fn clean_title_strips_verified_site_suffix_and_prefix() {
        assert_eq!(
            clean_title(
                "My Great Post | TechBlog",
                &["TechBlog"],
                "https://techblog.io/post"
            ),
            "My Great Post"
        );
        assert_eq!(
            clean_title(
                "TechBlog — My Great Post",
                &["TechBlog"],
                "https://techblog.io/post"
            ),
            "My Great Post"
        );
        assert_eq!(
            clean_title(
                "Launch Notes - example.dev",
                &[],
                "https://example.dev/notes"
            ),
            "Launch Notes"
        );
    }

    #[test]
    fn clean_title_preserves_legitimate_hyphenated_title_when_unmatched() {
        assert_eq!(
            clean_title(
                "Part 1 - Introduction to Compilers",
                &["Acme Engineering"],
                "https://acme.test/compilers"
            ),
            "Part 1 - Introduction to Compilers"
        );
    }

    #[test]
    fn clean_title_normalizes_cdata_html_entities_and_newlines() {
        assert_eq!(
            clean_title(
                "<![CDATA[<b>Deep\n  Dive</b> &amp;quot;Vec<T>&amp;quot; | Example Site]]>",
                &["Example Site"],
                "https://example.com/post"
            ),
            "Deep Dive \"Vec<T>\""
        );
    }
}

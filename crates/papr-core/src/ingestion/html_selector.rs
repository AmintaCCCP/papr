//! Pure-Rust CSS selector HTML feed engine and repeating-container
//! auto-suggester.
//!
//! Converts any static or server-rendered HTML page into Papr articles using
//! `scraper`, `ego-tree`, `url`, `chrono`, and `crate::sanitize` (`ammonia`).

use crate::db::NewArticle;
use crate::error::{AppError, AppResult};
use crate::ingestion::parse::clamp_publish_date;
use crate::models::{
    HtmlPreviewItem, HtmlPreviewResponse, HtmlSelectorRecipe, HtmlSelectorSuggestion,
};
use crate::sanitize;
use chrono::{DateTime, NaiveDate, NaiveDateTime, TimeZone, Utc};
use ego_tree::NodeId;
use scraper::{ElementRef, Html, Selector};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use url::Url;

/// Maximum number of sample items returned in the live preview pane.
pub const MAX_PREVIEW_ITEMS: usize = 5;

/// Maximum number of auto-suggested container candidates returned.
const MAX_SUGGESTIONS: usize = 5;

/// Maximum number of extracted articles per page fetch so pathological
/// selectors like `*` or `div` never flood the database.
const MAX_ITEMS_PER_FETCH: usize = 200;

static TITLE_TAG_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("title").expect("valid static selector"));
static ICON_LINK_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("link[rel~='icon'][href]").expect("valid static selector"));
static ANCHOR_HREF_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("a[href]").expect("valid static selector"));

/// Validate and normalize a user-supplied target URL. Only `http` and `https`
/// schemes with a valid host are accepted; `file://`, `javascript:`, `data:`,
/// `ftp://`, etc. are rejected.
pub fn validate_http_url(raw: &str) -> AppResult<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::code("htmlInvalidUrl"));
    }

    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else if has_explicit_scheme(trimmed) {
        // Explicit non-slash scheme such as `javascript:alert(1)` or `data:...`
        return Err(AppError::code("htmlInvalidUrl"));
    } else {
        format!("https://{trimmed}")
    };

    let parsed = Url::parse(&candidate).map_err(|_| AppError::code("htmlInvalidUrl"))?;
    match parsed.scheme() {
        "http" | "https" if parsed.host_str().is_some() => Ok(parsed),
        _ => Err(AppError::code("htmlInvalidUrl")),
    }
}

fn has_explicit_scheme(s: &str) -> bool {
    let Some((prefix, _)) = s.split_once(':') else {
        return false;
    };
    if prefix.is_empty() || prefix.contains('/') || prefix.contains('.') {
        return false;
    }
    prefix
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

fn clean_opt(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// Normalize whitespace and optional fields on a recipe before validation or
/// persistence.
pub fn normalize_recipe(recipe: &HtmlSelectorRecipe) -> AppResult<HtmlSelectorRecipe> {
    let target_url = validate_http_url(&recipe.target_url)?.to_string();
    Ok(HtmlSelectorRecipe {
        target_url,
        item_selector: recipe.item_selector.trim().to_string(),
        title_selector: recipe.title_selector.trim().to_string(),
        link_selector: clean_opt(recipe.link_selector.as_deref()),
        summary_selector: clean_opt(recipe.summary_selector.as_deref()),
        date_selector: clean_opt(recipe.date_selector.as_deref()),
        image_selector: clean_opt(recipe.image_selector.as_deref()),
        link_attr: clean_opt(recipe.link_attr.as_deref()),
    })
}

/// Compiled, validated CSS selectors ready to run against an HTML document.
pub struct CompiledRecipe {
    pub normalized: HtmlSelectorRecipe,
    pub item: Selector,
    pub title: Selector,
    pub link: Option<Selector>,
    pub summary: Option<Selector>,
    pub date: Option<Selector>,
    pub image: Option<Selector>,
}

fn parse_selector(field: &str, raw: &str) -> AppResult<Selector> {
    if raw.trim().is_empty() {
        return Err(AppError::coded_detail(
            "htmlInvalidSelector",
            format!("{field} cannot be empty"),
        ));
    }
    Selector::parse(raw)
        .map_err(|_| AppError::coded_detail("htmlInvalidSelector", format!("{field} ({raw})")))
}

/// Validate a recipe's URL and compile all CSS selectors with
/// `scraper::Selector::parse`.
pub fn validate_recipe(recipe: &HtmlSelectorRecipe) -> AppResult<CompiledRecipe> {
    let normalized = normalize_recipe(recipe)?;
    let item = parse_selector("item", &normalized.item_selector)?;
    let title = parse_selector("title", &normalized.title_selector)?;
    let link = normalized
        .link_selector
        .as_deref()
        .map(|s| parse_selector("link", s))
        .transpose()?;
    let summary = normalized
        .summary_selector
        .as_deref()
        .map(|s| parse_selector("summary", s))
        .transpose()?;
    let date = normalized
        .date_selector
        .as_deref()
        .map(|s| parse_selector("date", s))
        .transpose()?;
    let image = normalized
        .image_selector
        .as_deref()
        .map(|s| parse_selector("image", s))
        .transpose()?;

    Ok(CompiledRecipe {
        normalized,
        item,
        title,
        link,
        summary,
        date,
        image,
    })
}

/// Extracted feed metadata and articles from an HTML page.
pub struct ExtractedHtmlFeed {
    pub page_title: String,
    pub favicon_url: Option<String>,
    pub doc_url: String,
    pub total_matched_items: usize,
    pub articles: Vec<NewArticle>,
}

/// Extract articles from `html` using `recipe`, resolving relative URLs
/// against `doc_url` and sanitizing extracted HTML fragments with `ammonia`.
pub fn extract_articles(
    html: &str,
    doc_url: &str,
    recipe: &HtmlSelectorRecipe,
) -> AppResult<ExtractedHtmlFeed> {
    let compiled = validate_recipe(recipe)?;
    let document = Html::parse_document(html);
    Ok(extract_from_document(&document, doc_url, &compiled))
}

fn extract_from_document(
    document: &Html,
    doc_url: &str,
    compiled: &CompiledRecipe,
) -> ExtractedHtmlFeed {
    let base_url = Url::parse(doc_url).ok();
    let page_title = extract_page_title(document, base_url.as_ref(), doc_url);
    let favicon_url = extract_favicon(document, base_url.as_ref());
    let sanitizer = sanitize::FeedSanitizer::new(Some(doc_url));

    let link_attr = compiled.normalized.link_attr.as_deref().unwrap_or("href");

    let mut articles = Vec::new();
    let mut seen_guids = HashSet::new();
    let mut total_matched_items = 0usize;

    for item_el in document.select(&compiled.item) {
        if articles.len() >= MAX_ITEMS_PER_FETCH {
            break;
        }
        total_matched_items += 1;

        let title_el = item_el.select(&compiled.title).next();
        let Some(title_el) = title_el else {
            continue;
        };
        let title = collapse_whitespace(&title_el.text().collect::<String>());
        if title.is_empty() {
            continue;
        }

        let url = extract_item_url(
            item_el,
            title_el,
            compiled.link.as_ref(),
            link_attr,
            base_url.as_ref(),
        );

        let (content_html, summary, body_text) = match compiled.summary.as_ref() {
            Some(sel) => {
                if let Some(sum_el) = item_el.select(sel).next() {
                    let raw_html = sum_el.inner_html();
                    let cleaned = sanitizer.sanitize(&raw_html);
                    let plain = collapse_whitespace(&sanitize::html_to_text(&cleaned));
                    if plain.is_empty() {
                        (None, None, String::new())
                    } else {
                        let summary_text = truncate_chars(&plain, 320);
                        (Some(cleaned), Some(summary_text), plain)
                    }
                } else {
                    (None, None, String::new())
                }
            }
            None => (None, None, String::new()),
        };

        let published_at = compiled.date.as_ref().and_then(|sel| {
            let date_el = item_el.select(sel).next()?;
            extract_date(date_el)
        });

        let image_url = compiled.image.as_ref().and_then(|sel| {
            let img_el = item_el.select(sel).next()?;
            extract_image_url(img_el, base_url.as_ref())
        });

        let guid = match url.as_deref() {
            Some(u) => u.to_string(),
            None => format!("{title}\u{1f}{}", published_at.as_deref().unwrap_or("")),
        };
        if !seen_guids.insert(guid.clone()) {
            continue;
        }

        articles.push(NewArticle {
            guid,
            url,
            title,
            author: None,
            summary,
            content_html,
            body_text,
            image_url,
            published_at,
            enclosures: Vec::new(),
            ..Default::default()
        });
    }

    ExtractedHtmlFeed {
        page_title,
        favicon_url,
        doc_url: doc_url.to_string(),
        total_matched_items,
        articles,
    }
}

/// Preview an HTML page with either a user-supplied recipe or auto-suggested
/// selectors, returning up to [`MAX_PREVIEW_ITEMS`] (5) sample items.
pub fn preview_html(
    html: &str,
    doc_url: &str,
    recipe: Option<&HtmlSelectorRecipe>,
) -> AppResult<HtmlPreviewResponse> {
    let base_url = validate_http_url(doc_url)?;
    let document = Html::parse_document(html);
    let page_title = extract_page_title(&document, Some(&base_url), doc_url);
    let suggestions = suggest_recipes_from_document(&document, doc_url);

    let effective_recipe: Option<HtmlSelectorRecipe> = match recipe {
        Some(r) => Some(normalize_recipe(r)?),
        None => suggestions.first().map(|s| HtmlSelectorRecipe {
            target_url: doc_url.to_string(),
            item_selector: s.item_selector.clone(),
            title_selector: s.title_selector.clone(),
            link_selector: s.link_selector.clone(),
            summary_selector: s.summary_selector.clone(),
            date_selector: s.date_selector.clone(),
            image_selector: s.image_selector.clone(),
            link_attr: None,
        }),
    };

    let Some(active) = effective_recipe else {
        return Ok(HtmlPreviewResponse {
            doc_url: doc_url.to_string(),
            page_title,
            recipe: None,
            suggestions,
            total_items: 0,
            samples: Vec::new(),
        });
    };

    let compiled = validate_recipe(&active)?;
    let extracted = extract_from_document(&document, doc_url, &compiled);
    let total_items = extracted.articles.len();
    let samples = extracted
        .articles
        .into_iter()
        .take(MAX_PREVIEW_ITEMS)
        .map(|a| HtmlPreviewItem {
            title: a.title,
            url: a.url,
            summary: a.summary,
            published_at: a.published_at,
            image_url: a.image_url,
        })
        .collect();

    Ok(HtmlPreviewResponse {
        doc_url: doc_url.to_string(),
        page_title,
        recipe: Some(compiled.normalized),
        suggestions,
        total_items,
        samples,
    })
}

/// Auto-suggest candidate repeating article containers for an HTML document.
pub fn suggest_recipes(html: &str, doc_url: &str) -> Vec<HtmlSelectorSuggestion> {
    let document = Html::parse_document(html);
    suggest_recipes_from_document(&document, doc_url)
}

fn suggest_recipes_from_document(document: &Html, doc_url: &str) -> Vec<HtmlSelectorSuggestion> {
    let base_url = Url::parse(doc_url).ok();
    let mut candidate_selectors: Vec<String> = Vec::new();
    let mut seen_selectors: HashSet<String> = HashSet::new();

    let mut push_sel = |s: String| {
        let trimmed = s.trim().to_string();
        if !trimmed.is_empty() && seen_selectors.insert(trimmed.clone()) {
            candidate_selectors.push(trimmed);
        }
    };

    // 1. High-signal semantic container probes.
    for sel in [
        "main article",
        "article",
        "main section",
        "[role='main'] article",
    ] {
        push_sel(sel.to_string());
    }

    // 2. Structural sibling-group discovery: find parents with >= 2 repeating
    //    children of the same tag (and optional shared stable class).
    let mut group_counts: HashMap<(NodeId, String), usize> = HashMap::new();
    for node in document.tree.nodes() {
        let Some(el_ref) = ElementRef::wrap(node) else {
            continue;
        };
        let tag = el_ref.value().name();
        if !is_container_tag(tag) || has_ignored_ancestor(el_ref) {
            continue;
        }
        let Some(parent) = el_ref.parent().and_then(ElementRef::wrap) else {
            continue;
        };
        let classes = stable_classes(el_ref);
        if let Some(first_cls) = classes.first() {
            let key = (parent.id(), format!("{tag}.{first_cls}"));
            *group_counts.entry(key).or_insert(0) += 1;
        }
        // Also record bare tag under parent when parent has a distinguishing
        // id/class (e.g., `ul.posts > li`, `div.changelog > div`).
        if let Some(parent_sel) = short_element_selector(parent) {
            let key = (parent.id(), format!("{parent_sel} > {tag}"));
            *group_counts.entry(key).or_insert(0) += 1;
        }
    }

    let mut discovered: Vec<String> = group_counts
        .into_iter()
        .filter_map(|((_, sel), count)| (count >= 2).then_some(sel))
        .collect();
    discovered.sort();
    for sel in discovered {
        push_sel(sel);
    }

    // 3. Score every candidate selector by inferring inner fields and measuring
    //    extraction quality.
    let mut scored: Vec<(i32, Vec<String>, HtmlSelectorSuggestion)> = Vec::new();

    for item_sel_str in candidate_selectors {
        let Ok(item_sel) = Selector::parse(&item_sel_str) else {
            continue;
        };
        let items: Vec<ElementRef<'_>> = document.select(&item_sel).take(80).collect();
        if items.len() < 2 {
            continue;
        }
        // Skip containers where almost all items sit inside nav/header/footer.
        let chrome_count = items.iter().filter(|el| is_in_chrome(**el)).count();
        if chrome_count * 2 >= items.len() {
            continue;
        }

        let Some(title_sel_str) = infer_title_selector(&items) else {
            continue;
        };
        let Ok(title_sel) = Selector::parse(&title_sel_str) else {
            continue;
        };
        let link_sel_str = infer_link_selector(&items, &title_sel_str);
        let summary_sel_str = infer_summary_selector(&items, &title_sel);
        let date_sel_str = infer_date_selector(&items);
        let image_sel_str = infer_image_selector(&items);

        let link_sel = link_sel_str
            .as_deref()
            .and_then(|s| Selector::parse(s).ok());
        let summary_sel = summary_sel_str
            .as_deref()
            .and_then(|s| Selector::parse(s).ok());
        let date_sel = date_sel_str
            .as_deref()
            .and_then(|s| Selector::parse(s).ok());

        let mut titles = Vec::new();
        let mut urls = HashSet::new();
        let mut with_summary = 0usize;
        let mut with_date = 0usize;
        let mut in_main = 0usize;
        let mut total_title_len = 0usize;

        for item in &items {
            if is_in_main(*item) {
                in_main += 1;
            }
            let Some(title_el) = item.select(&title_sel).next() else {
                continue;
            };
            let title = collapse_whitespace(&title_el.text().collect::<String>());
            if title.len() < 3 {
                continue;
            }
            total_title_len += title.chars().count();
            titles.push(title);

            if let Some(u) = extract_item_url(
                *item,
                title_el,
                link_sel.as_ref(),
                "href",
                base_url.as_ref(),
            ) {
                urls.insert(u);
            }
            if let Some(sel) = summary_sel.as_ref() {
                if item
                    .select(sel)
                    .next()
                    .is_some_and(|e| !collapse_whitespace(&e.text().collect::<String>()).is_empty())
                {
                    with_summary += 1;
                }
            }
            if let Some(sel) = date_sel.as_ref() {
                if item.select(sel).next().and_then(extract_date).is_some() {
                    with_date += 1;
                }
            }
        }

        let valid_count = titles.len();
        if valid_count < 2 {
            continue;
        }
        let avg_title_len = total_title_len / valid_count;
        if avg_title_len < 6 {
            continue;
        }

        let mut score: i32 = 0;
        // Favor 2..50 valid items (diminishing returns above 15).
        score += (valid_count.min(15) as i32) * 6;
        // High precision: most matched items produce a valid title.
        let hit_ratio = (valid_count * 100) / items.len();
        score += (hit_ratio as i32) / 2;
        // Semantic <article> or headings.
        if item_sel_str.contains("article") {
            score += 35;
        }
        if title_sel_str.starts_with('h') {
            score += 30;
        }
        // Main landmark boost.
        if in_main * 2 >= items.len() {
            score += 25;
        }
        // Distinct URLs boost.
        if urls.len() >= 2 {
            score += 25;
        }
        // Summary & date presence boost.
        if with_summary * 2 >= valid_count {
            score += 20;
        }
        if with_date * 2 >= valid_count {
            score += 20;
        }
        // Reasonable title length (editorial headlines, not 1-word nav items or whole-page blobs).
        if (12..=160).contains(&avg_title_len) {
            score += 20;
        } else if avg_title_len > 240 {
            score -= 25;
        }
        // Slightly prefer simpler selectors when tied.
        score -= (item_sel_str.len() as i32) / 8;

        let label = format!("{item_sel_str} ({valid_count})");
        scored.push((
            score,
            titles,
            HtmlSelectorSuggestion {
                label,
                item_selector: item_sel_str,
                title_selector: title_sel_str,
                link_selector: link_sel_str,
                summary_selector: summary_sel_str,
                date_selector: date_sel_str,
                image_selector: image_sel_str,
                match_count: valid_count,
            },
        ));
    }

    scored.sort_by_key(|a| std::cmp::Reverse(a.0));

    // Deduplicate candidates that extract the exact same title list.
    let mut seen_title_sets: HashSet<Vec<String>> = HashSet::new();
    let mut results = Vec::new();
    for (_, titles, suggestion) in scored {
        let sig: Vec<String> = titles.into_iter().take(5).collect();
        if seen_title_sets.insert(sig) {
            results.push(suggestion);
            if results.len() >= MAX_SUGGESTIONS {
                break;
            }
        }
    }
    results
}

fn infer_title_selector(items: &[ElementRef<'_>]) -> Option<String> {
    let probes = [
        "h1 a",
        "h2 a",
        "h3 a",
        "h4 a",
        "h1",
        "h2",
        "h3",
        "h4",
        ".title a",
        ".title",
        ".post-title",
        ".entry-title",
        ".headline",
        "a[href]",
    ];
    let mut best: Option<(usize, &str)> = None;
    for probe in probes {
        let Ok(sel) = Selector::parse(probe) else {
            continue;
        };
        let hits = items
            .iter()
            .filter(|item| {
                item.select(&sel).next().is_some_and(|el| {
                    let t = collapse_whitespace(&el.text().collect::<String>());
                    t.chars().count() >= 4
                })
            })
            .count();
        if hits * 2 >= items.len() && hits >= 2 {
            // Prefer the first high-coverage semantic heading/title selector.
            if probe.starts_with('h') || probe.starts_with('.') {
                return Some(probe.to_string());
            }
            if best.is_none_or(|(b, _)| hits > b) {
                best = Some((hits, probe));
            }
        }
    }
    best.map(|(_, s)| s.to_string())
}

fn infer_link_selector(items: &[ElementRef<'_>], title_sel_str: &str) -> Option<String> {
    // If the title selector already targets an anchor, reuse it.
    if title_sel_str.ends_with(" a") || title_sel_str == "a[href]" {
        return Some(title_sel_str.to_string());
    }
    let probes = [
        "h1 a[href]",
        "h2 a[href]",
        "h3 a[href]",
        "h4 a[href]",
        "a[href]",
    ];
    for probe in probes {
        let Ok(sel) = Selector::parse(probe) else {
            continue;
        };
        let hits = items
            .iter()
            .filter(|item| item.select(&sel).next().is_some())
            .count();
        if hits * 2 >= items.len() && hits >= 2 {
            return Some(probe.to_string());
        }
    }
    None
}

fn infer_summary_selector(items: &[ElementRef<'_>], title_sel: &Selector) -> Option<String> {
    let probes = [
        ".summary",
        ".excerpt",
        ".description",
        ".entry-summary",
        ".post-excerpt",
        "p",
    ];
    for probe in probes {
        let Ok(sel) = Selector::parse(probe) else {
            continue;
        };
        let hits = items
            .iter()
            .filter(|item| {
                let title_text = item
                    .select(title_sel)
                    .next()
                    .map(|e| collapse_whitespace(&e.text().collect::<String>()))
                    .unwrap_or_default();
                item.select(&sel).next().is_some_and(|el| {
                    let text = collapse_whitespace(&el.text().collect::<String>());
                    text.chars().count() >= 15 && text != title_text
                })
            })
            .count();
        if hits * 2 >= items.len() && hits >= 2 {
            return Some(probe.to_string());
        }
    }
    None
}

fn infer_date_selector(items: &[ElementRef<'_>]) -> Option<String> {
    let probes = [
        "time[datetime]",
        "time",
        "[datetime]",
        ".date",
        ".published",
        ".timestamp",
        ".post-date",
        ".entry-date",
    ];
    for probe in probes {
        let Ok(sel) = Selector::parse(probe) else {
            continue;
        };
        let hits = items
            .iter()
            .filter(|item| item.select(&sel).next().and_then(extract_date).is_some())
            .count();
        if hits * 2 >= items.len() && hits >= 2 {
            return Some(probe.to_string());
        }
    }
    None
}

fn infer_image_selector(items: &[ElementRef<'_>]) -> Option<String> {
    let probes = ["img[src]", "img[data-src]"];
    for probe in probes {
        let Ok(sel) = Selector::parse(probe) else {
            continue;
        };
        let hits = items
            .iter()
            .filter(|item| item.select(&sel).next().is_some())
            .count();
        if hits * 2 >= items.len() && hits >= 2 {
            return Some(probe.to_string());
        }
    }
    None
}

fn is_container_tag(tag: &str) -> bool {
    matches!(tag, "article" | "li" | "div" | "section" | "tr")
}

fn has_ignored_ancestor(el: ElementRef<'_>) -> bool {
    el.ancestors().filter_map(ElementRef::wrap).any(|a| {
        matches!(
            a.value().name(),
            "head" | "script" | "style" | "noscript" | "svg" | "template" | "form"
        )
    })
}

fn is_in_chrome(el: ElementRef<'_>) -> bool {
    el.ancestors().filter_map(ElementRef::wrap).any(|a| {
        if matches!(a.value().name(), "nav" | "header" | "footer" | "aside") {
            return true;
        }
        a.value().classes().any(|c| {
            let lower = c.to_ascii_lowercase();
            matches!(
                lower.as_str(),
                "nav"
                    | "navbar"
                    | "menu"
                    | "sidebar"
                    | "footer"
                    | "header"
                    | "breadcrumb"
                    | "breadcrumbs"
                    | "pagination"
                    | "toc"
            )
        })
    })
}

fn is_in_main(el: ElementRef<'_>) -> bool {
    el.ancestors().filter_map(ElementRef::wrap).any(|a| {
        a.value().name() == "main"
            || a.value().attr("role") == Some("main")
            || a.value().classes().any(|c| {
                let lower = c.to_ascii_lowercase();
                lower.contains("main")
                    || lower.contains("content")
                    || lower.contains("posts")
                    || lower.contains("blog")
                    || lower.contains("changelog")
                    || lower.contains("entries")
                    || lower.contains("articles")
            })
    })
}

fn stable_classes(el: ElementRef<'_>) -> Vec<String> {
    el.value()
        .classes()
        .filter(|c| is_stable_css_ident(c))
        .map(String::from)
        .collect()
}

fn is_stable_css_ident(ident: &str) -> bool {
    if ident.is_empty() || ident.len() > 40 {
        return false;
    }
    // Reject utility-heavy or hashed classes (e.g. Tailwind `px-4`, `hover:...`,
    // CSS-module hashes with many digits).
    if ident.contains(':') || ident.contains('/') || ident.contains('[') {
        return false;
    }
    let digits = ident.chars().filter(|c| c.is_ascii_digit()).count();
    if digits > 3 {
        return false;
    }
    let first = ident.chars().next().unwrap_or('0');
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    ident
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn short_element_selector(el: ElementRef<'_>) -> Option<String> {
    let tag = el.value().name();
    if matches!(tag, "html" | "body") {
        return None;
    }
    if let Some(id) = el.value().id() {
        if is_stable_css_ident(id) {
            return Some(format!("{tag}#{id}"));
        }
    }
    if let Some(cls) = stable_classes(el).first() {
        return Some(format!("{tag}.{cls}"));
    }
    if matches!(tag, "main" | "ul" | "ol" | "tbody") {
        return Some(tag.to_string());
    }
    None
}

fn extract_page_title(document: &Html, base_url: Option<&Url>, doc_url: &str) -> String {
    if let Some(title_el) = document.select(&TITLE_TAG_SEL).next() {
        let t = collapse_whitespace(&title_el.text().collect::<String>());
        if !t.is_empty() {
            return t;
        }
    }
    base_url
        .and_then(|u| u.host_str().map(String::from))
        .unwrap_or_else(|| doc_url.to_string())
}

fn extract_favicon(document: &Html, base_url: Option<&Url>) -> Option<String> {
    if let Some(link) = document.select(&ICON_LINK_SEL).next() {
        if let Some(href) = link.value().attr("href") {
            if let Some(resolved) = resolve_http_url(href, base_url) {
                return Some(resolved);
            }
        }
    }
    base_url
        .and_then(|u| u.host_str())
        .map(|h| format!("https://www.google.com/s2/favicons?domain={h}&sz=64"))
}

fn extract_item_url(
    item_el: ElementRef<'_>,
    title_el: ElementRef<'_>,
    link_sel: Option<&Selector>,
    link_attr: &str,
    base_url: Option<&Url>,
) -> Option<String> {
    // 1. Explicit link selector.
    if let Some(sel) = link_sel {
        if let Some(el) = item_el.select(sel).next() {
            if let Some(raw) = el.value().attr(link_attr) {
                if let Some(resolved) = resolve_http_url(raw, base_url) {
                    return Some(resolved);
                }
            }
        }
        return None;
    }

    // 2. Title element itself has the attribute (e.g. `h2 a`).
    if let Some(raw) = title_el.value().attr(link_attr) {
        if let Some(resolved) = resolve_http_url(raw, base_url) {
            return Some(resolved);
        }
    }

    // 3. Anchor inside the title element.
    if let Some(a) = title_el.select(&ANCHOR_HREF_SEL).next() {
        if let Some(raw) = a.value().attr(link_attr) {
            if let Some(resolved) = resolve_http_url(raw, base_url) {
                return Some(resolved);
            }
        }
    }

    // 4. Item element itself is an anchor (e.g. `<a class="card" href="...">`).
    if let Some(raw) = item_el.value().attr(link_attr) {
        if let Some(resolved) = resolve_http_url(raw, base_url) {
            return Some(resolved);
        }
    }

    // 5. First anchor inside the item.
    if let Some(a) = item_el.select(&ANCHOR_HREF_SEL).next() {
        if let Some(raw) = a.value().attr(link_attr) {
            if let Some(resolved) = resolve_http_url(raw, base_url) {
                return Some(resolved);
            }
        }
    }

    None
}

fn extract_image_url(img_el: ElementRef<'_>, base_url: Option<&Url>) -> Option<String> {
    let raw = img_el
        .value()
        .attr("src")
        .filter(|s| !s.trim().is_empty() && !s.trim_start().starts_with("data:"))
        .or_else(|| img_el.value().attr("data-src"))
        .or_else(|| img_el.value().attr("data-original"))
        .or_else(|| {
            img_el
                .value()
                .attr("srcset")
                .and_then(|ss| ss.split(',').next())
                .and_then(|first| first.split_whitespace().next())
        })
        .or_else(|| img_el.value().attr("content"))?;
    resolve_http_url(raw, base_url)
}

fn resolve_http_url(raw: &str, base_url: Option<&Url>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = match Url::parse(trimmed) {
        Ok(u) => u,
        Err(_) => base_url?.join(trimmed).ok()?,
    };
    match resolved.scheme() {
        "http" | "https" if resolved.host_str().is_some() => Some(resolved.to_string()),
        _ => None,
    }
}

fn extract_date(el: ElementRef<'_>) -> Option<String> {
    let raw = el
        .value()
        .attr("datetime")
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| collapse_whitespace(&el.text().collect::<String>()));
    parse_date_string(&raw).map(|dt| clamp_publish_date(dt).to_rfc3339())
}

/// Parse common human-readable and machine-readable date formats into UTC.
pub fn parse_date_string(raw: &str) -> Option<DateTime<Utc>> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&Utc));
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(s) {
        return Some(dt.with_timezone(&Utc));
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M",
        "%Y/%m/%d %H:%M:%S",
        "%Y/%m/%d %H:%M",
    ] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(s, fmt) {
            return Some(Utc.from_utc_datetime(&ndt));
        }
    }
    for fmt in [
        "%Y-%m-%d",
        "%Y/%m/%d",
        "%Y.%m.%d",
        "%B %d, %Y",
        "%b %d, %Y",
        "%d %B %Y",
        "%d %b %Y",
        "%B %d %Y",
        "%b %d %Y",
        "%Y年%m月%d日",
    ] {
        if let Ok(nd) = NaiveDate::parse_from_str(s, fmt) {
            let ndt = nd.and_hms_opt(0, 0, 0)?;
            return Some(Utc.from_utc_datetime(&ndt));
        }
    }
    None
}

fn collapse_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_ws = true;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

/// Keep a tiny helper map for deduplicating titles when testing/debugging.
#[allow(dead_code)]
fn _unused_map_guard(_: HashMap<String, usize>) {}

#[cfg(test)]
mod tests {
    use super::*;

    const BLOG_HTML: &str = r#"
    <!doctype html>
    <html>
      <head>
        <title>Acme Engineering Blog</title>
        <link rel="icon" href="/favicon.png" />
      </head>
      <body>
        <header>
          <nav>
            <a href="/">Home</a>
            <a href="/docs">Docs</a>
            <a href="/pricing">Pricing</a>
          </nav>
        </header>
        <main>
          <article class="post-card">
            <h2><a href="/blog/rust-sqlite">Tuning SQLite WAL for Desktop Apps</a></h2>
            <time datetime="2026-11-10T09:00:00Z">November 10, 2026</time>
            <p class="excerpt">How we cut write latency by 70% using a dedicated writer pool. <script>alert('xss')</script><a href="/notes/wal">Read notes</a></p>
            <img src="/images/wal.png" alt="WAL diagram" />
          </article>
          <article class="post-card">
            <h2><a href="/blog/editorial-typography">Editorial Quiet: Designing Calm Software</a></h2>
            <time datetime="2026-11-05">November 5, 2026</time>
            <p class="excerpt">Why warm paper surfaces and restrained accents outlast flashy dashboards.</p>
            <img data-src="/images/type.png" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
          </article>
          <article class="post-card">
            <h2><a href="https://example.org/external-post">Shipping Local-First Search</a></h2>
            <time>October 28, 2026</time>
            <p class="excerpt">Combining FTS5 trigrams with hybrid ranking on a single SQLite file.</p>
          </article>
        </main>
        <footer>
          <a href="/privacy">Privacy</a>
          <a href="/terms">Terms</a>
        </footer>
      </body>
    </html>
    "#;

    const CHANGELOG_HTML: &str = r#"
    <!doctype html>
    <html>
      <head><title>Widget Changelog</title></head>
      <body>
        <div class="changelog-list">
          <div class="release">
            <h3><a href="releases/v2-4">Widget 2.4 — Faster Sync</a></h3>
            <span class="date">2026-12-01</span>
            <p>Conditional GET support and lower memory usage across all platforms.</p>
          </div>
          <div class="release">
            <h3><a href="releases/v2-3">Widget 2.3 — Dark Paper Theme</a></h3>
            <span class="date">2026-11-18</span>
            <p>Added a neutral graphite dark mode tuned for late-night reading sessions.</p>
          </div>
        </div>
      </body>
    </html>
    "#;

    #[test]
    fn validates_only_http_and_https_urls() {
        assert_eq!(
            validate_http_url("https://example.com/blog")
                .unwrap()
                .as_str(),
            "https://example.com/blog"
        );
        assert_eq!(
            validate_http_url("http://localhost:8080/news")
                .unwrap()
                .as_str(),
            "http://localhost:8080/news"
        );
        assert_eq!(
            validate_http_url("example.com/changelog").unwrap().as_str(),
            "https://example.com/changelog"
        );
        for bad in [
            "",
            "   ",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<h1>hi</h1>",
            "ftp://example.com/feed",
        ] {
            let err = validate_http_url(bad).unwrap_err();
            assert_eq!(
                err.code_str(),
                "htmlInvalidUrl",
                "expected rejection for {bad}"
            );
        }
    }

    #[test]
    fn rejects_invalid_css_selectors_with_coded_detail() {
        let recipe = HtmlSelectorRecipe {
            target_url: "https://example.com/blog".into(),
            item_selector: "article >> !!bad".into(),
            title_selector: "h2".into(),
            link_selector: None,
            summary_selector: None,
            date_selector: None,
            image_selector: None,
            link_attr: None,
        };
        let err = validate_recipe(&recipe).err().expect("should fail");
        assert_eq!(err.code_str(), "htmlInvalidSelector");
        assert!(err.to_string().contains("item"));
    }

    #[test]
    fn auto_suggests_blog_and_changelog_containers() {
        let preview = preview_html(BLOG_HTML, "https://acme.test/blog/", None).unwrap();
        assert_eq!(preview.page_title, "Acme Engineering Blog");
        assert!(!preview.suggestions.is_empty());
        assert_eq!(preview.total_items, 3);
        assert_eq!(preview.samples.len(), 3);
        assert_eq!(
            preview.samples[0].title,
            "Tuning SQLite WAL for Desktop Apps"
        );
        assert_eq!(
            preview.samples[0].url.as_deref(),
            Some("https://acme.test/blog/rust-sqlite")
        );
        assert!(preview.samples[0].published_at.is_some());
        assert!(preview.samples[0]
            .summary
            .as_deref()
            .is_some_and(|s| s.contains("dedicated writer pool")));

        let changelog =
            preview_html(CHANGELOG_HTML, "https://widget.test/changelog/", None).unwrap();
        assert_eq!(changelog.total_items, 2);
        assert_eq!(
            changelog.samples[0].url.as_deref(),
            Some("https://widget.test/changelog/releases/v2-4")
        );
    }

    #[test]
    fn resolves_relative_urls_and_sanitizes_summary_html() {
        let recipe = HtmlSelectorRecipe {
            target_url: "https://acme.test/blog/".into(),
            item_selector: "article.post-card".into(),
            title_selector: "h2 a".into(),
            link_selector: Some("h2 a".into()),
            summary_selector: Some("p.excerpt".into()),
            date_selector: Some("time".into()),
            image_selector: Some("img".into()),
            link_attr: None,
        };
        let extracted = extract_articles(BLOG_HTML, "https://acme.test/blog/", &recipe).unwrap();
        assert_eq!(extracted.articles.len(), 3);
        assert_eq!(
            extracted.favicon_url.as_deref(),
            Some("https://acme.test/favicon.png")
        );

        let first = &extracted.articles[0];
        assert_eq!(
            first.url.as_deref(),
            Some("https://acme.test/blog/rust-sqlite")
        );
        assert_eq!(
            first.image_url.as_deref(),
            Some("https://acme.test/images/wal.png")
        );
        let html = first.content_html.as_deref().unwrap();
        assert!(!html.contains("<script"), "script tag must be stripped");
        assert!(
            html.contains("https://acme.test/notes/wal"),
            "relative links in summary must be rewritten against doc_url"
        );

        // Second item uses lazy-loaded `data-src` with a `data:` placeholder in `src`.
        assert_eq!(
            extracted.articles[1].image_url.as_deref(),
            Some("https://acme.test/images/type.png")
        );
    }

    #[test]
    fn caps_preview_samples_at_five() {
        let mut items = String::new();
        for i in 1..=8 {
            items.push_str(&format!(
                "<article><h2><a href=\"/p/{i}\">Article number {i} title</a></h2><p>Summary body for article number {i}.</p></article>"
            ));
        }
        let html = format!("<html><body><main>{items}</main></body></html>");
        let preview = preview_html(&html, "https://example.com/", None).unwrap();
        assert_eq!(preview.total_items, 8);
        assert_eq!(preview.samples.len(), MAX_PREVIEW_ITEMS);
    }

    #[test]
    fn supports_custom_link_attr_and_drops_javascript_links() {
        let html = r#"
        <html><body>
          <div class="row" data-href="/safe/1"><h3>Safe Item One</h3></div>
          <div class="row" data-href="javascript:alert(1)"><h3>Unsafe Link Item</h3></div>
        </body></html>
        "#;
        let recipe = HtmlSelectorRecipe {
            target_url: "https://example.com/list".into(),
            item_selector: "div.row".into(),
            title_selector: "h3".into(),
            link_selector: None,
            summary_selector: None,
            date_selector: None,
            image_selector: None,
            link_attr: Some("data-href".into()),
        };
        let extracted = extract_articles(html, "https://example.com/list", &recipe).unwrap();
        assert_eq!(extracted.articles.len(), 2);
        assert_eq!(
            extracted.articles[0].url.as_deref(),
            Some("https://example.com/safe/1")
        );
        assert_eq!(extracted.articles[1].url, None);
    }
}

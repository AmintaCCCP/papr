//! Full-text article extraction pipeline.
//!
//! Combines deterministic, zero-JS-runtime extraction rules inspired by
//! `webxtract` (`taehnkim/webxtract`) with `dom_smoothie` Readability and an
//! optional, manually updatable `webxtract` (Bun + npm) fallback engine:
//!
//! 1. **React 18+ / Next.js Streaming SSR reconstruction** (`streaming_ssr`)
//! 2. **Rich metadata extraction** (`metadata`: JSON-LD `@graph` + `@id`
//!    resolution, OpenGraph/meta fallbacks, verified site-name title cleaning)
//! 3. **Community discussion thread extraction** (`discussions`: Hacker News,
//!    Reddit, GitHub Issues/PRs, X/Twitter)
//! 4. **Academic & technical content preservation** (`academic`: KaTeX /
//!    MathJax / MathML -> clean LaTeX + footnote/endnote preservation)
//! 5. **Optional `webxtract` fallback** (`webxtract`): triggered automatically
//!    when native extraction fails or yields insufficient content (or when
//!    explicitly requested) AND the user has enabled + installed the engine.
//!    Every byte of HTML returned by either path is sanitized via
//!    [`crate::sanitize::sanitize`].

pub mod academic;
pub mod discussions;
pub mod layout;
pub mod metadata;
pub mod site_rules;
pub mod streaming_ssr;
pub mod webxtract;

use crate::error::{AppError, AppResult};
use crate::sanitize;
use dom_smoothie::Readability;
pub use metadata::{clean_title, extract_metadata, lead_image, ExtractedMetadata};
pub use webxtract::{
    WebxtractEngineInfo, WebxtractEngineManager, WebxtractEngineStatus, WebxtractOutput,
    WebxtractUpdateInfo, CODE_WEBXTRACT_MISSING, CODE_WEBXTRACT_START,
};

/// Minimum extracted plain-text character count below which a complex web page
/// is considered to have yielded insufficient content and becomes eligible for
/// automatic `webxtract` fallback (when enabled & installed).
pub const MIN_NATIVE_TEXT_CHARS: usize = 120;

/// Minimum raw HTML byte length before a short native extraction is treated as
/// likely incomplete (small static pages genuinely have short text).
const MIN_RAW_HTML_FOR_FALLBACK_BYTES: usize = 1024;

/// Result of the native (or fallback-assisted) extraction pipeline.
#[derive(Debug, Clone)]
pub struct ExtractedArticle {
    /// Sanitized HTML ready for SQLite storage and reader rendering.
    pub html: String,
    /// Structured metadata (JSON-LD `@graph`, OpenGraph, cleaned title, etc.).
    pub metadata: ExtractedMetadata,
    /// `true` when the optional `webxtract` engine produced the final HTML.
    pub used_fallback: bool,
}

/// Extract the main article HTML from a full web page, then sanitize it.
/// `dom_smoothie`'s reader is not `Send`, so this stays fully synchronous —
/// call it inside `spawn_blocking`, never across an `.await`.
pub fn extract_article(html: &str, url: &str) -> AppResult<String> {
    extract_article_native(html, url).map(|a| a.html)
}

/// Maximum extracted plain-text character count below which a page matching
/// strong anti-bot/verification challenge phrases is rejected as an interstitial.
const MAX_CHALLENGE_TEXT_CHARS: usize = 600;

/// Maximum extracted plain-text character count below which a page matching
/// generic challenge/captcha tokens is rejected as an interstitial.
const MAX_GENERIC_CHALLENGE_TEXT_CHARS: usize = 260;

/// Strong challenge/interstitial phrases that indicate a verification gate
/// rather than real article prose when the extracted body is short.
const STRONG_CHALLENGE_PHRASES: &[&str] = &[
    "verify you are human",
    "please verify you are a human",
    "just a moment",
    "secitptpage",
    "wappoc_appmsgcaptcha",
    "cf-browser-verification",
    "checking your browser",
    "checking if the site connection is secure",
    "enable javascript and cookies",
    "please enable javascript",
    "enable javascript to continue",
    "javascript is required to",
    "complete the security check",
    "security verification",
    "are you a robot",
    "bot verification",
    "attention required!",
    "environment abnormal",
    "环境异常",
    "请完成安全验证",
    "人机验证",
    "安全验证",
    "访问验证",
    "访问受限",
    "滑块验证",
    "滑动验证",
];

/// Broader challenge/captcha markers checked only when extracted text is very
/// short (e.g. `< MAX_GENERIC_CHALLENGE_TEXT_CHARS` or `< MIN_NATIVE_TEXT_CHARS`).
const GENERIC_CHALLENGE_MARKERS: &[&str] = &[
    "captcha",
    "recaptcha",
    "hcaptcha",
    "turnstile",
    "challenge-platform",
    "cf-chl-",
    "enable javascript",
    "ddos-guard",
    "access denied",
    "验证码",
    "滑块",
];

fn contains_any_marker(lower_haystack: &str, markers: &[&str]) -> bool {
    markers.iter().any(|m| lower_haystack.contains(m))
}

/// Detect whether `raw_html` + `extracted_text` represent an anti-bot,
/// captcha, or JS-challenge interstitial page with no real long article body.
fn is_challenge_or_interstitial_page(raw_html: &str, extracted_text: &str) -> bool {
    let text_chars = extracted_text.chars().count();
    if text_chars >= MAX_CHALLENGE_TEXT_CHARS {
        return false;
    }

    let lower_text = extracted_text.to_ascii_lowercase();
    if contains_any_marker(&lower_text, STRONG_CHALLENGE_PHRASES) {
        return true;
    }

    let lower_html = raw_html.to_ascii_lowercase();
    if text_chars < MAX_GENERIC_CHALLENGE_TEXT_CHARS
        && (contains_any_marker(&lower_text, GENERIC_CHALLENGE_MARKERS)
            || contains_any_marker(&lower_html, STRONG_CHALLENGE_PHRASES))
    {
        return true;
    }

    text_chars < MIN_NATIVE_TEXT_CHARS
        && contains_any_marker(&lower_html, GENERIC_CHALLENGE_MARKERS)
}

/// Format plain-text JSON-LD `articleBody` into clean paragraph HTML, decoding
/// HTML entities, escaping HTML special characters, splitting paragraphs on
/// blank lines (or single newlines when no blank lines are present), and
/// sanitizing.
fn format_json_ld_article_body_html(body: &str, url: &str) -> String {
    let decoded = sanitize::decode_html_entities(body);
    let normalized = decoded.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let mut html = String::with_capacity(trimmed.len() + 64);
    if trimmed.contains("\n\n") {
        let mut current_lines: Vec<&str> = Vec::new();
        for line in trimmed.split('\n') {
            let line_trimmed = line.trim();
            if line_trimmed.is_empty() {
                if !current_lines.is_empty() {
                    html.push_str("<p>");
                    for (i, part) in current_lines.iter().enumerate() {
                        if i > 0 {
                            html.push_str("<br>");
                        }
                        html.push_str(&sanitize::escape_html(part));
                    }
                    html.push_str("</p>");
                    current_lines.clear();
                }
            } else {
                current_lines.push(line_trimmed);
            }
        }
        if !current_lines.is_empty() {
            html.push_str("<p>");
            for (i, part) in current_lines.iter().enumerate() {
                if i > 0 {
                    html.push_str("<br>");
                }
                html.push_str(&sanitize::escape_html(part));
            }
            html.push_str("</p>");
        }
    } else if trimmed.contains('\n') {
        for line in trimmed.split('\n') {
            let line_trimmed = line.trim();
            if !line_trimmed.is_empty() {
                html.push_str("<p>");
                html.push_str(&sanitize::escape_html(line_trimmed));
                html.push_str("</p>");
            }
        }
    } else {
        html.push_str("<p>");
        html.push_str(&sanitize::escape_html(trimmed));
        html.push_str("</p>");
    }

    sanitize::sanitize(&html, Some(url))
}

/// Attempt deterministic JSON-LD `articleBody` fallback extraction when
/// Readability fails or produces insufficient content.
fn try_extract_json_ld_fallback(reconstructed_html: &str, url: &str) -> Option<String> {
    let body = metadata::extract_json_ld_article_body(reconstructed_html)?;
    let sanitized = format_json_ld_article_body_html(&body, url);
    let text = sanitize::html_to_text(&sanitized);
    if text.chars().count() >= MIN_NATIVE_TEXT_CHARS
        && !is_challenge_or_interstitial_page(reconstructed_html, &text)
    {
        Some(sanitized)
    } else {
        None
    }
}

/// Run the full deterministic native extraction pipeline (no JS runtime):
/// Streaming SSR reconstruction -> Metadata -> Discussion thread OR
/// Academic preprocessing + `dom_smoothie::Readability` + Footnotes ->
/// JSON-LD `articleBody` fallback + anti-bot interstitial guard ->
/// `sanitize::sanitize`.
pub fn extract_article_native(html: &str, url: &str) -> AppResult<ExtractedArticle> {
    // 1. Reconstruct React 18+ / Next.js streaming SSR Suspense blocks before
    //    any DOM analysis runs.
    let reconstructed = streaming_ssr::reconstruct_streaming_ssr(html);

    // 2. Extract rich metadata (JSON-LD @graph, OpenGraph, cleaned title).
    let metadata = metadata::extract_metadata(&reconstructed, url);

    // 3. Try deterministic community discussion thread extraction first
    //    (HN, Reddit, GitHub Issues/PRs, X/Twitter).
    if let Some(discussion_html) = discussions::try_extract_discussion(&reconstructed, url) {
        let sanitized = sanitize::sanitize(&discussion_html, Some(url));
        let text = sanitize::html_to_text(&sanitized);
        if !text.trim().is_empty() && !is_challenge_or_interstitial_page(&reconstructed, &text) {
            return Ok(ExtractedArticle {
                html: sanitized,
                metadata,
                used_fallback: false,
            });
        }
    }

    // 4. Preserve academic math formulas, capture footnotes, and normalize
    //    CSS-driven layout semantics (pre-wrap breaks, flex/grid inline spacing,
    //    small-image dimensions/roles, nav/promo noise) before site-specific
    //    rules or `dom_smoothie` run.
    let footnotes = academic::extract_footnotes(&reconstructed);
    let math_normalized = academic::normalize_math_html(&reconstructed);
    let layout_normalized = layout::normalize_layout_html(&math_normalized);

    // 4a. Try built-in site-specific extraction & denoising rules first.
    if let Some(site_html) = site_rules::try_extract_with_site_rule(&layout_normalized, url) {
        let with_footnotes = academic::reattach_missing_footnotes(&site_html, &footnotes);
        let sanitized = sanitize::sanitize(&with_footnotes, Some(url));
        let text = sanitize::html_to_text(&sanitized);
        if text.chars().count() >= MIN_NATIVE_TEXT_CHARS
            && !is_challenge_or_interstitial_page(&reconstructed, &text)
        {
            return Ok(ExtractedArticle {
                html: sanitized,
                metadata,
                used_fallback: false,
            });
        }
    }

    let readability_outcome: AppResult<String> = (|| {
        let mut readability = Readability::new(layout_normalized.as_str(), Some(url), None)
            .map_err(|e| AppError::other(format!("readability init: {e}")))?;
        let article = readability
            .parse()
            .map_err(|e| AppError::other(format!("readability parse: {e}")))?;
        let content = article.content.to_string();
        if content.trim().is_empty() {
            return Err(AppError::code("noExtractableContent"));
        }

        // 5. Re-attach any footnotes stripped by Readability, then sanitize.
        let with_footnotes = academic::reattach_missing_footnotes(&content, &footnotes);
        let sanitized = sanitize::sanitize(&with_footnotes, Some(url));
        if sanitized.trim().is_empty() {
            return Err(AppError::code("noExtractableContent"));
        }
        Ok(sanitized)
    })();

    match readability_outcome {
        Ok(sanitized) => {
            let text = sanitize::html_to_text(&sanitized);
            let text_chars = text.chars().count();
            if text_chars < MIN_NATIVE_TEXT_CHARS {
                if let Some(ld_html) = try_extract_json_ld_fallback(&reconstructed, url) {
                    return Ok(ExtractedArticle {
                        html: ld_html,
                        metadata,
                        used_fallback: false,
                    });
                }
            }
            if is_challenge_or_interstitial_page(&reconstructed, &text) {
                return Err(AppError::code("noExtractableContent"));
            }
            Ok(ExtractedArticle {
                html: sanitized,
                metadata,
                used_fallback: false,
            })
        }
        Err(err) => {
            if let Some(ld_html) = try_extract_json_ld_fallback(&reconstructed, url) {
                return Ok(ExtractedArticle {
                    html: ld_html,
                    metadata,
                    used_fallback: false,
                });
            }
            if is_challenge_or_interstitial_page(&reconstructed, "") {
                return Err(AppError::code("noExtractableContent"));
            }
            Err(err)
        }
    }
}

/// Decide whether the extraction pipeline should invoke the optional
/// `webxtract` fallback engine given the raw page HTML, the native extraction
/// outcome, and whether the caller explicitly requested deep extraction.
pub fn should_fallback_to_webxtract(
    raw_html: &str,
    native_result: &AppResult<ExtractedArticle>,
    force_webxtract: bool,
) -> bool {
    if force_webxtract {
        return true;
    }
    match native_result {
        Err(_) => true,
        Ok(article) => {
            let text_chars = sanitize::html_to_text(&article.html).chars().count();
            if text_chars == 0 {
                return true;
            }
            text_chars < MIN_NATIVE_TEXT_CHARS && raw_html.len() >= MIN_RAW_HTML_FOR_FALLBACK_BYTES
        }
    }
}

/// Run native extraction first (on the blocking pool), and if
/// [`should_fallback_to_webxtract`] triggers AND `webxtract_enabled` is `true`
/// AND `engine` is installed, automatically fall back to `webxtract` with
/// mandatory [`sanitize::sanitize`] post-processing.
pub async fn extract_article_with_fallback(
    html: String,
    url: String,
    engine: Option<&WebxtractEngineManager>,
    webxtract_enabled: bool,
    force_webxtract: bool,
) -> AppResult<ExtractedArticle> {
    let html_for_native = html.clone();
    let url_for_native = url.clone();
    let native_result = tokio::task::spawn_blocking(move || {
        extract_article_native(&html_for_native, &url_for_native)
    })
    .await
    .map_err(|e| AppError::other(format!("extraction task: {e}")))?;

    let wants_fallback = should_fallback_to_webxtract(&html, &native_result, force_webxtract);
    if wants_fallback && webxtract_enabled {
        if let Some(mgr) = engine.filter(|m| m.installed()) {
            match mgr.extract_sanitized(&html, &url).await {
                Ok(out) => {
                    let fallback_chars = sanitize::html_to_text(&out.html).chars().count();
                    let native_chars = native_result
                        .as_ref()
                        .map(|a| sanitize::html_to_text(&a.html).chars().count())
                        .unwrap_or(0);
                    if fallback_chars > 0 && (force_webxtract || fallback_chars > native_chars) {
                        let mut metadata = native_result
                            .as_ref()
                            .map(|a| a.metadata.clone())
                            .unwrap_or_else(|_| metadata::extract_metadata(&html, &url));
                        if metadata.title.is_none() {
                            metadata.title = out.title;
                        }
                        if metadata.author.is_none() {
                            metadata.author = out.author;
                        }
                        if metadata.description.is_none() {
                            metadata.description = out.description;
                        }
                        return Ok(ExtractedArticle {
                            html: out.html,
                            metadata,
                            used_fallback: true,
                        });
                    }
                }
                Err(e) => {
                    log::warn!("webxtract fallback failed for {url}: {e}");
                }
            }
        }
    }

    native_result
}

/// Structured output of [`extract_for_clip`] for saving standalone web pages
/// into the hidden `web_clip` virtual source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClippedPage {
    pub title: String,
    pub byline: Option<String>,
    pub content_html: String,
    pub body_text: String,
    pub lead_image: Option<String>,
    pub is_fallback_bookmark: bool,
}

/// Extract structured article fields (`title`, `byline`, sanitized `content_html`,
/// `body_text`, `lead_image`) for web clipping via `dom_smoothie::Readability`.
///
/// When `extract_article_native` yields `noExtractableContent` (or fails to
/// parse a minimal/JS-only page), this degrades gracefully into a metadata-only
/// bookmark preserving the page title, description, lead image, and original link.
///
/// Must be called inside `tokio::task::spawn_blocking` because `dom_smoothie`
/// is not `Send`.
pub fn extract_for_clip(html: &str, url: &str) -> ClippedPage {
    match extract_article_native(html, url) {
        Ok(extracted) => {
            let title = extracted
                .metadata
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| url.to_string());
            let byline = extracted
                .metadata
                .author
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let body_text = sanitize::html_to_text(&extracted.html);
            let lead_image = extracted.metadata.lead_image;
            ClippedPage {
                title,
                byline,
                content_html: extracted.html,
                body_text,
                lead_image,
                is_fallback_bookmark: false,
            }
        }
        Err(_) => {
            let meta = metadata::extract_metadata(html, url);
            let title = meta
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| url.to_string());
            let byline = meta
                .author
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let mut parts = Vec::new();
            if let Some(desc) = meta
                .description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(format!("<p>{}</p>", sanitize::escape_html(desc)));
            }
            parts.push(format!(
                "<p><a href=\"{}\">{}</a></p>",
                sanitize::escape_html(url),
                sanitize::escape_html(url)
            ));
            let content_html = sanitize::sanitize(&parts.join("\n"), Some(url));
            let body_text = sanitize::html_to_text(&content_html);
            ClippedPage {
                title,
                byline,
                content_html,
                body_text,
                lead_image: meta.lead_image,
                is_fallback_bookmark: true,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lead_image_reads_og_image() {
        let html = r#"<meta property="og:image" content="https://ex.com/a.jpg">"#;
        assert_eq!(
            lead_image(html, "https://site.test/post").as_deref(),
            Some("https://ex.com/a.jpg")
        );
    }

    #[test]
    fn lead_image_resolves_relative_urls() {
        let html = r#"<meta name="twitter:image" content="/img/a.jpg">"#;
        assert_eq!(
            lead_image(html, "https://site.test/post/1").as_deref(),
            Some("https://site.test/img/a.jpg")
        );
    }

    #[test]
    fn native_extraction_reconstructs_streaming_ssr_before_readability() {
        let html = r#"<!doctype html>
<html><head><title>Next.js Stream | Example</title><meta property="og:site_name" content="Example"></head>
<body>
<main>
  <!--$?--><template id="B:0"></template><div>Loading article...</div><!--/$-->
</main>
<div hidden id="S:0">
  <article>
    <h1>Next.js Stream</h1>
    <p>This is a full-length streamed article paragraph with enough prose for Readability to select it cleanly and accurately without needing any JavaScript runtime execution in the extractor.</p>
    <p>Second paragraph confirming that multiple streamed blocks survive Readability scoring and sanitization intact.</p>
  </article>
</div>
<script>$RC("B:0","S:0")</script>
</body></html>"#;

        let extracted = extract_article_native(html, "https://example.com/stream").unwrap();
        assert_eq!(extracted.metadata.title.as_deref(), Some("Next.js Stream"));
        assert!(extracted
            .html
            .contains("full-length streamed article paragraph"));
        assert!(!extracted.html.contains("Loading article..."));
        assert!(!extracted.used_fallback);
    }

    #[test]
    fn native_extraction_preserves_katex_math_and_footnotes() {
        let html = r##"<!doctype html>
<html><head><title>Paper Summary</title></head>
<body>
<article>
  <h1>Paper Summary</h1>
  <p>Consider the energy identity <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math></span><span class="katex-html">Emc2</span></span> which appears throughout relativistic mechanics<sup id="fnref:1"><a href="#fn:1" role="doc-noteref">1</a></sup>. We expand the derivation in detail below to verify how Readability keeps technical prose.</p>
  <div class="katex-display"><span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">\nabla \cdot \mathbf{E} = \frac{\rho}{\varepsilon_0}</annotation></semantics></math></span><span class="katex-html">divE</span></span></div>
  <p>Another detailed paragraph discussing experimental measurements and numerical error bounds across multiple trials in the laboratory setting.</p>
</article>
<footer class="site-footer">
  <section class="footnotes" role="doc-endnotes">
    <ol>
      <li id="fn:1" role="doc-endnote"><p>Einstein, A. (1905). Annalen der Physik. <a href="#fnref:1">↩</a></p></li>
    </ol>
  </section>
</footer>
</body></html>"##;

        let extracted = extract_article(html, "https://arxiv-blog.test/paper").unwrap();
        assert!(
            extracted.contains(r"\(E = mc^2\)"),
            "inline LaTeX missing: {extracted}"
        );
        assert!(
            extracted.contains(r"$$\nabla \cdot \mathbf{E} = \frac{\rho}{\varepsilon_0}$$"),
            "display LaTeX missing: {extracted}"
        );
        assert!(
            extracted.contains("Einstein, A. (1905). Annalen der Physik."),
            "footnote missing: {extracted}"
        );
    }

    #[test]
    fn should_fallback_triggers_on_error_short_content_or_force() {
        let big_html = "<div>".repeat(400) + "</div>".repeat(400).as_str();
        let err_res: AppResult<ExtractedArticle> = Err(AppError::code("noExtractableContent"));
        assert!(should_fallback_to_webxtract(&big_html, &err_res, false));

        let short_ok = Ok(ExtractedArticle {
            html: "<p>Loading...</p>".to_string(),
            metadata: ExtractedMetadata::default(),
            used_fallback: false,
        });
        assert!(should_fallback_to_webxtract(&big_html, &short_ok, false));
        assert!(!should_fallback_to_webxtract(
            "<p>Loading...</p>",
            &short_ok,
            false
        ));

        let long_ok = Ok(ExtractedArticle {
            html: format!("<p>{}</p>", "word ".repeat(60)),
            metadata: ExtractedMetadata::default(),
            used_fallback: false,
        });
        assert!(!should_fallback_to_webxtract(&big_html, &long_ok, false));
        assert!(should_fallback_to_webxtract(&big_html, &long_ok, true));
    }

    #[test]
    fn extract_for_clip_returns_structured_article_and_falls_back_to_bookmark() {
        let article_html = r#"<!doctype html>
<html><head>
  <title>Deep Dive Essay | Blog</title>
  <meta property="og:site_name" content="Blog">
  <meta name="author" content="Grace Hopper">
  <meta property="og:image" content="https://example.com/cover.png">
</head>
<body><article>
  <h1>Deep Dive Essay</h1>
  <p>This essay explores local-first software architecture with enough prose for readability to extract cleanly into a structured clipped article for offline reading.</p>
  <p>Second paragraph providing additional context and signal for readability scoring.</p>
</article></body></html>"#;

        let clipped = extract_for_clip(article_html, "https://example.com/essay");
        assert!(!clipped.is_fallback_bookmark);
        assert_eq!(clipped.title, "Deep Dive Essay");
        assert_eq!(clipped.byline.as_deref(), Some("Grace Hopper"));
        assert_eq!(
            clipped.lead_image.as_deref(),
            Some("https://example.com/cover.png")
        );
        assert!(clipped
            .body_text
            .contains("local-first software architecture"));

        let empty_spa = r#"<!doctype html>
<html><head>
  <title>SPA App</title>
  <meta name="description" content="Client-rendered bookmark summary">
  <meta property="og:image" content="https://example.com/og.png">
</head><body><div id="root"></div></body></html>"#;

        let fallback = extract_for_clip(empty_spa, "https://example.com/spa");
        assert!(fallback.is_fallback_bookmark);
        assert_eq!(fallback.title, "SPA App");
        assert_eq!(
            fallback.lead_image.as_deref(),
            Some("https://example.com/og.png")
        );
        assert!(fallback
            .body_text
            .contains("Client-rendered bookmark summary"));
        assert!(fallback.content_html.contains("https://example.com/spa"));
    }

    #[test]
    fn extract_article_native_uses_site_rule_and_sanitizes() {
        let html = r#"<!doctype html>
<html><head><title>Cloudflare Post</title></head>
<body>
  <section class="post-content">
    <p>Cloudflare engineers rebuilt the edge routing pipeline to reduce tail latency across global data centers while preserving strict memory safety guarantees and predictable throughput under peak load.</p>
    <p>The rollout spanned hundreds of points of presence and demonstrated measurable latency reductions across both HTTP/2 and HTTP/3 traffic.</p>
    <div class="newsletter-signup">Subscribe to our newsletter now!</div>
    <div class="related-posts">Read these related posts</div>
  </section>
</body></html>"#;

        let extracted = extract_article_native(html, "https://blog.cloudflare.com/edge-routing/")
            .expect("native extraction should succeed via site rule");
        assert!(!extracted.used_fallback);
        assert!(extracted.html.contains("edge routing pipeline"));
        assert!(!extracted.html.contains("Subscribe to our newsletter"));
        assert!(!extracted.html.contains("Read these related posts"));
    }

    #[test]
    fn extract_article_native_falls_back_to_readability_when_site_rule_too_short() {
        let html = r#"<!doctype html>
<html><head><title>Fallback Story</title></head>
<body>
  <div id="js_content"><p>Tiny stub.</p></div>
  <main><article>
    <h1>Fallback Story</h1>
    <p>When a site changes its markup and the built-in container only matches a tiny placeholder stub, the native extraction pipeline must seamlessly fall back to dom_smoothie Readability so the real article body is still recovered cleanly.</p>
    <p>This second paragraph ensures Readability has ample prose signal to extract the complete article without failing.</p>
  </article></main>
</body></html>"#;

        let extracted = extract_article_native(html, "https://mp.weixin.qq.com/s/redesigned")
            .expect("should fall back to readability");
        assert!(!extracted.used_fallback);
        assert!(extracted
            .html
            .contains("seamlessly fall back to dom_smoothie Readability"));
    }

    #[test]
    fn extract_article_native_preserves_pre_wrap_flex_spacing_avatars_and_strips_promo() {
        let html = r#"<!doctype html>
<html><head>
  <title>Community Digest | Example</title>
  <meta property="og:site_name" content="Example">
  <style>
    .body-text { white-space: pre-wrap; }
    .meta-row { display: flex; gap: 8px; }
  </style>
</head>
<body>
  <nav><a href="/">Home</a><a href="/topics">Topics</a></nav>
  <aside class="top-promo"><p>Download desktop companion</p><button aria-label="Close">×</button></aside>
  <main>
    <article>
      <div class="meta-row"><img src="https://example.com/avatar.png" style="width:42px;height:42px;border-radius:50%"><a href="https://example.com/u/alice">Alice</a><time>2 hours ago</time><span>Systems</span></div>
      <section class="body-text">First paragraph explaining how deterministic layout preprocessing keeps multi-paragraph posts readable even after CSS rules are removed during extraction.

Second paragraph verifying that blank lines become clean paragraph boundaries rather than collapsing into an unreadable wall of text.</section>
    </article>
  </main>
</body></html>"#;

        let extracted = extract_article_native(html, "https://example.com/post/42").unwrap();
        assert_eq!(
            extracted.metadata.title.as_deref(),
            Some("Community Digest")
        );
        assert!(
            !extracted.html.contains("Download desktop companion"),
            "promo aside leaked: {}",
            extracted.html
        );
        assert!(
            extracted.html.contains(r#"width="42""#) && extracted.html.contains(r#"height="42""#),
            "avatar dimensions lost: {}",
            extracted.html
        );
        assert!(
            extracted
                .html
                .contains("Alice</a> · <time>2 hours ago</time> · <span>Systems</span>"),
            "flex inline elements glued together: {}",
            extracted.html
        );
        assert!(
            extracted.html.contains("<p>First paragraph")
                && extracted.html.contains("<p>Second paragraph"),
            "pre-wrap paragraphs collapsed: {}",
            extracted.html
        );
    }

    #[test]
    fn extract_article_native_rejects_challenge_interstitial_pages_with_no_extractable_content() {
        let captcha_page = r#"<!doctype html>
<html><head><title>Just a moment...</title></head>
<body>
  <main>
    <h1>Verify you are human</h1>
    <p>Please enable JavaScript and cookies to continue. Complete the captcha challenge to access this page.</p>
  </main>
</body></html>"#;

        let err = extract_article_native(captcha_page, "https://example.com/protected")
            .expect_err("challenge page must not return garbage HTML");
        assert_eq!(err.code_str(), "noExtractableContent");

        let sec_interstitial = r#"<!doctype html>
<html><head><title>Security Check</title></head>
<body>
  <div id="secitptpage"><p>wappoc_appmsgcaptcha</p><p>环境异常，请完成安全验证后继续访问。</p></div>
</body></html>"#;

        let err2 = extract_article_native(sec_interstitial, "https://example.com/gate")
            .expect_err("security interstitial must return noExtractableContent");
        assert_eq!(err2.code_str(), "noExtractableContent");

        let restricted_page = r#"<!doctype html>
<html><head><title>访问受限</title></head>
<body><main><p>当前访问受限，请完成滑块验证后重试。</p></main></body></html>"#;

        let err3 = extract_article_native(restricted_page, "https://example.com/restricted")
            .expect_err("restricted slider gate must return noExtractableContent");
        assert_eq!(err3.code_str(), "noExtractableContent");
    }

    #[test]
    fn extract_article_native_keeps_real_long_article_discussing_captcha_and_js() {
        let real_article = r#"<!doctype html>
<html><head><title>How Modern CAPTCHA Systems Work</title></head>
<body><article>
  <h1>How Modern CAPTCHA Systems Work</h1>
  <p>Many web services ask visitors to verify you are human or enable javascript when automated traffic spikes, yet designing an accessible challenge requires balancing privacy, latency, and usability across diverse devices.</p>
  <p>In this engineering overview, we examine proof-of-work tokens, cryptographic blind signatures, and browser attestation standards that reduce friction for legitimate readers while filtering abusive scrapers at the edge.</p>
  <p>Field measurements across global edge nodes show that lightweight cryptographic tokens cut median page load delays by over sixty percent compared to legacy image-grid puzzles, while preserving strict privacy guarantees for users.</p>
</article></body></html>"#;

        let extracted =
            extract_article_native(real_article, "https://example.com/captcha-engineering")
                .expect("real long article mentioning captcha must still extract");
        assert!(extracted.html.contains("cryptographic blind signatures"));
    }

    #[test]
    fn extract_article_native_falls_back_to_json_ld_article_body_including_graph() {
        let html = r#"<!doctype html>
<html><head>
  <title>Structured Essay</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", "name": "Example Journal" },
      {
        "@type": "NewsArticle",
        "headline": "Structured Essay",
        "articleBody": "First paragraph from JSON-LD graph node explaining how deterministic fallback extraction recovers full prose when client-side shells hide the body.\n\nSecond paragraph confirming HTML escaping for a < b & c and clean paragraph splitting."
      }
    ]
  }
  </script>
</head>
<body><div id="app"><p>Loading...</p></div></body></html>"#;

        let extracted = extract_article_native(html, "https://example.com/json-ld-post")
            .expect("JSON-LD articleBody should recover content");
        assert!(
            extracted
                .html
                .contains("<p>First paragraph from JSON-LD graph node"),
            "first JSON-LD paragraph missing: {}",
            extracted.html
        );
        assert!(
            extracted
                .html
                .contains("<p>Second paragraph confirming HTML escaping for a &lt; b &amp; c"),
            "second JSON-LD paragraph not escaped/split: {}",
            extracted.html
        );

        // Nested array JSON-LD with HTML entities in articleBody must decode
        // entities cleanly without double-escaping.
        let nested_html = r#"<!doctype html>
<html><head>
  <title>Entity Essay</title>
  <script type="application/ld+json">
  [[{
    "@type": "BlogPosting",
    "headline": "Entity Essay",
    "articleBody": "First &amp; second &quot;quoted&quot; paragraph&#39;s prose from nested JSON-LD array ensuring entities decode cleanly instead of double-escaping.\n\nSecond paragraph with &nbsp;spacing and ample text so the deterministic fallback threshold is comfortably exceeded."
  }]]
  </script>
</head>
<body><div id="root"></div></body></html>"#;

        let nested = extract_article_native(nested_html, "https://example.com/nested-json-ld")
            .expect("nested JSON-LD array should recover content");
        assert!(
            nested
                .html
                .contains("First &amp; second \"quoted\" paragraph's prose")
                || nested
                    .html
                    .contains("First &amp; second &quot;quoted&quot; paragraph&#39;s prose"),
            "entities should not be double-escaped: {}",
            nested.html
        );
        assert!(
            !nested.html.contains("&amp;amp;") && !nested.html.contains("&amp;quot;"),
            "double-escaped entities found: {}",
            nested.html
        );
    }

    #[test]
    fn extract_article_native_preserves_style_tailwind_and_semantic_img_roles_end_to_end() {
        let html = r#"<!doctype html>
<html><head>
  <title>Design Notes</title>
  <style>
    .byline-avatar { width: 2.25rem; height: 2.25rem; }
  </style>
</head>
<body><article>
  <p>
    <img class="byline-avatar" src="https://example.com/hd-avatar.png" alt="Author">
    <img class="w-6 h-6" src="https://example.com/hd-tw-icon.png" alt="Check">
    <img class="post-badge" src="https://example.com/hd-badge.png" alt="Badge">
    Author notes introducing a detailed walkthrough of responsive layout typography and constrained icon rendering across desktop and mobile readers.
  </p>
  <p>Second paragraph providing ample body prose so Readability selects the main article container cleanly while keeping inline avatars, icons, and badges intact for downstream rendering.</p>
</article></body></html>"#;

        let extracted = extract_article_native(html, "https://example.com/design-notes")
            .expect("article should extract cleanly");
        assert!(
            extracted.html.contains(r#"width="36""#) && extracted.html.contains(r#"height="36""#),
            "style-rule rem avatar dims lost: {}",
            extracted.html
        );
        assert!(
            extracted.html.contains(r#"width="24""#) && extracted.html.contains(r#"height="24""#),
            "tailwind w-6 h-6 dims lost: {}",
            extracted.html
        );
        assert!(
            extracted.html.contains(r#"data-papr-img-role="badge""#),
            "semantic badge role lost through Readability/sanitize: {}",
            extracted.html
        );
    }
}

//! Built-in site-specific article extraction and denoising rules.
//!
//! Runs before generic `dom_smoothie::Readability` inside
//! [`crate::extraction::extract_article_native`] for well-known tech and
//! Chinese media domains so article bodies are cleanly targeted and site-specific
//! promotional chrome (newsletter signups, related-article cards, author promos,
//! QR banners, ad slots) is stripped deterministically.
//!
//! If no rule matches, no content selector matches, or the denoised plain text
//! is shorter than [`crate::extraction::MIN_NATIVE_TEXT_CHARS`], this module
//! returns `None` and the pipeline falls back seamlessly to Readability.

use crate::extraction::MIN_NATIVE_TEXT_CHARS;
use crate::sanitize;
use lol_html::{element, rewrite_str, RewriteStrSettings};
use scraper::{Html, Selector};
use std::collections::HashSet;
use std::sync::LazyLock;
use url::Url;

/// Declarative extraction and denoising rule for one or more site domains.
#[derive(Debug, Clone, Copy)]
pub struct SiteRule {
    /// Lowercase domain names matched either exactly or as a parent domain
    /// suffix (e.g. `bbc.com` matches both `bbc.com` and `www.bbc.com`).
    pub domains: &'static [&'static str],
    /// Priority-ordered CSS selectors for locating the main article container(s).
    /// When a selector matches multiple disjoint elements (e.g. BBC text blocks),
    /// all matching blocks are concatenated in document order.
    pub content_selectors: &'static [&'static str],
    /// Site-specific CSS selectors removed from the extracted HTML via `lol_html`.
    pub remove_selectors: &'static [&'static str],
}

/// Built-in site rules covering major Chinese and English tech/news sites.
pub const SITE_RULES: &[SiteRule] = &[
    // 1. WeChat Official Accounts (微信公众号)
    SiteRule {
        domains: &["mp.weixin.qq.com"],
        content_selectors: &["#js_content", ".rich_media_content"],
        remove_selectors: &[
            ".qr_code_pc",
            "#js_pc_qr_code",
            ".js_toobar3",
            ".rich_media_tool",
            ".reward_area",
            ".like_comment_area",
            ".original_area_primary",
            ".mp_profile_iframe_wrp",
            ".js_ad_link",
            ".ad_area",
            ".js_bottom_ad_area",
        ],
    },
    // 2. Zhihu Zhuanlan (知乎专栏)
    SiteRule {
        domains: &["zhuanlan.zhihu.com"],
        content_selectors: &[
            ".Post-RichTextContainer",
            ".RichText.ztext.Post-RichText",
            "article .RichText",
        ],
        remove_selectors: &[
            ".Post-topicsAndReviewer",
            ".ContentItem-actions",
            ".Reward",
            ".Recommend",
            ".Post-NormalSub",
            ".LinkCard-backdrop",
            ".RichContent-actions",
            ".BottomActions",
        ],
    },
    // 3. The Verge
    SiteRule {
        domains: &["theverge.com"],
        content_selectors: &[
            ".duet--article--article-body-component-container",
            ".duet--article--article-body-component",
            ".c-entry-content",
            "article",
        ],
        remove_selectors: &[
            ".duet--article--newsletter-signup",
            "[data-testid=\"newsletter-signup\"]",
            ".duet--recirculation--related-list",
            ".c-related-list",
            ".c-newsletter_signup_box",
            ".c-ad",
            "[class*=\"newsletter\"]",
            "[class*=\"recirculation\"]",
            "[class*=\"ad-container\"]",
            "aside",
        ],
    },
    // 4. TechCrunch
    SiteRule {
        domains: &["techcrunch.com"],
        content_selectors: &[
            ".entry-content",
            ".article-content",
            ".wp-block-post-content",
        ],
        remove_selectors: &[
            ".wp-block-tc23-newsletter-signup",
            ".newsletter-signup",
            ".related-articles",
            ".wp-block-techcrunch-inline-cta",
            ".ad-unit",
            ".marfeel-experience-inline-cta",
            ".tc-event-promo",
            "aside",
        ],
    },
    // 5. Cloudflare Blog
    SiteRule {
        domains: &["blog.cloudflare.com"],
        content_selectors: &[
            ".post-content",
            "section.post-full-content",
            "article .post-content",
        ],
        remove_selectors: &[
            ".newsletter-signup",
            ".subscribe-box",
            ".related-posts",
            ".share-buttons",
            ".author-bio",
            ".post-tags",
            ".cta-banner",
        ],
    },
    // 6. BBC News / Sport (multi-block article body)
    SiteRule {
        domains: &["bbc.com", "bbc.co.uk"],
        content_selectors: &[
            "[data-component=\"text-block\"]",
            "article [data-component=\"text-block\"]",
            "article",
        ],
        remove_selectors: &[
            "[data-component=\"links-block\"]",
            "[data-component=\"tag-list\"]",
            "[data-component=\"topic-list\"]",
            "[data-component=\"related-internet-links\"]",
            "[data-component=\"ad-slot\"]",
            "[data-component=\"newsletter-signup\"]",
            "[data-testid=\"related-topics\"]",
            "aside",
        ],
    },
    // 7. Ars Technica
    SiteRule {
        domains: &["arstechnica.com"],
        content_selectors: &[
            ".article-content .post-content",
            ".post-content",
            "section.article-guts",
            "article .article-content",
        ],
        remove_selectors: &[
            ".newsletter-signup",
            ".related-stories",
            ".sidebar",
            ".ad_wrapper",
            ".ars-ad",
            ".story-sidebar",
            ".social-links",
            "aside",
        ],
    },
    // 8. Wired
    SiteRule {
        domains: &["wired.com"],
        content_selectors: &[
            ".body__inner-container",
            "[data-testid=\"BodyWrapper\"]",
            ".article__chunks",
            "article",
        ],
        remove_selectors: &[
            ".newsletter-subscribe-form",
            "[data-testid=\"InlineNewsletter\"]",
            "[data-testid=\"RecircMostPopular\"]",
            "[class*=\"Recirc\"]",
            "[class*=\"AdWrapper\"]",
            ".ad",
            ".consumer-marketing-unit",
            "aside",
        ],
    },
];

struct CompiledSiteRule {
    rule: &'static SiteRule,
    content_selectors: Vec<Selector>,
}

static COMPILED_RULES: LazyLock<Vec<CompiledSiteRule>> = LazyLock::new(|| {
    SITE_RULES
        .iter()
        .map(|rule| {
            let content_selectors = rule
                .content_selectors
                .iter()
                .filter_map(|sel| Selector::parse(sel).ok())
                .collect();
            CompiledSiteRule {
                rule,
                content_selectors,
            }
        })
        .collect()
});

fn domain_matches(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

fn find_rule(host: &str) -> Option<&'static CompiledSiteRule> {
    COMPILED_RULES.iter().find(|compiled| {
        compiled
            .rule
            .domains
            .iter()
            .any(|d| domain_matches(host, d))
    })
}

fn remove_noise_elements(html: &str, remove_selectors: &[&str]) -> String {
    if remove_selectors.is_empty() {
        return html.to_string();
    }
    let handlers: Vec<_> = remove_selectors
        .iter()
        .map(|sel| {
            element!(*sel, |el| {
                el.remove();
                Ok(())
            })
        })
        .collect();
    rewrite_str(
        html,
        RewriteStrSettings {
            element_content_handlers: handlers,
            ..RewriteStrSettings::new()
        },
    )
    .unwrap_or_else(|_| html.to_string())
}

/// Attempt to extract and denoise the main article HTML using a built-in
/// domain-specific rule.
///
/// Returns `Some(html)` only when a built-in rule matches `url`'s host, at
/// least one content selector matches, and the denoised plain text has at least
/// [`MIN_NATIVE_TEXT_CHARS`] characters. Otherwise returns `None` so callers
/// fall back to `dom_smoothie::Readability`.
pub fn try_extract_with_site_rule(html: &str, url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    let compiled = find_rule(&host)?;

    let doc = Html::parse_document(html);

    for selector in &compiled.content_selectors {
        let mut matched_ids = HashSet::new();
        let mut fragments: Vec<String> = Vec::new();

        for el in doc.select(selector) {
            // Avoid duplicating nested elements if a selector matches both an
            // outer container and an inner descendant.
            if el.ancestors().any(|anc| matched_ids.contains(&anc.id())) {
                continue;
            }
            matched_ids.insert(el.id());
            fragments.push(el.html());
        }

        if fragments.is_empty() {
            continue;
        }

        let combined = fragments.join("\n");
        let cleaned = remove_noise_elements(&combined, compiled.rule.remove_selectors);
        if sanitize::html_to_text(&cleaned).chars().count() >= MIN_NATIVE_TEXT_CHARS {
            return Some(cleaned);
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn long_en_body(topic: &str) -> String {
        format!(
            "<p>{topic}: This is a detailed engineering report covering architecture decisions, \
             benchmarks, deployment tradeoffs, and operational lessons learned across production \
             clusters over several quarters.</p>\
             <p>Additional context ensures the extracted body comfortably exceeds the minimum \
             character threshold required for native article extraction without falling back.</p>"
        )
    }

    fn long_zh_body(topic: &str) -> String {
        format!(
            "<p>{topic}：本文深入分析了本地优先阅读器的底层架构设计与工程实践，\
             包括全文抓取管线、站点专属去噪规则、离线索引优化与增量同步策略等核心模块，\
             并结合真实生产环境的观测数据详细拆解了关键性能瓶颈与改进效果。</p>\
             <p>此外，我们还对比了多种启发式正文提取算法在复杂中文媒体页面上的表现，\
             总结出在保持零外部依赖前提下兼顾准确率与回退安全性的完整方案。</p>"
        )
    }

    #[test]
    fn extracts_wechat_and_removes_noise() {
        let html = format!(
            r#"<html><body>
            <div class="rich_media_area_primary">
              <div id="js_content" class="rich_media_content">
                {}
                <div class="qr_code_pc">扫码关注公众号</div>
                <div class="reward_area">喜欢作者赞赏</div>
                <div class="js_ad_link">推广广告链接</div>
              </div>
              <div class="rich_media_tool">阅读 10万+</div>
            </div>
            </body></html>"#,
            long_zh_body("微信公众号深度报道")
        );
        let out = try_extract_with_site_rule(&html, "https://mp.weixin.qq.com/s/abcdef123456")
            .expect("wechat rule should match");
        assert!(out.contains("微信公众号深度报道"));
        assert!(!out.contains("扫码关注公众号"));
        assert!(!out.contains("喜欢作者赞赏"));
        assert!(!out.contains("推广广告链接"));
        assert!(!out.contains("阅读 10万+"));
    }

    #[test]
    fn extracts_zhihu_zhuanlan_and_removes_noise() {
        let html = format!(
            r#"<html><body>
            <article class="Post-Main">
              <div class="Post-RichTextContainer">
                {}
                <div class="ContentItem-actions">赞同 999 评论</div>
                <div class="Reward">给作者赞赏</div>
                <div class="Recommend">推荐阅读列表</div>
              </div>
              <div class="Post-topicsAndReviewer">话题标签</div>
            </article>
            </body></html>"#,
            long_zh_body("知乎专栏技术解析")
        );
        let out = try_extract_with_site_rule(&html, "https://zhuanlan.zhihu.com/p/123456789")
            .expect("zhihu rule should match");
        assert!(out.contains("知乎专栏技术解析"));
        assert!(!out.contains("赞同 999"));
        assert!(!out.contains("给作者赞赏"));
        assert!(!out.contains("推荐阅读列表"));
    }

    #[test]
    fn extracts_theverge_and_removes_noise() {
        let html = format!(
            r#"<html><body>
            <div class="duet--article--article-body-component-container">
              {}
              <div class="duet--article--newsletter-signup">Subscribe to Command Line</div>
              <div class="duet--recirculation--related-list">Related Stories</div>
              <aside>Promo sidebar</aside>
            </div>
            </body></html>"#,
            long_en_body("The Verge Hardware Review")
        );
        let out =
            try_extract_with_site_rule(&html, "https://www.theverge.com/2026/4/15/example-review")
                .expect("theverge rule should match");
        assert!(out.contains("The Verge Hardware Review"));
        assert!(!out.contains("Subscribe to Command Line"));
        assert!(!out.contains("Related Stories"));
        assert!(!out.contains("Promo sidebar"));
    }

    #[test]
    fn extracts_techcrunch_and_removes_noise() {
        let html = format!(
            r#"<html><body>
            <div class="entry-content">
              {}
              <div class="wp-block-tc23-newsletter-signup">Sign up for TechCrunch Daily</div>
              <div class="related-articles">More from TechCrunch</div>
              <div class="tc-event-promo">Join TC Disrupt</div>
            </div>
            </body></html>"#,
            long_en_body("TechCrunch Startup News")
        );
        let out =
            try_extract_with_site_rule(&html, "https://techcrunch.com/2026/04/15/startup-funding/")
                .expect("techcrunch rule should match");
        assert!(out.contains("TechCrunch Startup News"));
        assert!(!out.contains("Sign up for TechCrunch Daily"));
        assert!(!out.contains("More from TechCrunch"));
        assert!(!out.contains("Join TC Disrupt"));
    }

    #[test]
    fn extracts_cloudflare_blog_and_removes_noise() {
        let html = format!(
            r#"<html><body>
            <section class="post-content">
              {}
              <div class="newsletter-signup">Subscribe to the Cloudflare Blog</div>
              <div class="related-posts">Related Posts</div>
              <div class="author-bio">About the author</div>
            </section>
            </body></html>"#,
            long_en_body("Cloudflare Edge Architecture")
        );
        let out =
            try_extract_with_site_rule(&html, "https://blog.cloudflare.com/post-quantum-tls/")
                .expect("cloudflare blog rule should match");
        assert!(out.contains("Cloudflare Edge Architecture"));
        assert!(!out.contains("Subscribe to the Cloudflare Blog"));
        assert!(!out.contains("Related Posts"));
        assert!(!out.contains("About the author"));
    }

    #[test]
    fn extracts_bbc_multi_block_in_order_for_com_and_co_uk() {
        let html = r#"<html><body>
            <article>
              <div data-component="text-block"><p>First paragraph of the BBC report explains the initial policy announcement in detail with full context for readers worldwide.</p></div>
              <div data-component="links-block"><a href="/related">Related Topics</a></div>
              <div data-component="ad-slot">Advertisement</div>
              <div data-component="text-block"><p>Second paragraph continues the investigation with economic impact figures and interviews from independent researchers.</p></div>
              <div data-component="tag-list">Tags: Tech, Economy</div>
              <div data-component="text-block"><p>Third paragraph concludes with the timeline for upcoming regulatory milestones next year.</p></div>
            </article>
            </body></html>"#;

        for url in [
            "https://www.bbc.com/news/articles/c123456789",
            "https://www.bbc.co.uk/news/technology-12345678",
        ] {
            let out = try_extract_with_site_rule(html, url).expect("bbc rule should match");
            let p1 = out.find("First paragraph").expect("first block present");
            let p2 = out.find("Second paragraph").expect("second block present");
            let p3 = out.find("Third paragraph").expect("third block present");
            assert!(
                p1 < p2 && p2 < p3,
                "BBC text blocks must preserve document order"
            );
            assert!(!out.contains("Related Topics"));
            assert!(!out.contains("Advertisement"));
            assert!(!out.contains("Tags: Tech, Economy"));
        }
    }

    #[test]
    fn extracts_arstechnica_and_removes_noise() {
        let html = format!(
            r#"<html><body>
            <article>
              <div class="article-content">
                <div class="post-content">
                  {}
                  <div class="newsletter-signup">Subscribe to Ars</div>
                  <div class="related-stories">Read More</div>
                  <div class="ars-ad">Sponsored Ad</div>
                </div>
              </div>
            </article>
            </body></html>"#,
            long_en_body("Ars Technica Deep Dive")
        );
        let out = try_extract_with_site_rule(
            &html,
            "https://arstechnica.com/information-technology/2026/04/deep-dive/",
        )
        .expect("arstechnica rule should match");
        assert!(out.contains("Ars Technica Deep Dive"));
        assert!(!out.contains("Subscribe to Ars"));
        assert!(!out.contains("Read More"));
        assert!(!out.contains("Sponsored Ad"));
    }

    #[test]
    fn extracts_wired_and_removes_noise() {
        let html = format!(
            r#"<html><body>
            <div class="body__inner-container">
              {}
              <div class="newsletter-subscribe-form">Get WIRED Newsletter</div>
              <div data-testid="RecircMostPopular">Most Popular Stories</div>
              <div class="consumer-marketing-unit">Subscribe now</div>
            </div>
            </body></html>"#,
            long_en_body("WIRED Security Report")
        );
        let out = try_extract_with_site_rule(&html, "https://www.wired.com/story/security-report/")
            .expect("wired rule should match");
        assert!(out.contains("WIRED Security Report"));
        assert!(!out.contains("Get WIRED Newsletter"));
        assert!(!out.contains("Most Popular Stories"));
        assert!(!out.contains("Subscribe now"));
    }

    #[test]
    fn returns_none_when_extracted_text_below_threshold() {
        let html = r#"<html><body>
            <div id="js_content"><p>Short stub.</p></div>
            </body></html>"#;
        assert!(try_extract_with_site_rule(html, "https://mp.weixin.qq.com/s/short").is_none());
    }

    #[test]
    fn skips_unknown_domain_and_invalid_url_without_panicking() {
        let html = format!(
            "<html><body><article>{}</article></body></html>",
            long_en_body("Generic")
        );
        assert!(try_extract_with_site_rule(&html, "https://example.org/post").is_none());
        assert!(try_extract_with_site_rule(&html, "not a valid url").is_none());
        assert!(try_extract_with_site_rule(&html, "https://eviltheverge.com/post").is_none());
    }
}

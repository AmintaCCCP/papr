//! Deterministic structured extraction for community discussion threads:
//! - Hacker News (`news.ycombinator.com/item?id=...`)
//! - Reddit (New Reddit `shreddit-post`/`shreddit-comment` & Old Reddit `.thing.comment`)
//! - GitHub Issues / Pull Requests (`github.com/<owner>/<repo>/(issues|pull)/<num>`)
//! - X / Twitter (`x.com/.../status/...` & `twitter.com/.../status/...`)
//!
//! `dom_smoothie` is tuned for prose articles and frequently drops or flattens
//! comment trees. When a page matches one of these discussion layouts and has
//! extractable discussion items, this module builds clean semantic HTML
//! preserving author, timestamp, and reply hierarchy (nested `<blockquote>`).

use crate::sanitize::escape_html;
use scraper::{ElementRef, Html, Selector};
use std::sync::LazyLock;
use url::Url;

static HN_FATITEM_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("table.fatitem").expect("valid selector"));
static HN_TITLE_LINK_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(".titleline > a, a.storylink").expect("valid selector"));
static HN_TOPTEXT_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("div.toptext").expect("valid selector"));
static HN_SUBTEXT_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("td.subtext").expect("valid selector"));
static HN_USER_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("a.hnuser").expect("valid selector"));
static HN_AGE_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("span.age").expect("valid selector"));
static HN_COMTR_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("tr.athing.comtr").expect("valid selector"));
static HN_IND_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("td.ind").expect("valid selector"));
static HN_IND_IMG_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("td.ind img").expect("valid selector"));
static HN_COMMTEXT_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("div.commtext, span.commtext").expect("valid selector"));

static SHREDDIT_POST_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("shreddit-post").expect("valid selector"));
static SHREDDIT_COMMENT_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("shreddit-comment").expect("valid selector"));
static SHREDDIT_BODY_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(r#"[slot="text-body"], [slot="comment"], div.md"#).expect("valid selector")
});
static OLD_REDDIT_POST_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(".thing.link").expect("valid selector"));
static OLD_REDDIT_TITLE_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("a.title").expect("valid selector"));
static OLD_REDDIT_SELFTEXT_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(".expando .usertext-body .md").expect("valid selector"));
static OLD_REDDIT_COMMENT_AREA_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(".commentarea > .sitetable.nestedlisting").expect("valid selector")
});
static OLD_REDDIT_AUTHOR_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("p.tagline a.author").expect("valid selector"));
static OLD_REDDIT_TIME_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("p.tagline time").expect("valid selector"));
static OLD_REDDIT_MD_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(".entry .usertext-body .md").expect("valid selector"));

static GH_TITLE_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(".gh-header-title .js-issue-title, bdi.js-issue-title, h1 .markdown-title")
        .expect("valid selector")
});
static GH_COMMENT_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(".timeline-comment, .js-comment-container, .react-issue-comment")
        .expect("valid selector")
});
static GH_AUTHOR_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse("a.author, strong a.author, .author").expect("valid selector")
});
static GH_TIME_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("relative-time, time").expect("valid selector"));
static GH_BODY_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(".comment-body, .markdown-body").expect("valid selector"));

static X_TWEET_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(r#"article[data-testid="tweet"]"#).expect("valid selector"));
static X_USER_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(r#"[data-testid="User-Name"]"#).expect("valid selector"));
static X_TEXT_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(r#"[data-testid="tweetText"]"#).expect("valid selector"));
static X_TIME_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("time").expect("valid selector"));

const MAX_INDENT_DEPTH: usize = 6;

#[derive(Debug, Clone)]
struct CommentNode {
    author: String,
    timestamp: Option<String>,
    body_html: String,
    depth: usize,
}

/// Attempt structured discussion thread extraction if `url` (or unmistakable
/// site DOM structure) corresponds to Hacker News, Reddit, GitHub Issues/PRs,
/// or X/Twitter. Returns `None` if the page is not a supported discussion
/// thread or yields no structured items (so caller falls back to Readability).
pub fn try_extract_discussion(html: &str, url: &str) -> Option<String> {
    let host = Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default();
    let path = Url::parse(url)
        .ok()
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_default();

    if host == "news.ycombinator.com" && path.starts_with("/item") {
        if let Some(out) = extract_hacker_news(html) {
            return Some(out);
        }
    }

    if (host == "reddit.com" || host.ends_with(".reddit.com")) && path.contains("/comments/") {
        if let Some(out) = extract_reddit(html) {
            return Some(out);
        }
    }

    if host == "github.com" && (path.contains("/issues/") || path.contains("/pull/")) {
        if let Some(out) = extract_github_thread(html) {
            return Some(out);
        }
    }

    if (host == "x.com"
        || host.ends_with(".x.com")
        || host == "twitter.com"
        || host.ends_with(".twitter.com"))
        && path.contains("/status/")
    {
        if let Some(out) = extract_x_thread(html) {
            return Some(out);
        }
    }

    None
}

fn extract_hacker_news(html: &str) -> Option<String> {
    let doc = Html::parse_document(html);
    let fatitem = doc.select(&HN_FATITEM_SEL).next();

    let mut out = String::new();
    let mut has_content = false;

    if let Some(op) = fatitem {
        let title_el = op.select(&HN_TITLE_LINK_SEL).next();
        let title = title_el.map(|el| clean_text(el)).unwrap_or_default();
        let link = title_el
            .and_then(|el| el.value().attr("href"))
            .map(str::trim)
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"));
        let author = op
            .select(&HN_SUBTEXT_SEL)
            .next()
            .and_then(|s| s.select(&HN_USER_SEL).next())
            .map(clean_text);
        let age = op
            .select(&HN_SUBTEXT_SEL)
            .next()
            .and_then(|s| s.select(&HN_AGE_SEL).next())
            .map(|el| {
                el.value()
                    .attr("title")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| clean_text(el))
            });
        let toptext = op
            .select(&HN_TOPTEXT_SEL)
            .next()
            .map(|el| el.inner_html())
            .filter(|s| !s.trim().is_empty());

        if !title.is_empty() || toptext.is_some() {
            has_content = true;
            out.push_str("<article>");
            if !title.is_empty() {
                if let Some(href) = link {
                    out.push_str(&format!(
                        "<h1><a href=\"{}\">{}</a></h1>",
                        escape_html(href),
                        escape_html(&title)
                    ));
                } else {
                    out.push_str(&format!("<h1>{}</h1>", escape_html(&title)));
                }
            }
            if author.is_some() || age.is_some() {
                out.push_str(&render_meta_line(
                    author.as_deref().unwrap_or("unknown"),
                    age.as_deref(),
                ));
            }
            if let Some(body) = toptext {
                out.push_str(&format!("<div>{body}</div>"));
            }
            out.push_str("</article>");
        }
    }

    let mut comments: Vec<CommentNode> = Vec::new();
    for tr in doc.select(&HN_COMTR_SEL) {
        let Some(body_el) = tr.select(&HN_COMMTEXT_SEL).next() else {
            continue;
        };
        let body_html = body_el.inner_html();
        if body_html.trim().is_empty() {
            continue;
        }
        let author = tr
            .select(&HN_USER_SEL)
            .next()
            .map(clean_text)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "deleted".to_string());
        let timestamp = tr.select(&HN_AGE_SEL).next().map(|el| {
            el.value()
                .attr("title")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| clean_text(el))
        });
        let depth = tr
            .select(&HN_IND_SEL)
            .next()
            .and_then(|ind| ind.value().attr("indent"))
            .and_then(|v| v.parse::<usize>().ok())
            .or_else(|| {
                tr.select(&HN_IND_IMG_SEL)
                    .next()
                    .and_then(|img| img.value().attr("width"))
                    .and_then(|w| w.parse::<usize>().ok())
                    .map(|px| px / 40)
            })
            .unwrap_or(0);

        comments.push(CommentNode {
            author,
            timestamp,
            body_html,
            depth,
        });
    }

    if comments.is_empty() && !has_content {
        return None;
    }

    if !comments.is_empty() {
        out.push_str("<hr>");
        out.push_str(&render_comment_tree(&comments));
    }

    Some(out)
}

fn extract_reddit(html: &str) -> Option<String> {
    let doc = Html::parse_document(html);

    // 1. New Reddit (`shreddit-post` + `shreddit-comment`).
    if doc.select(&SHREDDIT_POST_SEL).next().is_some()
        || doc.select(&SHREDDIT_COMMENT_SEL).next().is_some()
    {
        let mut out = String::new();
        let mut has_content = false;

        if let Some(post) = doc.select(&SHREDDIT_POST_SEL).next() {
            let title = post
                .value()
                .attr("post-title")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let author = post
                .value()
                .attr("author")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|a| format!("u/{a}"));
            let ts = post
                .value()
                .attr("created-timestamp")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let body = post
                .select(&SHREDDIT_BODY_SEL)
                .next()
                .map(|el| el.inner_html())
                .filter(|s| !s.trim().is_empty());

            if title.is_some() || body.is_some() {
                has_content = true;
                out.push_str("<article>");
                if let Some(t) = title {
                    out.push_str(&format!("<h1>{}</h1>", escape_html(&t)));
                }
                if author.is_some() || ts.is_some() {
                    out.push_str(&render_meta_line(
                        author.as_deref().unwrap_or("unknown"),
                        ts.as_deref(),
                    ));
                }
                if let Some(b) = body {
                    out.push_str(&format!("<div>{b}</div>"));
                }
                out.push_str("</article>");
            }
        }

        let mut comments: Vec<CommentNode> = Vec::new();
        for c in doc.select(&SHREDDIT_COMMENT_SEL) {
            let Some(body_el) = c.select(&SHREDDIT_BODY_SEL).next() else {
                continue;
            };
            let body_html = body_el.inner_html();
            if body_html.trim().is_empty() {
                continue;
            }
            let author = c
                .value()
                .attr("author")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|a| format!("u/{a}"))
                .unwrap_or_else(|| "[deleted]".to_string());
            let timestamp = c
                .value()
                .attr("created-timestamp")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let depth = c
                .value()
                .attr("depth")
                .and_then(|d| d.parse::<usize>().ok())
                .unwrap_or(0);
            comments.push(CommentNode {
                author,
                timestamp,
                body_html,
                depth,
            });
        }

        if !comments.is_empty() || has_content {
            if !comments.is_empty() {
                out.push_str("<hr>");
                out.push_str(&render_comment_tree(&comments));
            }
            return Some(out);
        }
    }

    // 2. Old Reddit (`.thing.link` + `.commentarea > .sitetable.nestedlisting`).
    let mut out = String::new();
    let mut has_content = false;

    if let Some(post) = doc.select(&OLD_REDDIT_POST_SEL).next() {
        let title = post
            .select(&OLD_REDDIT_TITLE_SEL)
            .next()
            .map(clean_text)
            .filter(|s| !s.is_empty());
        let author = post
            .select(&OLD_REDDIT_AUTHOR_SEL)
            .next()
            .map(clean_text)
            .filter(|s| !s.is_empty())
            .map(|a| format!("u/{a}"));
        let ts = post.select(&OLD_REDDIT_TIME_SEL).next().map(|el| {
            el.value()
                .attr("datetime")
                .or_else(|| el.value().attr("title"))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| clean_text(el))
        });
        let body = post
            .select(&OLD_REDDIT_SELFTEXT_SEL)
            .next()
            .map(|el| el.inner_html())
            .filter(|s| !s.trim().is_empty());

        if title.is_some() || body.is_some() {
            has_content = true;
            out.push_str("<article>");
            if let Some(t) = title {
                out.push_str(&format!("<h1>{}</h1>", escape_html(&t)));
            }
            if author.is_some() || ts.is_some() {
                out.push_str(&render_meta_line(
                    author.as_deref().unwrap_or("unknown"),
                    ts.as_deref(),
                ));
            }
            if let Some(b) = body {
                out.push_str(&format!("<div>{b}</div>"));
            }
            out.push_str("</article>");
        }
    }

    let mut comments: Vec<CommentNode> = Vec::new();
    if let Some(root_listing) = doc.select(&OLD_REDDIT_COMMENT_AREA_SEL).next() {
        collect_old_reddit_comments(root_listing, 0, &mut comments);
    }

    if comments.is_empty() && !has_content {
        return None;
    }

    if !comments.is_empty() {
        out.push_str("<hr>");
        out.push_str(&render_comment_tree(&comments));
    }
    Some(out)
}

fn collect_old_reddit_comments(listing: ElementRef<'_>, depth: usize, out: &mut Vec<CommentNode>) {
    for child in listing.children() {
        let Some(el) = ElementRef::wrap(child) else {
            continue;
        };
        let classes = el.value().attr("class").unwrap_or("");
        if !classes.split_whitespace().any(|c| c == "comment") {
            continue;
        }
        if let Some(md) = el.select(&OLD_REDDIT_MD_SEL).next() {
            let body_html = md.inner_html();
            if !body_html.trim().is_empty() {
                let author = el
                    .select(&OLD_REDDIT_AUTHOR_SEL)
                    .next()
                    .map(clean_text)
                    .filter(|s| !s.is_empty())
                    .map(|a| format!("u/{a}"))
                    .unwrap_or_else(|| "[deleted]".to_string());
                let timestamp = el.select(&OLD_REDDIT_TIME_SEL).next().map(|t| {
                    t.value()
                        .attr("datetime")
                        .or_else(|| t.value().attr("title"))
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| clean_text(t))
                });
                out.push(CommentNode {
                    author,
                    timestamp,
                    body_html,
                    depth,
                });
            }
        }
        // Recurse into `.child > .sitetable.listing` for nested replies.
        for sub in el.children() {
            let Some(sub_el) = ElementRef::wrap(sub) else {
                continue;
            };
            if sub_el
                .value()
                .attr("class")
                .unwrap_or("")
                .split_whitespace()
                .any(|c| c == "child")
            {
                for nested in sub_el.children() {
                    if let Some(nested_el) = ElementRef::wrap(nested) {
                        if nested_el
                            .value()
                            .attr("class")
                            .unwrap_or("")
                            .split_whitespace()
                            .any(|c| c == "sitetable")
                        {
                            collect_old_reddit_comments(nested_el, depth + 1, out);
                        }
                    }
                }
            }
        }
    }
}

fn extract_github_thread(html: &str) -> Option<String> {
    let doc = Html::parse_document(html);
    let title = doc
        .select(&GH_TITLE_SEL)
        .next()
        .map(clean_text)
        .filter(|s| !s.is_empty());

    let mut items: Vec<CommentNode> = Vec::new();
    let mut seen_bodies = std::collections::HashSet::new();

    for container in doc.select(&GH_COMMENT_SEL) {
        let Some(body_el) = container.select(&GH_BODY_SEL).next() else {
            continue;
        };
        let body_html = body_el.inner_html();
        let trimmed = body_html.trim();
        if trimmed.is_empty() || !seen_bodies.insert(trimmed.to_string()) {
            continue;
        }
        let author = container
            .select(&GH_AUTHOR_SEL)
            .next()
            .map(clean_text)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "ghost".to_string());
        let timestamp = container.select(&GH_TIME_SEL).next().map(|t| {
            t.value()
                .attr("datetime")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| clean_text(t))
        });
        items.push(CommentNode {
            author,
            timestamp,
            body_html,
            depth: 0,
        });
    }

    if items.is_empty() {
        return None;
    }

    let mut out = String::new();
    out.push_str("<article>");
    if let Some(t) = title {
        out.push_str(&format!("<h1>{}</h1>", escape_html(&t)));
    }
    for (idx, item) in items.iter().enumerate() {
        if idx > 0 {
            out.push_str("<hr>");
        }
        out.push_str(&render_meta_line(&item.author, item.timestamp.as_deref()));
        out.push_str(&format!("<div>{}</div>", item.body_html));
    }
    out.push_str("</article>");
    Some(out)
}

fn extract_x_thread(html: &str) -> Option<String> {
    let doc = Html::parse_document(html);
    let mut items: Vec<CommentNode> = Vec::new();

    for tweet in doc.select(&X_TWEET_SEL) {
        let Some(text_el) = tweet.select(&X_TEXT_SEL).next() else {
            continue;
        };
        let body_html = text_el.inner_html();
        if body_html.trim().is_empty() {
            continue;
        }
        let author = tweet
            .select(&X_USER_SEL)
            .next()
            .map(clean_text)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "X User".to_string());
        let timestamp = tweet.select(&X_TIME_SEL).next().map(|t| {
            t.value()
                .attr("datetime")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| clean_text(t))
        });
        items.push(CommentNode {
            author,
            timestamp,
            body_html,
            depth: if items.is_empty() { 0 } else { 1 },
        });
    }

    if items.is_empty() {
        return None;
    }

    let mut out = String::from("<article>");
    for (idx, item) in items.iter().enumerate() {
        if idx > 0 {
            out.push_str("<hr>");
        }
        out.push_str(&render_meta_line(&item.author, item.timestamp.as_deref()));
        out.push_str(&format!("<div>{}</div>", item.body_html));
    }
    out.push_str("</article>");
    Some(out)
}

fn render_meta_line(author: &str, timestamp: Option<&str>) -> String {
    match timestamp.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ts) => format!(
            "<p><strong>{}</strong> · <time>{}</time></p>",
            escape_html(author),
            escape_html(ts)
        ),
        None => format!("<p><strong>{}</strong></p>", escape_html(author)),
    }
}

fn render_comment_tree(comments: &[CommentNode]) -> String {
    let mut out = String::new();
    for comment in comments {
        let depth = comment.depth.min(MAX_INDENT_DEPTH);
        for _ in 0..depth {
            out.push_str("<blockquote>");
        }
        out.push_str("<div>");
        out.push_str(&render_meta_line(
            &comment.author,
            comment.timestamp.as_deref(),
        ));
        out.push_str(&comment.body_html);
        out.push_str("</div>");
        for _ in 0..depth {
            out.push_str("</blockquote>");
        }
    }
    out
}

fn clean_text(el: ElementRef<'_>) -> String {
    el.text()
        .collect::<Vec<_>>()
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_hacker_news_op_and_nested_comments() {
        let html = r#"<html><body>
<table class="fatitem">
  <tr><td class="title"><span class="titleline"><a href="https://example.com/post">Show HN: Papr</a></span></td></tr>
  <tr><td class="subtext"><a class="hnuser">alice</a> <span class="age" title="2026-06-01T12:00:00">2 hours ago</span></td></tr>
  <tr><td><div class="toptext"><p>Built a fast RSS reader in Rust.</p></div></td></tr>
</table>
<table class="comment-tree">
  <tr class="athing comtr">
    <td class="ind" indent="0"><img width="0"></td>
    <td><a class="hnuser">bob</a> <span class="age" title="2026-06-01T12:30:00">1 hour ago</span>
        <div class="commtext"><p>Love the offline SQLite FTS5 search!</p></div></td>
  </tr>
  <tr class="athing comtr">
    <td class="ind" indent="1"><img width="40"></td>
    <td><a class="hnuser">alice</a> <span class="age" title="2026-06-01T12:45:00">45 min ago</span>
        <div class="commtext"><p>Thanks! It uses Porter + CJK trigrams.</p></div></td>
  </tr>
</table>
</body></html>"#;

        let out = try_extract_discussion(html, "https://news.ycombinator.com/item?id=12345")
            .expect("should match HN discussion");
        assert!(out.contains("Show HN: Papr"));
        assert!(out.contains("Built a fast RSS reader in Rust."));
        assert!(out.contains("<strong>bob</strong>"));
        assert!(out.contains("2026-06-01T12:30:00"));
        assert!(out.contains("<blockquote>"));
        assert!(out.contains("Porter + CJK trigrams"));
    }

    #[test]
    fn extracts_new_reddit_post_and_nested_comments() {
        let html = r#"<html><body>
<shreddit-post post-title="Rust async tips" author="ferris" created-timestamp="2026-06-02T08:00:00Z">
  <div slot="text-body"><p>Avoid holding locks across await points.</p></div>
</shreddit-post>
<shreddit-comment author="crab1" depth="0" created-timestamp="2026-06-02T08:15:00Z">
  <div slot="comment"><p>Great advice, especially with tokio::sync::Mutex.</p></div>
</shreddit-comment>
<shreddit-comment author="crab2" depth="1" created-timestamp="2026-06-02T08:20:00Z">
  <div slot="comment"><p>Clippy's await_holding_lock lint catches this too.</p></div>
</shreddit-comment>
</body></html>"#;

        let out =
            try_extract_discussion(html, "https://www.reddit.com/r/rust/comments/abc123/tips/")
                .expect("should match Reddit discussion");
        assert!(out.contains("Rust async tips"));
        assert!(out.contains("u/ferris"));
        assert!(out.contains("u/crab1"));
        assert!(out.contains("<blockquote>"));
        assert!(out.contains("await_holding_lock"));
    }

    #[test]
    fn extracts_github_issue_op_and_timeline_comments() {
        let html = r#"<html><body>
<div class="gh-header-title"><bdi class="js-issue-title">Support MathML extraction</bdi></div>
<div class="timeline-comment">
  <a class="author">octocat</a>
  <relative-time datetime="2026-06-03T09:00:00Z">Jun 3</relative-time>
  <div class="comment-body"><p>Academic blogs with MathML formulas lose equations.</p></div>
</div>
<div class="timeline-comment">
  <a class="author">maintainer</a>
  <relative-time datetime="2026-06-03T10:00:00Z">Jun 3</relative-time>
  <div class="comment-body"><p>We can convert annotations to LaTeX before Readability.</p></div>
</div>
</body></html>"#;

        let out = try_extract_discussion(html, "https://github.com/AmintaCCCP/papr/issues/42")
            .expect("should match GitHub issue");
        assert!(out.contains("Support MathML extraction"));
        assert!(out.contains("<strong>octocat</strong>"));
        assert!(out.contains("<strong>maintainer</strong>"));
        assert!(out.contains("2026-06-03T10:00:00Z"));
        assert!(out.contains("convert annotations to LaTeX"));
    }

    #[test]
    fn extracts_x_thread_tweets() {
        let html = r#"<html><body>
<article data-testid="tweet">
  <div data-testid="User-Name">Alice @alice</div>
  <time datetime="2026-06-04T11:00:00Z">11:00 AM</time>
  <div data-testid="tweetText"><span>1/ Thread about deterministic HTML extraction.</span></div>
</article>
<article data-testid="tweet">
  <div data-testid="User-Name">Alice @alice</div>
  <time datetime="2026-06-04T11:01:00Z">11:01 AM</time>
  <div data-testid="tweetText"><span>2/ Reconstructing streaming SSR avoids headless browsers.</span></div>
</article>
</body></html>"#;

        let out = try_extract_discussion(html, "https://x.com/alice/status/987654321")
            .expect("should match X thread");
        assert!(out.contains("Alice @alice"));
        assert!(out.contains("1/ Thread about deterministic HTML extraction."));
        assert!(out.contains("2/ Reconstructing streaming SSR avoids headless browsers."));
    }

    #[test]
    fn extracts_old_reddit_nested_comments() {
        let html = r#"<html><body>
<div class="thing link">
  <a class="title">Old Reddit Thread</a>
  <p class="tagline"><a class="author">op_user</a> <time datetime="2026-06-02T07:00:00Z">1h ago</time></p>
  <div class="expando"><div class="usertext-body"><div class="md"><p>Original post text.</p></div></div></div>
</div>
<div class="commentarea">
  <div class="sitetable nestedlisting">
    <div class="thing comment">
      <div class="entry">
        <p class="tagline"><a class="author">top_commenter</a> <time datetime="2026-06-02T07:10:00Z">50m ago</time></p>
        <div class="usertext-body"><div class="md"><p>Top-level comment body.</p></div></div>
      </div>
      <div class="child">
        <div class="sitetable listing">
          <div class="thing comment">
            <div class="entry">
              <p class="tagline"><a class="author">replier</a> <time datetime="2026-06-02T07:20:00Z">40m ago</time></p>
              <div class="usertext-body"><div class="md"><p>Nested reply body.</p></div></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>
</body></html>"#;

        let out = try_extract_discussion(html, "https://old.reddit.com/r/rust/comments/xyz/old/")
            .expect("should match Old Reddit discussion");
        assert!(out.contains("Old Reddit Thread"));
        assert!(out.contains("u/top_commenter"));
        assert!(out.contains("Top-level comment body."));
        assert!(out.contains("<blockquote>"));
        assert!(out.contains("u/replier"));
        assert!(out.contains("Nested reply body."));
    }

    #[test]
    fn ignores_non_discussion_urls() {
        let html = "<html><body><article><p>Regular blog post.</p></article></body></html>";
        assert!(try_extract_discussion(html, "https://example.com/blog/post").is_none());
        assert!(try_extract_discussion(html, "https://github.com/AmintaCCCP/papr").is_none());
    }
}

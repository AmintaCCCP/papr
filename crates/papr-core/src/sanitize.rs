//! HTML sanitization and text extraction. Every piece of feed- or web-supplied
//! HTML passes through `sanitize` before it is ever stored or rendered.

use ammonia::{Builder, UrlRelative};
use ego_tree::iter::Edge;
use lol_html::{element, rewrite_str, RewriteStrSettings};
use scraper::node::Node;
use scraper::{Html, Selector};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::LazyLock;
use url::Url;

#[cfg(test)]
pub(crate) mod test_counters {
    use std::cell::Cell;

    thread_local! {
        static SANITIZE_CALLS: Cell<usize> = const { Cell::new(0) };
        static HTML_TO_TEXT_CALLS: Cell<usize> = const { Cell::new(0) };
        static FIRST_IMAGE_CALLS: Cell<usize> = const { Cell::new(0) };
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) struct Counts {
        pub sanitize: usize,
        pub html_to_text: usize,
        pub first_image: usize,
    }

    pub(crate) fn reset() {
        SANITIZE_CALLS.with(|c| c.set(0));
        HTML_TO_TEXT_CALLS.with(|c| c.set(0));
        FIRST_IMAGE_CALLS.with(|c| c.set(0));
    }

    pub(crate) fn snapshot() -> Counts {
        Counts {
            sanitize: SANITIZE_CALLS.with(|c| c.get()),
            html_to_text: HTML_TO_TEXT_CALLS.with(|c| c.get()),
            first_image: FIRST_IMAGE_CALLS.with(|c| c.get()),
        }
    }

    pub(crate) fn merge(delta: Counts) {
        SANITIZE_CALLS.with(|c| c.set(c.get() + delta.sanitize));
        HTML_TO_TEXT_CALLS.with(|c| c.set(c.get() + delta.html_to_text));
        FIRST_IMAGE_CALLS.with(|c| c.set(c.get() + delta.first_image));
    }

    pub(super) fn record_sanitize() {
        SANITIZE_CALLS.with(|c| c.set(c.get() + 1));
    }

    pub(super) fn record_html_to_text() {
        HTML_TO_TEXT_CALLS.with(|c| c.set(c.get() + 1));
    }

    pub(super) fn record_first_image() {
        FIRST_IMAGE_CALLS.with(|c| c.set(c.get() + 1));
    }
}

static BASE_BUILDER: LazyLock<Builder<'static>> = LazyLock::new(base_builder);

static PARSER_BUILDER: LazyLock<Builder<'static>> = LazyLock::new(|| {
    let mut builder = base_builder();
    builder.add_generic_attributes(["class"]);
    // `data-orig-text` keeps the pre-expansion `t.co` label of an X link so
    // highlights saved against the short link still anchor after a refresh.
    builder.add_tag_attributes("a", ["data-orig-text"]);
    builder
});

static AI_MERGED_BUILDER: LazyLock<Builder<'static>> = LazyLock::new(|| {
    let mut builder = base_builder();
    builder
        .add_url_schemes(["papr"])
        .add_generic_attributes(["class"])
        // The deterministic bottom references section is a `<section>` —
        // ammonia's default tag whitelist has `article`/`aside`/`div` but not
        // `section`, so it must be allowed explicitly for the digest layout.
        .add_tags(["section"])
        .add_tag_attributes("img", ["data-source-url"])
        .add_tag_attributes("a", ["data-ai-position"]);
    builder
});

static TRANSCRIPT_BUILDER: LazyLock<Builder<'static>> = LazyLock::new(|| {
    let mut builder = base_builder();
    builder
        .add_tags(["section", "button"])
        .add_generic_attributes(["class"])
        .add_tag_attributes("button", ["type", "data-yt-start", "data-podcast-start"])
        .add_tag_attributes("p", ["data-start", "data-end"]);
    builder
});

/// Reusable HTML sanitizer configured once per feed base URL so multi-entry
/// refreshes avoid rebuilding `ammonia::Builder` and re-parsing `base` for
/// every article.
pub struct FeedSanitizer {
    builder: Option<Builder<'static>>,
}

impl FeedSanitizer {
    /// Create a sanitizer for a feed with an optional base URL for relative
    /// URL rewriting. When `base` is `None` or unparseable, [`BASE_BUILDER`]
    /// is borrowed directly with zero allocation.
    pub fn new(base: Option<&str>) -> Self {
        let builder = base.and_then(|b| Url::parse(b).ok()).map(|url| {
            let mut b = base_builder();
            b.url_relative(rewrite_with_base(url));
            b
        });
        Self { builder }
    }

    /// Sanitize untrusted HTML using this sanitizer's preconfigured policy.
    pub fn sanitize(&self, html: &str) -> String {
        #[cfg(test)]
        test_counters::record_sanitize();

        let html = promote_lazy_images(html);
        let builder = self.builder.as_ref().unwrap_or(&BASE_BUILDER);
        let cleaned = builder.clean(&html).to_string();
        let cleaned = sanitize_svg_dom(&cleaned);
        filter_code_classes(&cleaned)
    }
}

/// Rewrite relative URLs against `base` while preserving same-document
/// `#fragment` references (such as SVG `<use href="#glyph-1">` and in-article
/// footnote anchors) so they are not turned into external document URLs.
struct RewriteWithBasePreservingFragments(Url);

impl ammonia::UrlRelativeEvaluate<'_> for RewriteWithBasePreservingFragments {
    fn evaluate<'url>(&self, url: &'url str) -> Option<Cow<'url, str>> {
        let trimmed = url.trim();
        if trimmed.starts_with('#') {
            return Some(Cow::Borrowed(trimmed));
        }
        self.0.join(url).ok().map(|u| Cow::Owned(u.into()))
    }
}

fn rewrite_with_base(base: Url) -> UrlRelative<'static> {
    UrlRelative::Custom(Box::new(RewriteWithBasePreservingFragments(base)))
}

/// Safe inline SVG element whitelist for vector diagrams and MathJax/KaTeX
/// SVG math formulas. Uses exact WHATWG/SVG camelCase names because
/// `html5ever` adjusts SVG foreign element names and `ammonia` matches
/// `tags` case-sensitively.
const SVG_TAGS: &[&str] = &[
    "svg",
    "g",
    "defs",
    "path",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "text",
    "tspan",
    "linearGradient",
    "radialGradient",
    "stop",
    "clipPath",
    "mask",
    "symbol",
    "use",
    "title",
    "desc",
    "marker",
    "pattern",
];

/// Dangerous tags whose entire subtrees must be discarded rather than
/// unwrapped (extends ammonia's default `script`/`style`).
const EXTRA_CLEAN_CONTENT_TAGS: &[&str] = &[
    "foreignObject",
    "foreignobject",
    "animate",
    "set",
    "animateTransform",
    "animateMotion",
    "animateColor",
    "handler",
    "iframe",
    "object",
    "embed",
    "metadata",
    "discard",
    "mpath",
    "feImage",
    "feimage",
    "switch",
];

/// Safe presentation, transform, clipping, and accessibility attributes shared
/// across SVG shape/container elements. Applied strictly per SVG tag (never via
/// `generic_attributes`) so non-SVG HTML sanitization stays unchanged.
/// `class` is intentionally excluded so untrusted feeds cannot attach app CSS
/// classes (e.g. fixed-position modal overlays or `.katex` overrides).
const SVG_COMMON_ATTRS: &[&str] = &[
    "id",
    "fill",
    "fill-opacity",
    "fill-rule",
    "clip-rule",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-opacity",
    "opacity",
    "transform",
    "clip-path",
    "mask",
    "marker-start",
    "marker-mid",
    "marker-end",
    "color",
    "vector-effect",
    "shape-rendering",
    "aria-hidden",
    "aria-label",
    "aria-labelledby",
    "role",
];

/// Returns true iff `value` is a same-document fragment reference (`#id`) with
/// a non-empty fragment identifier and no whitespace, control bytes, quotes,
/// parentheses, angle brackets, or backslashes.
fn is_local_fragment_ref(value: &str) -> bool {
    let trimmed = value.trim();
    let Some(fragment) = trimmed.strip_prefix('#') else {
        return false;
    };
    !fragment.is_empty()
        && fragment.bytes().all(|b| {
            !b.is_ascii_whitespace()
                && !b.is_ascii_control()
                && !matches!(b, b'"' | b'\'' | b'(' | b')' | b'<' | b'>' | b'\\')
        })
}

/// Validates SVG paint/reference attributes (`fill`, `stroke`, `clip-path`,
/// `mask`, `marker-*`). Plain colors/keywords pass through, while CSS escapes
/// (`\`) and comments (`/*`) are rejected and any `url(...)` reference is
/// restricted strictly to a single same-document `#fragment` (preventing
/// external SSRF/tracking fetches via `url(https://...)`).
fn is_safe_svg_paint_or_ref(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.contains('\\') {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("javascript:") || lower.contains("expression(") || lower.contains("/*") {
        return false;
    }
    if !lower.contains("url(") {
        return true;
    }
    if !lower.starts_with("url(") {
        return false;
    }
    let Some(close_idx) = trimmed.find(')') else {
        return false;
    };
    let inner = trimmed[4..close_idx].trim();
    let unquoted = if (inner.starts_with('"') && inner.ends_with('"') && inner.len() >= 2)
        || (inner.starts_with('\'') && inner.ends_with('\'') && inner.len() >= 2)
    {
        inner[1..inner.len() - 1].trim()
    } else {
        inner
    };
    if !is_local_fragment_ref(unquoted) {
        return false;
    }
    // Optional SVG paint fallback after `url(#id)` (e.g. `url(#grad) #000`)
    // must not introduce a second `url(...)`.
    let trailing = trimmed[close_idx + 1..].to_ascii_lowercase();
    !trailing.contains("url(")
}

/// Fast ASCII case-insensitive check for `<svg` so non-SVG articles skip DOM
/// post-processing in [`sanitize_svg_dom`].
fn contains_svg_tag(html: &str) -> bool {
    html.as_bytes()
        .windows(4)
        .any(|w| w.eq_ignore_ascii_case(b"<svg"))
}

/// Fast ASCII case-insensitive check for `<title` so non-title articles skip
/// DOM post-processing in [`sanitize_svg_dom`].
fn contains_title_tag(html: &str) -> bool {
    html.as_bytes()
        .windows(6)
        .any(|w| w.eq_ignore_ascii_case(b"<title"))
}

/// Rewrite a local `url(#old_id)` paint/clip/mask/marker reference (preserving
/// any trailing fallback color) using `id_map`. Returns `None` when unchanged.
fn rewrite_svg_url_ref(value: &str, id_map: &HashMap<String, String>) -> Option<String> {
    let trimmed = value.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("url(") {
        return None;
    }
    let close_idx = trimmed.find(')')?;
    let inner = trimmed[4..close_idx].trim();
    let unquoted = if (inner.starts_with('"') && inner.ends_with('"') && inner.len() >= 2)
        || (inner.starts_with('\'') && inner.ends_with('\'') && inner.len() >= 2)
    {
        inner[1..inner.len() - 1].trim()
    } else {
        inner
    };
    let old_id = unquoted.strip_prefix('#')?;
    let new_id = id_map.get(old_id)?;
    let trailing = &trimmed[close_idx + 1..];
    Some(format!("url(#{new_id}){trailing}"))
}

/// Rewrite whitespace-separated ID reference tokens (for `aria-labelledby` /
/// `aria-describedby`) using `id_map`. Returns `None` when unchanged.
fn rewrite_svg_id_list(value: &str, id_map: &HashMap<String, String>) -> Option<String> {
    let mut changed = false;
    let out: Vec<&str> = value
        .split_whitespace()
        .map(|tok| {
            if let Some(new_id) = id_map.get(tok) {
                changed = true;
                new_id.as_str()
            } else {
                tok
            }
        })
        .collect();
    changed.then(|| out.join(" "))
}

const SVG_NS: &str = "http://www.w3.org/2000/svg";

/// Post-process ammonia-sanitized HTML using `scraper`/`html5ever` (exact same
/// HTML5/SVG foreign-content parser and serializer as ammonia and browsers, so
/// there is no streaming-tokenizer differential and no fail-open error path):
///
/// 1. Strip non-local `href` / `xlink:href` on `<a>` nested inside `<svg>`
///    while leaving normal HTML `<a href="https://...">` links untouched.
/// 2. Namespace every `id` inside each top-level `<svg>` root
///    (`papr-svg-{n}-{id}`) and rewrite matching local references (`href`,
///    `xlink:href`, `url(#id)`, `aria-labelledby`, `aria-describedby`) strictly
///    within that `<svg>` scope so IDs never collide with app DOM IDs or other
///    inline SVGs.
/// 3. Strip HTML `<title>` elements appearing outside `<svg>` (ammonia matches
///    tag names without namespace, so allowing SVG `<title>` also admits HTML
///    `<title>` RCDATA elements).
fn sanitize_svg_dom(html: &str) -> String {
    if !contains_svg_tag(html) && !contains_title_tag(html) {
        return html.to_string();
    }

    struct SvgScope {
        prefix: String,
        id_map: HashMap<String, String>,
        nodes: Vec<ego_tree::NodeId>,
    }

    let mut frag = Html::parse_fragment(html);
    let mut scopes: Vec<SvgScope> = Vec::new();
    let mut remove_nodes: Vec<ego_tree::NodeId> = Vec::new();
    // Collect `(node_id, attr_local, attr_prefix)` mutations separately so we
    // never hold an immutable borrow of `frag.tree` while mutating it.
    let mut svg_link_removals: Vec<(ego_tree::NodeId, String, Option<String>)> = Vec::new();
    let mut attr_updates: Vec<(ego_tree::NodeId, String, Option<String>, String)> = Vec::new();

    let mut svg_depth = 0usize;
    let mut skip_depth = 0usize;
    let mut current_scope: Option<SvgScope> = None;

    for edge in frag.tree.root().traverse() {
        match edge {
            Edge::Open(node) => {
                let Some(el) = node.value().as_element() else {
                    continue;
                };
                if skip_depth > 0 {
                    skip_depth += 1;
                    continue;
                }
                let is_svg_root = el.name.ns.as_ref() == SVG_NS && el.name.local.as_ref() == "svg";
                if is_svg_root {
                    if svg_depth == 0 {
                        current_scope = Some(SvgScope {
                            prefix: format!("papr-svg-{}-", scopes.len()),
                            id_map: HashMap::new(),
                            nodes: Vec::new(),
                        });
                    }
                    svg_depth += 1;
                } else if svg_depth == 0
                    && el.name.ns.as_ref() != SVG_NS
                    && el.name.local.as_ref().eq_ignore_ascii_case("title")
                {
                    remove_nodes.push(node.id());
                    skip_depth = 1;
                    continue;
                }

                if svg_depth > 0 {
                    if let Some(scope) = current_scope.as_mut() {
                        scope.nodes.push(node.id());
                        if let Some(raw_id) = el.attr("id") {
                            let trimmed_id = raw_id.trim();
                            if !trimmed_id.is_empty() {
                                scope
                                    .id_map
                                    .entry(trimmed_id.to_string())
                                    .or_insert_with(|| format!("{}{}", scope.prefix, trimmed_id));
                            }
                        }
                    }
                    if el.name.local.as_ref() == "a" {
                        for (qual_name, val) in &el.attrs {
                            if qual_name.local.as_ref() == "href" && !is_local_fragment_ref(val) {
                                svg_link_removals.push((
                                    node.id(),
                                    qual_name.local.to_string(),
                                    qual_name.prefix.as_ref().map(|p| p.to_string()),
                                ));
                            }
                        }
                    }
                }
            }
            Edge::Close(node) => {
                let Some(el) = node.value().as_element() else {
                    continue;
                };
                if skip_depth > 0 {
                    skip_depth -= 1;
                    continue;
                }
                let is_svg_root = el.name.ns.as_ref() == SVG_NS && el.name.local.as_ref() == "svg";
                if is_svg_root && svg_depth > 0 {
                    svg_depth -= 1;
                    if svg_depth == 0 {
                        if let Some(scope) = current_scope.take() {
                            scopes.push(scope);
                        }
                    }
                }
            }
        }
    }
    if let Some(scope) = current_scope.take() {
        scopes.push(scope);
    }

    // Pass 2: collect all ID and local-reference rewrites within each SVG scope.
    for scope in &scopes {
        if scope.id_map.is_empty() {
            continue;
        }
        for &node_id in &scope.nodes {
            let Some(node) = frag.tree.get(node_id) else {
                continue;
            };
            let Some(el) = node.value().as_element() else {
                continue;
            };
            let tag = el.name.local.as_ref();
            for (qual_name, val) in &el.attrs {
                let attr_local = qual_name.local.as_ref();
                let attr_prefix = qual_name.prefix.as_ref().map(|p| p.to_string());
                let replacement = if attr_local == "id" {
                    scope.id_map.get(val.trim()).cloned()
                } else if attr_local == "href"
                    && matches!(
                        tag,
                        "a" | "use" | "linearGradient" | "radialGradient" | "pattern"
                    )
                {
                    val.trim()
                        .strip_prefix('#')
                        .and_then(|old_id| scope.id_map.get(old_id))
                        .map(|new_id| format!("#{new_id}"))
                } else if matches!(
                    attr_local,
                    "fill"
                        | "stroke"
                        | "clip-path"
                        | "mask"
                        | "marker-start"
                        | "marker-mid"
                        | "marker-end"
                ) {
                    rewrite_svg_url_ref(val, &scope.id_map)
                } else if matches!(attr_local, "aria-labelledby" | "aria-describedby") {
                    rewrite_svg_id_list(val, &scope.id_map)
                } else {
                    None
                };

                if let Some(new_val) = replacement {
                    attr_updates.push((node_id, attr_local.to_string(), attr_prefix, new_val));
                }
            }
        }
    }

    // Apply attribute removals for external SVG <a> links.
    for (node_id, local, prefix) in svg_link_removals {
        if let Some(mut node) = frag.tree.get_mut(node_id) {
            if let Node::Element(el) = node.value() {
                el.attrs.retain(|k, _| {
                    !(k.local.as_ref() == local
                        && k.prefix.as_ref().map(|p| p.as_ref()) == prefix.as_deref())
                });
            }
        }
    }

    // Apply ID and local-reference rewrites.
    for (node_id, local, prefix, new_val) in attr_updates {
        if let Some(mut node) = frag.tree.get_mut(node_id) {
            if let Node::Element(el) = node.value() {
                for (k, v) in el.attrs.iter_mut() {
                    if k.local.as_ref() == local
                        && k.prefix.as_ref().map(|p| p.as_ref()) == prefix.as_deref()
                    {
                        v.clear();
                        v.push_slice(&new_val);
                        break;
                    }
                }
            }
        }
    }

    // Detach any HTML <title> nodes outside <svg>.
    for node_id in remove_nodes {
        if let Some(mut node) = frag.tree.get_mut(node_id) {
            node.detach();
        }
    }

    frag.root_element().inner_html()
}

/// Returns true iff `token` is a safe syntax-highlighting language class of the
/// form `language-[a-zA-Z0-9_+-]+` or `lang-[a-zA-Z0-9_+-]+`.
fn is_safe_code_lang_class(token: &str) -> bool {
    let rest = token
        .strip_prefix("language-")
        .or_else(|| token.strip_prefix("lang-"));
    rest.is_some_and(|r| {
        !r.is_empty()
            && r.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'-'))
    })
}

/// Keep ONLY safe `language-*` / `lang-*` class tokens on `<code>` and `<pre>`
/// elements, dropping any other classes (and removing the `class` attribute
/// when nothing survives). Runs on ammonia-sanitized HTML.
fn filter_code_classes(html: &str) -> String {
    if !html.contains("class=") {
        return html.to_string();
    }
    let rewrite = rewrite_str(
        html,
        RewriteStrSettings {
            element_content_handlers: vec![element!("code[class], pre[class]", |el| {
                let kept: Vec<String> = el
                    .get_attribute("class")
                    .unwrap_or_default()
                    .split_whitespace()
                    .filter(|c| is_safe_code_lang_class(c))
                    .map(str::to_string)
                    .collect();
                if kept.is_empty() {
                    el.remove_attribute("class");
                } else {
                    el.set_attribute("class", &kept.join(" ")).ok();
                }
                Ok(())
            })],
            ..RewriteStrSettings::default()
        },
    );
    rewrite.unwrap_or_else(|_| html.to_string())
}

/// Sanitize untrusted HTML for safe rendering inside the reader webview.
/// Relative URLs are rewritten against `base` so feed images/links resolve.
pub fn sanitize(html: &str, base: Option<&str>) -> String {
    // Recover lazy-loaded image URLs before ammonia runs: feeds that lazy-load
    // (少数派/sspai, WeChat, many CMSes) put the real URL in `data-src`/`srcset`
    // and leave `src` empty or a placeholder, and ammonia's default whitelist
    // drops those attributes — so without this the `<img>` reaches the reader
    // with no usable `src` and silently shows nothing. See `promote_lazy_images`.
    FeedSanitizer::new(base).sanitize(html)
}

/// The shared ammonia policy: every tag/attribute allowance and the forced
/// `referrerpolicy` live here so the parser variant below cannot drift from
/// the feed policy.
fn base_builder() -> Builder<'static> {
    let mut builder = Builder::default();
    builder
        .link_rel(Some("noopener noreferrer nofollow"))
        .add_generic_attributes(["loading"])
        .add_tag_attributes("code", ["class"])
        .add_tag_attributes("pre", ["class"])
        // Allow inline HTML5 video. ammonia's default whitelist drops <video>
        // and <source> entirely, so a feed that embeds a clip with a <video>
        // tag reached the reader as nothing at all. Permit the element plus its
        // safe layout/playback attributes (and <source> for multiple formats);
        // `src`/`poster` are URL attributes, so they go through the same
        // relative-URL rewriting and scheme filtering as every other URL here,
        // which strips `javascript:` and friends. `autoplay` is deliberately
        // not whitelisted — feed-embedded video must be user-initiated.
        // Allow `<section>` (matching `AI_MERGED_BUILDER` / `TRANSCRIPT_BUILDER`)
        // so structured article/card sections keep their semantic boundaries.
        .add_tags(["section", "video", "source"])
        .add_tag_attributes(
            "video",
            [
                "src",
                "poster",
                "width",
                "height",
                "preload",
                "loop",
                "muted",
                "playsinline",
            ],
        )
        .add_tag_attributes("source", ["src", "type", "media"])
        // Always expose player controls: a feed clip with no `controls` (and no
        // whitelisted `autoplay`) would otherwise be a frozen, unplayable frame.
        .set_tag_attribute_value("video", "controls", "")
        // Load every feed image without a `Referer`. Common image hosts —
        // notably Sina's `*.sinaimg.cn` CDN, which backs 喷嚏图卦 and many
        // Weibo-sourced feeds — hotlink-protect by Referer: a request carrying
        // the reader's own origin is 403'd, while one with no Referer is
        // served. Without this the image silently fails to load (and the
        // reader then hides the broken `<img>`), so the article looks
        // text-only. Forcing the attribute on every `<img>` also overrides any
        // weaker policy the feed shipped. Hosts that instead *require* a
        // Referer (e.g. `cdnfile.sspai.com`) are covered by the reader's
        // retry-through-backend path — see `commands::fetch_image`.
        .set_tag_attribute_value("img", "referrerpolicy", "no-referrer")
        // Allow our internal semantic small-image role hint on `<img>`; the
        // `attribute_filter` below strictly restricts values to the three fixed
        // tokens `"icon" | "avatar" | "badge"` and rejects any arbitrary value.
        .add_tag_attributes("img", ["data-papr-img-role"])
        // Allow safe inline SVG diagrams and MathJax/KaTeX SVG math formulas
        // while dropping dangerous SVG container/animation subtrees wholesale.
        .add_clean_content_tags(EXTRA_CLEAN_CONTENT_TAGS.iter().copied())
        .add_tags(SVG_TAGS.iter().copied());

    // Attach shared safe presentation/geometry/accessibility attributes only to
    // SVG elements (never generically to HTML elements).
    for &tag in SVG_TAGS {
        builder.add_tag_attributes(tag, SVG_COMMON_ATTRS.iter().copied());
    }
    builder
        .add_tag_attributes(
            "svg",
            [
                "xmlns",
                "xlink",
                "viewBox",
                "width",
                "height",
                "preserveAspectRatio",
                "x",
                "y",
                "focusable",
            ],
        )
        .add_tag_attributes(
            "g",
            [
                "font-size",
                "font-family",
                "font-weight",
                "font-style",
                "text-anchor",
                "dominant-baseline",
            ],
        )
        .add_tag_attributes("path", ["d", "pathLength"])
        .add_tag_attributes("rect", ["x", "y", "width", "height", "rx", "ry"])
        .add_tag_attributes("circle", ["cx", "cy", "r"])
        .add_tag_attributes("ellipse", ["cx", "cy", "rx", "ry"])
        .add_tag_attributes("line", ["x1", "y1", "x2", "y2"])
        .add_tag_attributes("polyline", ["points"])
        .add_tag_attributes("polygon", ["points"])
        .add_tag_attributes(
            "text",
            [
                "x",
                "y",
                "dx",
                "dy",
                "rotate",
                "textLength",
                "lengthAdjust",
                "font-size",
                "font-family",
                "font-weight",
                "font-style",
                "text-anchor",
                "dominant-baseline",
                "alignment-baseline",
                "letter-spacing",
                "word-spacing",
                "text-decoration",
            ],
        )
        .add_tag_attributes(
            "tspan",
            [
                "x",
                "y",
                "dx",
                "dy",
                "rotate",
                "textLength",
                "lengthAdjust",
                "font-size",
                "font-family",
                "font-weight",
                "font-style",
                "text-anchor",
                "dominant-baseline",
                "alignment-baseline",
                "letter-spacing",
                "word-spacing",
                "text-decoration",
            ],
        )
        .add_tag_attributes(
            "linearGradient",
            [
                "x1",
                "y1",
                "x2",
                "y2",
                "gradientUnits",
                "gradientTransform",
                "spreadMethod",
                "href",
            ],
        )
        .add_tag_attributes(
            "radialGradient",
            [
                "cx",
                "cy",
                "r",
                "fx",
                "fy",
                "fr",
                "gradientUnits",
                "gradientTransform",
                "spreadMethod",
                "href",
            ],
        )
        .add_tag_attributes("stop", ["offset", "stop-color", "stop-opacity"])
        .add_tag_attributes("clipPath", ["clipPathUnits"])
        .add_tag_attributes(
            "mask",
            ["x", "y", "width", "height", "maskUnits", "maskContentUnits"],
        )
        .add_tag_attributes(
            "symbol",
            [
                "viewBox",
                "preserveAspectRatio",
                "x",
                "y",
                "width",
                "height",
                "refX",
                "refY",
            ],
        )
        // Note: `html5ever` adjusts SVG `xlink:href` to `{ prefix: "xlink", local: "href" }`,
        // so whitelisting `"href"` allows both `href` and `xlink:href`, and
        // `attribute_filter` below enforces same-document `#fragment` values on both.
        .add_tag_attributes("use", ["href", "x", "y", "width", "height"])
        .add_tag_attributes(
            "marker",
            [
                "viewBox",
                "preserveAspectRatio",
                "refX",
                "refY",
                "markerWidth",
                "markerHeight",
                "markerUnits",
                "orient",
            ],
        )
        .add_tag_attributes(
            "pattern",
            [
                "viewBox",
                "preserveAspectRatio",
                "x",
                "y",
                "width",
                "height",
                "patternUnits",
                "patternContentUnits",
                "patternTransform",
                "href",
            ],
        )
        .attribute_filter(|element, attribute, value| {
            // Restrict `<use>`, gradient, and pattern references strictly to
            // same-document `#fragment` IDs (covers both `href` and `xlink:href`).
            if matches!(
                element,
                "use" | "linearGradient" | "radialGradient" | "pattern"
            ) && attribute == "href"
            {
                let trimmed = value.trim();
                return is_local_fragment_ref(trimmed).then_some(Cow::Borrowed(trimmed));
            }
            // Restrict `url(...)` paint/clip/mask/marker references to local `#id`.
            if matches!(
                attribute,
                "fill"
                    | "stroke"
                    | "clip-path"
                    | "mask"
                    | "marker-start"
                    | "marker-mid"
                    | "marker-end"
            ) && !is_safe_svg_paint_or_ref(value)
            {
                return None;
            }
            // Restrict SVG namespace declarations to their standard URIs.
            if element == "svg"
                && attribute == "xmlns"
                && value.trim() != "http://www.w3.org/2000/svg"
            {
                return None;
            }
            if element == "svg"
                && attribute == "xlink"
                && value.trim() != "http://www.w3.org/1999/xlink"
            {
                return None;
            }
            // Strictly whitelist `data-papr-img-role` on `<img>` to fixed tokens.
            if element == "img" && attribute == "data-papr-img-role" {
                let trimmed = value.trim();
                return matches!(trimmed, "icon" | "avatar" | "badge")
                    .then_some(Cow::Borrowed(trimmed));
            }
            Some(Cow::Borrowed(value))
        });

    builder
}

/// Apply `builder` to already-promoted HTML, rewriting relative URLs against
/// `base`.
fn clean_with_base(
    static_builder: &Builder<'static>,
    make_builder: fn() -> Builder<'static>,
    html: &str,
    base: Option<&str>,
) -> String {
    if let Some(b) = base.and_then(|b| Url::parse(b).ok()) {
        let mut builder = make_builder();
        builder.url_relative(rewrite_with_base(b));
        builder.clean(html).to_string()
    } else {
        static_builder.clean(html).to_string()
    }
}

fn parser_builder() -> Builder<'static> {
    let mut builder = base_builder();
    builder.add_generic_attributes(["class"]);
    // `data-orig-text` keeps the pre-expansion `t.co` label of an X link so
    // highlights saved against the short link still anchor after a refresh.
    builder.add_tag_attributes("a", ["data-orig-text"]);
    builder
}

/// Sanitize content that papr itself generated (the built-in parsers' tweet
/// cards) rather than a feed document.
///
/// Identical policy to [`sanitize`] plus one allowance: `class`, so the tweet
/// card structure (`x-tweet`, `x-quote`, …) survives and can be styled. That
/// allowance is safe *here* because a parser body carries no untrusted
/// markup — dynamic text and URLs are escaped when the card is built — but it
/// is still narrowed: `class` is only a `class` attribute and tokens are
/// filtered to the `x-` namespace afterwards, so even a future caller that
/// accidentally funnels third-party HTML through this path cannot reach the
/// app's own CSS classes.
pub fn sanitize_parser(html: &str, base: Option<&str>) -> String {
    // No `promote_lazy_images`: card images are emitted with a real `src` by
    // construction, and running the feed-image recovery here would only add a
    // pass over content we authored.
    let cleaned = clean_with_base(&PARSER_BUILDER, parser_builder, html, base);
    let cleaned = sanitize_svg_dom(&cleaned);
    keep_parser_classes(&cleaned)
}

/// Drop every `class` token outside the `x-` namespace (and the attribute
/// itself when nothing survives). Runs on sanitized HTML, so only attribute
/// text is touched — no new markup can appear.
fn keep_parser_classes(html: &str) -> String {
    let rewrite = rewrite_str(
        html,
        RewriteStrSettings {
            element_content_handlers: vec![element!("[class]", |el| {
                let kept: Vec<String> = el
                    .get_attribute("class")
                    .unwrap_or_default()
                    .split_whitespace()
                    .filter(|c| c.starts_with("x-"))
                    .map(str::to_string)
                    .collect();
                if kept.is_empty() {
                    el.remove_attribute("class");
                } else {
                    el.set_attribute("class", &kept.join(" ")).ok();
                }
                Ok(())
            })],
            ..RewriteStrSettings::default()
        },
    );
    rewrite.unwrap_or_else(|_| html.to_string())
}

/// Sanitize HTML generated by the AI deduplication pipeline.
/// Allows internal citation links (`papr://article/<digits>` only), `ai-*` CSS
/// classes, `img[data-source-url]` (http/https only) for Referer-based image
/// recovery in the reader, and `a[data-ai-position]` (digits only) so the
/// reader can resolve a stale citation back to its provenance snapshot.
pub fn sanitize_ai_merged(html: &str) -> String {
    let cleaned = AI_MERGED_BUILDER.clean(html).to_string();
    let cleaned = sanitize_svg_dom(&cleaned);
    filter_ai_merged_attrs(&cleaned)
}

fn is_valid_papr_article_href(href: &str) -> bool {
    href.strip_prefix("papr://article/")
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
}

/// Narrow the AI-merged allowances after ammonia: keep only `ai-*` class
/// tokens, strip any `papr:` href that is not exactly
/// `papr://article/<digits>` (ammonia's scheme whitelist would otherwise also
/// let `papr://subscribe?url=…` through), keep `data-source-url` only for
/// http(s) URLs (never `javascript:`), drop `papr:` URLs from media
/// attributes (`img`/`source`/`video` — `papr` is for citation anchors only,
/// not for `src`/`poster` a media loader would try to fetch), and keep
/// `data-ai-position` only as bare digits. Runs on sanitized HTML, so only
/// attribute text is touched — no new markup can appear.
fn filter_ai_merged_attrs(html: &str) -> String {
    let is_papr_url = |v: &str| v.trim().to_ascii_lowercase().starts_with("papr:");
    let rewrite = rewrite_str(
        html,
        RewriteStrSettings {
            element_content_handlers: vec![
                element!("[class]", |el| {
                    let kept: Vec<String> = el
                        .get_attribute("class")
                        .unwrap_or_default()
                        .split_whitespace()
                        .filter(|c| c.starts_with("ai-"))
                        .map(str::to_string)
                        .collect();
                    if kept.is_empty() {
                        el.remove_attribute("class");
                    } else {
                        el.set_attribute("class", &kept.join(" ")).ok();
                    }
                    Ok(())
                }),
                element!("a[href]", |el| {
                    if let Some(href) = el.get_attribute("href") {
                        let lower = href.trim().to_ascii_lowercase();
                        if lower.starts_with("papr:") && !is_valid_papr_article_href(href.trim()) {
                            el.remove_attribute("href");
                        }
                    }
                    Ok(())
                }),
                // `papr://` belongs to in-app citation anchors. Media loaders
                // must never see it — an <img src="papr://…"> is dead weight
                // at best and a confusing fetch attempt at worst.
                element!("img, source, video", |el| {
                    for attr in ["src", "poster"] {
                        if el.get_attribute(attr).is_some_and(|v| is_papr_url(&v)) {
                            el.remove_attribute(attr);
                        }
                    }
                    Ok(())
                }),
                element!("img[data-source-url]", |el| {
                    if let Some(u) = el.get_attribute("data-source-url") {
                        let trimmed = u.trim();
                        if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
                            el.remove_attribute("data-source-url");
                        }
                    }
                    Ok(())
                }),
                element!("a[data-ai-position]", |el| {
                    if let Some(pos) = el.get_attribute("data-ai-position") {
                        if pos.trim().is_empty() || !pos.trim().bytes().all(|b| b.is_ascii_digit())
                        {
                            el.remove_attribute("data-ai-position");
                        }
                    }
                    Ok(())
                }),
            ],
            ..RewriteStrSettings::default()
        },
    );
    rewrite.unwrap_or_else(|_| html.to_string())
}

/// Sanitize semantic YouTube transcript HTML generated by [`crate::youtube`].
/// Allows only `yt-*` CSS classes, `<section>` / `<button type="button">`
/// elements, and validated non-negative integer `data-yt-start` attributes on
/// timestamp buttons so the reader can seek playback safely.
pub fn sanitize_transcript(html: &str) -> String {
    let cleaned = TRANSCRIPT_BUILDER.clean(html).to_string();
    let cleaned = sanitize_svg_dom(&cleaned);
    filter_transcript_attrs(&cleaned)
}

/// Narrow transcript allowances after ammonia: keep only `yt-*` and `podcast-*`
/// class tokens, force `type="button"` on every `<button>`, and validate
/// numeric timestamp attributes (`data-yt-start`, `data-podcast-start`,
/// `data-start`, `data-end`).
fn filter_transcript_attrs(html: &str) -> String {
    let rewrite = rewrite_str(
        html,
        RewriteStrSettings {
            element_content_handlers: vec![
                element!("[class]", |el| {
                    let kept: Vec<String> = el
                        .get_attribute("class")
                        .unwrap_or_default()
                        .split_whitespace()
                        .filter(|c| c.starts_with("yt-") || c.starts_with("podcast-"))
                        .map(str::to_string)
                        .collect();
                    if kept.is_empty() {
                        el.remove_attribute("class");
                    } else {
                        el.set_attribute("class", &kept.join(" ")).ok();
                    }
                    Ok(())
                }),
                element!("button", |el| {
                    el.set_attribute("type", "button").ok();
                    for attr in ["data-yt-start", "data-podcast-start"] {
                        if let Some(start) = el.get_attribute(attr) {
                            let trimmed = start.trim();
                            let valid = !trimmed.is_empty()
                                && trimmed.bytes().all(|b| b.is_ascii_digit())
                                && trimmed.parse::<u32>().is_ok();
                            if valid {
                                if trimmed != start {
                                    el.set_attribute(attr, trimmed).ok();
                                }
                            } else {
                                el.remove_attribute(attr);
                            }
                        }
                    }
                    Ok(())
                }),
                element!("p[data-start], p[data-end]", |el| {
                    for attr in ["data-start", "data-end"] {
                        if let Some(val) = el.get_attribute(attr) {
                            let trimmed = val.trim();
                            let valid = trimmed
                                .parse::<f64>()
                                .is_ok_and(|n| n.is_finite() && n >= 0.0);
                            if valid {
                                if trimmed != val {
                                    el.set_attribute(attr, trimmed).ok();
                                }
                            } else {
                                el.remove_attribute(attr);
                            }
                        }
                    }
                    Ok(())
                }),
            ],
            ..RewriteStrSettings::default()
        },
    );
    rewrite.unwrap_or_else(|_| html.to_string())
}

/// Fast ASCII case-insensitive check for markup that can yield an `<img>`
/// element, so HTML without images skips `lol_html` in [`promote_lazy_images`]
/// and `scraper` in [`first_image`].
///
/// `<ima` is matched in addition to `<img` because the HTML tokenizer rewrites
/// the legacy `<image>` start tag to `img`: scraper would still find such an
/// element, so `first_image` must not short-circuit on it. Any other `<ima…`
/// tag merely takes the slow path.
fn contains_img_tag(html: &str) -> bool {
    html.as_bytes()
        .windows(4)
        .any(|w| w.eq_ignore_ascii_case(b"<img") || w.eq_ignore_ascii_case(b"<ima"))
}

/// Upper bound (in CSS pixels) for automatically promoting CSS/utility-class
/// constrained small images (icons, avatars, badges) to HTML `width`/`height`
/// attributes so high-resolution assets do not expand to full column width.
pub(crate) const SMALL_IMG_MAX_PX: u32 = 96;

/// Parse a CSS length value in `px`, `rem`, or `em` (using a 16px root/font
/// baseline for `rem`/`em`) into rounded positive integer pixels.
pub(crate) fn parse_css_length_px(raw_val: &str) -> Option<u32> {
    let val = raw_val.trim();
    let val = val
        .strip_suffix("!important")
        .or_else(|| {
            let lower = val.to_ascii_lowercase();
            lower
                .ends_with("!important")
                .then(|| &val[..val.len() - "!important".len()])
        })
        .unwrap_or(val)
        .trim();
    if val.is_empty() {
        return None;
    }
    let lower = val.to_ascii_lowercase();
    let (num_str, scale) = if let Some(n) = lower.strip_suffix("px") {
        (n, 1.0_f64)
    } else if let Some(n) = lower.strip_suffix("rem") {
        (n, 16.0_f64)
    } else {
        let n = lower.strip_suffix("em")?;
        (n, 16.0_f64)
    };
    let n = num_str.trim().parse::<f64>().ok()?;
    let px = n * scale;
    if px.is_finite() && (1.0..=100_000.0).contains(&px) {
        Some(px.round() as u32)
    } else {
        None
    }
}

/// Parse effective `(width, height)` pixel constraints from a CSS declaration
/// block, checking `width`/`height` and falling back to small (`<= max_px`)
/// `max-width`/`max-height` constraints (or clamping when both are specified).
pub(crate) fn parse_css_box_dims(decls: &str, max_px: Option<u32>) -> (Option<u32>, Option<u32>) {
    let mut w: Option<u32> = None;
    let mut h: Option<u32> = None;
    let mut max_w: Option<u32> = None;
    let mut max_h: Option<u32> = None;

    for decl in decls.split(';') {
        let Some((name, raw_val)) = decl.split_once(':') else {
            continue;
        };
        let prop = name.trim();
        if prop.eq_ignore_ascii_case("width") {
            if let Some(px) = parse_css_length_px(raw_val) {
                w = Some(px);
            }
        } else if prop.eq_ignore_ascii_case("height") {
            if let Some(px) = parse_css_length_px(raw_val) {
                h = Some(px);
            }
        } else if prop.eq_ignore_ascii_case("max-width") {
            if let Some(px) = parse_css_length_px(raw_val) {
                max_w = Some(px);
            }
        } else if prop.eq_ignore_ascii_case("max-height") {
            if let Some(px) = parse_css_length_px(raw_val) {
                max_h = Some(px);
            }
        }
    }

    let eff_w = match (w, max_w) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) if b <= SMALL_IMG_MAX_PX => Some(b),
        _ => None,
    };
    let eff_h = match (h, max_h) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) if b <= SMALL_IMG_MAX_PX => Some(b),
        _ => None,
    };

    match max_px {
        Some(limit) => (eff_w.filter(|&v| v <= limit), eff_h.filter(|&v| v <= limit)),
        None => (eff_w, eff_h),
    }
}

/// Parse Tailwind-style small sizing utility classes (`w-3`..`w-24`,
/// `h-3`..`h-24`, `size-3`..`size-24`, and arbitrary `[32px]`/`[2rem]` values)
/// into `(width, height)` pixel dimensions capped at [`SMALL_IMG_MAX_PX`].
pub(crate) fn parse_utility_class_dims(class_attr: &str) -> (Option<u32>, Option<u32>) {
    fn parse_tw_value(val: &str) -> Option<u32> {
        if let Some(inner) = val.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            return parse_css_length_px(inner).filter(|&px| px <= SMALL_IMG_MAX_PX);
        }
        // Tailwind spacing scale: 1 unit = 0.25rem = 4px (covers `3`..`16`,
        // half steps like `3.5`, and up to `24` = 96px).
        let n = val.parse::<f64>().ok()?;
        if !n.is_finite() || n < 1.0 || n > 24.0 {
            return None;
        }
        // Only accept integer or `.5` spacing steps to avoid arbitrary floats.
        let doubled = (n * 2.0).round();
        if (n * 2.0 - doubled).abs() > 1e-6 {
            return None;
        }
        let px = (n * 4.0).round() as u32;
        (1..=SMALL_IMG_MAX_PX).contains(&px).then_some(px)
    }

    let mut w: Option<u32> = None;
    let mut h: Option<u32> = None;

    for raw_tok in class_attr.split_whitespace() {
        // Skip responsive/state-prefixed variants (e.g. `md:w-12`, `hover:w-8`).
        if raw_tok.contains(':') {
            continue;
        }
        if let Some(rest) = raw_tok.strip_prefix("size-") {
            if let Some(px) = parse_tw_value(rest) {
                w = Some(px);
                h = Some(px);
            }
        } else if let Some(rest) = raw_tok
            .strip_prefix("w-")
            .or_else(|| raw_tok.strip_prefix("max-w-"))
        {
            if let Some(px) = parse_tw_value(rest) {
                w = Some(px);
            }
        } else if let Some(rest) = raw_tok
            .strip_prefix("h-")
            .or_else(|| raw_tok.strip_prefix("max-h-"))
        {
            if let Some(px) = parse_tw_value(rest) {
                h = Some(px);
            }
        }
    }

    (w, h)
}

/// Split a CSS `class` or `id` string into lowercase word tokens, breaking on
/// whitespace, punctuation (`-`, `_`), and camelCase transitions so `userAvatar`
/// yields `["user", "avatar"]` while `lexicon` stays `["lexicon"]`.
fn split_ident_tokens(raw: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut prev_lower = false;

    for ch in raw.chars() {
        if !ch.is_ascii_alphanumeric() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            prev_lower = false;
            continue;
        }
        if ch.is_ascii_uppercase() && prev_lower && !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
        prev_lower = ch.is_ascii_lowercase();
        current.push(ch.to_ascii_lowercase());
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// Tokens indicating a large/editorial/cover image that should NOT be
/// down-classified to a small icon/avatar/badge solely from a co-occurring
/// token like `hero-logo` or `cover-icon`.
fn has_large_image_token(tokens: &[String]) -> bool {
    tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "hero"
                | "cover"
                | "banner"
                | "featured"
                | "poster"
                | "wallpaper"
                | "backdrop"
                | "splash"
                | "masthead"
        )
    })
}

/// Check whether a `class`/`id` string contains a large-image token such as
/// `hero`, `cover`, `banner`, `featured`, or `poster`.
pub(crate) fn has_large_image_class_or_id(class_or_id: &str) -> bool {
    let tokens = split_ident_tokens(class_or_id);
    has_large_image_token(&tokens)
}

/// Infer a whitelisted semantic small-image role (`"avatar"`, `"badge"`, or
/// `"icon"`) from an `<img>` element's own `class`/`id` string.
pub(crate) fn infer_semantic_img_role(class_or_id: &str) -> Option<&'static str> {
    let tokens = split_ident_tokens(class_or_id);
    if has_large_image_token(&tokens) {
        return None;
    }
    if tokens
        .iter()
        .any(|t| matches!(t.as_str(), "avatar" | "avatars" | "gravatar"))
    {
        return Some("avatar");
    }
    if tokens
        .iter()
        .any(|t| matches!(t.as_str(), "badge" | "badges" | "sticker" | "stickers"))
    {
        return Some("badge");
    }
    if tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "icon"
                | "icons"
                | "emoji"
                | "emojis"
                | "favicon"
                | "favicons"
                | "smiley"
                | "smileys"
                | "emoticon"
                | "emoticons"
        )
    }) {
        return Some("icon");
    }
    None
}

/// Infer a whitelisted semantic small-image role from an ancestor container's
/// `class`/`id` string (stricter than [`infer_semantic_img_role`] so broad
/// layout wrappers like `.author-bio` do not tag normal editorial photos).
pub(crate) fn infer_parent_container_img_role(class_or_id: &str) -> Option<&'static str> {
    let tokens = split_ident_tokens(class_or_id);
    if has_large_image_token(&tokens) {
        return None;
    }
    if tokens
        .iter()
        .any(|t| matches!(t.as_str(), "avatar" | "avatars" | "gravatar"))
    {
        return Some("avatar");
    }
    let has_person_prefix = tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "author" | "byline" | "user" | "profile" | "comment"
        )
    });
    let has_portrait_noun = tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "img" | "image" | "photo" | "pic" | "picture" | "thumb" | "thumbnail" | "head" | "face"
        )
    });
    if has_person_prefix && has_portrait_noun {
        return Some("avatar");
    }
    if tokens
        .iter()
        .any(|t| matches!(t.as_str(), "badge" | "badges" | "sticker" | "stickers"))
    {
        return Some("badge");
    }
    if tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "icon" | "icons" | "favicon" | "emoji" | "emojis" | "smiley" | "emoticon"
        )
    }) {
        return Some("icon");
    }
    None
}

fn parse_html_dim_attr(raw: Option<&str>) -> Option<u32> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed
        .strip_suffix("px")
        .or_else(|| trimmed.strip_suffix("PX"))
        .unwrap_or(trimmed)
        .trim();
    let n = stripped.parse::<f64>().ok()?;
    if n.is_finite() && (1.0..=100_000.0).contains(&n) {
        Some(n.round() as u32)
    } else {
        None
    }
}

/// Promote a lazy-loaded image's real URL into `src`, CSS/utility-class small
/// dimensions into HTML `width`/`height` attributes, and semantic icon/avatar/
/// badge classes into `data-papr-img-role` so they survive `sanitize`.
/// Lazy-loading feeds ship `<img src="" data-src="https://…">` (or a tiny
/// `data:` placeholder in `src`, or only a `srcset`); ammonia's default img
/// whitelist keeps `src` (and `width`/`height`) but drops `data-*`/`srcset`/
/// `style`/`class`. Filling `src`, explicit small dimensions, and whitelisted
/// roles here lets them flow through the rest of the pipeline unchanged. Runs
/// before `clean`, so ammonia still has the final say on safety; a rewrite
/// failure falls back to the original HTML.
fn promote_lazy_images(html: &str) -> Cow<'_, str> {
    if !contains_img_tag(html) {
        return Cow::Borrowed(html);
    }
    let handler = element!("img", |el| {
        let has_real_src = el.get_attribute("src").is_some_and(|s| {
            let s = s.trim();
            !s.is_empty() && !s.starts_with("data:")
        });
        if !has_real_src {
            let recovered = [
                "data-src",
                "data-original",
                "data-actualsrc",
                "data-lazy-src",
            ]
            .iter()
            .find_map(|a| el.get_attribute(a))
            .or_else(|| {
                // `srcset` is "url1 1x, url2 2x" / "url1 480w, …" — take the
                // first candidate's URL.
                el.get_attribute("srcset").and_then(|ss| {
                    ss.split(',')
                        .next()
                        .and_then(|c| c.split_whitespace().next())
                        .map(str::to_string)
                })
            });
            if let Some(url) = recovered {
                let url = url.trim();
                if !url.is_empty() {
                    let _ = el.set_attribute("src", url);
                }
            }
        }

        let existing_w = parse_html_dim_attr(el.get_attribute("width").as_deref());
        let existing_h = parse_html_dim_attr(el.get_attribute("height").as_deref());
        let style_dims = el
            .get_attribute("style")
            .map(|s| parse_css_box_dims(&s, None))
            .unwrap_or((None, None));
        let class_attr = el.get_attribute("class");
        let utility_dims = class_attr
            .as_deref()
            .map(parse_utility_class_dims)
            .unwrap_or((None, None));

        let promoted_w = style_dims.0.or(utility_dims.0);
        let promoted_h = style_dims.1.or(utility_dims.1);

        if existing_w.is_none() {
            if let Some(px) = promoted_w {
                let _ = el.set_attribute("width", &px.to_string());
            }
        }
        if existing_h.is_none() {
            if let Some(px) = promoted_h {
                let _ = el.set_attribute("height", &px.to_string());
            }
        }

        let final_w = existing_w.or(promoted_w);
        let final_h = existing_h.or(promoted_h);
        let is_explicitly_large = final_w.is_some_and(|w| w > SMALL_IMG_MAX_PX)
            || final_h.is_some_and(|h| h > SMALL_IMG_MAX_PX);

        if !is_explicitly_large && el.get_attribute("data-papr-img-role").is_none() {
            let role = class_attr
                .as_deref()
                .and_then(infer_semantic_img_role)
                .or_else(|| {
                    el.get_attribute("id")
                        .as_deref()
                        .and_then(infer_semantic_img_role)
                });
            if let Some(role) = role {
                let _ = el.set_attribute("data-papr-img-role", role);
            }
        }
        Ok(())
    });
    match rewrite_str(
        html,
        RewriteStrSettings {
            element_content_handlers: vec![handler],
            ..Default::default()
        },
    ) {
        Ok(rewritten) => Cow::Owned(rewritten),
        Err(_) => Cow::Borrowed(html),
    }
}

/// Tags whose text content is dropped wholesale (it isn't human-readable copy).
const SKIP_TAGS: &[&str] = &[
    "script", "style", "template", "noscript", "title", "desc", "metadata",
];

/// Block-level tags: their edges are word boundaries, so text on either side
/// must not be allowed to run together (`</h1><p>` → "TitleBody").
const BLOCK_TAGS: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "br",
    "caption",
    "dd",
    "div",
    "dl",
    "dt",
    "figcaption",
    "figure",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "li",
    "main",
    "nav",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "td",
    "th",
    "tr",
    "ul",
];

/// Strip all markup from HTML, yielding collapsed plain text. Used for the
/// FTS body index, list snippets, and AI prompt context.
///
/// Parsing into a DOM (rather than letting ammonia concatenate text nodes)
/// gets two things right that a plain tag-strip does not: HTML entities are
/// decoded (`&amp;` → `&`), and a space is emitted at every block boundary so
/// adjacent paragraphs/headings keep their words apart — while inline tags
/// (`un<b>der</b>line`) still join seamlessly. The traversal is iterative, so
/// pathologically deep markup can't overflow the stack.
pub fn html_to_text(html: &str) -> String {
    #[cfg(test)]
    test_counters::record_html_to_text();

    let frag = Html::parse_fragment(html);
    let mut out = String::new();
    // Depth of the current script/style/etc. subtree — text is dropped while
    // this is non-zero.
    let mut skip = 0u32;
    for edge in frag.tree.root().traverse() {
        match edge {
            Edge::Open(node) => match node.value() {
                Node::Element(el) => {
                    let name = el.name();
                    if SKIP_TAGS.contains(&name) {
                        skip += 1;
                    } else if skip == 0 && BLOCK_TAGS.contains(&name) {
                        out.push(' ');
                    }
                }
                Node::Text(t) if skip == 0 => out.push_str(t),
                _ => {}
            },
            Edge::Close(node) => {
                if let Node::Element(el) = node.value() {
                    let name = el.name();
                    if SKIP_TAGS.contains(&name) {
                        skip = skip.saturating_sub(1);
                    } else if skip == 0 && BLOCK_TAGS.contains(&name) {
                        out.push(' ');
                    }
                }
            }
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

static IMG_SELECTOR: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("img").expect("img is a valid selector"));

/// The first usable image URL embedded in a block of (already-sanitized) HTML.
/// Used as a card-thumbnail fallback when the feed ships no media thumbnail —
/// many feeds put the lead image only as an `<img>` in the entry body. Because
/// `sanitize` has already rewritten relative URLs against the feed base, a
/// non-absolute `src` left here is unresolvable, and a `data:` blob is an
/// inline pixel rather than a real thumbnail; both are skipped.
pub fn first_image(html: &str) -> Option<String> {
    #[cfg(test)]
    test_counters::record_first_image();

    if !contains_img_tag(html) {
        return None;
    }
    let frag = Html::parse_fragment(html);
    frag.select(&IMG_SELECTOR).find_map(|el| {
        let src = el.value().attr("src")?.trim();
        (src.starts_with("http://") || src.starts_with("https://")).then(|| src.to_string())
    })
}

/// Extract up to `max_urls` unique absolute `http://` / `https://` `<img src>`
/// URLs from sanitized HTML, preserving document order.
pub fn extract_image_urls(html: &str, max_urls: usize) -> Vec<String> {
    if max_urls == 0 || !contains_img_tag(html) {
        return Vec::new();
    }
    let frag = Html::parse_fragment(html);
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for el in frag.select(&IMG_SELECTOR) {
        let Some(src) = el.value().attr("src").map(str::trim) else {
            continue;
        };
        if !(src.starts_with("http://") || src.starts_with("https://")) {
            continue;
        }
        if seen.insert(src.to_string()) {
            out.push(src.to_string());
            if out.len() >= max_urls {
                break;
            }
        }
    }
    out
}

/// HTML-escape a string for safe interpolation into element text or an
/// attribute value. Escapes the five characters that can break out of either
/// context (`& < > " '`).
pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// Unwrap double-escaped CDATA wrappers (`<![CDATA[...]]>` or
/// `&lt;![CDATA[...]]&gt;`) that survive a single XML decode pass.
/// Supports leading/trailing whitespace, nested wrappers, and adjacent
/// CDATA segments. Returns `Cow::Borrowed` with zero allocation when no
/// CDATA marker is present.
pub fn unwrap_escaped_cdata(raw: &str) -> Cow<'_, str> {
    if !raw.contains("CDATA[") {
        return Cow::Borrowed(raw);
    }

    fn strip_one_pass(input: &str) -> Option<String> {
        let mut out = String::with_capacity(input.len());
        let mut changed = false;
        let mut pos = 0usize;
        let bytes = input.as_bytes();

        while pos < bytes.len() {
            let rest = &input[pos..];
            if let Some(after_open) = rest.strip_prefix("<![CDATA[") {
                if let Some(close_rel) = after_open.find("]]>") {
                    out.push_str(&after_open[..close_rel]);
                    pos += "<![CDATA[".len() + close_rel + "]]>".len();
                    changed = true;
                    continue;
                }
            } else if rest.len() >= 12
                && rest.as_bytes()[..4].eq_ignore_ascii_case(b"&lt;")
                && rest[4..].starts_with("![CDATA[")
            {
                let after_open = &rest[12..];
                if let Some(close_rel) = find_escaped_cdata_end(after_open) {
                    out.push_str(&after_open[..close_rel]);
                    pos += 12 + close_rel + 6;
                    changed = true;
                    continue;
                }
            }
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            pos += ch.len_utf8();
        }

        changed.then_some(out)
    }

    fn find_escaped_cdata_end(s: &str) -> Option<usize> {
        let bytes = s.as_bytes();
        let mut i = 0usize;
        while i + 6 <= bytes.len() {
            if bytes[i] == b']'
                && bytes[i + 1] == b']'
                && bytes[i + 2..i + 6].eq_ignore_ascii_case(b"&gt;")
            {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    let mut current: Option<String> = None;
    for _ in 0..5 {
        let src = current.as_deref().unwrap_or(raw);
        let Some(next) = strip_one_pass(src) else {
            break;
        };
        current = Some(next);
    }

    match current {
        Some(s) => Cow::Owned(s),
        None => Cow::Borrowed(raw),
    }
}

/// Known HTML block/break tags whose removal inside a title should leave a
/// space boundary so adjacent words do not merge.
const TITLE_HTML_BLOCK_TAGS: &[&str] = &[
    "article",
    "aside",
    "blockquote",
    "br",
    "dd",
    "div",
    "dl",
    "dt",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "li",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "ul",
];

/// Known HTML inline tags stripped from titles without inserting spaces.
/// Inline wrapper tags that frequently separate distinct title segments in CMS
/// markup (e.g. `<span>Part one</span><span>Part two</span>`). Stripping these
/// inserts a space when both surrounding characters are alphanumeric.
const TITLE_HTML_BOUNDARY_INLINE_TAGS: &[&str] = &["a", "data", "span", "time"];

/// Intra-word inline formatting tags (e.g. `un<b>der</b>line`, `<code>Vec</code>s`)
/// stripped without inserting whitespace.
const TITLE_HTML_INLINE_TAGS: &[&str] = &[
    "abbr", "b", "bdi", "bdo", "cite", "code", "del", "dfn", "em", "font", "i", "img", "ins",
    "kbd", "mark", "q", "rp", "rt", "ruby", "s", "samp", "small", "strike", "strong", "sub", "sup",
    "tt", "u", "var", "wbr",
];

/// Strip recognized HTML tags and comments from a title while preserving plain
/// text comparisons and generic syntax such as `a < b` and `Vec<T>`.
fn strip_known_html_tags(input: &str) -> String {
    if !input.contains('<') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    let mut pending_boundary_space = false;

    while i < len {
        if bytes[i] != b'<' {
            let ch = input[i..].chars().next().unwrap();
            if pending_boundary_space {
                if ch.is_alphanumeric() {
                    out.push(' ');
                }
                pending_boundary_space = false;
            }
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }

        // Strip HTML comments `<!-- ... -->`.
        if input[i..].starts_with("<!--") {
            if let Some(end_rel) = input[i + 4..].find("-->") {
                i += 4 + end_rel + 3;
                continue;
            }
        }

        let mut j = i + 1;
        let is_closing = j < len && bytes[j] == b'/';
        if is_closing {
            j += 1;
        }
        let name_start = j;
        while j < len && (bytes[j].is_ascii_alphanumeric()) {
            j += 1;
        }
        let tag_name = &input[name_start..j];
        if tag_name.is_empty() || !tag_name.as_bytes()[0].is_ascii_alphabetic() {
            pending_boundary_space = false;
            out.push('<');
            i += 1;
            continue;
        }

        // Must be followed by `>`, `/`, or ASCII whitespace to be an HTML tag.
        if j >= len || !matches!(bytes[j], b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n') {
            pending_boundary_space = false;
            out.push('<');
            i += 1;
            continue;
        }

        // Find the closing `>`, respecting quoted attribute values.
        let mut k = j;
        let mut quote: Option<u8> = None;
        let mut found_close = false;
        while k < len {
            let b = bytes[k];
            if let Some(q) = quote {
                if b == q {
                    quote = None;
                }
            } else if b == b'"' || b == b'\'' {
                quote = Some(b);
            } else if b == b'>' {
                found_close = true;
                break;
            }
            k += 1;
        }
        if !found_close {
            pending_boundary_space = false;
            out.push('<');
            i += 1;
            continue;
        }

        let lower = tag_name.to_ascii_lowercase();
        let is_block = TITLE_HTML_BLOCK_TAGS.contains(&lower.as_str());
        let is_boundary_inline =
            !is_block && TITLE_HTML_BOUNDARY_INLINE_TAGS.contains(&lower.as_str());
        let is_inline =
            !is_block && !is_boundary_inline && TITLE_HTML_INLINE_TAGS.contains(&lower.as_str());
        if !is_block && !is_boundary_inline && !is_inline {
            pending_boundary_space = false;
            out.push('<');
            i += 1;
            continue;
        }

        // Protect single-letter uppercase generics immediately preceded by an
        // identifier character, e.g. `Vec<B>` or `Result<S>`, when there are no
        // attributes and it is not a closing tag.
        let attrs_part = input[j..k].trim();
        let prev_is_ident = i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if !is_closing
            && tag_name.len() == 1
            && tag_name.as_bytes()[0].is_ascii_uppercase()
            && attrs_part.is_empty()
            && prev_is_ident
        {
            pending_boundary_space = false;
            out.push('<');
            i += 1;
            continue;
        }

        if is_block {
            out.push(' ');
            pending_boundary_space = false;
        } else if is_boundary_inline && out.chars().last().is_some_and(char::is_alphanumeric) {
            pending_boundary_space = true;
        }
        i = k + 1;
    }

    out
}

/// Returns true for non-whitespace control characters (C0/C1/DEL) and Unicode
/// bidirectional embedding/override/isolate controls (`U+202A`–`U+202E`,
/// `U+2066`–`U+2069`) that can break single-line layout or spoof display order.
fn is_disallowed_control_or_bidi(c: char) -> bool {
    if matches!(c, '\t' | '\n' | '\r') {
        return false;
    }
    c.is_control() || matches!(c as u32, 0x202A..=0x202E | 0x2066..=0x2069)
}

/// Decode HTML/XML entities (named, decimal, hex), stripping disallowed control
/// and bidi-override code points.
///
/// Runs up to two passes intentionally to clean up double-encoded RSS/Atom
/// feeds (e.g. `&amp;quot;` → `"` and `&amp;amp;` → `&`), even though titles
/// that literally discuss HTML entity syntax will also be decoded.
pub(crate) fn decode_html_entities(input: &str) -> String {
    fn decode_named_extra(token: &str) -> Option<&'static str> {
        match token.to_ascii_lowercase().as_str() {
            "amp" => Some("&"),
            "lt" => Some("<"),
            "gt" => Some(">"),
            "quot" => Some("\""),
            "apos" => Some("'"),
            "nbsp" | "ensp" | "emsp" | "thinsp" => Some(" "),
            "mdash" => Some("—"),
            "ndash" => Some("–"),
            "hellip" => Some("…"),
            "lsquo" => Some("‘"),
            "rsquo" => Some("’"),
            "ldquo" => Some("“"),
            "rdquo" => Some("”"),
            "middot" => Some("·"),
            "bull" => Some("•"),
            "laquo" => Some("«"),
            "raquo" => Some("»"),
            "copy" => Some("©"),
            "reg" => Some("®"),
            "trade" => Some("™"),
            "times" => Some("×"),
            "divide" => Some("÷"),
            _ => None,
        }
    }

    fn decode_once(s: &str) -> String {
        if !s.contains('&') {
            return s.to_string();
        }
        let mut out = String::with_capacity(s.len());
        let mut rest = s;
        while let Some(amp_idx) = rest.find('&') {
            out.push_str(&rest[..amp_idx]);
            let after_amp = &rest[amp_idx + 1..];
            let Some(semi_idx) = after_amp.find(';') else {
                out.push('&');
                rest = after_amp;
                continue;
            };
            let token = &after_amp[..semi_idx];
            if token.is_empty() || token.len() > 16 || token.contains(char::is_whitespace) {
                out.push('&');
                rest = after_amp;
                continue;
            }
            let decoded = if let Some(num) = token.strip_prefix('#') {
                let code =
                    if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
                        u32::from_str_radix(hex, 16).ok()
                    } else {
                        num.parse::<u32>().ok()
                    };
                code.and_then(char::from_u32).map(|c| {
                    if is_disallowed_control_or_bidi(c) {
                        String::new()
                    } else {
                        c.to_string()
                    }
                })
            } else {
                decode_named_extra(token).map(str::to_string)
            };

            if let Some(d) = decoded {
                out.push_str(&d);
                rest = &after_amp[semi_idx + 1..];
            } else {
                out.push('&');
                rest = after_amp;
            }
        }
        out.push_str(rest);
        out
    }

    let first = decode_once(input);
    if first.contains('&') {
        let second = decode_once(&first);
        if second != first {
            return second;
        }
    }
    first
}

/// Normalize an article or feed title:
/// 1. Unwrap double-escaped CDATA wrappers (`<![CDATA[...]]>` / `&lt;![CDATA[...]]&gt;`).
/// 2. Strip HTML tags and comments while preserving legitimate math/generics
///    (`a < b`, `Vec<T>`).
/// 3. Decode HTML entities (including double-encoded entities like `&amp;quot;`,
///    `&amp;amp;`, `&#39;`, `&nbsp;`).
/// 4. Collapse newlines (`\r\n`, `\n`), tabs, non-breaking/full-width spaces,
///    and consecutive whitespace into a single ASCII space and trim.
pub fn normalize_title(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let unwrapped = unwrap_escaped_cdata(raw);
    let stripped = strip_known_html_tags(&unwrapped);
    let decoded = decode_html_entities(&stripped);
    let unwrapped_after = unwrap_escaped_cdata(&decoded);
    let cleaned = if unwrapped_after.contains('<') && unwrapped_after.contains('>') {
        strip_known_html_tags(&unwrapped_after)
    } else {
        unwrapped_after.into_owned()
    };
    let filtered: String = cleaned
        .chars()
        .filter(|&c| !is_disallowed_control_or_bidi(c))
        .collect();
    filtered.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    // --- html_to_text behaviours, each pinned with a regression test. ---

    #[test]
    fn block_boundaries_keep_words_apart() {
        // `</h1><p>` must not collapse to "TitleBody".
        assert_eq!(html_to_text("<h1>Title</h1><p>Body</p>"), "Title Body");
    }

    #[test]
    fn inline_tags_do_not_break_words() {
        // `un<b>der</b>line` is one word — inline edges add no space.
        assert_eq!(html_to_text("un<b>der</b>line"), "underline");
    }

    #[test]
    fn html_entities_are_decoded() {
        assert_eq!(html_to_text("<p>Tom &amp; Jerry</p>"), "Tom & Jerry");
        assert_eq!(html_to_text("caf&#233;"), "café");
        assert_eq!(html_to_text("a &lt;tag&gt; b"), "a <tag> b");
    }

    #[test]
    fn script_and_style_content_is_dropped() {
        assert_eq!(
            html_to_text("<p>hi</p><script>alert(1)</script><style>x{}</style>"),
            "hi"
        );
    }

    #[test]
    fn whitespace_is_collapsed() {
        assert_eq!(
            html_to_text("<p>  lots   of\n\n  space </p>"),
            "lots of space"
        );
    }

    #[test]
    fn empty_and_plain_input() {
        assert_eq!(html_to_text(""), "");
        assert_eq!(html_to_text("just text"), "just text");
    }

    #[test]
    fn deeply_nested_markup_does_not_overflow() {
        // The traversal is iterative; 5000 nested divs must not blow the stack.
        let deep = format!("{}word{}", "<div>".repeat(5000), "</div>".repeat(5000));
        assert_eq!(html_to_text(&deep), "word");
    }

    // --- sanitize: the XSS boundary for all feed-supplied HTML. ---

    #[test]
    fn sanitize_strips_scripts_and_event_handlers() {
        let out = sanitize("<p onclick=\"steal()\">hi</p><script>evil()</script>", None);
        assert!(!out.contains("script"), "script tag survived: {out}");
        assert!(!out.contains("onclick"), "event handler survived: {out}");
        assert!(out.contains("hi"));
    }

    #[test]
    fn sanitize_adds_rel_to_links() {
        let out = sanitize("<a href=\"https://example.com\">x</a>", None);
        assert!(out.contains("noopener"), "link rel missing: {out}");
    }

    // --- video: inline HTML5 video survives sanitize (issue #39). ---

    #[test]
    fn sanitize_keeps_video_and_source() {
        let out = sanitize(
            r#"<video poster="https://ex.com/p.jpg"><source src="https://ex.com/v.mp4" type="video/mp4"></video>"#,
            None,
        );
        assert!(out.contains("<video"), "video tag dropped: {out}");
        assert!(out.contains("<source"), "source tag dropped: {out}");
        assert!(
            out.contains(r#"src="https://ex.com/v.mp4""#),
            "source src dropped: {out}"
        );
        assert!(
            out.contains(r#"type="video/mp4""#),
            "source type dropped: {out}"
        );
        assert!(
            out.contains(r#"poster="https://ex.com/p.jpg""#),
            "poster dropped: {out}"
        );
    }

    #[test]
    fn sanitize_forces_video_controls() {
        // A clip with no controls (and no autoplay) is an unplayable frozen
        // frame — controls are forced on so the reader can always play it.
        let out = sanitize(r#"<video src="https://ex.com/v.mp4"></video>"#, None);
        assert!(out.contains("controls"), "controls not forced: {out}");
    }

    #[test]
    fn sanitize_strips_video_autoplay_and_handlers() {
        // autoplay isn't whitelisted (feed video must be user-initiated), and
        // event handlers are stripped like everywhere else.
        let out = sanitize(
            r#"<video src="https://ex.com/v.mp4" autoplay onerror="evil()"></video>"#,
            None,
        );
        assert!(!out.contains("autoplay"), "autoplay survived: {out}");
        assert!(!out.contains("onerror"), "event handler survived: {out}");
    }

    #[test]
    fn sanitize_rewrites_relative_video_src_against_base() {
        let out = sanitize(
            r#"<video src="/clip.mp4"></video>"#,
            Some("https://example.com/post/"),
        );
        assert!(
            out.contains("https://example.com/clip.mp4"),
            "relative video src not rewritten: {out}"
        );
    }

    #[test]
    fn sanitize_drops_javascript_video_src() {
        let out = sanitize(r#"<video src="javascript:evil()"></video>"#, None);
        assert!(
            !out.contains("javascript:"),
            "javascript: src survived: {out}"
        );
    }

    // --- first_image: card-thumbnail fallback from body HTML. ---

    #[test]
    fn first_image_returns_the_first_absolute_img() {
        let html =
            r#"<p>intro</p><img src="https://ex.com/a.png"><img src="https://ex.com/b.png">"#;
        assert_eq!(first_image(html).as_deref(), Some("https://ex.com/a.png"));
    }

    #[test]
    fn first_image_skips_unusable_sources() {
        // A leftover relative src can't resolve (sanitize would have made real
        // ones absolute); a data: blob is an inline pixel, not a thumbnail.
        assert_eq!(first_image(r#"<img src="/local.png">"#), None);
        assert_eq!(
            first_image(r#"<img src="data:image/png;base64,AAAA">"#),
            None
        );
        assert_eq!(first_image("<p>no images here</p>"), None);
        assert_eq!(first_image(""), None);
    }

    #[test]
    fn first_image_falls_through_relative_to_next_absolute() {
        let html = r#"<img src="/rel.png"><img src="https://ex.com/real.jpg">"#;
        assert_eq!(
            first_image(html).as_deref(),
            Some("https://ex.com/real.jpg")
        );
    }

    #[test]
    fn sanitize_marks_images_no_referrer() {
        // Hotlink-protected hosts (e.g. *.sinaimg.cn behind 喷嚏图卦) 403 a
        // request that carries the reader's origin as Referer; `no-referrer`
        // is what makes the image load.
        let out = sanitize(r#"<img src="https://wx1.sinaimg.cn/large/a.jpg">"#, None);
        assert!(
            out.contains(r#"referrerpolicy="no-referrer""#),
            "img missing no-referrer policy: {out}"
        );
    }

    #[test]
    fn sanitize_overrides_weaker_image_referrer_policy() {
        // A feed shipping its own (Referer-leaking) policy must not win.
        let out = sanitize(
            r#"<img src="https://wx1.sinaimg.cn/large/a.jpg" referrerpolicy="origin">"#,
            None,
        );
        assert!(out.contains(r#"referrerpolicy="no-referrer""#), "{out}");
        assert!(!out.contains(r#"referrerpolicy="origin""#), "{out}");
    }

    #[test]
    fn sanitize_rewrites_relative_urls_against_base() {
        let out = sanitize("<img src=\"/pic.png\">", Some("https://example.com/post/"));
        assert!(
            out.contains("https://example.com/pic.png"),
            "relative URL not rewritten: {out}"
        );
    }

    // --- promote_lazy_images: recover lazy-loaded <img> URLs before sanitize. ---

    #[test]
    fn promotes_data_src_to_src() {
        // sspai and many CMSes ship the real URL in data-src with src empty;
        // ammonia would otherwise drop data-src, leaving an unloadable <img>.
        let out = sanitize(
            r#"<img src="" data-src="https://cdnfile.sspai.com/a.jpg">"#,
            None,
        );
        assert!(
            out.contains(r#"src="https://cdnfile.sspai.com/a.jpg""#),
            "data-src not promoted: {out}"
        );
    }

    #[test]
    fn promotes_srcset_first_candidate_when_no_src() {
        let out = sanitize(
            r#"<img srcset="https://ex.com/a.jpg 1x, https://ex.com/b.jpg 2x">"#,
            None,
        );
        assert!(
            out.contains(r#"src="https://ex.com/a.jpg""#),
            "srcset not promoted: {out}"
        );
    }

    #[test]
    fn promotes_over_data_placeholder_src() {
        // A 1px data: placeholder in src must not block promotion.
        let out = sanitize(
            r#"<img src="data:image/gif;base64,AAAA" data-original="https://ex.com/real.jpg">"#,
            None,
        );
        assert!(out.contains(r#"src="https://ex.com/real.jpg""#), "{out}");
        assert!(
            !out.contains("data:image/gif"),
            "placeholder survived: {out}"
        );
    }

    #[test]
    fn real_src_is_not_overwritten_by_data_src() {
        let out = sanitize(
            r#"<img src="https://ex.com/real.jpg" data-src="https://ex.com/other.jpg">"#,
            None,
        );
        assert!(out.contains(r#"src="https://ex.com/real.jpg""#), "{out}");
        assert!(
            !out.contains("other.jpg"),
            "data-src wrongly overrode src: {out}"
        );
    }

    #[test]
    fn parser_cards_keep_the_x_class_namespace() {
        let html = r#"<div class="x-tweet"><div class="x-tweet-head"><span class="x-author"><strong>A</strong><span class="x-handle">@a</span></span><a class="x-permalink" href="https://x.com/a/status/1">2026-09-13</a></div><div class="x-tweet-body">hi</div></div>"#;
        let out = sanitize_parser(html, None);
        assert!(out.contains(r#"class="x-tweet""#), "{out}");
        assert!(out.contains(r#"class="x-tweet-head""#), "{out}");
        assert!(out.contains(r#"class="x-handle""#), "{out}");
        assert!(out.contains(r#"class="x-permalink""#), "{out}");
        assert!(out.contains("https://x.com/a/status/1"), "{out}");
    }

    #[test]
    fn parser_sanitize_still_strips_scripts_and_foreign_classes() {
        // Defence in depth: even if third-party HTML were ever routed through
        // the parser policy, it could not reach the app's own CSS classes and
        // scripts still die.
        let html = r#"<div class="x-tweet article-body settings-window"><script>alert(1)</script>ok</div>"#;
        let out = sanitize_parser(html, None);
        assert!(!out.contains("<script"), "{out}");
        assert!(!out.contains("article-body"), "{out}");
        assert!(!out.contains("settings-window"), "{out}");
        assert!(out.contains(r#"class="x-tweet""#), "{out}");
    }

    #[test]
    fn parser_sanitize_drops_the_class_attribute_when_nothing_survives() {
        let out = sanitize_parser(r#"<div class="evil">ok</div>"#, None);
        assert!(!out.contains("class="), "{out}");
    }

    #[test]
    fn feed_sanitize_still_drops_classes_entirely() {
        // The generic path must not silently inherit the parser allowance.
        let out = sanitize(r#"<div class="x-tweet">ok</div>"#, None);
        assert!(!out.contains("class="), "{out}");
    }

    #[test]
    fn promoted_image_still_gets_no_referrer() {
        // The recovered src must still flow through the no-referrer policy that
        // hotlink-protected hosts depend on.
        let out = sanitize(r#"<img data-src="https://cdnfile.sspai.com/a.jpg">"#, None);
        assert!(out.contains(r#"referrerpolicy="no-referrer""#), "{out}");
        assert!(out.contains("cdnfile.sspai.com/a.jpg"), "{out}");
    }

    // --- sanitize_ai_merged: the AI-dedup pipeline's output boundary. ---

    #[test]
    fn sanitize_ai_merged_allows_only_article_links_and_safe_attrs() {
        // What the pipeline legitimately emits survives: in-app citation
        // links (`papr://article/<digits>` only), `ai-*` classes, and
        // `img[data-source-url]` for the reader's Referer recovery.
        let kept = sanitize_ai_merged(
            r#"<p class="ai-dedup-sources">ok</p>
               <a href="papr://article/42" class="ai-cite">[1]</a>
               <img src="https://a.com/1.png" data-source-url="https://a.com/post">
               <section class="ai-dedup-sources"><ol class="ai-dedup-sources-list"><li>src</li></ol></section>"#,
        );
        assert!(
            kept.contains(r#"href="papr://article/42""#),
            "article link stripped: {kept}"
        );
        assert!(
            kept.contains(r#"class="ai-cite""#),
            "ai class stripped: {kept}"
        );
        assert!(
            kept.contains(r#"data-source-url="https://a.com/post""#),
            "data-source-url stripped: {kept}"
        );
        assert!(
            kept.contains("https://a.com/1.png"),
            "img src stripped: {kept}"
        );
        assert!(
            kept.contains("<section"),
            "references section stripped: {kept}"
        );

        // Everything else dies: other `papr://` uses (ammonia's scheme
        // whitelist alone would let them through), foreign classes,
        // `javascript:` data-source-urls, and scripts.
        let stripped = sanitize_ai_merged(
            r#"<a href="papr://subscribe?url=evil">sub</a>
               <a href="papr://article/12ab">bad</a>
               <span class="evil-btn">b</span>
               <img src="https://a.com/1.png" data-source-url="javascript:alert(1)">
               <script>alert(1)</script>"#,
        );
        assert!(
            !stripped.contains("papr://subscribe"),
            "non-article papr link survived: {stripped}"
        );
        assert!(
            !stripped.contains(r#"href="papr://article/12ab""#),
            "non-numeric article id survived: {stripped}"
        );
        assert!(
            !stripped.contains("evil-btn"),
            "foreign class survived: {stripped}"
        );
        assert!(
            !stripped.contains("javascript:"),
            "javascript: data-source-url survived: {stripped}"
        );
        assert!(!stripped.contains("<script"), "script survived: {stripped}");
        // The anchor text itself survives even when the href is removed.
        assert!(stripped.contains("sub"), "anchor text lost: {stripped}");

        // `papr:` never reaches media attributes — the scheme exists for
        // citation anchors only — and `data-ai-position` stays digits-only.
        let media = sanitize_ai_merged(
            r#"<img src="papr://article/7" poster="papr://article/7">
               <video poster="papr://article/7" src="https://a.com/v.mp4"></video>
               <a href="papr://article/42" data-ai-position="2">ok</a>
               <a href="papr://article/42" data-ai-position="2;alert(1)">bad</a>"#,
        );
        assert!(
            !media.contains("papr://article/7"),
            "papr scheme survived in media attrs: {media}"
        );
        assert!(
            media.contains(r#"src="https://a.com/v.mp4""#),
            "https video src wrongly stripped: {media}"
        );
        assert!(
            media.contains(r#"data-ai-position="2""#),
            "valid citation position stripped: {media}"
        );
        assert!(
            !media.contains("2;alert(1)"),
            "non-numeric data-ai-position survived: {media}"
        );
    }

    #[test]
    fn promote_lazy_images_skips_lol_html_when_no_img_tag() {
        assert!(matches!(
            promote_lazy_images("<p>Plain paragraph with <b>bold</b> text.</p>"),
            Cow::Borrowed(_)
        ));
        // Uppercase <IMG> must still be detected and promoted.
        let promoted = promote_lazy_images(r#"<IMG data-src="https://ex.com/upper.jpg">"#);
        assert!(
            promoted.contains(r#"src="https://ex.com/upper.jpg""#),
            "uppercase IMG not promoted: {promoted}"
        );
        // Markup without any image still borrows, whatever else it contains.
        for html in [
            "",
            "<im",
            "<p>pic &lt;img&gt; named in text</p>",
            "<video src=\"https://ex.com/v.mp4\"></video>",
            "<svg><path d=\"M0 0\"/></svg>",
        ] {
            assert!(
                matches!(promote_lazy_images(html), Cow::Borrowed(_)),
                "no-image HTML {html:?} must skip lol_html"
            );
        }
    }

    #[test]
    fn first_image_finds_legacy_image_tag() {
        // The HTML tokenizer rewrites `<image>` to an `img` element, so the
        // `<img` fast path must not hide it (it used to be found).
        assert_eq!(
            first_image(r#"<p>Lead</p><image src="https://ex.com/legacy.jpg">"#).as_deref(),
            Some("https://ex.com/legacy.jpg")
        );
        assert_eq!(
            first_image(
                r#"<IMAGE data-src="https://ex.com/x.png" SRC="https://ex.com/Upper.PNG">"#
            )
            .as_deref(),
            Some("https://ex.com/Upper.PNG")
        );
        // The fast path still answers for HTML with no image at all.
        assert_eq!(first_image("<p>Plain</p>"), None);
        assert_eq!(
            first_image("<video src=\"https://ex.com/v.mp4\"></video>"),
            None
        );
    }

    #[test]
    fn feed_sanitizer_matches_sanitize_output() {
        let html = r#"<p>Hello <a href="/rel">link</a><img data-src="/pic.png" src=""></p><script>evil()</script>"#;
        let base = "https://example.com/blog/post/";
        // Pinned output of the one-per-feed sanitizer: lazy image promoted,
        // relative URLs rewritten against the base, forced link/image
        // attributes, script dropped.
        assert_eq!(
            FeedSanitizer::new(Some(base)).sanitize(html),
            r#"<p>Hello <a href="https://example.com/rel" rel="noopener noreferrer nofollow">link</a><img src="https://example.com/pic.png" referrerpolicy="no-referrer"></p>"#
        );
        // Without a usable base the relative URLs are left as shipped.
        assert_eq!(
            FeedSanitizer::new(None).sanitize(html),
            r#"<p>Hello <a href="/rel" rel="noopener noreferrer nofollow">link</a><img src="/pic.png" referrerpolicy="no-referrer"></p>"#
        );
        // An unparseable base is the same as none.
        assert_eq!(
            FeedSanitizer::new(Some("not a url")).sanitize(html),
            sanitize(html, None)
        );
        assert_eq!(
            FeedSanitizer::new(Some(base)).sanitize(html),
            sanitize(html, Some(base))
        );
        assert_eq!(
            FeedSanitizer::new(None).sanitize(html),
            sanitize(html, None)
        );
    }

    #[test]
    fn sanitize_keeps_safe_code_language_classes() {
        let html = r#"<pre class="lang-c++ evil"><code class="language-rust lang-objective_c-2 btn">fn main() {}</code></pre>"#;
        let out = sanitize(html, None);
        assert!(
            out.contains(r#"<pre class="lang-c++">"#),
            "safe pre lang class dropped or unsafe class kept: {out}"
        );
        assert!(
            out.contains(r#"<code class="language-rust lang-objective_c-2">"#),
            "safe code language classes dropped or unsafe class kept: {out}"
        );
        assert!(!out.contains("evil"), "unsafe class survived: {out}");
        assert!(!out.contains("btn"), "unsafe class survived: {out}");
    }

    #[test]
    fn sanitize_strips_unsafe_classes_from_code_pre_and_other_tags() {
        let html = r#"<p class="language-rust">hi</p><pre class="not-a-lang"><code class="language- lang-bad!foo">x</code></pre>"#;
        let out = sanitize(html, None);
        assert!(
            out.contains("<p>hi</p>"),
            "non-code tag kept class attribute: {out}"
        );
        assert!(
            out.contains("<pre><code>x</code></pre>"),
            "unsafe code/pre classes were not removed: {out}"
        );
    }

    // --- sanitize_transcript: YouTube transcript HTML policy. ---

    #[test]
    fn sanitize_transcript_keeps_valid_timestamp_buttons_and_yt_classes() {
        let html = r#"<section class="yt-transcript"><p class="yt-cue"><button type="button" class="yt-ts" data-yt-start="42">0:42</button> <span class="yt-cue-text">Hello world.</span></p></section>"#;
        let out = sanitize_transcript(html);
        assert!(out.contains(r#"class="yt-transcript""#), "{out}");
        assert!(out.contains(r#"class="yt-cue""#), "{out}");
        assert!(out.contains(r#"class="yt-ts""#), "{out}");
        assert!(out.contains(r#"type="button""#), "{out}");
        assert!(out.contains(r#"data-yt-start="42""#), "{out}");
        assert!(out.contains("Hello world."), "{out}");
    }

    #[test]
    fn sanitize_transcript_strips_invalid_start_attrs_and_foreign_classes() {
        let html = concat!(
            r#"<section class="yt-transcript evil-class">"#,
            r#"<p class="yt-cue"><button type="submit" class="yt-ts btn" data-yt-start="-5" onclick="evil()">bad</button> "#,
            r#"<button class="yt-ts" data-yt-start="12abc">bad2</button> "#,
            r#"<button class="yt-ts" data-yt-start="javascript:alert(1)">bad3</button> "#,
            r#"<button class="yt-ts" data-yt-start="999999999999999">overflow</button> "#,
            r#"<span class="yt-cue-text">Safe text</span></p><script>steal()</script></section>"#,
        );
        let out = sanitize_transcript(html);
        assert!(!out.contains("evil-class"), "{out}");
        assert!(!out.contains("btn"), "{out}");
        assert!(!out.contains("onclick"), "{out}");
        assert!(!out.contains("<script"), "{out}");
        assert!(!out.contains("steal()"), "{out}");
        assert!(
            !out.contains("data-yt-start"),
            "invalid start attrs survived: {out}"
        );
        assert!(
            !out.contains(r#"type="submit""#),
            "submit type survived: {out}"
        );
        assert!(out.contains(r#"type="button""#), "{out}");
        assert!(out.contains("Safe text"), "{out}");
    }

    #[test]
    fn sanitize_transcript_html_to_text_keeps_timestamp_separated_from_words() {
        let html = sanitize_transcript(
            r#"<section class="yt-transcript"><p class="yt-cue"><button type="button" class="yt-ts" data-yt-start="75">1:15</button> <span class="yt-cue-text">Quantum mechanics explained.</span></p></section>"#,
        );
        assert_eq!(html_to_text(&html), "1:15 Quantum mechanics explained.");
    }

    #[test]
    fn extract_image_urls_dedupes_filters_and_respects_cap() {
        let html = r#"
            <p><img src="https://ex.com/1.png"></p>
            <p><img src="/relative.png"></p>
            <p><img src="data:image/png;base64,AAAA"></p>
            <p><img src="https://ex.com/1.png"></p>
            <p><img src="http://ex.com/2.jpg"></p>
            <p><img src="https://ex.com/3.webp"></p>
        "#;
        assert_eq!(
            extract_image_urls(html, 2),
            vec![
                "https://ex.com/1.png".to_string(),
                "http://ex.com/2.jpg".to_string(),
            ]
        );
        assert!(extract_image_urls("<p>No images</p>", 5).is_empty());
    }

    // --- SVG: safe inline vector diagrams & MathJax/KaTeX SVG math formulas. ---

    #[test]
    fn sanitize_keeps_safe_svg_vector_diagram_with_gradients_and_clip_path() {
        let html = r##"
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" width="400" height="200" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Growth chart">
                <title>Growth chart</title>
                <desc>Quarterly revenue</desc>
                <defs>
                    <linearGradient id="barGrad" x1="0%" y1="0%" x2="0%" y2="100%" gradientUnits="objectBoundingBox" gradientTransform="rotate(15)">
                        <stop offset="0%" stop-color="#2563eb" stop-opacity="0.9"></stop>
                        <stop offset="100%" stop-color="#60a5fa" stop-opacity="0.2"></stop>
                    </linearGradient>
                    <radialGradient id="dotGrad" cx="50%" cy="50%" r="50%">
                        <stop offset="0%" stop-color="#ffffff"></stop>
                        <stop offset="100%" stop-color="#2563eb"></stop>
                    </radialGradient>
                    <clipPath id="plotClip" clipPathUnits="userSpaceOnUse">
                        <rect x="20" y="20" width="360" height="160" rx="4" ry="4"></rect>
                    </clipPath>
                    <marker id="arrow" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                        <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor"></path>
                    </marker>
                </defs>
                <g class="chart-layer" clip-path="url(#plotClip)" transform="translate(10, 5)">
                    <rect x="30" y="60" width="40" height="100" fill="url(#barGrad)" stroke="#1d4ed8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></rect>
                    <circle cx="150" cy="90" r="12" fill="url(#dotGrad)" opacity="0.85"></circle>
                    <ellipse cx="220" cy="90" rx="18" ry="10" fill="none" stroke="#111" stroke-dasharray="4 2"></ellipse>
                    <line x1="20" y1="160" x2="350" y2="160" stroke="#333" marker-end="url(#arrow)"></line>
                    <polyline points="30,120 150,90 220,70" fill="none" stroke="#2563eb"></polyline>
                    <polygon points="300,60 320,90 280,90" fill="#10b981" fill-rule="evenodd"></polygon>
                    <path d="M 10 10 L 90 90" stroke="#000" stroke-opacity="0.5"></path>
                    <text x="50" y="180" font-size="12" font-family="sans-serif" font-weight="600" text-anchor="middle" dominant-baseline="central">Q1<tspan dx="4" dy="0">2026</tspan></text>
                </g>
            </svg>
        "##;
        let out = sanitize(html, Some("https://example.com/posts/chart/"));

        for expected in [
            "<svg",
            r#"xmlns="http://www.w3.org/2000/svg""#,
            r#"viewBox="0 0 400 200""#,
            r#"preserveAspectRatio="xMidYMid meet""#,
            r#"aria-label="Growth chart""#,
            "<title>Growth chart</title>",
            "<desc>Quarterly revenue</desc>",
            "<defs>",
            "<linearGradient",
            r#"id="papr-svg-0-barGrad""#,
            r#"gradientUnits="objectBoundingBox""#,
            r#"gradientTransform="rotate(15)""#,
            r##"stop-color="#2563eb""##,
            r#"stop-opacity="0.9""#,
            "<radialGradient",
            "<clipPath",
            r#"id="papr-svg-0-plotClip""#,
            r#"clipPathUnits="userSpaceOnUse""#,
            "<marker",
            r#"markerWidth="6""#,
            r#"clip-path="url(#papr-svg-0-plotClip)""#,
            r#"fill="url(#papr-svg-0-barGrad)""#,
            r#"fill="url(#papr-svg-0-dotGrad)""#,
            r#"marker-end="url(#papr-svg-0-arrow)""#,
            "<circle",
            "<ellipse",
            "<line",
            "<polyline",
            "<polygon",
            "<path",
            "<text",
            "<tspan",
            r#"text-anchor="middle""#,
            r#"dominant-baseline="central""#,
        ] {
            assert!(
                out.contains(expected),
                "expected {expected:?} to survive SVG sanitization, got:\n{out}"
            );
        }
    }

    #[test]
    fn sanitize_keeps_mathjax_katex_svg_with_local_defs_and_use_refs() {
        // MathJax/KaTeX SVG formulas rely on `<defs>` glyph paths referenced
        // via `<use href="#...">` or legacy `<use xlink:href="#...">`. Even
        // when a feed base URL is supplied, local `#id` fragments must NOT be
        // rewritten into `https://example.com/.../#id`.
        let html = r##"
            <p>Inline equation:
                <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="4.5ex" height="2.1ex" viewBox="0 -750 1980 910" role="img" aria-hidden="true">
                    <defs>
                        <path id="MJX-1-TEX-I-1D438" d="M492 213Q472 213 472 226Z"></path>
                        <path id="MJX-1-TEX-N-3D" d="M56 347Q56 360 70 367H707Z"></path>
                    </defs>
                    <g stroke="currentColor" fill="currentColor" stroke-width="0" transform="scale(1,-1)">
                        <use href="#MJX-1-TEX-I-1D438" x="0" y="0"></use>
                        <use xlink:href="#MJX-1-TEX-N-3D" x="764" y="0"></use>
                    </g>
                </svg>
            </p>
        "##;
        let out = sanitize(html, Some("https://example.com/posts/math/"));

        assert!(out.contains(r#"viewBox="0 -750 1980 910""#), "{out}");
        assert!(
            out.contains(r#"id="papr-svg-0-MJX-1-TEX-I-1D438""#),
            "{out}"
        );
        assert!(
            out.contains(r##"href="#papr-svg-0-MJX-1-TEX-I-1D438""##),
            "{out}"
        );
        assert!(
            out.contains(r##"xlink:href="#papr-svg-0-MJX-1-TEX-N-3D""##),
            "{out}"
        );
        assert!(
            !out.contains("https://example.com/posts/math/#MJX"),
            "local fragment ref was wrongly rewritten against base URL: {out}"
        );
    }

    #[test]
    fn sanitize_strips_svg_xss_event_handlers_and_dangerous_tags() {
        let payloads = [
            r#"<svg onload="alert(1)"><circle cx="10" cy="10" r="5" onclick="alert(2)"></circle></svg>"#,
            r#"<svg><script>alert(1)</script><rect width="10" height="10"></rect></svg>"#,
            r#"<svg><style>body { background: url(https://evil.com/leak); }</style><rect width="10" height="10"></rect></svg>"#,
            r#"<svg><foreignObject width="100" height="100"><body onload="alert(1)"><p>escaped</p></body></foreignObject></svg>"#,
            r#"<svg><animate onbegin="alert(1)" attributeName="href" to="javascript:alert(1)"></animate></svg>"#,
            r#"<svg><set attributeName="onmouseover" to="alert(1)"></set></svg>"#,
            r#"<svg><animateTransform attributeName="transform" type="rotate" onbegin="alert(1)"></animateTransform></svg>"#,
            r#"<svg><animateMotion path="M0,0 L10,10" onend="alert(1)"></animateMotion></svg>"#,
            r#"<svg><handler ev:event="load">alert(1)</handler></svg>"#,
            r#"<svg><iframe src="https://evil.com"></iframe><object data="https://evil.com"></object><embed src="https://evil.com"></embed></svg>"#,
            r#"<svg><title><img src="x" onerror="alert(1)"></title><desc><script>alert(1)</script></desc></svg>"#,
            r#"<svg><image href="https://evil.com/track.png"></image><linearGradient href="https://evil.com/g.svg#g"></linearGradient><pattern xlink:href="https://evil.com/p.svg#p"></pattern></svg>"#,
        ];

        for payload in payloads {
            let out = sanitize(payload, Some("https://example.com/post/"));
            let lower = out.to_ascii_lowercase();
            for forbidden in [
                "onload",
                "onclick",
                "onerror",
                "onbegin",
                "onend",
                "onmouseover",
                "alert(1)",
                "alert(2)",
                "<script",
                "<style",
                "foreignobject",
                "<animate",
                "<set",
                "<handler",
                "<iframe",
                "<object",
                "<embed",
                "<image",
                "evil.com",
                "javascript:",
            ] {
                assert!(
                    !lower.contains(forbidden),
                    "dangerous token {forbidden:?} survived for payload {payload:?}:\n{out}"
                );
            }
        }
    }

    #[test]
    fn sanitize_strips_external_and_script_hrefs_in_svg_while_keeping_local_fragments() {
        let html = r##"
            <p><a href="https://example.com/article">HTML link</a></p>
            <svg viewBox="0 0 100 100">
                <defs><circle id="dot" cx="5" cy="5" r="5"></circle></defs>
                <use href="#dot"></use>
                <use href="https://evil.com/x.svg#a"></use>
                <use xlink:href="https://evil.com/y.svg#b"></use>
                <use href="http://evil.com/z.svg#c"></use>
                <use href="//evil.com/proto.svg#d"></use>
                <use href="/relative.svg#e"></use>
                <use href="data:image/svg+xml,<svg id='a'/>#a"></use>
                <use xlink:href="javascript:alert(1)"></use>
                <a href="javascript:alert(1)"><text x="0" y="10">js</text></a>
                <a href="https://evil.com/phish"><text x="0" y="20">ext</text></a>
                <a xlink:href="https://evil.com/phish2"><text x="0" y="30">ext2</text></a>
                <a href="#local-anchor"><text x="0" y="40">local</text></a>
                <rect width="10" height="10" fill="url(https://evil.com/track.svg#g)" clip-path="url(//evil.com/c.svg#c)" mask="url(data:image/svg+xml,abc)"></rect>
                <rect width="10" height="10" fill="url(#dot)"></rect>
            </svg>
        "##;
        let out = sanitize(html, Some("https://example.com/post/"));

        // Normal HTML link outside <svg> still works.
        assert!(
            out.contains(r#"href="https://example.com/article""#),
            "normal HTML link was broken: {out}"
        );
        // Safe local fragment references inside <svg> survive (with per-SVG ID prefixing).
        assert!(
            out.contains(r##"href="#papr-svg-0-dot""##),
            "local <use> lost: {out}"
        );
        assert!(
            out.contains(r##"href="#local-anchor""##),
            "local <svg><a> lost: {out}"
        );
        assert!(
            out.contains(r#"fill="url(#papr-svg-0-dot)""#),
            "local url(#id) fill lost: {out}"
        );

        // Every external / data / javascript reference inside <svg> is gone.
        let lower = out.to_ascii_lowercase();
        for forbidden in [
            "evil.com",
            "relative.svg",
            "data:image/svg",
            "javascript:",
            "alert(1)",
        ] {
            assert!(
                !lower.contains(forbidden),
                "forbidden SVG reference {forbidden:?} survived:\n{out}"
            );
        }
    }

    #[test]
    fn sanitize_strips_class_from_svg_and_children() {
        let html = r#"<svg class="lightbox katex cp-backdrop" viewBox="0 0 10 10"><g class="katex pane-error--modal"><rect class="overlay" width="10" height="10"></rect></g></svg>"#;
        let out = sanitize(html, None);
        assert!(
            !out.contains("class="),
            "class attribute survived inside SVG: {out}"
        );
        for cls in [
            "lightbox",
            "katex",
            "cp-backdrop",
            "pane-error--modal",
            "overlay",
        ] {
            assert!(!out.contains(cls), "class token {cls:?} survived: {out}");
        }
    }

    #[test]
    fn sanitize_prefixes_svg_ids_and_prevents_collisions() {
        let html = r##"
            <svg id="papr-print-root" viewBox="0 0 20 20" aria-labelledby="title-a desc-a">
                <title id="title-a">First</title>
                <desc id="desc-a">First desc</desc>
                <defs>
                    <linearGradient id="grad"><stop offset="0%" stop-color="#000"></stop></linearGradient>
                    <path id="papr-svg-0-grad" d="M0 0"></path>
                    <circle id="sync-btn" cx="5" cy="5" r="5"></circle>
                </defs>
                <rect width="10" height="10" fill="url(#grad) #111"></rect>
                <use href="#sync-btn"></use>
                <use xlink:href="#sync-btn"></use>
                <a href="#sync-btn"><text x="0" y="10">jump</text></a>
            </svg>
            <svg id="papr-print-root" viewBox="0 0 20 20" aria-labelledby="title-a">
                <title id="title-a">Second</title>
                <defs>
                    <linearGradient id="grad"><stop offset="0%" stop-color="#fff"></stop></linearGradient>
                </defs>
                <rect width="10" height="10" fill="url(#grad)"></rect>
            </svg>
        "##;
        let out = sanitize(html, Some("https://example.com/post/"));

        // Neither raw app DOM IDs nor unprefixed duplicates survive.
        assert!(!out.contains(r#"id="papr-print-root""#), "{out}");
        assert!(!out.contains(r#"id="sync-btn""#), "{out}");
        assert!(!out.contains(r#"id="grad""#), "{out}");

        // First SVG uses papr-svg-0-*, including double-prefixing adversarial IDs.
        assert!(out.contains(r#"id="papr-svg-0-papr-print-root""#), "{out}");
        assert!(out.contains(r#"id="papr-svg-0-grad""#), "{out}");
        assert!(out.contains(r#"id="papr-svg-0-papr-svg-0-grad""#), "{out}");
        assert!(out.contains(r#"id="papr-svg-0-sync-btn""#), "{out}");
        assert!(
            out.contains(r#"aria-labelledby="papr-svg-0-title-a papr-svg-0-desc-a""#),
            "{out}"
        );
        assert!(
            out.contains(r#"fill="url(#papr-svg-0-grad) #111""#),
            "fallback paint lost or not rewritten: {out}"
        );
        assert!(out.contains(r##"href="#papr-svg-0-sync-btn""##), "{out}");
        assert!(
            out.contains(r##"xlink:href="#papr-svg-0-sync-btn""##),
            "{out}"
        );

        // Second SVG uses papr-svg-1-* so identical IDs never collide across SVGs.
        assert!(out.contains(r#"id="papr-svg-1-papr-print-root""#), "{out}");
        assert!(out.contains(r#"id="papr-svg-1-grad""#), "{out}");
        assert!(
            out.contains(r#"aria-labelledby="papr-svg-1-title-a""#),
            "{out}"
        );
        assert!(out.contains(r#"fill="url(#papr-svg-1-grad)""#), "{out}");
    }

    #[test]
    fn sanitize_svg_handles_forward_refs_and_nested_svg_scope() {
        let html = r##"
            <svg viewBox="0 0 20 20">
                <rect width="10" height="10" fill="url(#lateGrad)"></rect>
                <svg viewBox="0 0 10 10"><use href="#lateGrad"></use></svg>
                <defs><linearGradient id="lateGrad"><stop offset="0%" stop-color="#f00"></stop></linearGradient></defs>
            </svg>
        "##;
        let out = sanitize(html, None);
        assert!(out.contains(r#"id="papr-svg-0-lateGrad""#), "{out}");
        assert!(out.contains(r#"fill="url(#papr-svg-0-lateGrad)""#), "{out}");
        assert!(out.contains(r##"href="#papr-svg-0-lateGrad""##), "{out}");
    }

    #[test]
    fn sanitize_strips_svg_overflow_and_css_escapes() {
        let html = r##"
            <svg width="10" height="10" overflow="visible">
                <rect width="10" height="10" fill="u\72l(https://evil.com/x)"></rect>
                <rect width="10" height="10" clip-path="\75 rl(https://evil.com/c)"></rect>
                <rect width="10" height="10" fill="u/**/rl(https://evil.com/m)"></rect>
                <rect width="10" height="10" mask="url(#a'b)"></rect>
                <rect width="10" height="10" stroke="url(#a>b)"></rect>
                <rect width="10" height="10" marker-end="url(#a(b))"></rect>
            </svg>
        "##;
        let out = sanitize(html, None);
        let lower = out.to_ascii_lowercase();
        assert!(!lower.contains("overflow="), "overflow survived: {out}");
        assert!(!lower.contains("evil.com"), "CSS escape survived: {out}");
        assert!(!lower.contains(r"\72"), "backslash escape survived: {out}");
        assert!(!lower.contains(r"\75"), "backslash escape survived: {out}");
        assert!(!lower.contains("/*"), "CSS comment survived: {out}");
        assert!(
            !lower.contains("mask="),
            "unsafe fragment mask survived: {out}"
        );
        assert!(
            !lower.contains("stroke="),
            "unsafe fragment stroke survived: {out}"
        );
        assert!(
            !lower.contains("marker-end="),
            "unsafe fragment marker-end survived: {out}"
        );
    }

    #[test]
    fn sanitize_strips_metadata_and_outside_title_and_keeps_svg_title() {
        let html = concat!(
            r#"<title><img src=x onerror=alert(1)>LEAKED</title>"#,
            r#"<p>Body</p>"#,
            r#"<svg viewBox="0 0 10 10">"#,
            r#"<metadata>SECRET_RDF</metadata>"#,
            r#"<discard begin="0s"></discard>"#,
            r##"<mpath href="#p"></mpath>"##,
            r#"<feImage href="https://evil.com/x.png"></feImage>"#,
            r#"<switch><text>SWITCH_SECRET</text></switch>"#,
            r#"<title>Chart Title</title>"#,
            r#"<desc>Chart Desc</desc>"#,
            r#"<title><img src=x onerror=alert(1)></title>"#,
            r#"</svg>"#,
        );
        let out = sanitize(html, None);
        let lower = out.to_ascii_lowercase();
        for forbidden in [
            "leaked",
            "secret_rdf",
            "switch_secret",
            "evil.com",
            "onerror",
            "alert(1)",
            "<metadata",
            "<discard",
            "<mpath",
            "<feimage",
            "<switch",
        ] {
            assert!(
                !lower.contains(forbidden),
                "forbidden token {forbidden:?} survived:\n{out}"
            );
        }
        assert!(out.contains("<p>Body</p>"), "{out}");
        assert!(
            out.contains("<title>Chart Title</title>"),
            "accessible SVG title lost: {out}"
        );
        assert_eq!(html_to_text(&out), "Body");
    }

    #[test]
    fn sanitize_blocks_mixed_case_and_entity_encoded_svg_xss() {
        let html = concat!(
            r#"<SVG ONLOAD=alert(1)><FOREIGNOBJECT><P>ESCAPED</P></FOREIGNOBJECT></SVG>"#,
            r#"<svg viewBox="0 0 10 10">"#,
            r#"<a href="&#x6a;avascript:alert(1)"><text>js</text></a>"#,
            r#"<rect width="10" height="10" fill="url(&#x68;ttps://evil.com/x)"></rect>"#,
            r#"</svg>"#,
        );
        let out = sanitize(html, Some("https://example.com/post/"));
        let lower = out.to_ascii_lowercase();
        for forbidden in [
            "onload",
            "alert(1)",
            "foreignobject",
            "escaped",
            "javascript:",
            "evil.com",
        ] {
            assert!(
                !lower.contains(forbidden),
                "forbidden token {forbidden:?} survived:\n{out}"
            );
        }
    }

    #[test]
    fn sanitize_preserves_html_link_after_self_closing_svg_and_trims_fragments() {
        let html = r#"<svg viewBox="0 0 10 10"/><p><a href="https://example.com">ok</a> <a href=" #sec">sec</a></p>"#;
        let out = sanitize(html, Some("https://example.com/post/"));
        assert!(
            out.contains(r#"href="https://example.com""#),
            "HTML link after self-closing SVG was broken: {out}"
        );
        assert!(
            out.contains(r##"href="#sec""##),
            "leading whitespace on fragment link was not trimmed: {out}"
        );
        assert!(!out.contains(r##"href=" #sec""##), "{out}");
    }

    #[test]
    fn sanitize_strips_react_camel_case_stop_attrs() {
        let html = r##"<svg viewBox="0 0 10 10"><defs><linearGradient id="g"><stop offset="0%" stop-color="#123456" stop-opacity="0.5" stopColor="#ff0000" stopOpacity="0.1"></stop></linearGradient></defs></svg>"##;
        let out = sanitize(html, None);
        assert!(out.contains(r##"stop-color="#123456""##), "{out}");
        assert!(out.contains(r#"stop-opacity="0.5""#), "{out}");
        let lower = out.to_ascii_lowercase();
        assert!(!lower.contains("stopcolor"), "stopColor survived: {out}");
        assert!(
            !lower.contains("stopopacity"),
            "stopOpacity survived: {out}"
        );
    }

    #[test]
    fn sanitize_variants_also_strip_external_svg_links_and_prefix_ids() {
        let html = r##"<svg viewBox="0 0 10 10"><defs><circle id="c" r="1"></circle></defs><use href="#c"></use><a href="https://evil.com/phish"><text>x</text></a></svg>"##;
        for (name, out) in [
            ("parser", sanitize_parser(html, None)),
            ("ai_merged", sanitize_ai_merged(html)),
            ("transcript", sanitize_transcript(html)),
        ] {
            assert!(
                !out.contains("evil.com"),
                "{name} left external SVG link: {out}"
            );
            assert!(
                out.contains(r#"id="papr-svg-0-c""#),
                "{name} did not prefix SVG id: {out}"
            );
            assert!(
                out.contains(r##"href="#papr-svg-0-c""##),
                "{name} did not rewrite SVG use href: {out}"
            );
        }
    }

    #[test]
    fn unwrap_escaped_cdata_strips_literal_nested_and_entity_escaped_wrappers() {
        assert_eq!(unwrap_escaped_cdata("Plain text"), "Plain text");
        assert_eq!(
            unwrap_escaped_cdata("<![CDATA[Hello World]]>"),
            "Hello World"
        );
        assert_eq!(
            unwrap_escaped_cdata("  <![CDATA[<p>Body</p>]]>  ").trim(),
            "<p>Body</p>"
        );
        assert_eq!(
            unwrap_escaped_cdata("<![CDATA[<![CDATA[Nested Title]]>]]>"),
            "Nested Title"
        );
        assert_eq!(
            unwrap_escaped_cdata("&lt;![CDATA[Double Escaped]]&gt;"),
            "Double Escaped"
        );
        assert_eq!(
            unwrap_escaped_cdata("<![CDATA[Part 1 ]]><![CDATA[Part 2]]>"),
            "Part 1 Part 2"
        );
    }

    #[test]
    fn normalize_title_cleans_cdata_html_entities_and_whitespace_while_keeping_generics() {
        assert_eq!(
            normalize_title("  <![CDATA[<b>Release</b> &amp;quot;2.0&amp;quot;]]>  "),
            "Release \"2.0\""
        );
        assert_eq!(
            normalize_title("Line 1\r\n\tLine 2\u{00a0}\u{3000}Line 3"),
            "Line 1 Line 2 Line 3"
        );
        assert_eq!(
            normalize_title("<code>Vec&lt;T&gt;</code> &amp;amp; a &lt; b &#39;ok&#39;&nbsp;!"),
            "Vec<T> & a < b 'ok' !"
        );
        assert_eq!(
            normalize_title("Why a < b && Vec<T> and Box<B> matter"),
            "Why a < b && Vec<T> and Box<B> matter"
        );
        assert_eq!(
            normalize_title("Hello<br/>World <span>inline</span> un<b>der</b>line"),
            "Hello World inline underline"
        );
    }

    #[test]
    fn sanitize_promotes_inline_style_img_dimensions_and_keeps_section() {
        let html = r#"<section><img src="https://example.com/avatar.png" style="width:42px;height:42px;border-radius:50%"><p>Bio</p></section>"#;
        let out = sanitize(html, None);
        assert!(out.contains("<section>"), "section stripped: {out}");
        assert!(out.contains(r#"width="42""#), "width not promoted: {out}");
        assert!(out.contains(r#"height="42""#), "height not promoted: {out}");
        assert!(
            !out.contains("style="),
            "inline style should be stripped: {out}"
        );
    }

    #[test]
    fn sanitize_promotes_rem_em_max_width_tailwind_and_whitelists_img_role() {
        let html = r#"<div>
            <img src="https://example.com/a.png" style="width:2rem;height:1.5em">
            <img src="https://example.com/b.png" style="max-width:36px;max-height:36px">
            <img src="https://example.com/c.png" class="rounded-full size-8">
            <img src="https://example.com/d.png" class="w-[28px] h-[28px]">
            <img src="https://example.com/e.png" class="author-avatar">
            <img src="https://example.com/f.png" class="site-badge">
            <img src="https://example.com/g.png" class="post-emoji">
            <img src="https://example.com/h.png" data-papr-img-role="arbitrary-evil">
            <img src="https://example.com/i.png" class="logo" width="600" height="200">
            <img src="https://example.com/j.png" class="hero-logo cover-banner">
            <img src="https://example.com/k.png" class="site-logo">
            <img src="https://example.com/l.png" class="logo" style="width:24px;height:24px">
        </div>"#;
        let out = sanitize(html, None);
        assert!(
            out.contains(r#"width="32""#) && out.contains(r#"height="24""#),
            "rem/em dims not promoted: {out}"
        );
        assert!(
            out.contains(r#"width="36""#) && out.contains(r#"height="36""#),
            "max-width/max-height dims not promoted: {out}"
        );
        assert!(
            out.contains(r#"width="28""#) && out.contains(r#"height="28""#),
            "arbitrary tailwind dims not promoted: {out}"
        );
        assert!(
            out.contains(r#"data-papr-img-role="avatar""#),
            "avatar role missing: {out}"
        );
        assert!(
            out.contains(r#"data-papr-img-role="badge""#),
            "badge role missing: {out}"
        );
        assert!(
            out.contains(r#"data-papr-img-role="icon""#),
            "icon role missing: {out}"
        );
        assert!(
            !out.contains("arbitrary-evil"),
            "non-whitelisted data-papr-img-role must be stripped: {out}"
        );
        // Large 600x200 banner logo must not be tagged as a tiny icon.
        let i_idx = out.find("example.com/i.png").expect("i.png present");
        let i_tag_end = out[i_idx..].find('>').map(|o| i_idx + o).unwrap();
        assert!(
            !out[i_idx..i_tag_end].contains("data-papr-img-role"),
            "large logo should not receive icon role: {}",
            &out[i_idx..i_tag_end]
        );
        // Hero/cover banner classes must not be tagged as a tiny icon even with `logo`.
        let j_idx = out.find("example.com/j.png").expect("j.png present");
        let j_tag_end = out[j_idx..].find('>').map(|o| j_idx + o).unwrap();
        assert!(
            !out[j_idx..j_tag_end].contains("data-papr-img-role"),
            "hero/cover logo should not receive icon role: {}",
            &out[j_idx..j_tag_end]
        );
        // Unsized publisher/brand `site-logo` must NOT be crushed into an icon.
        let k_idx = out.find("example.com/k.png").expect("k.png present");
        let k_tag_end = out[k_idx..].find('>').map(|o| k_idx + o).unwrap();
        assert!(
            !out[k_idx..k_tag_end].contains("data-papr-img-role"),
            "unsized site-logo should not receive icon role: {}",
            &out[k_idx..k_tag_end]
        );
        // Explicitly small `logo` still preserves its inline pixel dimensions.
        let l_idx = out.find("example.com/l.png").expect("l.png present");
        let l_tag_end = out[l_idx..].find('>').map(|o| l_idx + o).unwrap();
        assert!(
            out[l_idx..l_tag_end].contains(r#"width="24""#)
                && out[l_idx..l_tag_end].contains(r#"height="24""#),
            "explicitly small logo should keep promoted dims: {}",
            &out[l_idx..l_tag_end]
        );
    }

    #[test]
    fn normalize_title_matches_shared_frontend_fixtures() {
        #[derive(serde::Deserialize)]
        struct TitleFixture {
            name: String,
            input: String,
            expected: String,
        }
        let raw = include_str!("../../../src/lib/titleNormalizeFixtures.json");
        let fixtures: Vec<TitleFixture> =
            serde_json::from_str(raw).expect("valid titleNormalizeFixtures.json");
        assert!(
            !fixtures.is_empty(),
            "shared title normalization fixture list must not be empty"
        );
        for case in fixtures {
            assert_eq!(
                normalize_title(&case.input),
                case.expected,
                "fixture '{}' diverged in Rust normalize_title",
                case.name
            );
        }
    }

    #[test]
    fn infer_parent_container_img_role_excludes_large_image_tokens() {
        assert_eq!(infer_parent_container_img_role("hero-author-photo"), None);
        assert_eq!(infer_parent_container_img_role("cover-avatar"), None);
        assert_eq!(infer_parent_container_img_role("banner-badge"), None);
        assert_eq!(infer_parent_container_img_role("featured-icon"), None);
        assert_eq!(infer_parent_container_img_role("poster-avatar"), None);
        assert_eq!(
            infer_parent_container_img_role("author-photo"),
            Some("avatar")
        );
        assert_eq!(
            infer_parent_container_img_role("user-avatar"),
            Some("avatar")
        );
        assert_eq!(infer_parent_container_img_role("site-badge"), Some("badge"));
        assert_eq!(infer_parent_container_img_role("inline-icon"), Some("icon"));
    }
}

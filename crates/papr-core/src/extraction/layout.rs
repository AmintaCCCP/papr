//! Deterministic layout preprocessing before `site_rules` and `dom_smoothie::Readability`.
//!
//! Card-based, community, and aggregator pages often rely on CSS for structural
//! readability that gets stripped by Readability / `ammonia`:
//! 1. `white-space: pre-wrap | pre-line | break-spaces` on non-`<pre>` containers
//!    (collapses multi-paragraph text into a single wall of text once CSS is gone).
//! 2. `display: flex | inline-flex | grid | inline-grid` with CSS `gap` separating
//!    adjacent inline tags/badges/links with zero whitespace between them.
//! 3. Non-content `<nav>` bars and dismissible promo `<aside>` banners that pollute
//!    extracted output when embedded inside main containers.

use crate::sanitize::{
    escape_html, has_large_image_class_or_id, infer_parent_container_img_role,
    infer_semantic_img_role, parse_css_box_dims, parse_utility_class_dims, SMALL_IMG_MAX_PX,
};
use ego_tree::{NodeId, NodeRef};
use scraper::node::Node;
use scraper::{Html, Selector};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

static STYLE_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("style").expect("valid style selector"));
static NAV_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("nav").expect("valid nav selector"));
static ASIDE_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("aside").expect("valid aside selector"));
static DISMISS_CONTROL_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse("button, [role=\"button\"], a").expect("valid dismiss control selector")
});
static INLINE_STYLE_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("[style]").expect("valid inline style selector"));
static IMG_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("img").expect("valid img selector"));

const MAX_SERIALIZE_DEPTH: usize = 256;

const VOID_ELEMENTS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];

const RAW_TEXT_ELEMENTS: &[&str] = &["script", "style"];

const PRE_WRAP_SKIP_TAGS: &[&str] = &["pre", "code", "script", "style", "textarea"];

const BLOCK_CONTAINER_TAGS: &[&str] = &[
    "article",
    "aside",
    "blockquote",
    "dd",
    "div",
    "figcaption",
    "li",
    "main",
    "section",
    "td",
];

const BLOCK_LEVEL_TAGS: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "dd",
    "details",
    "dialog",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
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
    "ul",
];

const INLINE_SEP_TAGS: &[&str] = &[
    "a", "abbr", "b", "button", "code", "em", "i", "kbd", "label", "mark", "small", "span",
    "strong", "time",
];

/// Fast check to avoid DOM parsing when a document has no layout features or
/// navigation/promo elements that require normalization.
fn needs_layout_normalization(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    lower.contains("<style")
        || lower.contains("white-space")
        || lower.contains("display")
        || lower.contains("<nav")
        || lower.contains("<aside")
        || lower.contains("<img")
}

#[derive(Debug, Default, Clone, Copy)]
struct ImgHint {
    width: Option<u32>,
    height: Option<u32>,
    role: Option<&'static str>,
}

fn parse_html_dim(raw: Option<&str>) -> Option<u32> {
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

/// Preprocess page HTML to preserve CSS-driven paragraph breaks, flex/grid
/// inline spacing, and small-image dimensions/roles, and strip obvious
/// navigation/promo noise before Readability.
pub fn normalize_layout_html(html: &str) -> String {
    if !needs_layout_normalization(html) {
        return html.to_string();
    }

    let doc = Html::parse_document(html);

    let mut pre_wrap_nodes: HashSet<NodeId> = HashSet::new();
    let mut flex_grid_nodes: HashSet<NodeId> = HashSet::new();
    let mut remove_nodes: HashSet<NodeId> = HashSet::new();
    let mut css_box_dims: HashMap<NodeId, (Option<u32>, Option<u32>)> = HashMap::new();

    // 1. Parse `<style>` blocks for `white-space: pre-wrap|pre-line|break-spaces`,
    //    `display: flex|inline-flex|grid|inline-grid`, and CSS box dimensions.
    let mut pre_wrap_selectors: Vec<String> = Vec::new();
    let mut flex_grid_selectors: Vec<String> = Vec::new();
    let mut img_dim_rules: Vec<(String, Option<u32>, Option<u32>)> = Vec::new();
    for style_el in doc.select(&STYLE_SEL) {
        let css: String = style_el.text().collect();
        collect_css_layout_selectors(
            &css,
            &mut pre_wrap_selectors,
            &mut flex_grid_selectors,
            &mut img_dim_rules,
        );
    }

    for sel_str in &pre_wrap_selectors {
        if let Ok(sel) = Selector::parse(sel_str) {
            for el in doc.select(&sel) {
                if !PRE_WRAP_SKIP_TAGS.contains(&el.value().name()) {
                    pre_wrap_nodes.insert(el.id());
                }
            }
        }
    }

    for sel_str in &flex_grid_selectors {
        if let Ok(sel) = Selector::parse(sel_str) {
            for el in doc.select(&sel) {
                flex_grid_nodes.insert(el.id());
            }
        }
    }

    for (sel_str, rule_w, rule_h) in &img_dim_rules {
        if let Ok(sel) = Selector::parse(sel_str) {
            for el in doc.select(&sel) {
                let entry = css_box_dims.entry(el.id()).or_insert((None, None));
                if rule_w.is_some() {
                    entry.0 = *rule_w;
                }
                if rule_h.is_some() {
                    entry.1 = *rule_h;
                }
            }
        }
    }

    // 2. Inspect inline `style` attributes.
    for el in doc.select(&INLINE_STYLE_SEL) {
        let Some(style) = el.value().attr("style") else {
            continue;
        };
        let (is_pre_wrap, is_flex_grid) = inspect_css_declarations(style);
        if is_pre_wrap && !PRE_WRAP_SKIP_TAGS.contains(&el.value().name()) {
            pre_wrap_nodes.insert(el.id());
        }
        if is_flex_grid {
            flex_grid_nodes.insert(el.id());
        }
    }

    // 3. Identify obvious non-content `<nav>` and dismissible promo `<aside>` noise.
    for nav in doc.select(&NAV_SEL) {
        remove_nodes.insert(nav.id());
    }
    for aside in doc.select(&ASIDE_SEL) {
        if is_dismissible_promo_aside(aside) {
            remove_nodes.insert(aside.id());
        }
    }

    // 4. Resolve small-image pixel dimensions and semantic roles for `<img>`
    //    before `<style>`, `class`, and `style` are stripped by Readability/ammonia.
    let mut img_hints: HashMap<NodeId, ImgHint> = HashMap::new();
    for img in doc.select(&IMG_SEL) {
        let el = img.value();
        let existing_w = parse_html_dim(el.attr("width"));
        let existing_h = parse_html_dim(el.attr("height"));
        let style_dims = el
            .attr("style")
            .map(|s| parse_css_box_dims(s, None))
            .unwrap_or((None, None));
        let rule_dims = css_box_dims.get(&img.id()).copied().unwrap_or((None, None));
        let class_attr = el.attr("class");
        let utility_dims = class_attr
            .map(parse_utility_class_dims)
            .unwrap_or((None, None));

        // Precedence: inline style > <style> rule > utility class.
        let resolved_w = style_dims.0.or(rule_dims.0).or(utility_dims.0);
        let resolved_h = style_dims.1.or(rule_dims.1).or(utility_dims.1);

        let final_w = existing_w.or(resolved_w);
        let final_h = existing_h.or(resolved_h);
        let is_explicitly_large = final_w.is_some_and(|w| w > SMALL_IMG_MAX_PX)
            || final_h.is_some_and(|h| h > SMALL_IMG_MAX_PX);

        // Only promote dimensions when neither axis exceeds `SMALL_IMG_MAX_PX`.
        let promote_w = if !is_explicitly_large {
            existing_w.is_none().then_some(resolved_w).flatten()
        } else {
            None
        };
        let promote_h = if !is_explicitly_large {
            existing_h.is_none().then_some(resolved_h).flatten()
        } else {
            None
        };

        let has_own_large_token = class_attr.is_some_and(has_large_image_class_or_id)
            || el.attr("id").is_some_and(has_large_image_class_or_id);
        let role = if !is_explicitly_large
            && !has_own_large_token
            && el.attr("data-papr-img-role").is_none()
        {
            class_attr
                .and_then(infer_semantic_img_role)
                .or_else(|| el.attr("id").and_then(infer_semantic_img_role))
                .or_else(|| infer_ancestor_img_role(img, &css_box_dims))
        } else {
            None
        };

        if promote_w.is_some() || promote_h.is_some() || role.is_some() {
            img_hints.insert(
                img.id(),
                ImgHint {
                    width: promote_w,
                    height: promote_h,
                    role,
                },
            );
        }
    }

    if pre_wrap_nodes.is_empty()
        && flex_grid_nodes.is_empty()
        && remove_nodes.is_empty()
        && img_hints.is_empty()
    {
        return html.to_string();
    }

    let ctx = LayoutContext {
        pre_wrap_nodes,
        flex_grid_nodes,
        remove_nodes,
        img_hints,
    };

    let mut out = String::with_capacity(html.len() + 256);
    for child in doc.tree.root().children() {
        serialize_node(child, &ctx, false, false, 0, &mut out);
    }
    out
}

/// Check whether an ancestor container explicitly declares a compact box size
/// (`<= SMALL_IMG_MAX_PX`) via HTML attributes, inline `style`, `<style>` rule,
/// or Tailwind utility classes, with no declared dimension exceeding the cap.
fn ancestor_has_small_dims(
    node_id: NodeId,
    el: &scraper::node::Element,
    css_box_dims: &HashMap<NodeId, (Option<u32>, Option<u32>)>,
) -> bool {
    let existing_w = parse_html_dim(el.attr("width"));
    let existing_h = parse_html_dim(el.attr("height"));
    let style_dims = el
        .attr("style")
        .map(|s| parse_css_box_dims(s, None))
        .unwrap_or((None, None));
    let rule_dims = css_box_dims.get(&node_id).copied().unwrap_or((None, None));
    let utility_dims = el
        .attr("class")
        .map(parse_utility_class_dims)
        .unwrap_or((None, None));

    let w = style_dims
        .0
        .or(rule_dims.0)
        .or(utility_dims.0)
        .or(existing_w);
    let h = style_dims
        .1
        .or(rule_dims.1)
        .or(utility_dims.1)
        .or(existing_h);
    (w.is_some() || h.is_some())
        && w.is_none_or(|v| v <= SMALL_IMG_MAX_PX)
        && h.is_none_or(|v| v <= SMALL_IMG_MAX_PX)
}

/// Inspect up to 2 ancestor elements of an `<img>` for explicit author-avatar,
/// icon, or badge container classes/IDs backed by small-dimension evidence on
/// the container itself (preventing unsized `.author-photo` cards from being
/// crushed to avatar size).
fn infer_ancestor_img_role(
    img: scraper::ElementRef<'_>,
    css_box_dims: &HashMap<NodeId, (Option<u32>, Option<u32>)>,
) -> Option<&'static str> {
    let mut cur = img.parent();
    for _ in 0..2 {
        let parent = cur?;
        if let Some(el) = parent.value().as_element() {
            if let Some(role) = el
                .attr("class")
                .and_then(infer_parent_container_img_role)
                .or_else(|| el.attr("id").and_then(infer_parent_container_img_role))
            {
                if ancestor_has_small_dims(parent.id(), el, css_box_dims) {
                    return Some(role);
                }
            }
        }
        cur = parent.parent();
    }
    None
}

struct LayoutContext {
    pre_wrap_nodes: HashSet<NodeId>,
    flex_grid_nodes: HashSet<NodeId>,
    remove_nodes: HashSet<NodeId>,
    img_hints: HashMap<NodeId, ImgHint>,
}

/// Detect `<aside>` promo/banner bars that include an explicit close/dismiss control.
fn is_dismissible_promo_aside(aside: scraper::ElementRef<'_>) -> bool {
    for ctrl in aside.select(&DISMISS_CONTROL_SEL) {
        let el = ctrl.value();
        for attr in ["aria-label", "title", "class", "id"] {
            if let Some(val) = el.attr(attr) {
                let lower = val.to_ascii_lowercase();
                if lower.contains("close") || lower.contains("dismiss") || val.contains("关闭") {
                    return true;
                }
            }
        }
        let text: String = ctrl.text().collect();
        let trimmed = text.trim();
        if matches!(
            trimmed,
            "×" | "✕" | "✖" | "x" | "X" | "Close" | "Dismiss" | "关闭"
        ) {
            return true;
        }
    }
    false
}

/// Strip `/* ... */` CSS comments from a stylesheet snippet.
fn strip_css_comments(css: &str) -> String {
    if !css.contains("/*") {
        return css.to_string();
    }
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find("*/") {
            rest = &after[end + 2..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

/// Parse CSS rules from a `<style>` block and collect selectors declaring
/// `white-space: pre-wrap|pre-line|break-spaces`,
/// `display: flex|inline-flex|grid|inline-grid`, or small image dimensions.
fn collect_css_layout_selectors(
    css: &str,
    pre_wrap_out: &mut Vec<String>,
    flex_grid_out: &mut Vec<String>,
    img_dims_out: &mut Vec<(String, Option<u32>, Option<u32>)>,
) {
    let clean = strip_css_comments(css);
    parse_css_block(&clean, pre_wrap_out, flex_grid_out, img_dims_out);
}

fn parse_css_block(
    css: &str,
    pre_wrap_out: &mut Vec<String>,
    flex_grid_out: &mut Vec<String>,
    img_dims_out: &mut Vec<(String, Option<u32>, Option<u32>)>,
) {
    let bytes = css.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        // Skip whitespace and stray semicolons.
        while i < len && (bytes[i].is_ascii_whitespace() || bytes[i] == b';') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let header_start = i;
        while i < len && bytes[i] != b'{' && bytes[i] != b';' {
            i += 1;
        }
        if i >= len {
            break;
        }
        if bytes[i] == b';' {
            i += 1;
            continue;
        }
        let header = css[header_start..i].trim();
        // Find matching closing `}`.
        i += 1;
        let body_start = i;
        let mut depth = 1usize;
        while i < len && depth > 0 {
            if bytes[i] == b'{' {
                depth += 1;
            } else if bytes[i] == b'}' {
                depth -= 1;
            }
            i += 1;
        }
        let body_end = if depth == 0 { i - 1 } else { i };
        let body = &css[body_start..body_end];

        if header.starts_with('@') {
            let lower = header.to_ascii_lowercase();
            if lower.starts_with("@media")
                || lower.starts_with("@supports")
                || lower.starts_with("@layer")
            {
                parse_css_block(body, pre_wrap_out, flex_grid_out, img_dims_out);
            }
            continue;
        }

        let (is_pre_wrap, is_flex_grid) = inspect_css_declarations(body);
        let (box_w, box_h) = parse_css_box_dims(body, None);
        let has_box_dims = box_w.is_some() || box_h.is_some();
        if !is_pre_wrap && !is_flex_grid && !has_box_dims {
            continue;
        }
        for sel in header.split(',') {
            let trimmed = sel.trim();
            if trimmed.is_empty() || trimmed.contains(':') {
                continue;
            }
            if is_pre_wrap {
                pre_wrap_out.push(trimmed.to_string());
            }
            if is_flex_grid {
                flex_grid_out.push(trimmed.to_string());
            }
            if has_box_dims {
                img_dims_out.push((trimmed.to_string(), box_w, box_h));
            }
        }
    }
}

/// Inspect semicolon-separated CSS declarations for relevant `white-space` and
/// `display` values.
fn inspect_css_declarations(decls: &str) -> (bool, bool) {
    let mut is_pre_wrap = false;
    let mut is_flex_grid = false;

    for decl in decls.split(';') {
        let Some((name, raw_val)) = decl.split_once(':') else {
            continue;
        };
        let prop = name.trim();
        let val = raw_val.trim();
        let val = val
            .split("!important")
            .next()
            .unwrap_or(val)
            .trim()
            .to_ascii_lowercase();

        if prop.eq_ignore_ascii_case("white-space") {
            is_pre_wrap = matches!(val.as_str(), "pre-wrap" | "pre-line" | "break-spaces");
        } else if prop.eq_ignore_ascii_case("display") {
            is_flex_grid = matches!(
                val.as_str(),
                "flex" | "inline-flex" | "grid" | "inline-grid"
            );
        }
    }

    (is_pre_wrap, is_flex_grid)
}

fn has_block_child(node: NodeRef<'_, Node>) -> bool {
    node.children().any(|child| {
        child
            .value()
            .as_element()
            .is_some_and(|el| BLOCK_LEVEL_TAGS.contains(&el.name()))
    })
}

fn has_double_newline_in_direct_text(node: NodeRef<'_, Node>) -> bool {
    node.children().any(|child| {
        if let Node::Text(t) = child.value() {
            let normalized = t.replace("\r\n", "\n").replace('\r', "\n");
            normalized.contains("\n\n")
        } else {
            false
        }
    })
}

fn serialize_open_tag(
    node_id: NodeId,
    el: &scraper::node::Element,
    ctx: &LayoutContext,
    out: &mut String,
) {
    out.push('<');
    out.push_str(el.name());
    for (name, val) in el.attrs() {
        out.push(' ');
        out.push_str(name);
        out.push_str("=\"");
        out.push_str(&escape_html(val));
        out.push('"');
    }
    if el.name() == "img" {
        if let Some(hint) = ctx.img_hints.get(&node_id) {
            if let Some(w) = hint.width {
                out.push_str(" width=\"");
                out.push_str(&w.to_string());
                out.push('"');
            }
            if let Some(h) = hint.height {
                out.push_str(" height=\"");
                out.push_str(&h.to_string());
                out.push('"');
            }
            if let Some(role) = hint.role {
                out.push_str(" data-papr-img-role=\"");
                out.push_str(role);
                out.push('"');
            }
        }
    }
    out.push('>');
}

fn collect_visible_text(node: NodeRef<'_, Node>, out: &mut String, depth: usize) {
    if depth > 64 {
        return;
    }
    match node.value() {
        Node::Text(t) => out.push_str(t),
        Node::Element(el) if !RAW_TEXT_ELEMENTS.contains(&el.name()) => {
            for child in node.children() {
                collect_visible_text(child, out, depth + 1);
            }
        }
        _ => {}
    }
}

fn is_separator_punctuation(ch: char) -> bool {
    matches!(
        ch,
        '·' | '•' | '|' | '/' | ',' | ':' | ';' | '-' | '—' | '–' | '(' | ')' | '[' | ']'
    )
}

/// Convert newlines in a `pre-wrap` text node to `<br>` / `<br><br>`, trimming
/// optional pure-whitespace leading/trailing newlines at container edges.
fn emit_pre_wrap_text(text: &str, trim_leading_nl: bool, trim_trailing_nl: bool, out: &mut String) {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut slice = normalized.as_str();
    if trim_leading_nl {
        slice = slice.trim_start_matches(['\n', ' ', '\t']);
    }
    if trim_trailing_nl {
        slice = slice.trim_end_matches(['\n', ' ', '\t']);
    }
    if slice.is_empty() {
        return;
    }

    let chars: Vec<char> = slice.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '\n' {
            let mut nl_count = 0usize;
            while i < chars.len() && chars[i] == '\n' {
                nl_count += 1;
                i += 1;
            }
            if nl_count >= 2 {
                out.push_str("<br><br>");
            } else {
                out.push_str("<br>");
            }
        } else {
            let start = i;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            let chunk: String = chars[start..i].iter().collect();
            out.push_str(&escape_html(&chunk));
        }
    }
}

/// Split a `pre-wrap` block container's children on `\n\n+` into `<p>...</p>`
/// paragraphs while converting single `\n` to `<br>`.
fn serialize_pre_wrap_as_paragraphs(
    node: NodeRef<'_, Node>,
    ctx: &LayoutContext,
    depth: usize,
    out: &mut String,
) {
    let mut paragraphs: Vec<String> = vec![String::new()];

    for child in node.children() {
        if ctx.remove_nodes.contains(&child.id()) {
            continue;
        }
        match child.value() {
            Node::Text(t) => {
                let normalized = t.replace("\r\n", "\n").replace('\r', "\n");
                let mut rest = normalized.as_str();
                while !rest.is_empty() {
                    if let Some(pos) = rest.find("\n\n") {
                        let before = &rest[..pos];
                        if !before.is_empty() {
                            emit_pre_wrap_text(
                                before,
                                false,
                                false,
                                paragraphs.last_mut().unwrap(),
                            );
                        }
                        paragraphs.push(String::new());
                        let mut after = &rest[pos + 2..];
                        while let Some(stripped) = after.strip_prefix('\n') {
                            after = stripped;
                        }
                        rest = after;
                    } else {
                        emit_pre_wrap_text(rest, false, false, paragraphs.last_mut().unwrap());
                        break;
                    }
                }
            }
            _ => {
                serialize_node(
                    child,
                    ctx,
                    true,
                    false,
                    depth + 1,
                    paragraphs.last_mut().unwrap(),
                );
            }
        }
    }

    for para in paragraphs {
        let trimmed = para.trim();
        if !trimmed.is_empty() {
            out.push_str("<p>");
            out.push_str(trimmed);
            out.push_str("</p>");
        }
    }
}

fn serialize_node(
    node: NodeRef<'_, Node>,
    ctx: &LayoutContext,
    in_pre_wrap: bool,
    in_pre_or_code: bool,
    depth: usize,
    out: &mut String,
) {
    if depth > MAX_SERIALIZE_DEPTH || ctx.remove_nodes.contains(&node.id()) {
        return;
    }

    match node.value() {
        Node::Doctype(dt) => {
            out.push_str("<!DOCTYPE ");
            out.push_str(dt.name());
            out.push('>');
        }
        Node::Comment(_) => {}
        Node::Text(t) => {
            if in_pre_wrap && !in_pre_or_code && t.contains('\n') {
                emit_pre_wrap_text(t, false, false, out);
            } else {
                out.push_str(&escape_html(t));
            }
        }
        Node::Element(el) => {
            let tag = el.name();
            serialize_open_tag(node.id(), el, ctx, out);

            if VOID_ELEMENTS.contains(&tag) {
                return;
            }

            if RAW_TEXT_ELEMENTS.contains(&tag) {
                for child in node.children() {
                    if let Node::Text(t) = child.value() {
                        out.push_str(t);
                    }
                }
                out.push_str("</");
                out.push_str(tag);
                out.push('>');
                return;
            }

            let next_in_pre_or_code = in_pre_or_code || matches!(tag, "pre" | "code");
            let is_self_pre_wrap = !next_in_pre_or_code && ctx.pre_wrap_nodes.contains(&node.id());
            let next_in_pre_wrap = !next_in_pre_or_code && (in_pre_wrap || is_self_pre_wrap);
            let is_flex_grid = ctx.flex_grid_nodes.contains(&node.id());

            if is_self_pre_wrap
                && BLOCK_CONTAINER_TAGS.contains(&tag)
                && !has_block_child(node)
                && has_double_newline_in_direct_text(node)
            {
                serialize_pre_wrap_as_paragraphs(node, ctx, depth, out);
            } else if is_flex_grid {
                serialize_flex_grid_children(
                    node,
                    ctx,
                    next_in_pre_wrap,
                    next_in_pre_or_code,
                    depth,
                    out,
                );
            } else {
                let children: Vec<_> = node
                    .children()
                    .filter(|c| !ctx.remove_nodes.contains(&c.id()))
                    .collect();
                let count = children.len();
                for (idx, child) in children.into_iter().enumerate() {
                    if next_in_pre_wrap && !next_in_pre_or_code {
                        if let Node::Text(t) = child.value() {
                            if t.contains('\n') {
                                emit_pre_wrap_text(
                                    t,
                                    is_self_pre_wrap && idx == 0,
                                    is_self_pre_wrap && idx + 1 == count,
                                    out,
                                );
                                continue;
                            }
                        }
                    }
                    serialize_node(
                        child,
                        ctx,
                        next_in_pre_wrap,
                        next_in_pre_or_code,
                        depth + 1,
                        out,
                    );
                }
            }

            out.push_str("</");
            out.push_str(tag);
            out.push('>');
        }
        Node::Document | Node::Fragment => {
            for child in node.children() {
                serialize_node(child, ctx, in_pre_wrap, in_pre_or_code, depth + 1, out);
            }
        }
        Node::ProcessingInstruction(_) => {}
    }
}

fn serialize_flex_grid_children(
    node: NodeRef<'_, Node>,
    ctx: &LayoutContext,
    in_pre_wrap: bool,
    in_pre_or_code: bool,
    depth: usize,
    out: &mut String,
) {
    let mut prev_inline_text: Option<String> = None;
    let mut had_separator_since_prev = false;

    for child in node.children() {
        if ctx.remove_nodes.contains(&child.id()) {
            continue;
        }
        match child.value() {
            Node::Text(t) => {
                if !t.is_empty() {
                    had_separator_since_prev = true;
                }
                serialize_node(child, ctx, in_pre_wrap, in_pre_or_code, depth + 1, out);
            }
            Node::Element(el) => {
                let is_inline_el = INLINE_SEP_TAGS.contains(&el.name());
                let mut cur_text = String::new();
                if is_inline_el {
                    collect_visible_text(child, &mut cur_text, 0);
                }

                if is_inline_el && !had_separator_since_prev {
                    if let Some(prev_text) = prev_inline_text.as_deref() {
                        let prev_trimmed = prev_text.trim();
                        let cur_trimmed = cur_text.trim();
                        let use_dot = !prev_trimmed.is_empty()
                            && !cur_trimmed.is_empty()
                            && !prev_trimmed
                                .chars()
                                .last()
                                .is_some_and(is_separator_punctuation)
                            && !cur_trimmed
                                .chars()
                                .next()
                                .is_some_and(is_separator_punctuation);
                        if use_dot {
                            out.push_str(" · ");
                        } else {
                            out.push(' ');
                        }
                    }
                }

                serialize_node(child, ctx, in_pre_wrap, in_pre_or_code, depth + 1, out);

                if is_inline_el {
                    prev_inline_text = Some(cur_text);
                    had_separator_since_prev = false;
                } else {
                    prev_inline_text = None;
                    had_separator_since_prev = false;
                }
            }
            _ => {
                serialize_node(child, ctx, in_pre_wrap, in_pre_or_code, depth + 1, out);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_pre_wrap_paragraphs_from_style_rule_and_inline_style() {
        let html = r#"<!doctype html><html><head><style>.post-body { white-space: pre-wrap; }</style></head>
<body>
<article>
  <div class="post-body">First paragraph line 1
line 2

Second paragraph here.</div>
  <p style="white-space: pre-line">Alpha
Beta

Gamma</p>
  <pre>keep
raw</pre>
</article>
</body></html>"#;

        let out = normalize_layout_html(html);
        assert!(
            out.contains("<p>First paragraph line 1<br>line 2</p><p>Second paragraph here.</p>"),
            "pre-wrap div not converted to paragraphs: {out}"
        );
        assert!(
            out.contains("Alpha<br>Beta<br><br>Gamma"),
            "pre-line p not converted to br: {out}"
        );
        assert!(
            out.contains("<pre>keep\nraw</pre>"),
            "pre block should remain untouched: {out}"
        );
    }

    #[test]
    fn inserts_separators_between_adjacent_inline_elements_in_flex_and_grid() {
        let html = r#"<!doctype html><html><head><style>.tags { display: flex; gap: 8px; }</style></head>
<body>
<div class="tags"><a href="/t/rust">Rust</a><a href="/t/web">Web</a><time>2h ago</time></div>
<div style="display: inline-grid; gap: 4px"><span>Author</span><span>Editor</span></div>
<div class="tags"><span>Already</span> <span>Spaced</span></div>
</body></html>"#;

        let out = normalize_layout_html(html);
        assert!(
            out.contains(
                r#"<a href="/t/rust">Rust</a> · <a href="/t/web">Web</a> · <time>2h ago</time>"#
            ),
            "flex tags should be separated: {out}"
        );
        assert!(
            out.contains("<span>Author</span> · <span>Editor</span>"),
            "inline-grid spans should be separated: {out}"
        );
        assert!(
            out.contains("<span>Already</span> <span>Spaced</span>"),
            "already spaced spans should not get duplicate separator: {out}"
        );
    }

    #[test]
    fn strips_nav_and_dismissible_promo_aside_while_keeping_editorial_aside() {
        let html = r#"<!doctype html><html><body>
<nav><a href="/">Home</a><a href="/about">About</a></nav>
<aside class="promo-bar"><p>Install our mobile app!</p><button aria-label="Close">×</button></aside>
<main>
  <article>
    <p>Main story content.</p>
    <aside class="callout"><p>Editor note: important context.</p></aside>
  </article>
</main>
</body></html>"#;

        let out = normalize_layout_html(html);
        assert!(!out.contains("<nav"), "nav should be removed: {out}");
        assert!(
            !out.contains("Install our mobile app"),
            "promo aside should be removed: {out}"
        );
        assert!(
            out.contains("Editor note: important context."),
            "editorial aside should be preserved: {out}"
        );
    }

    #[test]
    fn promotes_style_rule_tailwind_inline_and_semantic_parent_img_constraints() {
        let html = r#"<!doctype html><html><head><style>
            .avatar-sm { width: 2.5rem; height: 2.5rem; }
            .badge-cap { max-width: 64px; max-height: 24px; }
            .hero-photo { width: 640px; height: 420px; }
            .inline-icon { width: 20px; height: 20px; }
        </style></head><body><article>
            <img class="avatar-sm" src="https://example.com/a.png">
            <img class="badge-cap" src="https://example.com/b.png">
            <img class="w-8 h-8 rounded-full" src="https://example.com/c.png">
            <img class="size-6" src="https://example.com/d.png">
            <img class="w-[30px] h-[30px]" src="https://example.com/e.png">
            <div class="author-photo w-10 h-10"><img src="https://example.com/f.png"></div>
            <div class="author-photo" style="width:40px;height:40px"><img src="https://example.com/f-style.png"></div>
            <div class="author-photo"><img src="https://example.com/f-unsized.png"></div>
            <div class="author-photo" style="width:120px;height:120px"><img src="https://example.com/f-large.png"></div>
            <span class="inline-icon"><img src="https://example.com/g.png"></span>
            <div class="hero-author-photo w-10 h-10"><img src="https://example.com/hero-wrap.png"></div>
            <div class="author-photo w-10 h-10"><img class="cover-banner" src="https://example.com/cover-in-author.png"></div>
            <img class="hero-photo" src="https://example.com/hero.png">
        </article></body></html>"#;

        let out = normalize_layout_html(html);
        let parsed = Html::parse_document(&out);
        let find_img = |src: &str| {
            parsed
                .select(&IMG_SEL)
                .find(|el| el.value().attr("src") == Some(src))
                .unwrap_or_else(|| panic!("missing img {src} in: {out}"))
        };

        let a = find_img("https://example.com/a.png");
        assert_eq!(a.value().attr("width"), Some("40"));
        assert_eq!(a.value().attr("height"), Some("40"));
        assert_eq!(a.value().attr("data-papr-img-role"), Some("avatar"));

        let b = find_img("https://example.com/b.png");
        assert_eq!(b.value().attr("width"), Some("64"));
        assert_eq!(b.value().attr("height"), Some("24"));
        assert_eq!(b.value().attr("data-papr-img-role"), Some("badge"));

        let c = find_img("https://example.com/c.png");
        assert_eq!(c.value().attr("width"), Some("32"));
        assert_eq!(c.value().attr("height"), Some("32"));

        let d = find_img("https://example.com/d.png");
        assert_eq!(d.value().attr("width"), Some("24"));
        assert_eq!(d.value().attr("height"), Some("24"));

        let e = find_img("https://example.com/e.png");
        assert_eq!(e.value().attr("width"), Some("30"));
        assert_eq!(e.value().attr("height"), Some("30"));

        let f = find_img("https://example.com/f.png");
        assert_eq!(f.value().attr("data-papr-img-role"), Some("avatar"));

        let f_style = find_img("https://example.com/f-style.png");
        assert_eq!(f_style.value().attr("data-papr-img-role"), Some("avatar"));

        let f_unsized = find_img("https://example.com/f-unsized.png");
        assert_eq!(f_unsized.value().attr("data-papr-img-role"), None);

        let f_large = find_img("https://example.com/f-large.png");
        assert_eq!(f_large.value().attr("data-papr-img-role"), None);

        let g = find_img("https://example.com/g.png");
        assert_eq!(g.value().attr("data-papr-img-role"), Some("icon"));

        let hero = find_img("https://example.com/hero.png");
        assert_eq!(hero.value().attr("width"), None);
        assert_eq!(hero.value().attr("height"), None);
        assert_eq!(hero.value().attr("data-papr-img-role"), None);

        let hero_wrap = find_img("https://example.com/hero-wrap.png");
        assert_eq!(hero_wrap.value().attr("data-papr-img-role"), None);

        let cover_in_author = find_img("https://example.com/cover-in-author.png");
        assert_eq!(cover_in_author.value().attr("data-papr-img-role"), None);
    }

    #[test]
    fn style_rule_with_mixed_large_and_small_dims_blocks_small_promotion_and_role() {
        let html = r#"<!doctype html><html><head><style>
            .author-photo { width: 120px; height: 40px; }
            .avatar { width: 120px; height: 40px; }
            .wide-icon { width: 120px; height: 20px; }
        </style></head><body><article>
            <div class="author-photo"><img src="https://example.com/a.png"></div>
            <img class="avatar" src="https://example.com/b.png">
            <img class="wide-icon" src="https://example.com/c.png">
        </article></body></html>"#;

        let out = normalize_layout_html(html);
        let parsed = Html::parse_document(&out);
        let find_img = |src: &str| {
            parsed
                .select(&IMG_SEL)
                .find(|el| el.value().attr("src") == Some(src))
                .unwrap_or_else(|| panic!("missing img {src} in: {out}"))
        };

        let a = find_img("https://example.com/a.png");
        assert_eq!(a.value().attr("width"), None);
        assert_eq!(a.value().attr("height"), None);
        assert_eq!(a.value().attr("data-papr-img-role"), None);

        let b = find_img("https://example.com/b.png");
        assert_eq!(b.value().attr("width"), None);
        assert_eq!(b.value().attr("height"), None);
        assert_eq!(b.value().attr("data-papr-img-role"), None);

        let c = find_img("https://example.com/c.png");
        assert_eq!(c.value().attr("width"), None);
        assert_eq!(c.value().attr("height"), None);
        assert_eq!(c.value().attr("data-papr-img-role"), None);
    }
}

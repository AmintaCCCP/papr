//! Academic & technical content preservation:
//! 1. **Formula preservation/conversion**: Converts KaTeX (`.katex` /
//!    `.katex-display`), MathJax v2 (`script[type^="math/tex"]`), MathJax v3
//!    (`<mjx-container>`), and MathML (`<math>` with `<annotation
//!    encoding="application/x-tex">`, `alttext`, or structural MathML) into
//!    clean LaTeX delimiters (`$$...$$` for display, `\(...\)` for inline) that
//!    survive `dom_smoothie` and `sanitize::sanitize` and render cleanly in
//!    Papr's existing KaTeX pipeline (`src/lib/richRender.ts`).
//! 2. **Footnote / endnote pairing**: Extracts footnote definitions (`fn:`,
//!    `role="doc-endnote"`, `section.footnotes`, etc.) before Readability runs
//!    and re-attaches them if Readability strips the footnotes section,
//!    preserving readable reference pairing.

use crate::sanitize::escape_html;
use ego_tree::NodeRef;
use regex::Regex;
use scraper::node::Node;
use scraper::{ElementRef, Html, Selector};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

static KATEX_DISPLAY_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(".katex-display").expect("valid selector"));
static KATEX_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse(".katex").expect("valid selector"));
static ANNOTATION_TEX_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(r#"annotation[encoding="application/x-tex"], annotation[encoding="application/tex"], annotation[encoding="text/x-latex"]"#)
        .expect("valid selector")
});
static MATH_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("math").expect("valid selector"));
static MJX_CONTAINER_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("mjx-container").expect("valid selector"));

static MATHJAX_SCRIPT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<script\b[^>]*\btype\s*=\s*(?:"(math/tex[^"]*)"|'(math/tex[^']*)')[^>]*>([\s\S]*?)</script>"#)
        .expect("valid mathjax script regex")
});

static MATHJAX_NOISE_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(".MathJax_Preview, .MathJax_Display, .MathJax, .MJX_Assistive_MathML")
        .expect("valid mathjax noise selector")
});

static FOOTNOTE_CONTAINER_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(
        r#"section.footnotes, div.footnotes, ol.footnotes, section[role="doc-endnotes"], div[role="doc-endnotes"], [data-footnotes]"#,
    )
    .expect("valid footnote container selector")
});

static FOOTNOTE_ITEM_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(
        r#"li[id^="fn"], li[id^="footnote"], li[id^="endnote"], li[id^="note-"], li[role="doc-endnote"], div[role="doc-endnote"], aside[role="doc-footnote"]"#,
    )
    .expect("valid footnote item selector")
});

static FOOTNOTE_REF_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(
        r##"a[role="doc-noteref"], a[id^="fnref"], sup[id^="fnref"] a, a[href^="#fn"], a[href^="#footnote"], a[href^="#endnote"], a[href^="#note-"]"##,
    )
    .expect("valid footnote ref selector")
});

static LI_SEL: LazyLock<Selector> = LazyLock::new(|| Selector::parse("li").expect("valid li"));

/// A captured footnote / endnote entry extracted from the source document
/// before `dom_smoothie` runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FootnoteEntry {
    /// Target ID without leading `#` (e.g. `fn:1`, `fn-1`, `footnote-2`).
    pub id: String,
    /// Display label (e.g. `1`, `2`, `note-a`).
    pub label: String,
    /// Inner HTML of the footnote body (with redundant back-link noise trimmed).
    pub body_html: String,
    /// Plain text preview used to detect whether Readability already kept it.
    pub plain_text: String,
}

/// Convert KaTeX, MathJax (v2 & v3), and MathML elements into clean LaTeX
/// markup (`$$...$$` for display math, `\(...\)` for inline math) before
/// `dom_smoothie` runs.
pub fn normalize_math_html(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    if !lower.contains("katex")
        && !lower.contains("math/tex")
        && !lower.contains("mjx-container")
        && !lower.contains("<math")
    {
        return html.to_string();
    }

    let mut out = html.to_string();

    // 1. MathJax v2 `<script type="math/tex">...</script>` (must run before
    //    `dom_smoothie` strips all `<script>` tags). Also remove duplicate
    //    `.MathJax_Preview` / `.MathJax` / `.MathJax_Display` sibling spans.
    if lower.contains("math/tex") {
        out = replace_selector_matches(&out, &MATHJAX_NOISE_SEL, |_| Some(String::new()));
        out = MATHJAX_SCRIPT_RE
            .replace_all(&out, |caps: &regex::Captures| {
                let kind = caps
                    .get(1)
                    .or_else(|| caps.get(2))
                    .map(|m| m.as_str())
                    .unwrap_or("");
                let tex = caps.get(3).map(|m| m.as_str()).unwrap_or("").trim();
                if tex.is_empty() {
                    return String::new();
                }
                let is_display = kind.to_ascii_lowercase().contains("mode=display");
                render_tex_html(tex, is_display)
            })
            .into_owned();
    }

    // 2. KaTeX blocks (`.katex-display` first, then inline `.katex`).
    if out.to_ascii_lowercase().contains("katex") {
        out = replace_selector_matches(&out, &KATEX_DISPLAY_SEL, |el| {
            let tex = extract_tex_from_element(el)?;
            Some(render_tex_html(&tex, true))
        });
        out = replace_selector_matches(&out, &KATEX_SEL, |el| {
            let tex = extract_tex_from_element(el)?;
            Some(render_tex_html(&tex, false))
        });
    }

    // 3. MathJax v3 `<mjx-container>`.
    if out.to_ascii_lowercase().contains("mjx-container") {
        out = replace_selector_matches(&out, &MJX_CONTAINER_SEL, |el| {
            let is_display = el
                .value()
                .attr("display")
                .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
            let tex = extract_tex_from_element(el).or_else(|| {
                el.value()
                    .attr("aria-label")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })?;
            Some(render_tex_html(&tex, is_display))
        });
    }

    // 4. Standalone MathML `<math>` elements (Wikipedia, arXiv HTML5 / LaTeXML).
    if out.to_ascii_lowercase().contains("<math") {
        out = replace_selector_matches(&out, &MATH_SEL, |el| {
            let is_display = el
                .value()
                .attr("display")
                .is_some_and(|v| v.eq_ignore_ascii_case("block"));
            let tex = extract_tex_from_math(el)?;
            Some(render_tex_html(&tex, is_display))
        });
    }

    out
}

fn render_tex_html(tex: &str, display: bool) -> String {
    let trimmed = tex.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let escaped = escape_html(trimmed);
    if display {
        format!("<p>$${escaped}$$</p>")
    } else {
        format!("<span>\\({escaped}\\)</span>")
    }
}

fn extract_tex_from_element(el: ElementRef<'_>) -> Option<String> {
    if let Some(ann) = el.select(&ANNOTATION_TEX_SEL).next() {
        let tex: String = ann.text().collect();
        let trimmed = tex.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(math_el) = el.select(&MATH_SEL).next() {
        return extract_tex_from_math(math_el);
    }
    None
}

fn extract_tex_from_math(math_el: ElementRef<'_>) -> Option<String> {
    // 1. Prefer explicit TeX `<annotation encoding="application/x-tex">`.
    if let Some(ann) = math_el.select(&ANNOTATION_TEX_SEL).next() {
        let tex: String = ann.text().collect();
        let trimmed = tex.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    // 2. arXiv / LaTeXML `alttext="..."` attribute on `<math>`.
    if let Some(alt) = math_el.value().attr("alttext") {
        let trimmed = alt.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    // 3. Structural MathML -> LaTeX conversion fallback.
    let converted = mathml_node_to_latex(*math_el.deref_node());
    let trimmed = converted.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

trait DerefNode<'a> {
    fn deref_node(&self) -> &NodeRef<'a, Node>;
}

impl<'a> DerefNode<'a> for ElementRef<'a> {
    fn deref_node(&self) -> &NodeRef<'a, Node> {
        self
    }
}

/// Convert common Presentation MathML elements into clean LaTeX.
fn mathml_node_to_latex(node: NodeRef<'_, Node>) -> String {
    match node.value() {
        Node::Text(t) => t.trim().to_string(),
        Node::Element(el) => {
            let tag = el.name();
            let children: Vec<NodeRef<'_, Node>> = node
                .children()
                .filter(|c| match c.value() {
                    Node::Element(_) => true,
                    Node::Text(t) => !t.trim().is_empty(),
                    _ => false,
                })
                .collect();

            match tag {
                "annotation" | "annotation-xml" => String::new(),
                "mi" | "mn" | "mo" | "mtext" | "ms" => {
                    let raw: String = node
                        .children()
                        .filter_map(|c| c.value().as_text().map(|t| t.text.as_ref()))
                        .collect();
                    let trimmed = raw.trim();
                    if tag == "mtext" && !trimmed.is_empty() {
                        format!(r"\text{{{trimmed}}}")
                    } else {
                        map_math_symbol(trimmed)
                    }
                }
                "mfrac" if children.len() >= 2 => {
                    let num = mathml_node_to_latex(children[0]);
                    let den = mathml_node_to_latex(children[1]);
                    format!(r"\frac{{{num}}}{{{den}}}")
                }
                "msup" if children.len() >= 2 => {
                    let base = mathml_node_to_latex(children[0]);
                    let sup = mathml_node_to_latex(children[1]);
                    format!("{base}^{{{sup}}}")
                }
                "msub" if children.len() >= 2 => {
                    let base = mathml_node_to_latex(children[0]);
                    let sub = mathml_node_to_latex(children[1]);
                    format!("{base}_{{{sub}}}")
                }
                "msubsup" if children.len() >= 3 => {
                    let base = mathml_node_to_latex(children[0]);
                    let sub = mathml_node_to_latex(children[1]);
                    let sup = mathml_node_to_latex(children[2]);
                    format!("{base}_{{{sub}}}^{{{sup}}}")
                }
                "msqrt" => {
                    let inner: String = children.into_iter().map(mathml_node_to_latex).collect();
                    format!(r"\sqrt{{{inner}}}")
                }
                "mroot" if children.len() >= 2 => {
                    let inner = mathml_node_to_latex(children[0]);
                    let idx = mathml_node_to_latex(children[1]);
                    format!(r"\sqrt[{idx}]{{{inner}}}")
                }
                "mover" if children.len() >= 2 => {
                    let base = mathml_node_to_latex(children[0]);
                    let over = mathml_node_to_latex(children[1]);
                    if over == "¯" || over == "-" {
                        format!(r"\overline{{{base}}}")
                    } else if over == "^" || over == "ˆ" {
                        format!(r"\hat{{{base}}}")
                    } else {
                        format!(r"\overset{{{over}}}{{{base}}}")
                    }
                }
                "munder" if children.len() >= 2 => {
                    let base = mathml_node_to_latex(children[0]);
                    let under = mathml_node_to_latex(children[1]);
                    format!(r"\underset{{{under}}}{{{base}}}")
                }
                "munderover" if children.len() >= 3 => {
                    let base = mathml_node_to_latex(children[0]);
                    let under = mathml_node_to_latex(children[1]);
                    let over = mathml_node_to_latex(children[2]);
                    format!("{base}_{{{under}}}^{{{over}}}")
                }
                "semantics" => {
                    // Render the first non-annotation child.
                    children
                        .into_iter()
                        .find(|c| {
                            c.value().as_element().is_none_or(|e| {
                                e.name() != "annotation" && e.name() != "annotation-xml"
                            })
                        })
                        .map(mathml_node_to_latex)
                        .unwrap_or_default()
                }
                _ => children
                    .into_iter()
                    .map(mathml_node_to_latex)
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" "),
            }
        }
        _ => String::new(),
    }
}

fn map_math_symbol(s: &str) -> String {
    match s {
        "∑" => r"\sum".to_string(),
        "∫" => r"\int".to_string(),
        "∞" => r"\infty".to_string(),
        "±" => r"\pm".to_string(),
        "×" => r"\times".to_string(),
        "÷" => r"\div".to_string(),
        "≤" => r"\le".to_string(),
        "≥" => r"\ge".to_string(),
        "≠" => r"\ne".to_string(),
        "≈" => r"\approx".to_string(),
        "→" => r"\to".to_string(),
        "α" => r"\alpha".to_string(),
        "β" => r"\beta".to_string(),
        "γ" => r"\gamma".to_string(),
        "δ" => r"\delta".to_string(),
        "λ" => r"\lambda".to_string(),
        "μ" => r"\mu".to_string(),
        "π" => r"\pi".to_string(),
        "σ" => r"\sigma".to_string(),
        "θ" => r"\theta".to_string(),
        "∂" => r"\partial".to_string(),
        _ => s.to_string(),
    }
}

/// Replace matched elements' exact `el.html()` substrings in `html` with the
/// replacement returned by `render`. Top-level matches only (skips nested
/// elements already covered by an outer match).
fn replace_selector_matches<F>(html: &str, selector: &Selector, render: F) -> String
where
    F: Fn(ElementRef<'_>) -> Option<String>,
{
    let doc = Html::parse_document(html);
    let mut replacements: Vec<(String, String)> = Vec::new();
    let mut seen_raw: HashSet<String> = HashSet::new();

    for el in doc.select(selector) {
        let raw = el.html();
        if raw.is_empty() || !seen_raw.insert(raw.clone()) {
            continue;
        }
        if let Some(rep) = render(el) {
            replacements.push((raw, rep));
        }
    }

    if replacements.is_empty() {
        return html.to_string();
    }

    // Replace longest snippets first so outer wrappers (like `.katex-display`)
    // replace before any inner `.katex` substring.
    replacements.sort_by_key(|a| std::cmp::Reverse(a.0.len()));

    let mut out = html.to_string();
    for (raw, rep) in replacements {
        if out.contains(&raw) {
            out = out.replace(&raw, &rep);
        }
    }
    out
}

/// Extract footnote/endnote definitions from the raw document before
/// `dom_smoothie` runs so we can preserve them if Readability strips the
/// bottom footnotes section.
pub fn extract_footnotes(html: &str) -> Vec<FootnoteEntry> {
    let lower = html.to_ascii_lowercase();
    if !lower.contains("footnote")
        && !lower.contains("endnote")
        && !lower.contains("doc-noteref")
        && !lower.contains("doc-endnote")
        && !lower.contains("fn:")
        && !lower.contains("fn-")
        && !lower.contains("fn1")
        && !lower.contains("fnref")
    {
        return Vec::new();
    }

    let doc = Html::parse_document(html);

    // 1. Collect footnote reference labels from the article body (href="#id" -> label).
    let mut ref_labels: HashMap<String, String> = HashMap::new();
    for a in doc.select(&FOOTNOTE_REF_SEL) {
        let Some(href) = a.value().attr("href") else {
            continue;
        };
        let Some(target) = href.trim().strip_prefix('#') else {
            continue;
        };
        if target.is_empty() {
            continue;
        }
        let label_text: String = a.text().collect();
        let label = label_text
            .trim()
            .trim_matches(|c| matches!(c, '[' | ']' | '(' | ')'))
            .to_string();
        if !label.is_empty() {
            ref_labels.entry(target.to_string()).or_insert(label);
        }
    }

    // 2. Collect footnote definition items from explicit containers first,
    //    then standalone `li[id^="fn"]` / `[role="doc-endnote"]` elements.
    let mut entries: Vec<FootnoteEntry> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();

    let mut push_item = |el: ElementRef<'_>| {
        let next_idx = entries.len() + 1;
        let id = el
            .value()
            .attr("id")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("fn-{next_idx}"));
        if !seen_ids.insert(id.clone()) {
            return;
        }
        let plain: String = el
            .text()
            .collect::<Vec<_>>()
            .join(" ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let plain_clean = plain
            .trim_end_matches(['↩', '↵', '↑', '⌃', ' ', '\u{fe0e}'])
            .trim()
            .to_string();
        if plain_clean.is_empty() {
            return;
        }
        let label = ref_labels
            .get(&id)
            .cloned()
            .unwrap_or_else(|| derive_footnote_label(&id, next_idx));
        entries.push(FootnoteEntry {
            id,
            label,
            body_html: el.inner_html(),
            plain_text: plain_clean,
        });
    };

    for container in doc.select(&FOOTNOTE_CONTAINER_SEL) {
        for li in container.select(&LI_SEL) {
            push_item(li);
        }
    }
    for item in doc.select(&FOOTNOTE_ITEM_SEL) {
        push_item(item);
    }

    entries
}

fn derive_footnote_label(id: &str, fallback_index: usize) -> String {
    for prefix in [
        "fn:",
        "fn-",
        "footnote:",
        "footnote-",
        "endnote:",
        "endnote-",
        "note-",
        "fn",
    ] {
        if let Some(rest) = id.strip_prefix(prefix) {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    fallback_index.to_string()
}

/// Ensure extracted footnotes are preserved in `extracted_html`. If
/// `dom_smoothie` stripped the footnotes section, append a clean, readable
/// footnotes list paired with the in-text footnote references.
pub fn reattach_missing_footnotes(extracted_html: &str, footnotes: &[FootnoteEntry]) -> String {
    if footnotes.is_empty() {
        return extracted_html.to_string();
    }

    let extracted_text = crate::sanitize::html_to_text(extracted_html);
    let missing: Vec<&FootnoteEntry> = footnotes
        .iter()
        .filter(|fn_entry| {
            // Check whether a distinctive prefix of the footnote text already
            // survived inside the extracted article body.
            let probe: String = fn_entry.plain_text.chars().take(48).collect();
            !probe.is_empty() && !extracted_text.contains(&probe)
        })
        .collect();

    if missing.is_empty() {
        return extracted_html.to_string();
    }

    let mut out = String::with_capacity(extracted_html.len() + missing.len() * 128);
    out.push_str(extracted_html);
    out.push_str("\n<hr>\n<div>\n<ol>\n");
    for entry in missing {
        out.push_str("<li>");
        out.push_str("<sup>[");
        out.push_str(&escape_html(&entry.label));
        out.push_str("]</sup> ");
        out.push_str(entry.body_html.trim());
        out.push_str("</li>\n");
    }
    out.push_str("</ol>\n</div>");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_katex_inline_and_display_to_clean_latex() {
        let html = r#"<p>Inline <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math></span><span class="katex-html">E=mc2</span></span> and display:</p>
<div class="katex-display"><span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">\int_0^\infty e^{-x^2} dx = \frac{\sqrt{\pi}}{2}</annotation></semantics></math></span><span class="katex-html">rendered</span></span></div>"#;

        let out = normalize_math_html(html);
        assert!(out.contains(r"\(E = mc^2\)"), "inline katex missing: {out}");
        assert!(
            out.contains(r"$$\int_0^\infty e^{-x^2} dx = \frac{\sqrt{\pi}}{2}$$"),
            "display katex missing: {out}"
        );
        assert!(
            !out.contains("katex-html"),
            "duplicate katex-html should be stripped: {out}"
        );
    }

    #[test]
    fn converts_mathjax_v2_scripts_and_strips_preview_noise() {
        let html = r#"<p>Formula: <span class="MathJax_Preview">x &lt; y</span><span class="MathJax">x&lt;y</span><script type="math/tex">x < y</script></p>
<div class="MathJax_Display">noise</div><script type="math/tex; mode=display">\sum_{i=1}^n i</script>"#;

        let out = normalize_math_html(html);
        assert!(
            out.contains(r"\(x &lt; y\)"),
            "inline mathjax should escape < safely: {out}"
        );
        assert!(
            out.contains(r"$$\sum_{i=1}^n i$$"),
            "display mathjax missing: {out}"
        );
        assert!(
            !out.contains("MathJax_Preview"),
            "MathJax_Preview should be stripped: {out}"
        );
    }

    #[test]
    fn strips_nested_span_mathjax_v2_noise_without_dangling_tags() {
        let html = r#"<p>Einstein: <span class="MathJax"><span class="math"><span>x</span></span></span><script type="math/tex">E=mc^2</script></p>"#;

        let out = normalize_math_html(html);
        assert!(
            out.contains(r"\(E=mc^2\)"),
            "inline mathjax formula should be preserved: {out}"
        );
        assert!(
            !out.contains("MathJax"),
            "MathJax wrapper should be stripped: {out}"
        );
        assert!(
            !out.contains("<span>x</span>") && !out.contains(">x<"),
            "nested MathJax span text artifact should not remain: {out}"
        );
        assert_eq!(
            out, r#"<p>Einstein: <span>\(E=mc^2\)</span></p>"#,
            "no dangling closing </span> tags or fragments should remain"
        );
    }

    #[test]
    fn converts_mathjax_v3_and_raw_mathml() {
        let html = r#"<mjx-container display="true"><mjx-assistive-mml><math><mfrac><mi>a</mi><mi>b</mi></mfrac></math></mjx-assistive-mml></mjx-container>
<p>And arXiv alttext: <math alttext="a^2 + b^2 = c^2"><msup><mi>a</mi><mn>2</mn></msup></math></p>"#;

        let out = normalize_math_html(html);
        assert!(
            out.contains(r"$$\frac{a}{b}$$"),
            "mjx-container mathml conversion failed: {out}"
        );
        assert!(
            out.contains(r"\(a^2 + b^2 = c^2\)"),
            "math alttext conversion failed: {out}"
        );
    }

    #[test]
    fn extracts_and_reattaches_stripped_footnotes() {
        let raw = r##"<html><body>
<article>
  <p>Main claim with citation<sup id="fnref:1"><a href="#fn:1" role="doc-noteref">1</a></sup>.</p>
</article>
<section class="footnotes" role="doc-endnotes">
  <ol>
    <li id="fn:1" role="doc-endnote"><p>Primary academic source details for claim one. <a href="#fnref:1">↩</a></p></li>
  </ol>
</section>
</body></html>"##;

        let footnotes = extract_footnotes(raw);
        assert_eq!(footnotes.len(), 1);
        assert_eq!(footnotes[0].id, "fn:1");
        assert_eq!(footnotes[0].label, "1");

        // Simulate dom_smoothie stripping the <section class="footnotes">.
        let stripped = r##"<article><p>Main claim with citation<sup><a href="#fn:1">1</a></sup>.</p></article>"##;
        let restored = reattach_missing_footnotes(stripped, &footnotes);
        assert!(
            restored.contains("Primary academic source details for claim one."),
            "footnote should be reattached: {restored}"
        );
        assert!(restored.contains("<sup>[1]</sup>"));

        // Calling again on already-restored HTML must not duplicate footnotes.
        let restored_twice = reattach_missing_footnotes(&restored, &footnotes);
        assert_eq!(
            restored_twice
                .matches("Primary academic source details")
                .count(),
            1
        );
    }
}

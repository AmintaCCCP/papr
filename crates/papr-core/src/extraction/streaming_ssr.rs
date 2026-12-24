//! React 18+ / Next.js App Router streaming SSR reconstruction without JS
//! execution.
//!
//! React's `renderToReadableStream` / Next.js App Router emits Suspense
//! boundaries as placeholder `<template id="B:0"></template>` markers (optionally
//! followed by fallback skeleton nodes up to `<!--/$-->`), then streams the real
//! HTML later in the document inside hidden containers (`<div hidden id="S:0">`
//! or `<div hidden id="P:0">`) paired with inline `$RC("B:0","S:0")` script
//! calls. Without replaying those swaps, static HTML extractors like
//! `dom_smoothie` see only loading spinners or empty placeholders.
//!
//! This module deterministically parses `$RC(...)` mappings (with a `B:N` ->
//! `S:N` / `P:N` fallback), extracts the hidden content blocks, and splices them
//! into their corresponding boundary positions before Readability runs.

use regex::Regex;
use scraper::{Html, Selector};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

static RC_CALL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"\$R[CX]\(\s*["']((?:B|P|S):[^"']+)["']\s*,\s*["']((?:S|P):[^"']+)["'](?:\s*,[^)]*)?\)"#,
    )
    .expect("valid $RC regex")
});

static TEMPLATE_OPEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<template\b[^>]*\bid\s*=\s*(?:"((?:B|P):[^"]+)"|'((?:B|P):[^']+)')[^>]*>"#)
        .expect("valid template regex")
});

static HIDDEN_DIV_SEL: LazyLock<Selector> = LazyLock::new(|| {
    Selector::parse(r#"div[hidden][id^="S:"], div[hidden][id^="P:"]"#)
        .expect("valid hidden div selector")
});

static SCRIPT_SEL: LazyLock<Selector> =
    LazyLock::new(|| Selector::parse("script").expect("valid script selector"));

/// Maximum number of reconstruction passes (handles nested Suspense boundaries
/// where an outer `S:0` block contains an inner `<template id="B:1">`).
const MAX_PASSES: usize = 16;

/// Fast check: skip parsing completely on pages with no React streaming markers.
fn has_streaming_markers(html: &str) -> bool {
    (html.contains("id=\"B:")
        || html.contains("id='B:")
        || html.contains("id=\"S:")
        || html.contains("id='S:")
        || html.contains("$RC("))
        && (html.contains("<template") || html.contains("hidden"))
}

/// Reconstruct React 18+ / Next.js App Router streaming SSR HTML into a single
/// static DOM string before Readability extraction.
///
/// Returns the input unchanged if no streaming Suspense boundaries are present.
pub fn reconstruct_streaming_ssr(html: &str) -> String {
    if !has_streaming_markers(html) {
        return html.to_string();
    }

    let doc = Html::parse_document(html);

    // 1. Collect all hidden `S:*` / `P:*` content blocks by id.
    let mut blocks: HashMap<String, String> = HashMap::new();
    for el in doc.select(&HIDDEN_DIV_SEL) {
        if let Some(id) = el.value().attr("id") {
            blocks.insert(id.to_string(), el.inner_html());
        }
    }
    if blocks.is_empty() {
        return html.to_string();
    }

    // 2. Collect explicit `$RC("B:0","S:0")` mappings from inline scripts.
    let mut mappings: HashMap<String, String> = HashMap::new();
    for script in doc.select(&SCRIPT_SEL) {
        let text: String = script.text().collect();
        if !text.contains("$RC") && !text.contains("$RX") {
            continue;
        }
        for cap in RC_CALL_RE.captures_iter(&text) {
            if let (Some(boundary), Some(source)) = (cap.get(1), cap.get(2)) {
                mappings.insert(boundary.as_str().to_string(), source.as_str().to_string());
            }
        }
    }

    // 3. Iteratively splice hidden blocks into `<template id="B:...">` boundaries.
    let mut current = html.to_string();
    let mut consumed_sources: HashSet<String> = HashSet::new();

    for _ in 0..MAX_PASSES {
        let Some((next, pass_consumed)) = splice_one_pass(&current, &mappings, &blocks) else {
            break;
        };
        consumed_sources.extend(pass_consumed);
        current = next;
    }

    if consumed_sources.is_empty() {
        return html.to_string();
    }

    // 4. Remove the original `<div hidden id="S:...">...</div>` containers whose
    //    contents have been spliced in so Readability never sees duplicates.
    strip_consumed_hidden_divs(&current, &consumed_sources)
}

/// Replace all resolvable `<template id="B:...">` boundaries in a single pass.
/// Returns `None` if nothing changed.
fn splice_one_pass(
    html: &str,
    mappings: &HashMap<String, String>,
    blocks: &HashMap<String, String>,
) -> Option<(String, Vec<String>)> {
    let mut out = String::with_capacity(html.len());
    let mut last_end = 0usize;
    let mut consumed = Vec::new();

    let mut search_from = 0usize;
    while let Some(cap) = TEMPLATE_OPEN_RE.captures_at(html, search_from) {
        let full = cap.get(0)?;
        let start = full.start();
        let after_open = full.end();
        let boundary_id = cap
            .get(1)
            .or_else(|| cap.get(2))
            .map(|m| m.as_str())
            .unwrap_or("");

        // Find the matching `</template>` end tag.
        let template_close_rel = find_ci(&html[after_open..], "</template>");
        let Some(rel_close) = template_close_rel else {
            search_from = after_open;
            continue;
        };
        let after_template = after_open + rel_close + "</template>".len();

        // Resolve the target hidden block id: explicit `$RC` mapping first,
        // otherwise `B:<suffix>` -> `S:<suffix>` or `P:<suffix>`.
        let target_id = mappings.get(boundary_id).cloned().or_else(|| {
            let suffix = boundary_id.strip_prefix("B:")?;
            let s_id = format!("S:{suffix}");
            if blocks.contains_key(&s_id) {
                return Some(s_id);
            }
            let p_id = format!("P:{suffix}");
            if blocks.contains_key(&p_id) {
                return Some(p_id);
            }
            None
        });

        let Some(source_id) = target_id else {
            search_from = after_template;
            continue;
        };
        let Some(replacement_html) = blocks.get(&source_id) else {
            search_from = after_template;
            continue;
        };

        // React Suspense boundaries are bracketed by `<template id="B:x"></template>`
        // ... fallback nodes ... `<!--/$-->`. Consume the fallback up to `<!--/$-->`
        // (respecting nested `<!--$-->`/`<!--$?-->`/`<!--$!-->` markers).
        let replace_end = find_suspense_end(html, after_template).unwrap_or(after_template);

        out.push_str(&html[last_end..start]);
        out.push_str(replacement_html);
        last_end = replace_end;
        search_from = replace_end;
        consumed.push(source_id);
    }

    if consumed.is_empty() {
        return None;
    }
    out.push_str(&html[last_end..]);
    Some((out, consumed))
}

/// Find the end byte offset right after the matching `<!--/$-->` closing comment
/// for a Suspense boundary starting at `start_pos`. Returns `None` if no closing
/// marker exists before the end of the document or a parent closing tag.
fn find_suspense_end(html: &str, start_pos: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut i = start_pos;
    let mut depth: usize = 0;

    while i + 4 <= bytes.len() {
        if bytes[i] == b'<' && bytes[i + 1] == b'!' && bytes[i + 2] == b'-' && bytes[i + 3] == b'-'
        {
            let rest = &html[i..];
            if rest.starts_with("<!--/$-->") {
                if depth == 0 {
                    return Some(i + "<!--/$-->".len());
                }
                depth -= 1;
                i += "<!--/$-->".len();
                continue;
            }
            if rest.starts_with("<!--$-->")
                || rest.starts_with("<!--$?-->")
                || rest.starts_with("<!--$!-->")
            {
                depth += 1;
                if let Some(end_c) = rest.find("-->") {
                    i += end_c + 3;
                    continue;
                }
            }
        }
        i += 1;
    }
    None
}

/// Remove `<div hidden id="S:...">...</div>` containers whose IDs were spliced
/// into Suspense boundaries, balancing nested `<div>` tags.
fn strip_consumed_hidden_divs(html: &str, consumed: &HashSet<String>) -> String {
    let mut result = html.to_string();
    for id in consumed {
        result = strip_single_div_by_id(&result, id);
    }
    result
}

fn strip_single_div_by_id(html: &str, id: &str) -> String {
    let pattern_dq = format!(r#"id="{id}""#);
    let pattern_sq = format!(r#"id='{id}'"#);

    let mut out = String::with_capacity(html.len());
    let mut cursor = 0usize;

    while cursor < html.len() {
        let rest = &html[cursor..];
        let found_rel = rest
            .find(&pattern_dq)
            .into_iter()
            .chain(rest.find(&pattern_sq))
            .min();
        let Some(rel) = found_rel else {
            out.push_str(rest);
            break;
        };
        let attr_pos = cursor + rel;

        // Walk back to the `<div` opening tag containing this `id="..."`.
        let Some(tag_start) = html[cursor..attr_pos].rfind('<').map(|p| cursor + p) else {
            out.push_str(&html[cursor..attr_pos + 1]);
            cursor = attr_pos + 1;
            continue;
        };
        let tag_slice = &html[tag_start..];
        let is_div = tag_slice
            .as_bytes()
            .get(..4)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"<div"))
            && tag_slice
                .as_bytes()
                .get(4)
                .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>');
        let Some(open_end_rel) = tag_slice.find('>') else {
            out.push_str(&html[cursor..]);
            break;
        };
        let open_tag = &tag_slice[..=open_end_rel];
        let is_hidden = open_tag.to_ascii_lowercase().contains("hidden");

        if !is_div || !is_hidden {
            out.push_str(&html[cursor..tag_start + open_end_rel + 1]);
            cursor = tag_start + open_end_rel + 1;
            continue;
        }

        // Balance nested `<div ...>` and `</div>` tags to find the matching close.
        let content_start = tag_start + open_end_rel + 1;
        let Some(close_end) = find_matching_div_close(html, content_start) else {
            out.push_str(&html[cursor..]);
            break;
        };

        out.push_str(&html[cursor..tag_start]);
        cursor = close_end;
    }

    out
}

fn find_matching_div_close(html: &str, start: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut i = start;
    let mut depth = 1usize;

    while i < bytes.len() {
        if bytes[i] == b'<' {
            let rest = &html[i..];
            if rest
                .as_bytes()
                .get(..6)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"</div>"))
            {
                depth -= 1;
                i += 6;
                if depth == 0 {
                    return Some(i);
                }
                continue;
            }
            if rest
                .as_bytes()
                .get(..4)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"<div"))
                && rest
                    .as_bytes()
                    .get(4)
                    .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
            {
                if let Some(gt) = rest.find('>') {
                    if !rest[..gt].trim_end().ends_with('/') {
                        depth += 1;
                    }
                    i += gt + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    None
}

fn find_ci(haystack: &str, needle_lower: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle_lower.as_bytes();
    if n.is_empty() || n.len() > h.len() {
        return None;
    }
    h.windows(n.len()).position(|w| w.eq_ignore_ascii_case(n))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconstructs_react_18_suspense_boundary_with_rc_script() {
        let html = r#"<!doctype html>
<html><body>
<main>
  <!--$?--><template id="B:0"></template><div class="spinner">Loading...</div><!--/$-->
</main>
<div hidden id="S:0"><article><h1>Streamed Title</h1><p>This is the real streamed body paragraph.</p></article></div>
<script>$RC("B:0","S:0")</script>
</body></html>"#;

        let out = reconstruct_streaming_ssr(html);
        assert!(out.contains("Streamed Title"), "missing title: {out}");
        assert!(
            out.contains("real streamed body paragraph"),
            "missing body: {out}"
        );
        assert!(
            !out.contains("Loading..."),
            "fallback spinner should be replaced: {out}"
        );
        assert!(
            !out.contains(r#"id="S:0""#),
            "hidden S:0 container should be removed: {out}"
        );
    }

    #[test]
    fn reconstructs_nested_streaming_boundaries() {
        let html = r#"<html><body>
<main><!--$?--><template id="B:0"></template><p>Outer loading</p><!--/$--></main>
<div hidden id="S:0"><section><h2>Outer</h2><!--$?--><template id="B:1"></template><p>Inner loading</p><!--/$--></section></div>
<div hidden id="S:1"><p>Inner streamed content with details.</p></div>
<script>$RC("B:0","S:0");$RC('B:1', 'S:1');</script>
</body></html>"#;

        let out = reconstruct_streaming_ssr(html);
        assert!(out.contains("<h2>Outer</h2>"));
        assert!(out.contains("Inner streamed content with details."));
        assert!(!out.contains("Outer loading"));
        assert!(!out.contains("Inner loading"));
        assert!(!out.contains(r#"id="S:0""#));
        assert!(!out.contains(r#"id="S:1""#));
    }

    #[test]
    fn reconstructs_without_rc_script_using_id_suffix_fallback() {
        let html = r#"<html><body>
<main><template id="B:2"></template></main>
<div hidden id="P:2"><p>Fallback P-block content</p></div>
</body></html>"#;

        let out = reconstruct_streaming_ssr(html);
        assert!(out.contains("Fallback P-block content"));
        assert!(!out.contains(r#"id="P:2""#));
    }

    #[test]
    fn handles_multibyte_text_next_to_boundary_markup() {
        // `<é` is not 4 or 6 bytes at a char boundary; slicing the string by
        // length used to panic. Compare on bytes instead.
        let html = r#"<html><body>
<main><!--$?--><template id="B:0"></template><p>Loading</p><!--/$--></main>
<div hidden id="S:0"><p>x<ééé</p></div>
<script>$RC("B:0","S:0")</script>
</body></html>"#;

        let out = reconstruct_streaming_ssr(html);
        assert!(out.contains("ééé"), "missing multibyte content: {out}");
        assert!(!out.contains("Loading"));
    }

    #[test]
    fn leaves_non_streaming_pages_untouched() {
        let html = "<html><body><article><p>Plain static page</p></article></body></html>";
        assert_eq!(reconstruct_streaming_ssr(html), html);
    }
}

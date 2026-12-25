//! Full-text article translation. Splits an article body into batches of whole
//! top-level blocks, each translated by the cloud LLM (`ai::stream_chat`) with
//! the HTML structure preserved, then reassembled. The pure helpers here —
//! block chunking, prompt building, code-fence stripping — carry the logic worth
//! testing; the streaming/persistence glue lives in `commands::ai_translate`.

use crate::ai;
use crate::error::{AppError, AppResult};
use ego_tree::{NodeId, NodeRef};
use lol_html::html_content::ContentType;
use lol_html::{element, rewrite_str, RewriteStrSettings};
use reqwest::Client;
use scraper::node::Node;
use scraper::{ElementRef, Html, Selector};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Generic wrapper tags that carry no readable text of their own. A body that is
/// a single such container (the common "everything inside one `<div>`" feed
/// shape) is unwrapped so its children can be batched rather than translated as
/// one oversized block. Unwrapping is repeated for nested wrappers.
const UNWRAP_TAGS: &[&str] = &["div", "article", "section", "main"];

/// Content block tags that receive deterministic sequential block keys (`b0`,
/// `b1`, …) for block-aligned bilingual translation.
const TRANSLATABLE_BLOCK_TAGS: &[&str] = &[
    "p",
    "li",
    "blockquote",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "figcaption",
];

/// One translatable content block extracted from an article body with its
/// deterministic sequential key (`b0`, `b1`, …).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexedBlock {
    pub key: String,
    pub html: String,
}

/// One batch of indexed blocks grouped under the engine's byte budget.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockBatch {
    pub blocks: Vec<IndexedBlock>,
}

/// Result of translating one [`BlockBatch`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlockBatchTranslation {
    /// Every block in the batch came back aligned to its source key.
    Aligned(Vec<(String, String)>),
    /// The LLM dropped, reordered, or merged block markers for this batch;
    /// carries the marker-stripped raw batch HTML so the caller can sanitize
    /// and render it cleanly without misaligning subsequent batches.
    Fallback(String),
}

/// The human-readable name for a UI/target language code, as used in the
/// translation instruction. Anything unrecognised falls back to English.
pub fn language_name(code: &str) -> &'static str {
    match code {
        "zh" => "Simplified Chinese",
        "ja" => "Japanese",
        _ => "English",
    }
}

/// True when `html` is a parser-rendered tweet card. The `x-tweet-body` class
/// is proof enough: the feed sanitizer strips every `class` attribute, so only
/// the built-in parsers can put it in an article body.
pub fn is_tweet_card(html: &str) -> bool {
    let doc = Html::parse_fragment(html);
    tweet_body_selector()
        .ok()
        .is_some_and(|sel| doc.select(&sel).next().is_some())
}

fn tweet_body_selector() -> Result<Selector, scraper::error::SelectorErrorKind<'static>> {
    Selector::parse(".x-tweet-body")
}

/// The bodies of a tweet card, in document order — the only part worth
/// translating. A card's chrome (author name, handle, date, the `RT` marker)
/// is metadata: sending it to an engine both wastes the request and produces a
/// "translated" author name, so it is never part of a batch.
pub fn tweet_body_batches(html: &str) -> Vec<String> {
    let doc = Html::parse_fragment(html);
    let Ok(sel) = tweet_body_selector() else {
        return Vec::new();
    };
    doc.select(&sel).map(|body| body.inner_html()).collect()
}

/// Put translated bodies back into the card, leaving every other node — the
/// author head, the card and quote wrappers, all `x-*` classes — exactly as the
/// parser rendered it. Bodies are matched by document order; a translation list
/// shorter than the body count leaves the remaining bodies in their source
/// language rather than corrupting the card.
pub fn splice_tweet_bodies(html: &str, translated: &[String]) -> String {
    let next = std::cell::Cell::new(0usize);
    let rewritten = rewrite_str(
        html,
        RewriteStrSettings {
            element_content_handlers: vec![element!(".x-tweet-body", |el| {
                let index = next.get();
                next.set(index + 1);
                if let Some(replacement) = translated.get(index) {
                    // `ContentType::Html` is right here: the replacement is the
                    // sanitized output of an engine, i.e. markup, not text.
                    el.set_inner_content(replacement, ContentType::Html);
                }
                Ok(())
            })],
            ..RewriteStrSettings::default()
        },
    );
    rewritten.unwrap_or_else(|_| html.to_string())
}

/// Build the system prompt instructing the model to translate one batch of HTML
/// into `target` while leaving the markup intact.
pub fn translate_system_prompt(target: &str) -> String {
    format!(
        "You are a professional translator. Translate the text content of the \
         HTML fragment into {target}.\n\n\
         Rules:\n\
         - Preserve every HTML tag, attribute, and the overall structure exactly.\n\
         - Translate only human-readable text; do not translate code or URLs.\n\
         - Keep images, links, and all other markup intact.\n\
         - Output only the translated HTML fragment: no preamble, no code fences."
    )
}

/// Build the system prompt instructing the model to translate a batch of
/// marker-delimited HTML blocks (`<!-- papr-block:b0 --> ... <!-- /papr-block:b0 -->`)
/// while preserving every marker in exact order for bilingual alignment.
pub fn translate_blocks_system_prompt(target: &str) -> String {
    format!(
        "You are a professional translator. Translate the text content of each \
         marked HTML block into {target}.\n\n\
         Rules:\n\
         - Keep every `<!-- papr-block:KEY -->` and `<!-- /papr-block:KEY -->` \
           marker verbatim and in the exact same order; never drop, merge, or rename them.\n\
         - Preserve every HTML tag, attribute, and inline markup inside each block.\n\
         - Translate only human-readable text; do not translate code or URLs.\n\
         - Keep images, links, and all other markup intact.\n\
         - Output only the marked translated HTML blocks: no preamble, no code fences."
    )
}

/// Deterministic 64-bit FNV-1a hex hash of the source HTML, used to bind
/// SQLite block checkpoints to the exact source content they were translated
/// from.
pub fn source_content_hash(html: &str) -> String {
    const OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = OFFSET_BASIS;
    for byte in html.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(PRIME);
    }
    format!("{hash:016x}")
}

/// Unwrap repeated single generic container elements (`UNWRAP_TAGS`), matching
/// the exact traversal used by both `chunk_blocks` and the frontend bilingual
/// interleaver.
fn unwrapped_root_children<'a>(frag: &'a Html) -> Vec<NodeRef<'a, Node>> {
    let mut nodes: Vec<_> = frag.root_element().children().collect();
    loop {
        let elems: Vec<_> = nodes
            .iter()
            .filter(|n| n.value().as_element().is_some())
            .copied()
            .collect();
        match elems.as_slice() {
            [only] => match only.value().as_element() {
                Some(el) if UNWRAP_TAGS.contains(&el.name()) => {
                    nodes = only.children().collect();
                }
                _ => break,
            },
            _ => break,
        }
    }
    nodes
}

/// True when `node` contains at least one non-whitespace text node outside
/// `SKIP_TEXT_TAGS` (so bare images, empty paragraphs, and code-only blocks are
/// skipped).
fn node_has_translatable_text(node: NodeRef<'_, Node>) -> bool {
    for child in node.children() {
        match child.value() {
            Node::Text(t) => {
                if !t.trim().is_empty() {
                    return true;
                }
            }
            Node::Element(el)
                if !SKIP_TEXT_TAGS.contains(&el.name()) && node_has_translatable_text(child) =>
            {
                return true;
            }
            _ => {}
        }
    }
    false
}

/// Walk `nodes` in document order, collecting translatable content blocks
/// (`TRANSLATABLE_BLOCK_TAGS`) with deterministic sequential keys `b0`, `b1`, …
/// while skipping `SKIP_TEXT_TAGS` and media/code-only blocks.
fn collect_indexed_blocks(
    nodes: &[NodeRef<'_, Node>],
    next_idx: &mut usize,
    out: &mut Vec<IndexedBlock>,
) {
    for &node in nodes {
        let Some(el) = node.value().as_element() else {
            continue;
        };
        let tag = el.name();
        if SKIP_TEXT_TAGS.contains(&tag) {
            continue;
        }
        if TRANSLATABLE_BLOCK_TAGS.contains(&tag) {
            if node_has_translatable_text(node) {
                if let Some(el_ref) = ElementRef::wrap(node) {
                    let key = format!("b{}", *next_idx);
                    *next_idx += 1;
                    out.push(IndexedBlock {
                        key,
                        html: el_ref.html(),
                    });
                }
            }
            continue;
        }
        let children: Vec<_> = node.children().collect();
        if !children.is_empty() {
            collect_indexed_blocks(&children, next_idx, out);
        }
    }
}

/// Extract every translatable content block from `html` with deterministic
/// sequential keys (`b0`, `b1`, …). Code blocks (`SKIP_TEXT_TAGS`) and
/// media-only blocks (bare images) are skipped.
pub fn extract_translatable_blocks(html: &str) -> Vec<IndexedBlock> {
    let frag = Html::parse_fragment(html);
    let nodes = unwrapped_root_children(&frag);
    let mut next_idx = 0usize;
    let mut out = Vec::new();
    collect_indexed_blocks(&nodes, &mut next_idx, &mut out);
    out
}

/// Group translatable content blocks into batches under `budget` bytes,
/// preserving deterministic block keys across batches. A single oversized block
/// sits in its own batch rather than being split.
pub fn chunk_indexed_blocks(html: &str, budget: usize) -> Vec<BlockBatch> {
    let blocks = extract_translatable_blocks(html);
    let mut batches: Vec<BlockBatch> = Vec::new();
    let mut cur: Vec<IndexedBlock> = Vec::new();
    let mut cur_bytes = 0usize;
    for block in blocks {
        let len = block.html.len();
        if !cur.is_empty() && cur_bytes + len > budget {
            batches.push(BlockBatch {
                blocks: std::mem::take(&mut cur),
            });
            cur_bytes = 0;
        }
        cur_bytes += len;
        cur.push(block);
    }
    if !cur.is_empty() {
        batches.push(BlockBatch { blocks: cur });
    }
    batches
}

/// Serialize a batch of indexed blocks with explicit HTML comment markers so an
/// LLM returns each translated block under its exact source key.
pub fn format_marked_batch(blocks: &[IndexedBlock]) -> String {
    let mut out = String::new();
    for (idx, block) in blocks.iter().enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str("<!-- papr-block:");
        out.push_str(&block.key);
        out.push_str(" -->\n");
        out.push_str(&block.html);
        out.push_str("\n<!-- /papr-block:");
        out.push_str(&block.key);
        out.push_str(" -->");
    }
    out
}

/// Parse an LLM response containing `<!-- papr-block:KEY --> ... <!-- /papr-block:KEY -->`
/// markers. Returns `None` if any expected key is missing, duplicated,
/// reordered, or merged so the caller can fall back cleanly for that batch.
pub fn parse_marked_blocks(raw: &str, expected_keys: &[String]) -> Option<Vec<(String, String)>> {
    if expected_keys.is_empty() {
        return Some(Vec::new());
    }
    let mut cursor = 0usize;
    let mut pairs = Vec::with_capacity(expected_keys.len());
    for key in expected_keys {
        let open = format!("<!-- papr-block:{key} -->");
        let close = format!("<!-- /papr-block:{key} -->");
        let rel_open = raw[cursor..].find(&open)?;
        let content_start = cursor + rel_open + open.len();
        let rel_close = raw[content_start..].find(&close)?;
        let content_end = content_start + rel_close;
        let inner = raw[content_start..content_end].trim();
        if inner.is_empty()
            || inner.contains("<!-- papr-block:")
            || inner.contains("<!-- /papr-block:")
        {
            return None;
        }
        pairs.push((key.clone(), inner.to_string()));
        cursor = content_end + close.len();
    }
    // Reject trailing stray block markers that indicate extra/duplicated blocks.
    if raw[cursor..].contains("<!-- papr-block:") || raw[cursor..].contains("<!-- /papr-block:") {
        return None;
    }
    Some(pairs)
}

/// Remove any `<!-- papr-block:... -->` / `<!-- /papr-block:... -->` markers
/// from a raw LLM response before sanitizing a fallback batch.
pub fn strip_block_markers(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("<!-- ") {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        if after.starts_with("<!-- papr-block:") || after.starts_with("<!-- /papr-block:") {
            if let Some(end) = after.find("-->") {
                rest = &after[end + 3..];
                continue;
            }
        }
        out.push_str("<!-- ");
        rest = &after[5..];
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// Rebuild a full translated HTML document by splicing translated block HTML
/// back into `source_html` in exact document order while preserving skipped
/// code blocks, bare images, figures, and list containers.
pub fn splice_translated_blocks(source_html: &str, translated: &HashMap<String, String>) -> String {
    fn render_nodes(
        nodes: &[NodeRef<'_, Node>],
        next_idx: &mut usize,
        translated: &HashMap<String, String>,
        out: &mut String,
    ) {
        for &node in nodes {
            match node.value() {
                Node::Text(t) => out.push_str(t),
                Node::Element(el) => {
                    let tag = el.name();
                    if SKIP_TEXT_TAGS.contains(&tag) {
                        if let Some(el_ref) = ElementRef::wrap(node) {
                            out.push_str(&el_ref.html());
                        }
                        continue;
                    }
                    if TRANSLATABLE_BLOCK_TAGS.contains(&tag) {
                        if node_has_translatable_text(node) {
                            let key = format!("b{}", *next_idx);
                            *next_idx += 1;
                            if let Some(tr) = translated.get(&key) {
                                // An empty string indicates this block was covered
                                // by a batch-level fallback attached to a later block.
                                if !tr.is_empty() {
                                    out.push_str(tr);
                                }
                            } else if let Some(el_ref) = ElementRef::wrap(node) {
                                out.push_str(&el_ref.html());
                            }
                        } else if let Some(el_ref) = ElementRef::wrap(node) {
                            out.push_str(&el_ref.html());
                        }
                        continue;
                    }
                    // Container element (e.g. `ul`, `ol`, `figure`, `div`):
                    // preserve its opening/closing tag and recurse into children.
                    let children: Vec<_> = node.children().collect();
                    if children.is_empty() {
                        if let Some(el_ref) = ElementRef::wrap(node) {
                            out.push_str(&el_ref.html());
                        }
                    } else {
                        out.push('<');
                        out.push_str(tag);
                        for (name, val) in el.attrs() {
                            out.push(' ');
                            out.push_str(name);
                            out.push_str("=\"");
                            for ch in val.chars() {
                                match ch {
                                    '&' => out.push_str("&amp;"),
                                    '"' => out.push_str("&quot;"),
                                    '<' => out.push_str("&lt;"),
                                    '>' => out.push_str("&gt;"),
                                    _ => out.push(ch),
                                }
                            }
                            out.push('"');
                        }
                        out.push('>');
                        render_nodes(&children, next_idx, translated, out);
                        out.push_str("</");
                        out.push_str(tag);
                        out.push('>');
                    }
                }
                _ => {}
            }
        }
    }

    let frag = Html::parse_fragment(source_html);
    let nodes = unwrapped_root_children(&frag);
    let mut next_idx = 0usize;
    let mut out = String::new();
    render_nodes(&nodes, &mut next_idx, translated, &mut out);
    out
}

/// Split source body HTML into batches of whole top-level blocks, each at most
/// `budget` bytes where possible. Whole elements are never split across batches;
/// a single block larger than `budget` becomes its own batch. A body that is a
/// single generic wrapper (`div`/`article`/`section`/`main`, possibly nested) is
/// unwrapped so its children are batched. Concatenating the returned batches
/// reproduces the source's block sequence (minus any unwrapped wrappers).
pub fn chunk_blocks(html: &str, budget: usize) -> Vec<String> {
    let frag = Html::parse_fragment(html);
    let nodes = unwrapped_root_children(&frag);

    // Serialize each top-level node, dropping whitespace-only text between blocks.
    let mut pieces: Vec<String> = Vec::new();
    for node in nodes {
        match node.value() {
            Node::Element(_) => {
                if let Some(el) = ElementRef::wrap(node) {
                    pieces.push(el.html());
                }
            }
            Node::Text(t) => {
                let text: &str = t;
                if !text.trim().is_empty() {
                    pieces.push(text.to_string());
                }
            }
            _ => {}
        }
    }

    // Greedily group whole pieces under the byte budget. A piece larger than the
    // budget sits alone rather than being split.
    let mut batches: Vec<String> = Vec::new();
    let mut cur = String::new();
    for piece in pieces {
        if !cur.is_empty() && cur.len() + piece.len() > budget {
            batches.push(std::mem::take(&mut cur));
        }
        cur.push_str(&piece);
    }
    if !cur.is_empty() {
        batches.push(cur);
    }
    batches
}

/// Strip a surrounding ```/```html markdown code fence a model may wrap its HTML
/// output in, returning the inner content trimmed. Unfenced input is returned
/// trimmed but otherwise unchanged.
pub fn strip_code_fence(s: &str) -> String {
    let trimmed = s.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let rest = rest.strip_suffix("```").unwrap_or(rest);
        // Drop the opening fence's optional language tag line (`html`, ``, …).
        let inner = match rest.find('\n') {
            Some(i) => &rest[i + 1..],
            None => rest,
        };
        return inner.trim().to_string();
    }
    trimmed.to_string()
}

// ─────────────────────────── translation engines ───────────────────────────
//
// papr translates a full article body, batch by batch, with the HTML structure
// preserved (see `commands::ai_translate`). The original engine is a cloud LLM
// that is handed an HTML fragment and returns the translated fragment. To let a
// user pick a non-LLM engine instead — Google (free), DeepL, Bing — without
// losing that structure, the traditional machine-translation engines take a
// different path: the fragment's text nodes are extracted, translated as plain
// strings, and written back into the same DOM. Every tag, attribute, link and
// image is therefore preserved exactly, and the reassembled fragment flows back
// through the same sanitizer / DB-cache / streaming path as the LLM output.

/// Per-request timeout for a machine-translation call. Each call carries at most
/// one batch (a few KB of text), so a generous but bounded timeout is plenty —
/// unlike the LLM path it does not stream for minutes.
const MT_TIMEOUT: Duration = Duration::from_secs(30);

/// The per-batch input budget (bytes of source HTML) for `chunk_blocks`,
/// deciding when a long article is split. A short article falls under the budget
/// and translates in a single request — only longer ones are chunked — and the
/// size is tuned to each engine's limits: the LLM is bounded by its per-batch
/// output-token cap; Google, DeepL and Bing all take large POST bodies, so a
/// bigger batch means fewer round-trips on a long article.
pub fn chunk_budget(engine: &str) -> usize {
    match engine {
        "google" | "deepl" | "bing" => 8000,
        _ => ai::TRANSLATE_CHUNK_BUDGET,
    }
}

/// Text nodes inside these elements are code/markup, not prose, so they are left
/// untranslated (the LLM prompt makes the same exclusion for its path).
const SKIP_TEXT_TAGS: &[&str] = &["script", "style", "code", "pre", "kbd", "samp"];

/// The chosen engine plus the credentials/handles it needs at request time. Built
/// by [`ready`] from a [`Selection`]; every machine-translation engine here is
/// keyless, so no variant carries credentials.
pub enum Backend {
    /// Cloud LLM — handed HTML, returns HTML (the original path).
    Llm(ai::AiConfig),
    /// Google's free endpoint (keyless).
    Google,
    /// DeepL's free web endpoint (keyless, the same one the web client uses).
    Deepl,
    /// Bing/Edge translator (keyless).
    Bing,
}

/// The engine choice resolved from settings, before any network work.
pub enum Selection {
    Llm(ai::AiConfig),
    Google,
    Deepl,
    Bing,
}

/// Turn a [`Selection`] into a request-ready [`Backend`]. No one-off network
/// setup is needed — every engine is keyless — so this is a plain conversion.
pub fn ready(sel: Selection) -> AppResult<Backend> {
    Ok(match sel {
        Selection::Llm(cfg) => Backend::Llm(cfg),
        Selection::Google => Backend::Google,
        Selection::Deepl => Backend::Deepl,
        Selection::Bing => Backend::Bing,
    })
}

impl Backend {
    /// Translate one batch of body HTML into `target`, returning the translated
    /// HTML fragment (unsanitized — the caller sanitizes uniformly) and the
    /// LLM's token usage so the desktop app can bill it against the monthly
    /// budget. `system` is the LLM instruction prompt, ignored by the
    /// machine-translation engines (which report `None` usage).
    pub async fn translate_batch_usage(
        &self,
        client: &Client,
        system: &str,
        batch: &str,
        target: &str,
    ) -> AppResult<(String, Option<ai::TokenUsage>)> {
        match self {
            Backend::Llm(cfg) => {
                let (text, usage) =
                    ai::complete_chat_usage(client, cfg, system, batch, ai::TRANSLATE_MAX_TOKENS)
                        .await?;
                Ok((strip_code_fence(&text), Some(usage)))
            }
            _ => Ok((translate_fragment(client, self, batch, target).await?, None)),
        }
    }

    /// Translate one [`BlockBatch`] while preserving source-to-target block
    /// alignment across all engines (LLM, Google, DeepL, Bing).
    ///
    /// Machine-translation engines collect text segments per block, send them
    /// in a single positional request batch, and rewrite each block's DOM
    /// independently for guaranteed 1-to-1 alignment. The LLM path wraps each
    /// block in explicit comment markers and falls back cleanly to
    /// [`BlockBatchTranslation::Fallback`] if the model drops or merges any
    /// marker.
    pub async fn translate_block_batch_usage(
        &self,
        client: &Client,
        block_system: &str,
        batch: &BlockBatch,
        target: &str,
    ) -> AppResult<(BlockBatchTranslation, Option<ai::TokenUsage>)> {
        match self {
            Backend::Llm(cfg) => {
                let marked = format_marked_batch(&batch.blocks);
                let (text, usage) = ai::complete_chat_usage(
                    client,
                    cfg,
                    block_system,
                    &marked,
                    ai::TRANSLATE_MAX_TOKENS,
                )
                .await?;
                let unfenced = strip_code_fence(&text);
                let expected_keys: Vec<String> =
                    batch.blocks.iter().map(|b| b.key.clone()).collect();
                if let Some(pairs) = parse_marked_blocks(&unfenced, &expected_keys) {
                    Ok((BlockBatchTranslation::Aligned(pairs), Some(usage)))
                } else {
                    Ok((
                        BlockBatchTranslation::Fallback(strip_block_markers(&unfenced)),
                        Some(usage),
                    ))
                }
            }
            _ => {
                let pairs = translate_blocks_mt(client, self, &batch.blocks, target).await?;
                Ok((BlockBatchTranslation::Aligned(pairs), None))
            }
        }
    }
}

/// Translate a slice of indexed blocks with a machine-translation engine in a
/// single segment batch, slicing the returned translations back per block so
/// every block remains deterministically aligned to its source key.
async fn translate_blocks_mt(
    client: &Client,
    backend: &Backend,
    blocks: &[IndexedBlock],
    target: &str,
) -> AppResult<Vec<(String, String)>> {
    let (counts, all_cores) = {
        let mut counts = Vec::with_capacity(blocks.len());
        let mut all_cores = Vec::new();
        for block in blocks {
            let doc = Html::parse_fragment(&block.html);
            let (_slots, cores) = collect_text(&doc);
            counts.push(cores.len());
            all_cores.extend(cores);
        }
        (counts, all_cores)
    };
    if all_cores.is_empty() {
        return Ok(blocks
            .iter()
            .map(|b| (b.key.clone(), b.html.clone()))
            .collect());
    }
    let translated = translate_segments(client, backend, &all_cores, target).await?;
    let mut offset = 0usize;
    let mut out = Vec::with_capacity(blocks.len());
    for (block, count) in blocks.iter().zip(counts) {
        let end = (offset + count).min(translated.len());
        let slice = &translated[offset..end];
        offset = end;
        let rewritten = if count == 0 {
            block.html.clone()
        } else {
            rewrite_fragment(&block.html, slice)
        };
        out.push((block.key.clone(), rewritten));
    }
    Ok(out)
}

/// One translatable text node: its tree id plus the surrounding whitespace to
/// restore after translation. The whitespace is preserved separately because
/// machine-translation engines routinely trim it, which would weld inline words
/// together (`Hello <b>world</b>` → `Helloworld`).
struct TextSlot {
    id: NodeId,
    prefix: String,
    suffix: String,
}

/// Walk an HTML fragment and collect every translatable text node in document
/// order: the trimmed core strings (to send to the engine) and a [`TextSlot`]
/// each (to write the result back). Whitespace-only nodes and text inside
/// code/markup elements are skipped.
fn collect_text(doc: &Html) -> (Vec<TextSlot>, Vec<String>) {
    let mut slots = Vec::new();
    let mut cores = Vec::new();
    for node in doc.tree.nodes() {
        let Node::Text(t) = node.value() else {
            continue;
        };
        let s: &str = t;
        if s.trim().is_empty() {
            continue;
        }
        let in_code = node.ancestors().any(|a| {
            a.value()
                .as_element()
                .is_some_and(|e| SKIP_TEXT_TAGS.contains(&e.name()))
        });
        if in_code {
            continue;
        }
        // Whitespace is ASCII, so these byte slices never split a UTF-8 char.
        let prefix = s[..s.len() - s.trim_start().len()].to_string();
        let suffix = s[s.trim_end().len()..].to_string();
        slots.push(TextSlot {
            id: node.id(),
            prefix,
            suffix,
        });
        cores.push(s.trim().to_string());
    }
    (slots, cores)
}

/// Write translated strings back into their text nodes, restoring each node's
/// original surrounding whitespace. Extra or missing translations (an engine
/// that returned the wrong count) are ignored rather than misaligned: `zip`
/// stops at the shorter side, leaving any unmatched node as its source text.
fn apply(doc: &mut Html, slots: &[TextSlot], translated: &[String]) {
    for (slot, text) in slots.iter().zip(translated) {
        if let Some(mut node) = doc.tree.get_mut(slot.id) {
            if let Node::Text(t) = node.value() {
                t.text = format!("{}{}{}", slot.prefix, text, slot.suffix).into();
            }
        }
    }
}

/// Serialize a parsed fragment's top-level nodes back to an HTML string,
/// mirroring how `chunk_blocks` reads the fragment (the parse wrapper is
/// dropped).
fn serialize_fragment(doc: &Html) -> String {
    let mut out = String::new();
    for child in doc.root_element().children() {
        match child.value() {
            Node::Element(_) => {
                if let Some(el) = ElementRef::wrap(child) {
                    out.push_str(&el.html());
                }
            }
            Node::Text(t) => out.push_str(t),
            _ => {}
        }
    }
    out
}

/// Re-parse a fragment and write `translated` back into its text nodes (in the
/// same document order `collect_text` produced them), returning the serialized
/// result. Parsing happens twice — once to extract, once here to rewrite —
/// because `scraper::Html` is not `Send` and so cannot be held across the
/// network `await` between the two steps (Tauri commands require `Send` futures).
fn rewrite_fragment(html: &str, translated: &[String]) -> String {
    let mut doc = Html::parse_fragment(html);
    let (slots, _cores) = collect_text(&doc);
    apply(&mut doc, &slots, translated);
    serialize_fragment(&doc)
}

/// Translate one HTML batch with a machine-translation engine, preserving markup
/// by translating only its text nodes. A batch with no translatable text (e.g. a
/// lone image) is returned unchanged. The parsed DOM is fully dropped before the
/// network call so the returned future stays `Send`.
async fn translate_fragment(
    client: &Client,
    backend: &Backend,
    html: &str,
    target: &str,
) -> AppResult<String> {
    let cores = {
        let doc = Html::parse_fragment(html);
        let (_slots, cores) = collect_text(&doc);
        cores
    };
    if cores.is_empty() {
        return Ok(html.to_string());
    }
    let translated = translate_segments(client, backend, &cores, target).await?;
    Ok(rewrite_fragment(html, &translated))
}

/// Default cooldown applied to a keyless endpoint after a failure when the
/// upstream does not supply a valid `Retry-After` header.
const DEFAULT_COOLDOWN: Duration = Duration::from_secs(300);

/// Upper bound on `Retry-After` cooldowns so a misbehaving upstream cannot lock
/// an endpoint out indefinitely.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

const GOOGLE_PRIMARY_URL: &str = "https://clients5.google.com/translate_a/t";
const GOOGLE_MIRROR_URL: &str = "https://translate.googleapis.com/translate_a/t";

/// Individual keyless machine-translation endpoints participating in automatic
/// failover and per-endpoint cooldown tracking.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum FreeEndpoint {
    GooglePrimary,
    GoogleMirror,
    Bing,
    Deepl,
}

impl FreeEndpoint {
    fn label(self) -> &'static str {
        match self {
            FreeEndpoint::GooglePrimary => "Google (clients5)",
            FreeEndpoint::GoogleMirror => "Google (googleapis)",
            FreeEndpoint::Bing => "Bing",
            FreeEndpoint::Deepl => "DeepL",
        }
    }
}

/// Ordered failover chain for a free machine-translation [`Backend`]. The
/// user-selected engine always goes first, followed by any remaining keyless
/// endpoints in Google dual-mirror → Bing → DeepL order.
fn fallback_order(backend: &Backend) -> [FreeEndpoint; 4] {
    match backend {
        Backend::Google => [
            FreeEndpoint::GooglePrimary,
            FreeEndpoint::GoogleMirror,
            FreeEndpoint::Bing,
            FreeEndpoint::Deepl,
        ],
        Backend::Bing => [
            FreeEndpoint::Bing,
            FreeEndpoint::GooglePrimary,
            FreeEndpoint::GoogleMirror,
            FreeEndpoint::Deepl,
        ],
        Backend::Deepl => [
            FreeEndpoint::Deepl,
            FreeEndpoint::GooglePrimary,
            FreeEndpoint::GoogleMirror,
            FreeEndpoint::Bing,
        ],
        Backend::Llm(_) => unreachable!("LLM batches are translated as whole HTML, not segments"),
    }
}

/// Per-endpoint failure tracking and cooldown state held inside the in-process
/// circuit breaker.
#[derive(Debug, Clone, Default)]
struct EndpointState {
    consecutive_failures: u32,
    cooldown_until: Option<Instant>,
}

/// Thread-safe (when wrapped in a `Mutex`) in-memory circuit breaker tracking
/// per-endpoint cooldown windows and consecutive failure counts.
#[derive(Debug, Default)]
struct EndpointCircuitBreaker {
    states: HashMap<FreeEndpoint, EndpointState>,
}

impl EndpointCircuitBreaker {
    fn new() -> Self {
        Self::default()
    }

    fn remaining_cooldown(&self, ep: FreeEndpoint, now: Instant) -> Option<Duration> {
        self.states
            .get(&ep)
            .and_then(|s| s.cooldown_until)
            .and_then(|until| until.checked_duration_since(now))
            .filter(|d| !d.is_zero())
    }

    #[cfg(test)]
    fn is_cooling(&self, ep: FreeEndpoint, now: Instant) -> bool {
        self.remaining_cooldown(ep, now).is_some()
    }

    #[cfg(test)]
    fn consecutive_failures(&self, ep: FreeEndpoint) -> u32 {
        self.states
            .get(&ep)
            .map(|s| s.consecutive_failures)
            .unwrap_or(0)
    }

    /// Record a failure on `ep`, incrementing its consecutive failure count and
    /// placing it into cooldown for `retry_after` (clamped to [`MAX_RETRY_AFTER`])
    /// or [`DEFAULT_COOLDOWN`]. Returns `(applied_cooldown, consecutive_failures)`.
    fn record_failure(
        &mut self,
        ep: FreeEndpoint,
        now: Instant,
        retry_after: Option<Duration>,
    ) -> (Duration, u32) {
        let applied = retry_after
            .filter(|d| !d.is_zero())
            .unwrap_or(DEFAULT_COOLDOWN)
            .min(MAX_RETRY_AFTER);
        let state = self.states.entry(ep).or_default();
        state.consecutive_failures = state.consecutive_failures.saturating_add(1);
        state.cooldown_until = Some(now + applied);
        (applied, state.consecutive_failures)
    }

    /// Mark `ep` as healthy again, clearing its cooldown and consecutive
    /// failure count.
    fn record_success(&mut self, ep: FreeEndpoint) {
        if let Some(state) = self.states.get_mut(&ep) {
            state.consecutive_failures = 0;
            state.cooldown_until = None;
        }
    }

    /// Select candidate endpoints to attempt for the current request, preserving
    /// `order` while skipping endpoints still inside their cooldown window.
    ///
    /// If every endpoint in `order` is currently cooling, picks the single
    /// endpoint with the shortest remaining cooldown for one fallback probe so
    /// translation is never completely deadlocked.
    ///
    /// Returns `(candidates_to_try, skipped_cooling_with_remaining)`.
    fn select_candidates(
        &mut self,
        order: &[FreeEndpoint],
        now: Instant,
    ) -> (Vec<FreeEndpoint>, Vec<(FreeEndpoint, Duration)>) {
        // Expire any elapsed cooldown windows so recovered endpoints are ready.
        for state in self.states.values_mut() {
            if let Some(until) = state.cooldown_until {
                if now >= until {
                    state.cooldown_until = None;
                }
            }
        }

        let mut healthy = Vec::with_capacity(order.len());
        let mut cooling: Vec<(FreeEndpoint, Duration)> = Vec::new();
        for &ep in order {
            if let Some(rem) = self.remaining_cooldown(ep, now) {
                cooling.push((ep, rem));
            } else {
                healthy.push(ep);
            }
        }

        if !healthy.is_empty() {
            return (healthy, cooling);
        }

        // All endpoints are cooling: probe only the one closest to recovery.
        if let Some((best_idx, &(best_ep, _))) =
            cooling.iter().enumerate().min_by_key(|(_, (_, rem))| *rem)
        {
            cooling.remove(best_idx);
            (vec![best_ep], cooling)
        } else {
            (Vec::new(), Vec::new())
        }
    }
}

fn global_circuit_breaker() -> &'static Mutex<EndpointCircuitBreaker> {
    static BREAKER: OnceLock<Mutex<EndpointCircuitBreaker>> = OnceLock::new();
    BREAKER.get_or_init(|| Mutex::new(EndpointCircuitBreaker::new()))
}

/// Internal error returned by a single free translation endpoint, optionally
/// carrying a parsed `Retry-After` delay from the upstream response.
#[derive(Debug)]
struct EndpointError {
    error: AppError,
    retry_after: Option<Duration>,
}

impl EndpointError {
    fn other(msg: impl Into<String>) -> Self {
        Self {
            error: AppError::other(msg),
            retry_after: None,
        }
    }

    fn log_summary(&self) -> String {
        let summary = match &self.error {
            AppError::Http(err) if err.is_timeout() => "network timeout".to_string(),
            AppError::Http(err) if err.is_connect() => "network connection failed".to_string(),
            AppError::Http(_) => "network request failed".to_string(),
            AppError::Other(msg) => msg
                .split_once(": ")
                .map_or(msg.as_str(), |(prefix, _)| prefix)
                .to_string(),
            other => other.code_str().to_string(),
        };
        summary
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(160)
            .collect()
    }
}

impl From<reqwest::Error> for EndpointError {
    fn from(err: reqwest::Error) -> Self {
        Self {
            error: AppError::Http(err),
            retry_after: None,
        }
    }
}

impl From<AppError> for EndpointError {
    fn from(error: AppError) -> Self {
        Self {
            error,
            retry_after: None,
        }
    }
}

/// Parse an HTTP `Retry-After` header value (either non-negative integer
/// seconds or an HTTP-date in RFC 2822 / RFC 850 / asctime format) relative to
/// `now`, clamping the result to [`MAX_RETRY_AFTER`]. Returns `None` if the
/// value is missing, malformed, zero, or in the past.
fn parse_retry_after_value(raw: &str, now: SystemTime) -> Option<Duration> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(secs) = trimmed.parse::<u64>() {
        if secs == 0 {
            return None;
        }
        return Some(Duration::from_secs(secs).min(MAX_RETRY_AFTER));
    }

    let parsed_utc = chrono::DateTime::parse_from_rfc2822(trimmed)
        .map(|dt| dt.with_timezone(&chrono::Utc))
        .or_else(|_| {
            chrono::NaiveDateTime::parse_from_str(trimmed, "%A, %d-%b-%y %H:%M:%S GMT")
                .map(|ndt| ndt.and_utc())
        })
        .or_else(|_| {
            chrono::NaiveDateTime::parse_from_str(trimmed, "%a %b %e %H:%M:%S %Y")
                .map(|ndt| ndt.and_utc())
        })
        .ok()?;

    let now_utc: chrono::DateTime<chrono::Utc> = now.into();
    let delta = parsed_utc.signed_duration_since(now_utc);
    let dur = delta.to_std().ok()?;
    if dur.is_zero() {
        return None;
    }
    Some(dur.min(MAX_RETRY_AFTER))
}

/// Extract and parse the `Retry-After` header from a response header map.
fn parse_retry_after(headers: &reqwest::header::HeaderMap, now: SystemTime) -> Option<Duration> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    parse_retry_after_value(raw, now)
}

/// Dispatch a list of plain-text segments across the free translation fallback
/// chain with per-endpoint cooldown circuit breaking. The returned vector is
/// positionally aligned with `cores`: all machine-translation engines send the
/// segments as an ordered array and error when the response count does not
/// match the request, so a success always carries every segment.
async fn translate_segments(
    client: &Client,
    backend: &Backend,
    cores: &[String],
    target: &str,
) -> AppResult<Vec<String>> {
    if cores.is_empty() {
        return Ok(Vec::new());
    }
    let order = fallback_order(backend);
    translate_segments_with(global_circuit_breaker(), &order, Instant::now, |endpoint| {
        call_free_endpoint(client, endpoint, cores, target)
    })
    .await
}

/// Execute one segment batch on a specific [`FreeEndpoint`].
async fn call_free_endpoint(
    client: &Client,
    endpoint: FreeEndpoint,
    cores: &[String],
    target: &str,
) -> Result<Vec<String>, EndpointError> {
    match endpoint {
        FreeEndpoint::GooglePrimary => {
            google_segments(client, GOOGLE_PRIMARY_URL, endpoint.label(), cores, target).await
        }
        FreeEndpoint::GoogleMirror => {
            google_segments(client, GOOGLE_MIRROR_URL, endpoint.label(), cores, target).await
        }
        FreeEndpoint::Bing => bing_segments(client, cores, target).await,
        FreeEndpoint::Deepl => deepl_segments(client, cores, target).await,
    }
}

/// Core failover and circuit-breaker dispatch loop, parameterized over the
/// circuit breaker, clock, and endpoint invoker for deterministic unit testing.
async fn translate_segments_with<F, Fut>(
    breaker: &Mutex<EndpointCircuitBreaker>,
    order: &[FreeEndpoint],
    now_fn: impl Fn() -> Instant,
    mut call_endpoint: F,
) -> AppResult<Vec<String>>
where
    F: FnMut(FreeEndpoint) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<String>, EndpointError>>,
{
    let (candidates, skipped_cooling) = {
        let mut guard = breaker.lock().unwrap_or_else(|e| e.into_inner());
        guard.select_candidates(order, now_fn())
    };

    let mut failures: Vec<String> = Vec::with_capacity(candidates.len());
    for endpoint in candidates {
        match call_endpoint(endpoint).await {
            Ok(translated) => {
                let mut guard = breaker.lock().unwrap_or_else(|e| e.into_inner());
                guard.record_success(endpoint);
                return Ok(translated);
            }
            Err(ep_err) => {
                let (applied, consecutive) = {
                    let mut guard = breaker.lock().unwrap_or_else(|e| e.into_inner());
                    guard.record_failure(endpoint, now_fn(), ep_err.retry_after)
                };
                log::warn!(
                    "translate endpoint {} failed (consecutive={}, cooldown={}s): {}",
                    endpoint.label(),
                    consecutive,
                    applied.as_secs(),
                    ep_err.log_summary()
                );
                failures.push(format!("{}: {}", endpoint.label(), ep_err.log_summary()));
            }
        }
    }

    let mut parts = failures;
    if !skipped_cooling.is_empty() {
        let skipped_desc: Vec<String> = skipped_cooling
            .into_iter()
            .map(|(ep, rem)| format!("{} (cooling {}s)", ep.label(), rem.as_secs().max(1)))
            .collect();
        parts.push(format!("skipped: {}", skipped_desc.join(", ")));
    }
    Err(AppError::coded_detail(
        "freeTranslationAllFailed",
        parts.join("; "),
    ))
}

// ── per-engine target language codes ─────────────────────────────────────────
// papr stores the target as `zh` / `ja` / `en`; each engine names them its own way.

fn google_code(target: &str) -> &'static str {
    match target {
        "zh" => "zh-CN",
        "ja" => "ja",
        _ => "en",
    }
}

fn deepl_code(target: &str) -> &'static str {
    match target {
        "zh" => "ZH",
        "ja" => "JA",
        _ => "EN",
    }
}

fn bing_code(target: &str) -> &'static str {
    match target {
        "zh" => "zh-Hans",
        "ja" => "ja",
        _ => "en",
    }
}

/// Map a non-success HTTP response to an [`EndpointError`] naming the engine,
/// capturing any `Retry-After` backoff hint. The response body is deliberately
/// dropped so upstream content cannot leak into errors or logs.
async fn http_error(resp: reqwest::Response, engine: &str) -> EndpointError {
    let status = resp.status();
    let retry_after = parse_retry_after(resp.headers(), SystemTime::now());
    EndpointError {
        error: AppError::other(format!("{engine} translate error {status}")),
        retry_after,
    }
}

// ── Google (free, keyless) ───────────────────────────────────────────────────

/// Max text segments per Google request. Each segment rides as its own repeated
/// `q=` form field and comes back positionally aligned, so batches stay small
/// and the alignment is exact.
const GOOGLE_MAX_SEGMENTS: usize = 20;
/// Byte cap on the text carried by one Google request (the sum of the `q=`
/// values, not counting encoding overhead) — mirrors the web client's
/// conservative per-request ceiling so an oversized body is never rejected.
const GOOGLE_MAX_REQUEST_BYTES: usize = 1800;

/// Translate segments with one of Google's keyless `translate_a/t` mirrors
/// (`client=dict-chrome-ex`, the same one Chrome's built-in translate uses).
/// Each segment is sent as a repeated `q=` form field and answered positionally,
/// so no newline-join reconstruction is needed.
async fn google_segments(
    client: &Client,
    endpoint_url: &str,
    engine_label: &str,
    cores: &[String],
    target: &str,
) -> Result<Vec<String>, EndpointError> {
    let mut out = Vec::with_capacity(cores.len());
    let mut batch: Vec<&str> = Vec::with_capacity(GOOGLE_MAX_SEGMENTS);
    let mut batch_bytes = 0usize;
    for core in cores {
        // Flush when the next segment would push the request past the segment
        // or byte ceiling; a batch is never empty at flush time, so every
        // segment lands in exactly one request.
        if !batch.is_empty()
            && (batch.len() >= GOOGLE_MAX_SEGMENTS
                || batch_bytes + core.len() > GOOGLE_MAX_REQUEST_BYTES)
        {
            out.extend(google_request(client, endpoint_url, engine_label, &batch, target).await?);
            batch.clear();
            batch_bytes = 0;
        }
        batch_bytes += core.len();
        batch.push(core);
    }
    if !batch.is_empty() {
        out.extend(google_request(client, endpoint_url, engine_label, &batch, target).await?);
    }
    Ok(out)
}

/// One `translate_a/t` request for `batch`, returning its positionally aligned
/// translations.
async fn google_request(
    client: &Client,
    endpoint_url: &str,
    engine_label: &str,
    batch: &[&str],
    target: &str,
) -> Result<Vec<String>, EndpointError> {
    let form: Vec<(&str, &str)> = batch.iter().map(|c| ("q", *c)).collect();
    let resp = client
        .post(endpoint_url)
        .query(&[
            ("client", "dict-chrome-ex"),
            ("sl", "auto"),
            ("tl", google_code(target)),
        ])
        .form(&form)
        .timeout(MT_TIMEOUT)
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(http_error(resp, engine_label).await);
    }
    let v: Value = resp.json().await.map_err(|e| {
        EndpointError::other(format!(
            "{engine_label} translate error: decoding response failed ({e})"
        ))
    })?;
    let parsed = parse_google_segments(&v)?;
    validate_translated_segments(batch, &parsed, engine_label)?;
    Ok(parsed)
}

/// Reject misaligned responses and any empty translation for non-empty source
/// text so the caller can fail over instead of blanking an article node.
fn validate_translated_segments<S: AsRef<str>>(
    sources: &[S],
    translated: &[String],
    engine: &str,
) -> AppResult<()> {
    if sources.len() != translated.len() {
        return Err(AppError::other(format!(
            "{engine} translate error: segment count mismatch"
        )));
    }
    if sources
        .iter()
        .zip(translated)
        .any(|(source, text)| !source.as_ref().trim().is_empty() && text.trim().is_empty())
    {
        return Err(AppError::other(format!(
            "{engine} translate error: empty translation"
        )));
    }
    Ok(())
}

/// Parse one `translate_a/t` response body into positionally aligned
/// translations. With `sl=auto` each entry is a `[text, detectedLang]` pair;
/// with an explicit source language it is a bare string — accept both.
fn parse_google_segments(v: &Value) -> AppResult<Vec<String>> {
    let arr = v
        .as_array()
        .ok_or_else(|| AppError::other("Google translate error: malformed response"))?;
    arr.iter()
        .map(|item| match item {
            Value::String(s) => Ok(s.clone()),
            Value::Array(pair) => pair
                .first()
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
                .ok_or_else(|| AppError::other("Google translate error: malformed response")),
            _ => Err(AppError::other(
                "Google translate error: malformed response",
            )),
        })
        .collect()
}

// ── DeepL (free web endpoint, keyless) ───────────────────────────────────────
//
// This is the unofficial JSON-RPC endpoint the DeepL web client itself calls —
// no API key required. It mimics the web client's anti-abuse quirks: a random
// request id, a timestamp derived from the count of the letter `i` in the text,
// and a one-space/no-space tweak to the serialized `method` field keyed off the
// id. The `texts` array returns translations positionally, so no reconstruction
// is needed; requests are chunked to stay well within the endpoint's limits.

/// Milliseconds since the Unix epoch — used for DeepL's request timestamp / id.
fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// DeepL's timestamp must be a multiple of (1 + number of `i`s across the texts),
/// offset by that amount — the web client computes it this way and the endpoint
/// validates it.
fn deepl_timestamp(i_count: u64) -> u64 {
    let ts = now_millis();
    if i_count == 0 {
        return ts;
    }
    let n = i_count + 1;
    ts - (ts % n) + n
}

async fn deepl_segments(
    client: &Client,
    cores: &[String],
    target: &str,
) -> Result<Vec<String>, EndpointError> {
    let mut out = Vec::with_capacity(cores.len());
    for chunk in cores.chunks(50) {
        out.extend(deepl_free_call(client, chunk, target).await?);
    }
    Ok(out)
}

/// Parse one DeepL JSON-RPC `LMT_handle_texts` response body into positionally
/// aligned translations, verifying segment count alignment and non-missing text
/// entries. The caller checks each translated entry against its source.
fn parse_deepl_segments(v: &Value, expected: usize) -> AppResult<Vec<String>> {
    let arr = v
        .pointer("/result/texts")
        .and_then(|x| x.as_array())
        .ok_or_else(|| AppError::other("DeepL translate error: malformed response"))?;
    if arr.len() != expected {
        return Err(AppError::other(
            "DeepL translate error: segment count mismatch",
        ));
    }
    let parsed: Vec<String> = arr
        .iter()
        .map(|t| {
            t.get("text")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
                .ok_or_else(|| AppError::other("DeepL translate error: malformed response"))
        })
        .collect::<AppResult<Vec<_>>>()?;
    Ok(parsed)
}

/// One JSON-RPC `LMT_handle_texts` call against DeepL's free web endpoint.
async fn deepl_free_call(
    client: &Client,
    cores: &[String],
    target: &str,
) -> Result<Vec<String>, EndpointError> {
    // A pseudo-random request id in the same range the web client uses; the
    // sub-millisecond clock is enough entropy here (no `rand` dependency).
    let id = (now_millis() % 99_999 + 100_000) * 1000;
    let i_count = cores.iter().map(|t| t.matches('i').count() as u64).sum();
    let texts: Vec<Value> = cores
        .iter()
        .map(|t| json!({ "text": t, "requestAlternatives": 0 }))
        .collect();
    let body = json!({
        "jsonrpc": "2.0",
        "method": "LMT_handle_texts",
        "params": {
            "splitting": "newlines",
            "lang": { "source_lang_user_selected": "auto", "target_lang": deepl_code(target) },
            "texts": texts,
            "timestamp": deepl_timestamp(i_count),
        },
        "id": id,
    });
    // The web client varies the spacing around the `method` value based on the
    // id; the endpoint expects that exact shape.
    let mut body_str = serde_json::to_string(&body)
        .map_err(|e| EndpointError::other(format!("DeepL request encode error: {e}")))?;
    if (id + 5).is_multiple_of(29) || (id + 3).is_multiple_of(13) {
        body_str = body_str.replace("\"method\":\"", "\"method\" : \"");
    } else {
        body_str = body_str.replace("\"method\":\"", "\"method\": \"");
    }
    let resp = client
        .post("https://www2.deepl.com/jsonrpc")
        .header("Content-Type", "application/json")
        .body(body_str)
        .timeout(MT_TIMEOUT)
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(http_error(resp, "DeepL").await);
    }
    let v: Value = resp.json().await.map_err(|e| {
        EndpointError::other(format!(
            "DeepL translate error: decoding response failed ({e})"
        ))
    })?;
    let parsed = parse_deepl_segments(&v, cores.len())?;
    validate_translated_segments(cores, &parsed, "DeepL")?;
    Ok(parsed)
}

// ── Bing / Edge translator (keyless) ─────────────────────────────────────────

/// Max text segments per Bing request, well under its per-call array limit.
const BING_MAX_SEGMENTS: usize = 100;

/// Translate segments with the Edge translator's keyless `translatetext`
/// endpoint. The Bearer-token flow this replaces — fetching a token from
/// `edge.microsoft.com/translate/auth` — is gone: that endpoint now answers 404.
/// The body is an array of plain strings translated positionally. The endpoint
/// rejects UA-less clients with 400 ("Client Browser Version not supported"),
/// so it depends on the shared client's desktop `User-Agent` — don't strip it.
async fn bing_segments(
    client: &Client,
    cores: &[String],
    target: &str,
) -> Result<Vec<String>, EndpointError> {
    let mut out = Vec::with_capacity(cores.len());
    for chunk in cores.chunks(BING_MAX_SEGMENTS) {
        let resp = client
            .post("https://edge.microsoft.com/translate/translatetext")
            .query(&[
                ("from", ""),
                ("to", bing_code(target)),
                ("isEnterpriseClient", "false"),
            ])
            .json(chunk)
            .timeout(MT_TIMEOUT)
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(http_error(resp, "Bing").await);
        }
        let v: Value = resp.json().await.map_err(|e| {
            EndpointError::other(format!(
                "Bing translate error: decoding response failed ({e})"
            ))
        })?;
        let parsed = parse_bing_segments(&v, chunk.len())?;
        validate_translated_segments(chunk, &parsed, "Bing")?;
        out.extend(parsed);
    }
    Ok(out)
}

/// Parse one `translatetext` response body into positionally aligned
/// translations. Each entry is `{ translations: [{ text }] }`; the entry count
/// must match the request's segment count, and every entry must carry a
/// translation — a missing one would silently wipe that text node.
fn parse_bing_segments(v: &Value, expected: usize) -> AppResult<Vec<String>> {
    let arr = v
        .as_array()
        .ok_or_else(|| AppError::other("Bing translate error: malformed response"))?;
    if arr.len() != expected {
        return Err(AppError::other(
            "Bing translate error: segment count mismatch",
        ));
    }
    arr.iter()
        .map(|item| {
            item.get("translations")
                .and_then(|x| x.as_array())
                .and_then(|a| a.first())
                .and_then(|t| t.get("text"))
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
                .ok_or_else(|| AppError::other("Bing translate error: malformed response"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── parser cards ────────────────────────────────────────────────────

    const CARD: &str = r#"<div class="x-tweet"><div class="x-tweet-head"><span class="x-chip">RT</span><span class="x-author"><strong>Display Name</strong><span class="x-handle">@jack</span></span><a class="x-permalink" href="https://x.com/jack/status/800">2026-09-13</a></div><blockquote class="x-quote"><div class="x-tweet-head"><span class="x-author"><strong>Original</strong><span class="x-handle">@orig</span></span><a class="x-permalink" href="https://x.com/orig/status/900">2026-09-12</a></div><div class="x-tweet-body">原推文 <a href="https://example.com/a">链接</a></div></blockquote></div>"#;

    #[test]
    fn a_tweet_card_is_recognised_by_its_body_class() {
        assert!(is_tweet_card(CARD));
        // Ordinary article HTML never matches — feed HTML loses every class at
        // ingestion, so this cannot be spoofed by a feed.
        assert!(!is_tweet_card("<p>plain <a href=\"#\">article</a></p>"));
        assert!(!is_tweet_card(""));
    }

    #[test]
    fn only_tweet_bodies_become_batches() {
        let batches = tweet_body_batches(CARD);
        assert_eq!(batches.len(), 1);
        assert!(batches[0].contains("原推文"));
        // The author chrome is not content: no name, handle, date or RT marker
        // may reach a translation engine.
        assert!(!batches[0].contains("Display Name"));
        assert!(!batches[0].contains("@jack"));
        assert!(!batches[0].contains("2026-09-1"));
        assert!(!batches[0].contains("RT"));
    }

    #[test]
    fn a_plain_article_has_no_tweet_batches() {
        assert!(tweet_body_batches("<p>hello</p><p>world</p>").is_empty());
    }

    #[test]
    fn splicing_replaces_bodies_and_keeps_every_other_node() {
        let out = splice_tweet_bodies(CARD, &["翻译后的原文".to_string()]);
        // The translated body replaced the source text…
        assert!(out.contains("翻译后的原文"), "{out}");
        assert!(!out.contains("原推文"), "{out}");
        // …while the card, its classes and the whole head survived untouched.
        assert!(out.contains(r#"class="x-tweet""#), "{out}");
        assert!(out.contains(r#"class="x-quote""#), "{out}");
        assert!(out.contains(r#"class="x-tweet-body""#), "{out}");
        assert!(out.contains("Display Name"), "{out}");
        assert!(out.contains("@jack"), "{out}");
        assert!(out.contains("2026-09-13"), "{out}");
        assert!(out.contains(r#"class="x-chip""#), "{out}");
    }

    #[test]
    fn splicing_two_bodies_in_document_order() {
        let html = r#"<div class="x-tweet"><div class="x-tweet-head">head</div><div class="x-tweet-body">one</div><blockquote class="x-quote"><div class="x-tweet-head">head2</div><div class="x-tweet-body">two</div></blockquote></div>"#;
        let out = splice_tweet_bodies(html, &["一".into(), "二".into()]);
        assert!(out.contains(">一<"), "{out}");
        assert!(out.contains(">二<"), "{out}");
        assert!(out.contains("head2"), "{out}");
    }

    #[test]
    fn a_short_translation_list_leaves_the_rest_in_source_language() {
        // An engine that returned fewer batches must not shift a translation
        // into the wrong body.
        let html = r#"<div class="x-tweet"><div class="x-tweet-body">one</div><div class="x-tweet-body">two</div></div>"#;
        let out = splice_tweet_bodies(html, &["一".into()]);
        assert!(out.contains(">一<"), "{out}");
        assert!(out.contains(">two<"), "{out}");
    }

    // ── chunk_blocks ────────────────────────────────────────────────────

    #[test]
    fn groups_multiple_blocks_into_one_batch_under_budget() {
        let out = chunk_blocks("<p>a</p><p>b</p><p>c</p>", 1000);
        assert_eq!(out, vec!["<p>a</p><p>b</p><p>c</p>"]);
    }

    #[test]
    fn splits_into_batches_when_over_budget() {
        // Each `<p>x</p>` is 8 bytes; a budget of 8 forces one block per batch.
        let out = chunk_blocks("<p>a</p><p>b</p><p>c</p>", 8);
        assert_eq!(out, vec!["<p>a</p>", "<p>b</p>", "<p>c</p>"]);
        // Reassembly reproduces the source block sequence.
        assert_eq!(out.concat(), "<p>a</p><p>b</p><p>c</p>");
    }

    #[test]
    fn never_splits_a_single_oversized_block() {
        let big = format!("<p>{}</p>", "x".repeat(100));
        let out = chunk_blocks(&big, 8);
        assert_eq!(out, vec![big]);
    }

    #[test]
    fn unwraps_a_single_generic_container() {
        // The wrapping <div> is dropped so its children can be batched.
        let out = chunk_blocks("<div><p>a</p><p>b</p></div>", 8);
        assert_eq!(out, vec!["<p>a</p>", "<p>b</p>"]);
    }

    #[test]
    fn unwraps_nested_generic_containers() {
        let out = chunk_blocks("<div><section><p>a</p><p>b</p></section></div>", 8);
        assert_eq!(out, vec!["<p>a</p>", "<p>b</p>"]);
    }

    #[test]
    fn does_not_unwrap_structural_containers() {
        // A <ul> carries list structure; its <li> children must stay wrapped.
        let out = chunk_blocks("<ul><li>a</li><li>b</li></ul>", 1000);
        assert_eq!(out, vec!["<ul><li>a</li><li>b</li></ul>"]);
    }

    #[test]
    fn keeps_images_inside_their_block() {
        let html = r#"<p>intro</p><figure><img src="https://e.com/a.png"></figure>"#;
        let out = chunk_blocks(html, 8);
        assert_eq!(out.len(), 2);
        assert!(out[1].contains("https://e.com/a.png"));
    }

    #[test]
    fn empty_or_whitespace_input_yields_no_batches() {
        assert!(chunk_blocks("", 1000).is_empty());
        assert!(chunk_blocks("   \n  ", 1000).is_empty());
    }

    #[test]
    fn bare_text_is_a_single_batch() {
        assert_eq!(chunk_blocks("just text", 1000), vec!["just text"]);
    }

    // ── translate_system_prompt ─────────────────────────────────────────

    #[test]
    fn prompt_names_the_target_language() {
        let p = translate_system_prompt("Simplified Chinese");
        assert!(p.contains("Simplified Chinese"), "missing language: {p}");
    }

    #[test]
    fn prompt_demands_html_be_preserved() {
        let p = translate_system_prompt("Japanese");
        let lower = p.to_lowercase();
        assert!(lower.contains("html"), "no HTML mention: {p}");
        assert!(
            lower.contains("preserve") || lower.contains("keep"),
            "no preserve directive: {p}"
        );
    }

    // ── strip_code_fence ────────────────────────────────────────────────

    #[test]
    fn strips_language_tagged_fence() {
        assert_eq!(strip_code_fence("```html\n<p>x</p>\n```"), "<p>x</p>");
    }

    #[test]
    fn strips_bare_fence() {
        assert_eq!(strip_code_fence("```\n<p>x</p>\n```"), "<p>x</p>");
    }

    #[test]
    fn leaves_unfenced_content_untouched() {
        assert_eq!(strip_code_fence("<p>x</p>"), "<p>x</p>");
        assert_eq!(strip_code_fence("  <p>x</p>  "), "<p>x</p>");
    }

    // ── language_name ───────────────────────────────────────────────────

    #[test]
    fn language_name_maps_codes_with_english_fallback() {
        assert_eq!(language_name("zh"), "Simplified Chinese");
        assert_eq!(language_name("ja"), "Japanese");
        assert_eq!(language_name("en"), "English");
        assert_eq!(language_name("xx"), "English");
    }

    // ── text-node extraction / rewrite (the machine-translation path) ────
    //
    // The network call sits between collecting the source text and writing the
    // result back; this helper stands in for it with a synchronous mapper so the
    // structure-preserving collect → apply → serialize round-trip can be tested.

    fn rewrite_with(html: &str, f: impl Fn(&[String]) -> Vec<String>) -> String {
        let mut doc = Html::parse_fragment(html);
        let (slots, cores) = collect_text(&doc);
        let translated = f(&cores);
        apply(&mut doc, &slots, &translated);
        serialize_fragment(&doc)
    }

    fn upper(cores: &[String]) -> Vec<String> {
        cores.iter().map(|c| c.to_uppercase()).collect()
    }

    #[test]
    fn rewrite_preserves_inline_tags_and_attributes() {
        let out = rewrite_with(r#"<p>Hello <a href="/x">world</a></p>"#, upper);
        assert_eq!(out, r#"<p>HELLO <a href="/x">WORLD</a></p>"#);
    }

    #[test]
    fn rewrite_preserves_whitespace_between_inline_words() {
        // The trailing space on "a " must survive so the words stay separated.
        let out = rewrite_with("<p>a <b>b</b></p>", upper);
        assert_eq!(out, "<p>A <b>B</b></p>");
    }

    #[test]
    fn rewrite_skips_code_and_pre_text() {
        let out = rewrite_with("<p>run</p><pre>let x = 1;</pre>", upper);
        assert_eq!(out, "<p>RUN</p><pre>let x = 1;</pre>");
    }

    #[test]
    fn rewrite_keeps_images_and_blocks_with_no_text() {
        let html = r#"<figure><img src="https://e.com/a.png"></figure>"#;
        // No translatable text nodes: collect_text returns nothing, and the
        // fragment serializes back unchanged.
        assert_eq!(rewrite_with(html, upper), html);
    }

    #[test]
    fn rewrite_tolerates_a_short_translation_count() {
        // An engine returning too few segments must not panic or misalign: the
        // unmatched node keeps its source text.
        let out = rewrite_with("<p>one</p><p>two</p>", |_| vec!["UNO".to_string()]);
        assert_eq!(out, "<p>UNO</p><p>two</p>");
    }

    // ── per-engine language codes ───────────────────────────────────────

    #[test]
    fn chunk_budget_is_tuned_per_engine() {
        // The keyless machine-translation engines all take POST bodies, so they
        // share the largest budget; the LLM uses the shared token-bounded
        // default, and an unknown engine falls back to it too.
        assert_eq!(chunk_budget("google"), 8000);
        assert_eq!(chunk_budget("deepl"), 8000);
        assert_eq!(chunk_budget("bing"), 8000);
        assert_eq!(chunk_budget("llm"), ai::TRANSLATE_CHUNK_BUDGET);
        assert_eq!(chunk_budget("???"), ai::TRANSLATE_CHUNK_BUDGET);
    }

    #[test]
    fn engine_codes_map_targets_with_english_fallback() {
        assert_eq!(google_code("zh"), "zh-CN");
        assert_eq!(deepl_code("ja"), "JA");
        assert_eq!(deepl_code("zh"), "ZH");
        assert_eq!(bing_code("zh"), "zh-Hans");
        assert_eq!(google_code("ja"), "ja");
        assert_eq!(deepl_code("xx"), "EN");
        assert_eq!(bing_code("xx"), "en");
    }

    // ── engine response parsers ─────────────────────────────────────────

    #[test]
    fn google_parser_reads_both_response_shapes() {
        // With `sl=auto` each entry is a [text, detectedLang] pair; an explicit
        // source language answers bare strings. Both must parse positionally.
        let pairs = json!([["你好，世界", "en"], ["早上好", "en"]]);
        assert_eq!(
            parse_google_segments(&pairs).unwrap(),
            vec!["你好，世界", "早上好"]
        );
        let bare = json!(["你好，世界", "早上好"]);
        assert_eq!(
            parse_google_segments(&bare).unwrap(),
            vec!["你好，世界", "早上好"]
        );
    }

    #[test]
    fn google_parser_rejects_malformed_bodies() {
        // Not an array at all.
        assert!(parse_google_segments(&json!({"error": "x"})).is_err());
        // An entry that is neither a string nor a [text, lang] pair.
        assert!(parse_google_segments(&json!([42])).is_err());
        // A pair whose first element is not a string.
        assert!(parse_google_segments(&json!([[null, "en"]])).is_err());
        // An empty body parses empty; the call site's count check is what
        // turns an empty response for a non-empty request into an error.
        assert_eq!(
            parse_google_segments(&json!([])).unwrap(),
            Vec::<String>::new()
        );
    }

    #[test]
    fn bing_parser_reads_positional_translations() {
        let body = json!([
            {"translations": [{"text": "你好"}]},
            {"translations": [{"text": "世界"}]}
        ]);
        assert_eq!(parse_bing_segments(&body, 2).unwrap(), vec!["你好", "世界"]);
        // An empty request expects an empty response.
        assert!(parse_bing_segments(&json!([]), 0).unwrap().is_empty());
    }

    #[test]
    fn bing_parser_requires_the_response_to_align_with_the_request() {
        let one = json!([{"translations": [{"text": "你好"}]}]);
        // A shorter (or longer) response would silently misalign every
        // following text node, so it must be an error rather than truncated.
        assert!(parse_bing_segments(&one, 2).is_err());
        assert!(parse_bing_segments(&json!("x"), 1).is_err());
    }

    #[test]
    fn bing_parser_rejects_an_entry_without_a_translation() {
        // Blanking the node would silently drop text; surface it as an error.
        assert!(parse_bing_segments(&json!([{"translations": []}]), 1).is_err());
        assert!(parse_bing_segments(&json!([{}]), 1).is_err());
    }

    // ── deterministic block indexing, markers & splicing ────────────────

    #[test]
    fn extract_translatable_blocks_assigns_sequential_keys_and_skips_code_and_media() {
        let html = r#"<div>
            <h2>Heading</h2>
            <p>First paragraph.</p>
            <pre><code>fn main() {}</code></pre>
            <p><img src="https://example.com/a.png"></p>
            <p><code>only_code()</code></p>
            <ul><li>Item one</li><li>Item two</li></ul>
            <blockquote><p>Quoted text</p></blockquote>
            <figure><img src="https://example.com/b.png"><figcaption>Figure caption</figcaption></figure>
        </div>"#;
        let blocks = extract_translatable_blocks(html);
        let keys: Vec<&str> = blocks.iter().map(|b| b.key.as_str()).collect();
        assert_eq!(keys, vec!["b0", "b1", "b2", "b3", "b4", "b5"]);
        assert!(blocks[0].html.contains("Heading"));
        assert!(blocks[1].html.contains("First paragraph."));
        assert!(blocks[2].html.contains("Item one"));
        assert!(blocks[3].html.contains("Item two"));
        assert!(blocks[4].html.starts_with("<blockquote"));
        assert!(blocks[5].html.contains("Figure caption"));
    }

    #[test]
    fn chunk_indexed_blocks_groups_under_budget_preserving_keys() {
        let html = "<p>aaaa</p><p>bbbb</p><p>cccc</p>";
        let batches = chunk_indexed_blocks(html, 12);
        assert_eq!(batches.len(), 3);
        assert_eq!(batches[0].blocks[0].key, "b0");
        assert_eq!(batches[1].blocks[0].key, "b1");
        assert_eq!(batches[2].blocks[0].key, "b2");
    }

    #[test]
    fn marked_block_round_trip_and_mismatch_detection() {
        let blocks = vec![
            IndexedBlock {
                key: "b0".into(),
                html: "<p>One</p>".into(),
            },
            IndexedBlock {
                key: "b1".into(),
                html: "<p>Two</p>".into(),
            },
        ];
        let expected = vec!["b0".to_string(), "b1".to_string()];
        let formatted = format_marked_batch(&blocks);
        let parsed = parse_marked_blocks(&formatted, &expected).unwrap();
        assert_eq!(
            parsed,
            vec![
                ("b0".into(), "<p>One</p>".into()),
                ("b1".into(), "<p>Two</p>".into())
            ]
        );

        // Dropped marker → detected as mismatch.
        let dropped = "<!-- papr-block:b0 --><p>One</p><p>Two</p><!-- /papr-block:b0 -->";
        assert!(parse_marked_blocks(dropped, &expected).is_none());

        // Merged / reordered markers → detected as mismatch.
        let reordered =
            "<!-- papr-block:b1 --><p>Two</p><!-- /papr-block:b1 --><!-- papr-block:b0 --><p>One</p><!-- /papr-block:b0 -->";
        assert!(parse_marked_blocks(reordered, &expected).is_none());

        // Stripping markers cleans up any stray comments for safe fallback.
        assert_eq!(strip_block_markers(dropped), "<p>One</p><p>Two</p>");
    }

    #[test]
    fn splice_translated_blocks_preserves_code_and_images() {
        let html = r#"<p>Hello</p><pre><code>x = 1</code></pre><figure><img src="https://e.com/i.png"><figcaption>Cap</figcaption></figure>"#;
        let mut map = HashMap::new();
        map.insert("b0".into(), "<p>你好</p>".into());
        map.insert("b1".into(), "<figcaption>图注</figcaption>".into());
        let out = splice_translated_blocks(html, &map);
        assert!(out.contains("<p>你好</p>"), "{out}");
        assert!(out.contains("<pre><code>x = 1</code></pre>"), "{out}");
        assert!(out.contains(r#"<img src="https://e.com/i.png">"#), "{out}");
        assert!(out.contains("<figcaption>图注</figcaption>"), "{out}");
    }

    // ── fallback chain, Retry-After & cooldown circuit breaker ──────────

    #[test]
    fn fallback_order_prioritizes_selected_backend_then_google_bing_deepl() {
        assert_eq!(
            fallback_order(&Backend::Google),
            [
                FreeEndpoint::GooglePrimary,
                FreeEndpoint::GoogleMirror,
                FreeEndpoint::Bing,
                FreeEndpoint::Deepl,
            ]
        );
        assert_eq!(
            fallback_order(&Backend::Bing),
            [
                FreeEndpoint::Bing,
                FreeEndpoint::GooglePrimary,
                FreeEndpoint::GoogleMirror,
                FreeEndpoint::Deepl,
            ]
        );
        assert_eq!(
            fallback_order(&Backend::Deepl),
            [
                FreeEndpoint::Deepl,
                FreeEndpoint::GooglePrimary,
                FreeEndpoint::GoogleMirror,
                FreeEndpoint::Bing,
            ]
        );
    }

    #[test]
    fn parse_retry_after_handles_seconds_cap_and_invalid_values() {
        let now = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        assert_eq!(
            parse_retry_after_value("120", now),
            Some(Duration::from_secs(120))
        );
        assert_eq!(
            parse_retry_after_value("  45  ", now),
            Some(Duration::from_secs(45))
        );
        // Capped at 24 hours.
        assert_eq!(
            parse_retry_after_value("200000", now),
            Some(MAX_RETRY_AFTER)
        );
        // Zero, empty, negative, or garbage fall back to None (default 300s).
        assert_eq!(parse_retry_after_value("0", now), None);
        assert_eq!(parse_retry_after_value("", now), None);
        assert_eq!(parse_retry_after_value("-10", now), None);
        assert_eq!(parse_retry_after_value("not-a-date", now), None);
    }

    #[test]
    fn parse_retry_after_handles_http_date_formats_and_cap() {
        // 2026-10-21 07:28:00 GMT
        let base_dt = chrono::DateTime::parse_from_rfc2822("Wed, 21 Oct 2026 07:28:00 GMT")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let now = SystemTime::from(base_dt);

        // 90 seconds in the future (IMF-fixdate / RFC 2822).
        assert_eq!(
            parse_retry_after_value("Wed, 21 Oct 2026 07:29:30 GMT", now),
            Some(Duration::from_secs(90))
        );
        // 48 hours in the future → clamped to 24h.
        assert_eq!(
            parse_retry_after_value("Fri, 23 Oct 2026 07:28:00 GMT", now),
            Some(MAX_RETRY_AFTER)
        );
        // Past date → None.
        assert_eq!(
            parse_retry_after_value("Wed, 21 Oct 2026 07:27:00 GMT", now),
            None
        );
        // RFC 850 format (300 seconds later).
        assert_eq!(
            parse_retry_after_value("Wednesday, 21-Oct-26 07:33:00 GMT", now),
            Some(Duration::from_secs(300))
        );
        // ANSI C asctime() format (60 seconds later).
        assert_eq!(
            parse_retry_after_value("Wed Oct 21 07:29:00 2026", now),
            Some(Duration::from_secs(60))
        );
    }

    #[test]
    fn parse_retry_after_reads_from_header_map() {
        let now = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let mut headers = reqwest::header::HeaderMap::new();
        assert_eq!(parse_retry_after(&headers, now), None);

        headers.insert(
            reqwest::header::RETRY_AFTER,
            reqwest::header::HeaderValue::from_static("180"),
        );
        assert_eq!(
            parse_retry_after(&headers, now),
            Some(Duration::from_secs(180))
        );
    }

    #[test]
    fn deepl_parser_validates_alignment_and_malformed_bodies() {
        let ok = json!({
            "result": {
                "texts": [
                    {"text": "你好"},
                    {"text": "世界"}
                ]
            }
        });
        let sources = ["one".to_string(), "two".to_string()];
        assert_eq!(
            parse_deepl_segments(&ok, sources.len()).unwrap(),
            vec!["你好", "世界"]
        );
        assert!(parse_deepl_segments(&json!({"result": {"texts": []}}), 0)
            .unwrap()
            .is_empty());

        // Count mismatch (empty or short response for non-empty request).
        assert!(parse_deepl_segments(&json!({"result": {"texts": []}}), 1).is_err());
        assert!(parse_deepl_segments(&ok, 3).is_err());
        // Missing "text" field must error rather than blanking content.
        assert!(parse_deepl_segments(&json!({"result": {"texts": [{}]}}), 1).is_err());
        // Empty output is rejected by the shared non-empty-source check.
        let empty =
            parse_deepl_segments(&json!({"result": {"texts": [{"text": "   "}]}}), 1).unwrap();
        assert!(validate_translated_segments(&sources[..1], &empty, "DeepL").is_err());
    }

    #[test]
    fn translated_segment_validation_rejects_empty_output_for_non_empty_source() {
        let sources = ["one", "two"];
        assert!(validate_translated_segments(
            &sources,
            &["你好".to_string(), "   ".to_string()],
            "Google"
        )
        .is_err());
        assert!(validate_translated_segments(&sources, &["你好".to_string()], "Google").is_err());
        assert!(validate_translated_segments(
            &["one", "   "],
            &["你好".to_string(), String::new()],
            "Google"
        )
        .is_ok());
    }

    #[test]
    fn endpoint_error_log_summary_redacts_detail_and_truncates() {
        let redacted = EndpointError {
            error: AppError::other(format!(
                "Google translate error 429: {}",
                "private article text ".repeat(20)
            )),
            retry_after: None,
        };
        assert_eq!(redacted.log_summary(), "Google translate error 429");
        assert!(!redacted.log_summary().contains("private article text"));

        let long = EndpointError::other("x".repeat(400));
        assert_eq!(long.log_summary().chars().count(), 160);
    }

    #[test]
    fn circuit_breaker_tracks_cooldown_skip_expiry_and_recovery() {
        let mut breaker = EndpointCircuitBreaker::new();
        let t0 = Instant::now();
        let order = fallback_order(&Backend::Google);

        // Default cooldown is 300s when Retry-After is absent.
        let (applied, failures) = breaker.record_failure(FreeEndpoint::GooglePrimary, t0, None);
        assert_eq!(applied, DEFAULT_COOLDOWN);
        assert_eq!(failures, 1);
        assert_eq!(breaker.consecutive_failures(FreeEndpoint::GooglePrimary), 1);
        assert!(breaker.is_cooling(FreeEndpoint::GooglePrimary, t0));
        assert!(breaker.is_cooling(FreeEndpoint::GooglePrimary, t0 + Duration::from_secs(299)));

        // While cooling, GooglePrimary is skipped.
        let (candidates, skipped) = breaker.select_candidates(&order, t0 + Duration::from_secs(10));
        assert_eq!(
            candidates,
            vec![
                FreeEndpoint::GoogleMirror,
                FreeEndpoint::Bing,
                FreeEndpoint::Deepl
            ]
        );
        assert_eq!(skipped.len(), 1);
        assert_eq!(skipped[0].0, FreeEndpoint::GooglePrimary);

        // After 300s, cooldown expires and GooglePrimary is restored to candidates.
        let t_expired = t0 + Duration::from_secs(300);
        assert!(!breaker.is_cooling(FreeEndpoint::GooglePrimary, t_expired));
        let (candidates, skipped) = breaker.select_candidates(&order, t_expired);
        assert_eq!(candidates, order.to_vec());
        assert!(skipped.is_empty());

        // Recording success resets consecutive failures and clears any cooldown.
        breaker.record_failure(
            FreeEndpoint::GooglePrimary,
            t_expired,
            Some(Duration::from_secs(60)),
        );
        assert_eq!(breaker.consecutive_failures(FreeEndpoint::GooglePrimary), 2);
        breaker.record_success(FreeEndpoint::GooglePrimary);
        assert_eq!(breaker.consecutive_failures(FreeEndpoint::GooglePrimary), 0);
        assert!(!breaker.is_cooling(FreeEndpoint::GooglePrimary, t_expired));
    }

    #[test]
    fn circuit_breaker_probes_shortest_remaining_when_all_cooling() {
        let mut breaker = EndpointCircuitBreaker::new();
        let t0 = Instant::now();
        let order = fallback_order(&Backend::Google);

        breaker.record_failure(
            FreeEndpoint::GooglePrimary,
            t0,
            Some(Duration::from_secs(300)),
        );
        breaker.record_failure(
            FreeEndpoint::GoogleMirror,
            t0,
            Some(Duration::from_secs(120)),
        );
        breaker.record_failure(FreeEndpoint::Bing, t0, Some(Duration::from_secs(45)));
        breaker.record_failure(FreeEndpoint::Deepl, t0, Some(Duration::from_secs(600)));

        let (candidates, skipped) = breaker.select_candidates(&order, t0 + Duration::from_secs(10));
        assert_eq!(candidates, vec![FreeEndpoint::Bing]);
        assert_eq!(skipped.len(), 3);
    }

    #[tokio::test]
    async fn failover_switches_to_mirror_and_skips_cooled_primary_on_next_batch() {
        let breaker = Mutex::new(EndpointCircuitBreaker::new());
        let order = fallback_order(&Backend::Google);
        let clock = std::sync::Arc::new(Mutex::new(Instant::now()));

        // Batch 1: GooglePrimary returns 429 with Retry-After: 60 → falls back to GoogleMirror.
        let mut called_batch1 = Vec::new();
        let res1 = translate_segments_with(
            &breaker,
            &order,
            || *clock.lock().unwrap(),
            |ep| {
                called_batch1.push(ep);
                async move {
                    if ep == FreeEndpoint::GooglePrimary {
                        Err(EndpointError {
                            error: AppError::other("Google (clients5) translate error 429: limit"),
                            retry_after: Some(Duration::from_secs(60)),
                        })
                    } else {
                        Ok(vec!["你好".to_string()])
                    }
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(res1, vec!["你好"]);
        assert_eq!(
            called_batch1,
            vec![FreeEndpoint::GooglePrimary, FreeEndpoint::GoogleMirror]
        );

        // Batch 2 (30s later): GooglePrimary is still cooling, so GoogleMirror is called directly.
        *clock.lock().unwrap() += Duration::from_secs(30);
        let mut called_batch2 = Vec::new();
        let res2 = translate_segments_with(
            &breaker,
            &order,
            || *clock.lock().unwrap(),
            |ep| {
                called_batch2.push(ep);
                async move { Ok(vec!["世界".to_string()]) }
            },
        )
        .await
        .unwrap();
        assert_eq!(res2, vec!["世界"]);
        assert_eq!(called_batch2, vec![FreeEndpoint::GoogleMirror]);

        // Batch 3 (after 60s cooldown expires): GooglePrimary is probed again and recovers.
        *clock.lock().unwrap() += Duration::from_secs(31);
        let mut called_batch3 = Vec::new();
        let res3 = translate_segments_with(
            &breaker,
            &order,
            || *clock.lock().unwrap(),
            |ep| {
                called_batch3.push(ep);
                async move { Ok(vec!["恢复".to_string()]) }
            },
        )
        .await
        .unwrap();
        assert_eq!(res3, vec!["恢复"]);
        assert_eq!(called_batch3, vec![FreeEndpoint::GooglePrimary]);
        assert_eq!(
            breaker
                .lock()
                .unwrap()
                .consecutive_failures(FreeEndpoint::GooglePrimary),
            0
        );
    }

    #[tokio::test]
    async fn failover_cascades_across_all_free_engines_and_summarizes_when_all_fail() {
        let breaker = Mutex::new(EndpointCircuitBreaker::new());
        let order = fallback_order(&Backend::Bing);
        let clock = std::sync::Arc::new(Mutex::new(Instant::now()));

        // Bing fails, GooglePrimary fails, GoogleMirror succeeds.
        let mut called = Vec::new();
        let ok = translate_segments_with(
            &breaker,
            &order,
            || *clock.lock().unwrap(),
            |ep| {
                called.push(ep);
                async move {
                    match ep {
                        FreeEndpoint::Bing => Err(EndpointError {
                            error: AppError::other("Bing 503"),
                            retry_after: Some(Duration::from_secs(90)),
                        }),
                        FreeEndpoint::GooglePrimary => Err(EndpointError {
                            error: AppError::other("Google primary timeout"),
                            retry_after: Some(Duration::from_secs(300)),
                        }),
                        FreeEndpoint::GoogleMirror => Ok(vec!["翻译成功".to_string()]),
                        FreeEndpoint::Deepl => unreachable!(),
                    }
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(ok, vec!["翻译成功"]);
        assert_eq!(
            called,
            vec![
                FreeEndpoint::Bing,
                FreeEndpoint::GooglePrimary,
                FreeEndpoint::GoogleMirror
            ]
        );

        // Now GoogleMirror and DeepL also fail → all 4 endpoints are cooling.
        let err = translate_segments_with(
            &breaker,
            &order,
            || *clock.lock().unwrap(),
            |ep| async move {
                Err(EndpointError {
                    error: AppError::other(format!("{} down", ep.label())),
                    retry_after: Some(Duration::from_secs(200)),
                })
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code_str(), "freeTranslationAllFailed");
        assert!(matches!(
            &err,
            AppError::CodedDetail("freeTranslationAllFailed", _)
        ));
        let msg = err.to_string();
        assert!(msg.contains("freeTranslationAllFailed"), "{msg}");
        assert!(msg.contains("Google (googleapis)"), "{msg}");
        assert!(msg.contains("DeepL"), "{msg}");
        assert!(msg.contains("skipped:"), "{msg}");

        // Next call while all 4 are cooling probes only Bing (shortest remaining: 90s).
        let mut probed = Vec::new();
        let probe_err = translate_segments_with(
            &breaker,
            &order,
            || *clock.lock().unwrap(),
            |ep| {
                probed.push(ep);
                async move { Err(EndpointError::other("still down")) }
            },
        )
        .await
        .unwrap_err();
        assert_eq!(probed, vec![FreeEndpoint::Bing]);
        assert!(probe_err.to_string().contains("Bing"), "{probe_err}");
    }
}

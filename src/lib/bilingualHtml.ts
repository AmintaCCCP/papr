// Deterministic block-aligned bilingual HTML interleaver.
//
// Mirrors `src-tauri/src/translate.rs` (`extract_translatable_blocks` and
// `is_tweet_card`) so each translated block keyed by `b0`, `b1`, … (or `t0`,
// `t1`, … for tweet cards) is placed directly beneath its exact source block.
// Pure DOMParser-based helper: runs in the webview and in Vitest/jsdom.

import { normalizeBcp47Lang } from "./lang";

const UNWRAP_TAGS = new Set(["div", "article", "section", "main"]);
const SKIP_TEXT_TAGS = new Set([
  "script",
  "style",
  "code",
  "pre",
  "kbd",
  "samp",
]);
const TRANSLATABLE_BLOCK_TAGS = new Set([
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
]);

function unwrapSingleContainers(root: HTMLElement): ChildNode[] {
  let nodes = Array.from(root.childNodes);
  while (true) {
    const elems = nodes.filter(
      (n): n is HTMLElement => n.nodeType === Node.ELEMENT_NODE,
    );
    if (elems.length === 1 && UNWRAP_TAGS.has(elems[0].tagName.toLowerCase())) {
      nodes = Array.from(elems[0].childNodes);
    } else {
      break;
    }
  }
  return nodes;
}

function hasTranslatableText(node: Node): boolean {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.textContent ?? "").trim().length > 0) {
        return true;
      }
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const tag = (child as HTMLElement).tagName.toLowerCase();
      if (!SKIP_TEXT_TAGS.has(tag) && hasTranslatableText(child)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * If `translatedHtml` parses as a single element matching `expectedTag`,
 * return its inner HTML so we don't nest `<li>` inside `<li>` or duplicate
 * heading/blockquote wrappers; otherwise return `translatedHtml` as-is.
 */
function unwrapMatchingTag(
  translatedHtml: string,
  expectedTag: string,
): string {
  const parser = new DOMParser();
  const frag = parser.parseFromString(translatedHtml, "text/html");
  const elems = Array.from(frag.body.children);
  const nonWsText = Array.from(frag.body.childNodes).some(
    (n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "",
  );
  if (
    !nonWsText &&
    elems.length === 1 &&
    elems[0].tagName.toLowerCase() === expectedTag
  ) {
    return elems[0].innerHTML;
  }
  return translatedHtml;
}

function buildTranslatedNode(
  doc: Document,
  key: string,
  sourceTag: string,
  translatedHtml: string,
  lang?: string,
): HTMLDivElement {
  const wrap = doc.createElement("div");
  wrap.className = "papr-bilingual-tr";
  wrap.dataset.bilingualKey = key;
  if (lang) wrap.setAttribute("lang", lang);

  if (/^h[1-6]$/.test(sourceTag)) {
    wrap.classList.add("papr-bilingual-heading", `papr-bilingual-${sourceTag}`);
    wrap.innerHTML = unwrapMatchingTag(translatedHtml, sourceTag);
  } else if (sourceTag === "li") {
    wrap.classList.add("papr-bilingual-li");
    wrap.innerHTML = unwrapMatchingTag(translatedHtml, "li");
  } else if (sourceTag === "blockquote") {
    wrap.classList.add("papr-bilingual-quote");
    wrap.innerHTML = unwrapMatchingTag(translatedHtml, "blockquote");
  } else if (sourceTag === "figcaption") {
    wrap.classList.add("papr-bilingual-caption");
    wrap.innerHTML = unwrapMatchingTag(translatedHtml, "figcaption");
  } else {
    wrap.innerHTML = translatedHtml;
  }

  return wrap;
}

/**
 * Interleave block-keyed translations directly below their matching source
 * blocks in `sourceHtml`. Supports both standard articles (`b0`, `b1`, …) and
 * parser-rendered tweet cards (`t0`, `t1`, … inside `.x-tweet-body`).
 */
export function interleaveBilingualHtml(
  sourceHtml: string,
  blocks: Record<string, string>,
  targetLang?: string | null,
): string {
  if (!sourceHtml || Object.keys(blocks).length === 0) return sourceHtml;

  const lang = normalizeBcp47Lang(targetLang);
  const doc = new DOMParser().parseFromString(sourceHtml, "text/html");

  // Parser-rendered tweet cards: keep all card chrome (`.x-tweet-head`,
  // `.x-quote`, handles, timestamps) intact and append the translated body
  // directly beneath the original body inside each `.x-tweet-body`.
  const tweetBodies = Array.from(doc.body.querySelectorAll(".x-tweet-body"));
  if (tweetBodies.length > 0) {
    let inserted = false;
    tweetBodies.forEach((bodyEl, index) => {
      const key = `t${index}`;
      const trHtml = blocks[key];
      if (!trHtml || !trHtml.trim()) return;
      const trNode = doc.createElement("div");
      trNode.className = "papr-bilingual-tr papr-bilingual-tweet-tr";
      trNode.dataset.bilingualKey = key;
      if (lang) trNode.setAttribute("lang", lang);
      trNode.innerHTML = trHtml;
      bodyEl.appendChild(trNode);
      inserted = true;
    });
    return inserted ? doc.body.innerHTML : sourceHtml;
  }

  // Standard articles: walk DOM in exact lockstep with Rust's
  // `extract_translatable_blocks`, collecting target elements first so DOM
  // insertions never disturb traversal.
  const targets: { el: HTMLElement; key: string; tag: string }[] = [];
  let nextIdx = 0;

  const walk = (nodes: ChildNode[]) => {
    for (const node of nodes) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as HTMLElement;
      const tag = el.tagName.toLowerCase();
      if (SKIP_TEXT_TAGS.has(tag)) continue;
      if (TRANSLATABLE_BLOCK_TAGS.has(tag)) {
        if (hasTranslatableText(el)) {
          targets.push({ el, key: `b${nextIdx++}`, tag });
        }
        continue;
      }
      if (el.childNodes.length > 0) {
        walk(Array.from(el.childNodes));
      }
    }
  };

  walk(unwrapSingleContainers(doc.body));

  let inserted = false;
  for (const { el, key, tag } of targets) {
    const trHtml = blocks[key];
    if (!trHtml || !trHtml.trim()) continue;
    const trNode = buildTranslatedNode(doc, key, tag, trHtml, lang);
    if (tag === "li" || tag === "figcaption") {
      // Keep list items and figure captions structurally valid by placing
      // their translated block inside the element directly beneath the source.
      el.appendChild(trNode);
    } else {
      el.insertAdjacentElement("afterend", trNode);
    }
    inserted = true;
  }

  return inserted ? doc.body.innerHTML : sourceHtml;
}

// Detached HTML enhancement pipeline for reader articles:
// 1. Lazy-loads `highlight.js/lib/core` (+ 16 common languages) only when the
//    article contains a `<pre><code>` block.
// 2. Lazy-loads `katex` (+ its stylesheet) only when the article contains math
//    delimiters (`$$...$$`, `\[...\]`, `\(...\)`, or guarded inline `$...$`).
// 3. Returns synchronously with zero dynamic imports when neither is present.

import type { HLJSApi } from "highlight.js";
import type katexType from "katex";

const CODE_BLOCK_RE = /<pre\b[^>]*>[\s\S]*?<code\b/i;
const DISPLAY_OR_PAREN_MATH_RE = /\$\$|\\\[|\\\(/;

const SKIP_MATH_TAGS = new Set([
  "PRE",
  "CODE",
  "A",
  "KBD",
  "SAMP",
  "VAR",
  "SCRIPT",
  "STYLE",
  "TEXTAREA",
  "NOSCRIPT",
]);

let hljsPromise: Promise<HLJSApi> | null = null;
let katexPromise: Promise<typeof katexType> | null = null;

async function loadHljs(): Promise<HLJSApi> {
  if (!hljsPromise) {
    hljsPromise = (async () => {
      const [
        { default: hljs },
        { default: javascript },
        { default: typescript },
        { default: python },
        { default: rust },
        { default: go },
        { default: bash },
        { default: json },
        { default: css },
        { default: xml },
        { default: sql },
        { default: c },
        { default: cpp },
        { default: java },
        { default: yaml },
        { default: markdown },
        { default: diff },
      ] = await Promise.all([
        import("highlight.js/lib/core"),
        import("highlight.js/lib/languages/javascript"),
        import("highlight.js/lib/languages/typescript"),
        import("highlight.js/lib/languages/python"),
        import("highlight.js/lib/languages/rust"),
        import("highlight.js/lib/languages/go"),
        import("highlight.js/lib/languages/bash"),
        import("highlight.js/lib/languages/json"),
        import("highlight.js/lib/languages/css"),
        import("highlight.js/lib/languages/xml"),
        import("highlight.js/lib/languages/sql"),
        import("highlight.js/lib/languages/c"),
        import("highlight.js/lib/languages/cpp"),
        import("highlight.js/lib/languages/java"),
        import("highlight.js/lib/languages/yaml"),
        import("highlight.js/lib/languages/markdown"),
        import("highlight.js/lib/languages/diff"),
      ]);
      hljs.registerLanguage("javascript", javascript);
      hljs.registerLanguage("typescript", typescript);
      hljs.registerLanguage("python", python);
      hljs.registerLanguage("rust", rust);
      hljs.registerLanguage("go", go);
      hljs.registerLanguage("bash", bash);
      hljs.registerLanguage("json", json);
      hljs.registerLanguage("css", css);
      hljs.registerLanguage("xml", xml);
      hljs.registerLanguage("sql", sql);
      hljs.registerLanguage("c", c);
      hljs.registerLanguage("cpp", cpp);
      hljs.registerLanguage("java", java);
      hljs.registerLanguage("yaml", yaml);
      hljs.registerLanguage("markdown", markdown);
      hljs.registerLanguage("diff", diff);
      return hljs;
    })().catch((err) => {
      hljsPromise = null;
      throw err;
    });
  }
  return hljsPromise;
}

async function loadKatex(): Promise<typeof katexType> {
  if (!katexPromise) {
    katexPromise = (async () => {
      const [{ default: katex }] = await Promise.all([
        import("katex"),
        import("katex/dist/katex.min.css"),
      ]);
      return katex;
    })().catch((err) => {
      katexPromise = null;
      throw err;
    });
  }
  return katexPromise;
}

export function hasCodeBlocks(html: string): boolean {
  return CODE_BLOCK_RE.test(html);
}

/** Fast check for whether the string *might* contain math delimiters.
 *  Avoids dynamically importing KaTeX for plain prose or single-`$` currency. */
export function hasMathDelimiters(html: string): boolean {
  if (DISPLAY_OR_PAREN_MATH_RE.test(html)) return true;
  // Need at least two unescaped `$` signs for inline math.
  let count = 0;
  for (let i = 0; i < html.length; i += 1) {
    if (html[i] === "$" && (i === 0 || html[i - 1] !== "\\")) {
      count += 1;
      if (count >= 2) return true;
    }
  }
  return false;
}

function extractCodeLanguage(el: Element): string | null {
  const classes = [
    ...(el.getAttribute("class") || "").split(/\s+/),
    ...(el.parentElement?.getAttribute("class") || "").split(/\s+/),
  ];
  for (const token of classes) {
    const m = /^(?:language|lang)-([a-zA-Z0-9_+-]+)$/.exec(token);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function isEscaped(text: string, idx: number): boolean {
  let slashes = 0;
  let j = idx - 1;
  while (j >= 0 && text[j] === "\\") {
    slashes += 1;
    j -= 1;
  }
  return slashes % 2 === 1;
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

interface MathSegment {
  kind: "text" | "math";
  value: string;
  display?: boolean;
}

/** Split a plain text node into alternating text and TeX math segments.
 *  Supports `$$...$$`, `\[...\]` (display), `\(...\)`, and guarded `$...$`
 *  (skipping escaped `\$` and currency like `$5`, `$10 to $20`, `$5-$10`). */
export function splitMathSegments(text: string): MathSegment[] | null {
  const segments: MathSegment[] = [];
  let cursor = 0;
  let i = 0;
  let foundMath = false;

  const pushText = (end: number) => {
    if (end > cursor) {
      segments.push({ kind: "text", value: text.slice(cursor, end) });
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // Display math: \[ ... \]
    if (ch === "\\" && text[i + 1] === "[" && !isEscaped(text, i)) {
      let close = text.indexOf("\\]", i + 2);
      while (close !== -1 && isEscaped(text, close)) {
        close = text.indexOf("\\]", close + 2);
      }
      if (close !== -1) {
        const expr = text.slice(i + 2, close).trim();
        if (expr.length > 0) {
          pushText(i);
          segments.push({ kind: "math", value: expr, display: true });
          foundMath = true;
          i = close + 2;
          cursor = i;
          continue;
        }
      }
    }

    // Inline math: \( ... \)
    if (ch === "\\" && text[i + 1] === "(" && !isEscaped(text, i)) {
      let close = text.indexOf("\\)", i + 2);
      while (close !== -1 && isEscaped(text, close)) {
        close = text.indexOf("\\)", close + 2);
      }
      if (close !== -1) {
        const expr = text.slice(i + 2, close).trim();
        if (expr.length > 0) {
          pushText(i);
          segments.push({ kind: "math", value: expr, display: false });
          foundMath = true;
          i = close + 2;
          cursor = i;
          continue;
        }
      }
    }

    // Display math: $$ ... $$
    if (ch === "$" && text[i + 1] === "$" && !isEscaped(text, i)) {
      let close = text.indexOf("$$", i + 2);
      while (close !== -1 && isEscaped(text, close)) {
        close = text.indexOf("$$", close + 2);
      }
      if (close !== -1) {
        const expr = text.slice(i + 2, close).trim();
        if (expr.length > 0) {
          pushText(i);
          segments.push({ kind: "math", value: expr, display: true });
          foundMath = true;
          i = close + 2;
          cursor = i;
          continue;
        }
      }
    }

    // Guarded inline math: $ ... $
    if (
      ch === "$" &&
      text[i + 1] !== "$" &&
      !isEscaped(text, i) &&
      !isAsciiDigit(text[i - 1])
    ) {
      const firstChar = text[i + 1];
      if (firstChar && !isWhitespace(firstChar) && firstChar !== "\n") {
        let j = i + 1;
        let close = -1;
        while (j < text.length) {
          const c = text[j];
          if (c === "\n") break;
          if (c === "$" && !isEscaped(text, j)) {
            if (text[j + 1] === "$") {
              // Avoid eating half of a `$$` delimiter.
              break;
            }
            const prevChar = text[j - 1];
            const nextChar = text[j + 1];
            if (!isWhitespace(prevChar) && !isAsciiDigit(nextChar)) {
              close = j;
              break;
            }
          }
          j += 1;
        }
        if (close !== -1) {
          const expr = text.slice(i + 1, close);
          // Reject plain currency/numeric spans like `$5-$10` or `$100` pairs
          // where the inner text is purely currency punctuation/digits or
          // ends with a trailing hyphen/punctuation before another `$`.
          const looksLikeCurrencyRange =
            /^\d[\d,.\s]*(?:[-–—]|to|and|or)\s*$/i.test(expr);
          if (expr.length > 0 && !looksLikeCurrencyRange) {
            pushText(i);
            segments.push({ kind: "math", value: expr, display: false });
            foundMath = true;
            i = close + 1;
            cursor = i;
            continue;
          }
        }
      }
    }

    i += 1;
  }

  if (!foundMath) return null;
  pushText(text.length);
  return segments;
}

function shouldSkipMathAncestor(node: Node): boolean {
  let cur: Node | null = node.parentNode;
  while (cur && cur.nodeType === Node.ELEMENT_NODE) {
    const el = cur as Element;
    if (SKIP_MATH_TAGS.has(el.tagName)) return true;
    if (el.classList.contains("katex")) return true;
    cur = cur.parentNode;
  }
  return false;
}

/** Enhance sanitized article HTML in a detached DOM with syntax highlighting
 *  and KaTeX math rendering. Returns synchronously with zero dynamic imports
 *  when the HTML contains neither code blocks nor math delimiters. */
export function enhanceArticleHtml(html: string): Promise<string> {
  if (!html) return Promise.resolve(html);
  const needCode = hasCodeBlocks(html);
  const needMath = hasMathDelimiters(html);
  if (!needCode && !needMath) {
    return Promise.resolve(html);
  }

  return (async () => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    let changed = false;

    if (needCode) {
      const codeBlocks = Array.from(doc.body.querySelectorAll("pre code"));
      if (codeBlocks.length > 0) {
        const hljs = await loadHljs();
        for (const codeEl of codeBlocks) {
          const raw = codeEl.textContent ?? "";
          if (!raw.trim()) continue;
          const lang = extractCodeLanguage(codeEl);
          const highlighted =
            lang && hljs.getLanguage(lang)
              ? hljs.highlight(raw, { language: lang, ignoreIllegals: true })
              : hljs.highlightAuto(raw);
          codeEl.innerHTML = highlighted.value;
          codeEl.classList.add("hljs");
          changed = true;
        }
      }
    }

    if (needMath) {
      const textNodes: Text[] = [];
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let cur = walker.nextNode();
      while (cur) {
        const textNode = cur as Text;
        const val = textNode.nodeValue ?? "";
        if (
          val &&
          hasMathDelimiters(val) &&
          !shouldSkipMathAncestor(textNode)
        ) {
          textNodes.push(textNode);
        }
        cur = walker.nextNode();
      }

      if (textNodes.length > 0) {
        const pending: Array<{ node: Text; segments: MathSegment[] }> = [];
        for (const node of textNodes) {
          const segments = splitMathSegments(node.nodeValue ?? "");
          if (segments) {
            pending.push({ node, segments });
          }
        }
        if (pending.length > 0) {
          const katex = await loadKatex();
          for (const { node, segments } of pending) {
            const frag = doc.createDocumentFragment();
            for (const seg of segments) {
              if (seg.kind === "text") {
                frag.appendChild(doc.createTextNode(seg.value));
              } else {
                const rendered = katex.renderToString(seg.value, {
                  displayMode: Boolean(seg.display),
                  output: "html",
                  throwOnError: false,
                });
                const wrapper = doc.createElement("span");
                wrapper.innerHTML = rendered;
                while (wrapper.firstChild) {
                  frag.appendChild(wrapper.firstChild);
                }
              }
            }
            node.parentNode?.replaceChild(frag, node);
            changed = true;
          }
        }
      }
    }

    return changed ? doc.body.innerHTML : html;
  })();
}

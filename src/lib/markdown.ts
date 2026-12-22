// Render markdown produced by the AI features (summaries, Q&A, digests).
//
// The text is LLM output, but the LLM summarizes attacker-influenced feed
// content, so its markdown can carry raw HTML. `marked` does not sanitize,
// and the result is injected via dangerouslySetInnerHTML inside a Tauri
// webview — so every render is passed through an allowlist sanitizer first.

import { Marked } from "marked";

const markdownParser = new Marked({ breaks: true, gfm: true });

// Elements removed wholesale, including their text content.
const DROP_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "template",
  "link",
  "meta",
  "form",
  "input",
  "button",
  "svg",
]);

// Elements kept as-is. Anything else is unwrapped to its children.
const ALLOWED_TAGS = new Set([
  "p",
  "br",
  "hr",
  "span",
  "div",
  "blockquote",
  "pre",
  "code",
  "strong",
  "em",
  "b",
  "i",
  "u",
  "s",
  "del",
  "mark",
  "sub",
  "sup",
  "ul",
  "ol",
  "li",
  "a",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
]);

// Per-tag attribute allowlist. Everything not listed (incl. on* handlers,
// style, srcset) is stripped.
const ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(["href", "title"]),
  td: new Set(["colspan", "rowspan", "align"]),
  th: new Set(["colspan", "rowspan", "scope", "align"]),
};

const SAFE_HREF =
  /^(https?:|mailto:|papr:\/\/article\/\d+$|papr:\/\/highlight\/\d+\/\d+$)/i;
const SAFE_ALIGN = new Set(["left", "center", "right"]);

function sanitizeElement(el: Element) {
  // Depth-first: process children before the element may be unwrapped.
  for (const child of Array.from(el.children)) sanitizeElement(child);

  const tag = el.tagName.toLowerCase();

  // GFM task lists emit `<input type="checkbox" disabled checked>`. Keep only
  // that inert, display-only form (no name/value/form); every other input is
  // still dropped.
  if (tag === "input") {
    const type = (el.getAttribute("type") ?? "").toLowerCase();
    if (type === "checkbox" && el.hasAttribute("disabled")) {
      for (const attr of Array.from(el.attributes)) {
        if (
          !["type", "checked", "disabled"].includes(attr.name.toLowerCase())
        ) {
          el.removeAttribute(attr.name);
        }
      }
      return;
    }
  }

  if (DROP_TAGS.has(tag)) {
    el.remove();
    return;
  }
  if (!ALLOWED_TAGS.has(tag)) {
    el.replaceWith(...Array.from(el.childNodes)); // unwrap, keep contents
    return;
  }

  const allowed = ALLOWED_ATTRS[tag];
  for (const attr of Array.from(el.attributes)) {
    if (!allowed || !allowed.has(attr.name.toLowerCase())) {
      el.removeAttribute(attr.name);
    }
  }
  if (tag === "a") {
    const href = (el.getAttribute("href") ?? "").trim();
    if (SAFE_HREF.test(href)) {
      el.setAttribute("rel", "noopener noreferrer nofollow");
    } else {
      el.removeAttribute("href");
    }
  }
  if ((tag === "td" || tag === "th") && el.hasAttribute("align")) {
    const align = (el.getAttribute("align") ?? "").trim().toLowerCase();
    if (SAFE_ALIGN.has(align)) {
      el.setAttribute("align", align);
    } else {
      el.removeAttribute("align");
    }
  }
}

export interface RenderMarkdownOptions {
  /** Wrap each sanitized `<table>` in a `<div class="...">` for horizontal overflow scroll. */
  tableWrapClass?: string;
}

export function renderMarkdown(
  text: string,
  options?: RenderMarkdownOptions,
): string {
  const raw = markdownParser.parse(text, { async: false });
  // DOMParser documents are inert — nothing here executes.
  const doc = new DOMParser().parseFromString(raw, "text/html");
  for (const child of Array.from(doc.body.children)) sanitizeElement(child);
  if (options?.tableWrapClass) {
    for (const table of Array.from(doc.body.querySelectorAll("table"))) {
      const wrap = doc.createElement("div");
      wrap.className = options.tableWrapClass;
      table.replaceWith(wrap);
      wrap.appendChild(table);
    }
  }
  return doc.body.innerHTML;
}

/** Convert VitePress/Docusaurus `::: tip ... :::` container blocks used in
 *  RSSHub route docs into standard Markdown blockquotes before parsing. */
function normalizeAdmonitions(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let inAdmonition = false;
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      out.push(inAdmonition ? `> ${line}` : line);
      continue;
    }
    if (!inFence && !inAdmonition) {
      const open =
        /^\s*:::\s*(tip|info|note|warning|caution|danger|details)(?:\s+(.*))?$/i.exec(
          line,
        );
      if (open) {
        inAdmonition = true;
        const title = open[2]?.trim();
        if (title) out.push(`> **${title}**`, ">");
        continue;
      }
    } else if (!inFence && inAdmonition) {
      if (/^\s*:::\s*$/.test(line)) {
        inAdmonition = false;
        continue;
      }
      out.push(line.trim() === "" ? ">" : `> ${line}`);
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Render an RSSHub route/parameter Markdown description with GFM tables
 *  wrapped for horizontal scrolling inside narrow dialog panels. */
export function renderRsshubMarkdown(text: string): string {
  return renderMarkdown(normalizeAdmonitions(text), {
    tableWrapClass: "rsshub-md-table-wrap",
  });
}

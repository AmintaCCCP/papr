import type { ArticleDetail } from "../types";
import { extractBriefingArticleIds } from "./briefingActions";

export interface BriefingCitationRef {
  articleId: number;
  highlightId?: number;
  label?: string;
}

const ARTICLE_HREF_RE = /^papr:\/\/article\/(\d+)$/i;
const HIGHLIGHT_HREF_RE = /^papr:\/\/highlight\/(\d+)\/(\d+)$/i;
const MARKDOWN_CITATION_RE =
  /\[([^\]]+)\]\((papr:\/\/(?:article\/\d+|highlight\/\d+\/\d+))\)|papr:\/\/(?:article\/(\d+)|highlight\/(\d+)\/(\d+))/gi;

/** Parse a `papr://article/{id}` or `papr://highlight/{articleId}/{hlId}` href. */
export function parseBriefingCitationHref(
  href: string | null | undefined,
): BriefingCitationRef | null {
  if (!href) return null;
  const trimmed = href.trim();
  const hlMatch = HIGHLIGHT_HREF_RE.exec(trimmed);
  if (hlMatch) {
    const articleId = Number(hlMatch[1]);
    const highlightId = Number(hlMatch[2]);
    if (
      Number.isSafeInteger(articleId) &&
      articleId > 0 &&
      Number.isSafeInteger(highlightId) &&
      highlightId > 0
    ) {
      return { articleId, highlightId };
    }
    return null;
  }
  const artMatch = ARTICLE_HREF_RE.exec(trimmed);
  if (artMatch) {
    const articleId = Number(artMatch[1]);
    if (Number.isSafeInteger(articleId) && articleId > 0) {
      return { articleId };
    }
  }
  return null;
}

/** Extract deduplicated briefing citations (articles and highlights) in
 *  appearance order, preserving optional markdown link labels. */
export function extractBriefingCitations(
  markdown: string,
): BriefingCitationRef[] {
  if (!markdown) return [];
  const seen = new Set<number>();
  const out: BriefingCitationRef[] = [];

  for (const match of markdown.matchAll(MARKDOWN_CITATION_RE)) {
    const mdLabel = match[1]?.trim();
    const mdHref = match[2];
    if (mdHref) {
      const parsed = parseBriefingCitationHref(mdHref);
      if (parsed && !seen.has(parsed.articleId)) {
        seen.add(parsed.articleId);
        out.push(mdLabel ? { ...parsed, label: mdLabel } : parsed);
      }
      continue;
    }
    if (match[3]) {
      const articleId = Number(match[3]);
      if (
        Number.isSafeInteger(articleId) &&
        articleId > 0 &&
        !seen.has(articleId)
      ) {
        seen.add(articleId);
        out.push({ articleId });
      }
      continue;
    }
    if (match[4] && match[5]) {
      const articleId = Number(match[4]);
      const highlightId = Number(match[5]);
      if (
        Number.isSafeInteger(articleId) &&
        articleId > 0 &&
        Number.isSafeInteger(highlightId) &&
        highlightId > 0 &&
        !seen.has(articleId)
      ) {
        seen.add(articleId);
        out.push({ articleId, highlightId });
      }
    }
  }

  // Ensure parity with extractBriefingArticleIds in case of any unusual syntax.
  for (const id of extractBriefingArticleIds(markdown)) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push({ articleId: id });
    }
  }

  return out;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
};

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (full, entity: string) => {
      const lower = entity.toLowerCase();
      if (lower.startsWith("#x")) {
        const code = Number.parseInt(lower.slice(2), 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : full;
      }
      if (lower.startsWith("#")) {
        const code = Number.parseInt(lower.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : full;
      }
      return NAMED_ENTITIES[lower] ?? full;
    },
  );
}

/** Extract a clean plain-text excerpt from raw article HTML. */
export function extractPlainTextExcerpt(
  html: string | null | undefined,
  maxLength = 420,
): string {
  if (!html) return "";
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(
      /<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi,
      " ",
    )
    .replace(/<(br|hr)\b[^>]*\/?>/gi, " ")
    .replace(
      /<\/?(p|div|li|blockquote|h[1-6]|section|article|tr|dd|dt|header|footer|nav|aside|main|table|ul|ol|pre)\b[^>]*>/gi,
      " ",
    )
    .replace(/<[^>]+>/g, "");

  const decoded = decodeHtmlEntities(cleaned).replace(/\s+/g, " ").trim();

  if (!decoded) return "";
  if (decoded.length <= maxLength) return decoded;

  const sliced = decoded.slice(0, maxLength).trimEnd();
  // Avoid cutting in the middle of a Latin word when possible.
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace > maxLength * 0.72) {
    return `${sliced.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${sliced}…`;
}

export interface PreviewSummaryResult {
  text: string;
  kind: "aiSummary" | "excerpt" | "empty";
}

/** Prefer `aiSummary`; otherwise extract clean plain-text excerpt from
 *  `extractedHtml` or `contentHtml`. */
export function resolvePreviewSummary(
  article: Pick<ArticleDetail, "aiSummary" | "extractedHtml" | "contentHtml">,
  maxLength = 420,
): PreviewSummaryResult {
  const ai = article.aiSummary?.trim();
  if (ai) {
    return { text: ai, kind: "aiSummary" };
  }
  const fromExtracted = extractPlainTextExcerpt(
    article.extractedHtml,
    maxLength,
  );
  if (fromExtracted) {
    return { text: fromExtracted, kind: "excerpt" };
  }
  const fromContent = extractPlainTextExcerpt(article.contentHtml, maxLength);
  if (fromContent) {
    return { text: fromContent, kind: "excerpt" };
  }
  return { text: "", kind: "empty" };
}

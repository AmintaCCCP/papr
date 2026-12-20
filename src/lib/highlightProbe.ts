import type { ReaderTranslationMode } from "../store";
import { findAnchor, type HighlightAnchor } from "./anchor";
import { interleaveBilingualHtml } from "./bilingualHtml";

export type HighlightTranslationMode = ReaderTranslationMode;

export interface HighlightViewVariant {
  showExtracted: boolean;
  translationMode: HighlightTranslationMode;
}

export interface HighlightProbeInput {
  anchor: HighlightAnchor;
  currentShowExtracted: boolean;
  currentTranslationMode: HighlightTranslationMode;
  feedHtml: string;
  extractedHtml: string;
  translatedHtml: string;
  translatedBlocks: Record<string, string>;
  /** Optional HTML normalization applied before rendering (e.g. `rewriteTcoLinkText`). */
  transformHtml?: (html: string) => string;
}

function htmlToPlainText(html: string): string {
  if (!html) return "";
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(html, "text/html");
    return doc.body.textContent ?? "";
  }
  return html.replace(/<[^>]+>/g, "");
}

function matchesHtml(
  html: string,
  anchor: HighlightAnchor,
  transformHtml?: (h: string) => string,
): boolean {
  if (!html) return false;
  if (transformHtml) {
    const transformed = transformHtml(html);
    if (findAnchor(htmlToPlainText(transformed), anchor) !== null) {
      return true;
    }
    if (
      transformed !== html &&
      findAnchor(htmlToPlainText(html), anchor) !== null
    ) {
      return true;
    }
    return false;
  }
  return findAnchor(htmlToPlainText(html), anchor) !== null;
}

/**
 * Probe already-available article body variants for a highlight anchor without
 * triggering network fetches.
 *
 * Deterministic probe order:
 *   1. Alternate original body (feed <-> extracted, plus current original body
 *      when currently viewing a translated/bilingual mode).
 *   2. Cached translated view.
 *   3. Cached bilingual view(s).
 */
export function probeHighlightVariant(
  input: HighlightProbeInput,
): HighlightViewVariant | null {
  const {
    anchor,
    currentShowExtracted,
    currentTranslationMode,
    feedHtml,
    extractedHtml,
    translatedHtml,
    translatedBlocks,
    transformHtml,
  } = input;

  const hasExtracted = Boolean(extractedHtml);
  const effectiveShowExtracted = currentShowExtracted && hasExtracted;
  const currentBaseHtml = effectiveShowExtracted ? extractedHtml : feedHtml;
  const altShowExtracted = hasExtracted ? !effectiveShowExtracted : false;
  const altBaseHtml = hasExtracted
    ? altShowExtracted
      ? extractedHtml
      : feedHtml
    : "";
  const hasBlocks = Object.keys(translatedBlocks).length > 0;

  const candidates: Array<HighlightViewVariant & { html: string }> = [];

  // 1. Original body variants first (current base if leaving translation, then
  //    alternate feed <-> extracted body).
  if (currentTranslationMode !== "original" && currentBaseHtml) {
    candidates.push({
      showExtracted: effectiveShowExtracted,
      translationMode: "original",
      html: currentBaseHtml,
    });
  }
  if (hasExtracted && altBaseHtml) {
    candidates.push({
      showExtracted: altShowExtracted,
      translationMode: "original",
      html: altBaseHtml,
    });
  }

  // 2. Cached translated view.
  if (translatedHtml && currentTranslationMode !== "translation") {
    candidates.push({
      showExtracted: effectiveShowExtracted,
      translationMode: "translation",
      html: translatedHtml,
    });
  }

  // 3. Cached bilingual views (current base body first, then alternate base).
  if (hasBlocks) {
    if (currentBaseHtml && currentTranslationMode !== "bilingual") {
      candidates.push({
        showExtracted: effectiveShowExtracted,
        translationMode: "bilingual",
        html: interleaveBilingualHtml(currentBaseHtml, translatedBlocks),
      });
    }
    if (hasExtracted && altBaseHtml) {
      candidates.push({
        showExtracted: altShowExtracted,
        translationMode: "bilingual",
        html: interleaveBilingualHtml(altBaseHtml, translatedBlocks),
      });
    }
  }

  for (const candidate of candidates) {
    if (matchesHtml(candidate.html, anchor, transformHtml)) {
      return {
        showExtracted: candidate.showExtracted,
        translationMode: candidate.translationMode,
      };
    }
  }

  return null;
}

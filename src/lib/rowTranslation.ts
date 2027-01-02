// Pure view-model for a single article-list row's translation state. Kept free
// of any Tauri/API imports (type-only imports below are erased at build time) so
// the row-display branching is unit-testable in a plain node environment and the
// row JSX in ArticleList can stay declarative.

import type { ListTranslationJob } from "../listTranslation";
import type { ArticleSummary } from "../types";
import { normalizeBcp47Lang } from "./lang";
import { normalizeTitle } from "./titleNormalize";

export interface RowTranslation {
  /** A translated title/snippet is being shown. */
  hasTranslation: boolean;
  /** The row's translation is queued or in flight. */
  isTranslating: boolean;
  /** Resolved error message to surface on the row, or null. */
  error: string | null;
  /** The primary title to render (translated when available, else the original). */
  title: string;
  /** BCP 47 lang tag for `title` when `title` is translated, else undefined. */
  titleLang: string | undefined;
  /** The secondary original title to stack beneath `title` when bilingual list
   *  titles are enabled and the translated title differs from the original. */
  originalTitle: string | null;
  /** The snippet to render (translated when available, else the original). */
  snippet: string | null;
  /** BCP 47 lang tag for `snippet` when `snippet` is translated, else undefined. */
  snippetLang: string | undefined;
  /** Normalized BCP 47 target language when a translation is active. */
  translatedLang: string | undefined;
}

/**
 * Decide what one list row should display given its (maybe-absent) translation
 * job and the current list-translation mode. In "off" mode the original title
 * and snippet always win; in "auto" mode a completed job's text replaces them
 * (and exposes `originalTitle` for stacked bilingual display when `bilingual`
 * is enabled) while queued/in-flight/error states are surfaced.
 */
export const resolveRowTranslation = (
  source: Pick<ArticleSummary, "title" | "snippet">,
  job: ListTranslationJob | undefined,
  mode: "off" | "auto",
  unknownError: string,
  bilingual = true,
): RowTranslation => {
  const sourceTitle = normalizeTitle(source.title);
  const show = mode === "auto";
  const translated = job?.status === "done" && (!!job.title || !!job.snippet);
  const hasTranslation = show && translated;
  const translatedTitle = hasTranslation
    ? normalizeTitle(job?.title ?? "")
    : "";
  const translatedSnippet = hasTranslation ? job?.snippet?.trim() || "" : "";
  const translatedLang = hasTranslation
    ? normalizeBcp47Lang(job?.lang)
    : undefined;
  const showOriginalTitle =
    hasTranslation &&
    bilingual &&
    translatedTitle.length > 0 &&
    translatedTitle !== sourceTitle;
  return {
    hasTranslation,
    isTranslating:
      show && (job?.status === "queued" || job?.status === "translating"),
    error: show && job?.status === "error" ? job.error || unknownError : null,
    title: translatedTitle || sourceTitle,
    titleLang: translatedTitle ? translatedLang : undefined,
    originalTitle: showOriginalTitle ? sourceTitle : null,
    snippet: hasTranslation ? job!.snippet || source.snippet : source.snippet,
    snippetLang: translatedSnippet ? translatedLang : undefined,
    translatedLang,
  };
};

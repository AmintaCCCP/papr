import type {
  WikiDraftBatch,
  WikiDraftPage,
  WikiExistingPage,
  WikiQuoteCitation,
} from "../components/WikiCompileDialog";

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Mirrors `papr_core::wiki_compile::sanitize_segment` without pulling in React/DOM modules. */
export function slugifyWikiTitle(raw: string, fallback = "untitled"): string {
  let out = "";
  let charCount = 0;
  let prevDash = false;
  for (const ch of raw.trim()) {
    if (/[a-zA-Z0-9]/.test(ch)) {
      out += ch.toLowerCase();
      charCount += 1;
      prevDash = false;
    } else if (/[\p{L}\p{N}]/u.test(ch)) {
      const lower = ch.toLowerCase();
      out += lower;
      charCount += [...lower].length;
      prevDash = false;
    } else if (/[\s\-_/.]/.test(ch) && !prevDash && charCount > 0) {
      out += "-";
      charCount += 1;
      prevDash = true;
    }
    if (charCount >= 64) break;
  }
  const trimmed = out.replace(/^-+|-+$/g, "");
  if (!trimmed || trimmed === "." || trimmed === "..") return fallback;
  if (WINDOWS_RESERVED_NAMES.test(trimmed)) return `${trimmed}-page`;
  return trimmed;
}

export interface WikiQuoteMoveResult {
  batch: WikiDraftBatch;
  movedQuote: WikiQuoteCitation | null;
  targetDraftIndex: number | null;
  sourceEmptied: boolean;
  deduplicated: boolean;
}

function isSameQuote(a: WikiQuoteCitation, b: WikiQuoteCitation): boolean {
  if (a.highlightId !== null && b.highlightId !== null) {
    return a.highlightId === b.highlightId;
  }
  return a.articleId === b.articleId && a.quote === b.quote;
}

function recomputeDraftCounts(
  draft: WikiDraftPage,
  quotes: WikiQuoteCitation[],
): WikiDraftPage {
  const verifiedCount = quotes.filter((q) => q.verified).length;
  const totalCandidateQuotes = quotes.length + draft.rejectedQuotes.length;
  return {
    ...draft,
    quotes,
    verifiedCount,
    totalCandidateQuotes,
  };
}

function appendQuoteUnique(
  draft: WikiDraftPage,
  quote: WikiQuoteCitation,
): { draft: WikiDraftPage; deduplicated: boolean } {
  const exists = draft.quotes.some((q) => isSameQuote(q, quote));
  if (exists) {
    return {
      draft: recomputeDraftCounts(draft, [...draft.quotes]),
      deduplicated: true,
    };
  }
  return {
    draft: recomputeDraftCounts(draft, [...draft.quotes, quote]),
    deduplicated: false,
  };
}

function removeQuoteAt(
  draft: WikiDraftPage,
  quoteIndex: number,
): {
  nextSource: WikiDraftPage;
  removed: WikiQuoteCitation;
  sourceEmptied: boolean;
} {
  const removed = draft.quotes[quoteIndex];
  const remaining = draft.quotes.filter((_, idx) => idx !== quoteIndex);
  const sourceEmptied = remaining.length === 0;
  const updated = recomputeDraftCounts(draft, remaining);
  return {
    nextSource: sourceEmptied ? { ...updated, keep: false } : updated,
    removed,
    sourceEmptied,
  };
}

function makeUniqueSlugAndId(
  drafts: WikiDraftPage[],
  baseTitle: string,
): { id: string; slug: string } {
  const baseSlug = slugifyWikiTitle(baseTitle, "untitled");
  const usedSlugs = new Set(drafts.map((d) => d.slug));
  const usedIds = new Set(drafts.map((d) => d.id));

  let slug = baseSlug;
  let suffix = 2;
  while (usedSlugs.has(slug)) {
    slug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }

  let idIndex = drafts.length + 1;
  let id = `d${idIndex}-${slug}`;
  while (usedIds.has(id)) {
    idIndex += 1;
    id = `d${idIndex}-${slug}`;
  }

  return { id, slug };
}

function noOp(batch: WikiDraftBatch): WikiQuoteMoveResult {
  return {
    batch,
    movedQuote: null,
    targetDraftIndex: null,
    sourceEmptied: false,
    deduplicated: false,
  };
}

function isValidQuoteCoord(
  batch: WikiDraftBatch,
  sourceDraftIndex: number,
  quoteIndex: number,
): boolean {
  if (
    sourceDraftIndex < 0 ||
    sourceDraftIndex >= batch.drafts.length ||
    !Number.isInteger(sourceDraftIndex)
  ) {
    return false;
  }
  const source = batch.drafts[sourceDraftIndex];
  return (
    Number.isInteger(quoteIndex) &&
    quoteIndex >= 0 &&
    quoteIndex < source.quotes.length
  );
}

/**
 * Move a single quote from `sourceDraftIndex` to another draft `targetDraftIndex`
 * in the same batch. Deduplicates by `highlightId` or `(articleId, quote)`,
 * recomputes verification counts on both drafts, and marks the source draft
 * `keep = false` when it becomes empty.
 */
export function moveQuoteToDraft(
  batch: WikiDraftBatch,
  sourceDraftIndex: number,
  quoteIndex: number,
  targetDraftIndex: number,
): WikiQuoteMoveResult {
  if (
    !isValidQuoteCoord(batch, sourceDraftIndex, quoteIndex) ||
    !Number.isInteger(targetDraftIndex) ||
    targetDraftIndex < 0 ||
    targetDraftIndex >= batch.drafts.length ||
    sourceDraftIndex === targetDraftIndex
  ) {
    return noOp(batch);
  }

  const source = batch.drafts[sourceDraftIndex];
  const target = batch.drafts[targetDraftIndex];
  const { nextSource, removed, sourceEmptied } = removeQuoteAt(
    source,
    quoteIndex,
  );
  const { draft: nextTarget, deduplicated } = appendQuoteUnique(
    target,
    removed,
  );

  const nextDrafts = batch.drafts.map((d, idx) => {
    if (idx === sourceDraftIndex) return nextSource;
    if (idx === targetDraftIndex) return nextTarget;
    return d;
  });

  return {
    batch: { ...batch, drafts: nextDrafts },
    movedQuote: removed,
    targetDraftIndex,
    sourceEmptied,
    deduplicated,
  };
}

/**
 * Route a single quote to an existing vault page. If the batch already contains
 * a `mode === "merge"` draft targeting `page.relativePath`, appends to it;
 * otherwise appends a newly synthesized `mode: "merge"` draft bound to `page`.
 */
export function moveQuoteToExistingPage(
  batch: WikiDraftBatch,
  sourceDraftIndex: number,
  quoteIndex: number,
  page: WikiExistingPage,
): WikiQuoteMoveResult {
  if (!isValidQuoteCoord(batch, sourceDraftIndex, quoteIndex)) {
    return noOp(batch);
  }

  const existingDraftIdx = batch.drafts.findIndex(
    (d) =>
      d.mode === "merge" && d.existingMatch?.relativePath === page.relativePath,
  );

  if (existingDraftIdx === sourceDraftIndex) {
    return noOp(batch);
  }

  if (existingDraftIdx >= 0) {
    return moveQuoteToDraft(
      batch,
      sourceDraftIndex,
      quoteIndex,
      existingDraftIdx,
    );
  }

  const source = batch.drafts[sourceDraftIndex];
  const { nextSource, removed, sourceEmptied } = removeQuoteAt(
    source,
    quoteIndex,
  );

  const usedIds = new Set(batch.drafts.map((d) => d.id));
  let idIdx = batch.drafts.length + 1;
  const baseSlug = slugifyWikiTitle(page.slug || page.title, "untitled");
  let newId = `d${idIdx}-${baseSlug}`;
  while (usedIds.has(newId)) {
    idIdx += 1;
    newId = `d${idIdx}-${baseSlug}`;
  }

  const newMergeDraft: WikiDraftPage = recomputeDraftCounts(
    {
      id: newId,
      title: page.title,
      slug: page.slug,
      domain: page.domain,
      tags: [...page.tags],
      summaryParagraphs: [],
      quotes: [],
      rejectedQuotes: [],
      verifiedCount: 0,
      totalCandidateQuotes: 0,
      mode: "merge",
      existingMatch: page,
      keep: true,
    },
    [removed],
  );

  const nextDrafts = [
    ...batch.drafts.slice(0, sourceDraftIndex),
    nextSource,
    ...batch.drafts.slice(sourceDraftIndex + 1),
    newMergeDraft,
  ];

  return {
    batch: { ...batch, drafts: nextDrafts },
    movedQuote: removed,
    targetDraftIndex: nextDrafts.length - 1,
    sourceEmptied,
    deduplicated: false,
  };
}

/**
 * Split a single quote out of `sourceDraftIndex` into a brand-new
 * `mode: "create"` draft appended to `batch.drafts`, inheriting the source
 * draft's `domain` and generating a unique `id` and `slug`.
 */
export function splitQuoteToNewDraft(
  batch: WikiDraftBatch,
  sourceDraftIndex: number,
  quoteIndex: number,
  defaultTitle: string,
): WikiQuoteMoveResult {
  if (!isValidQuoteCoord(batch, sourceDraftIndex, quoteIndex)) {
    return noOp(batch);
  }

  const source = batch.drafts[sourceDraftIndex];
  const { nextSource, removed, sourceEmptied } = removeQuoteAt(
    source,
    quoteIndex,
  );

  const title = defaultTitle.trim() || removed.articleTitle || "Untitled";
  const { id, slug } = makeUniqueSlugAndId(batch.drafts, title);

  const newCreateDraft: WikiDraftPage = recomputeDraftCounts(
    {
      id,
      title,
      slug,
      domain: source.domain,
      tags: [...source.tags],
      summaryParagraphs: [],
      quotes: [],
      rejectedQuotes: [],
      verifiedCount: 0,
      totalCandidateQuotes: 0,
      mode: "create",
      existingMatch: null,
      keep: true,
    },
    [removed],
  );

  const nextDrafts = [
    ...batch.drafts.slice(0, sourceDraftIndex),
    nextSource,
    ...batch.drafts.slice(sourceDraftIndex + 1),
    newCreateDraft,
  ];

  return {
    batch: { ...batch, drafts: nextDrafts },
    movedQuote: removed,
    targetDraftIndex: nextDrafts.length - 1,
    sourceEmptied,
    deduplicated: false,
  };
}

/**
 * Remove a single quote from `sourceDraftIndex`, recompute counts, and mark
 * the source draft `keep = false` if no quotes remain.
 */
export function removeQuoteFromDraft(
  batch: WikiDraftBatch,
  sourceDraftIndex: number,
  quoteIndex: number,
): WikiQuoteMoveResult {
  if (!isValidQuoteCoord(batch, sourceDraftIndex, quoteIndex)) {
    return noOp(batch);
  }

  const source = batch.drafts[sourceDraftIndex];
  const { nextSource, removed, sourceEmptied } = removeQuoteAt(
    source,
    quoteIndex,
  );

  const nextDrafts = batch.drafts.map((d, idx) =>
    idx === sourceDraftIndex ? nextSource : d,
  );

  return {
    batch: { ...batch, drafts: nextDrafts },
    movedQuote: removed,
    targetDraftIndex: null,
    sourceEmptied,
    deduplicated: false,
  };
}

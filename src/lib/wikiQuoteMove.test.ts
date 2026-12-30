import { describe, expect, it } from "vitest";
import type {
  WikiDraftBatch,
  WikiExistingPage,
  WikiQuoteCitation,
} from "../components/WikiCompileDialog";
import {
  moveQuoteToDraft,
  moveQuoteToExistingPage,
  removeQuoteFromDraft,
  splitQuoteToNewDraft,
} from "./wikiQuoteMove";

function makeQuote(
  overrides: Partial<WikiQuoteCitation> = {},
): WikiQuoteCitation {
  return {
    highlightId: 1,
    articleId: 101,
    articleTitle: "Local-First Software",
    articleUrl: "https://example.com/local-first",
    quote: "Data ownership belongs on the user's device.",
    note: "Core thesis",
    verified: true,
    rejectionReason: null,
    ...overrides,
  };
}

function makeExistingPage(
  overrides: Partial<WikiExistingPage> = {},
): WikiExistingPage {
  return {
    relativePath: "wiki/design/typography.md",
    title: "Reader Typography",
    domain: "design",
    slug: "typography",
    tags: ["design", "type"],
    sources: [],
    updated: "2026-12-20",
    excerpt: "Typography principles",
    lineCount: 30,
    ...overrides,
  };
}

function makeBatch(): WikiDraftBatch {
  const existingPage = makeExistingPage({
    relativePath: "wiki/systems/raft.md",
    title: "Raft Consensus",
    domain: "systems",
    slug: "raft",
    tags: ["systems"],
  });

  return {
    batchId: "batch-1",
    vaultPath: "/tmp/vault",
    createdAt: "2026-12-26T00:00:00Z",
    updatedAt: "2026-12-26T00:00:00Z",
    sourceHighlightCount: 3,
    sourceArticleCount: 2,
    drafts: [
      {
        id: "d1-raft",
        title: "Raft Consensus",
        slug: "raft",
        domain: "systems",
        tags: ["systems"],
        summaryParagraphs: ["Summary A"],
        quotes: [
          makeQuote({ highlightId: 1, quote: "Quote 1" }),
          makeQuote({ highlightId: 2, quote: "Quote 2" }),
        ],
        rejectedQuotes: [
          makeQuote({
            highlightId: null,
            quote: "Rejected quote",
            verified: false,
            rejectionReason: "mismatch",
          }),
        ],
        verifiedCount: 2,
        totalCandidateQuotes: 3,
        mode: "merge",
        existingMatch: existingPage,
        keep: true,
      },
      {
        id: "d2-local-first",
        title: "Local First",
        slug: "local-first",
        domain: "local-first",
        tags: ["local-first"],
        summaryParagraphs: ["Summary B"],
        quotes: [
          makeQuote({ highlightId: 3, articleId: 102, quote: "Quote 3" }),
        ],
        rejectedQuotes: [],
        verifiedCount: 1,
        totalCandidateQuotes: 1,
        mode: "create",
        existingMatch: null,
        keep: true,
      },
    ],
  };
}

describe("wikiQuoteMove pure engine", () => {
  it("moves a quote to another draft and recomputes counts immutably", () => {
    const original = makeBatch();
    const res = moveQuoteToDraft(original, 0, 1, 1);

    expect(res.sourceEmptied).toBe(false);
    expect(res.deduplicated).toBe(false);
    expect(res.targetDraftIndex).toBe(1);
    expect(res.movedQuote?.highlightId).toBe(2);

    // Original batch is untouched
    expect(original.drafts[0].quotes).toHaveLength(2);
    expect(original.drafts[1].quotes).toHaveLength(1);

    // Updated batch has recalculated counts
    expect(res.batch.drafts[0].quotes).toHaveLength(1);
    expect(res.batch.drafts[0].verifiedCount).toBe(1);
    expect(res.batch.drafts[0].totalCandidateQuotes).toBe(2); // 1 remaining quote + 1 rejected
    expect(res.batch.drafts[0].keep).toBe(true);

    expect(res.batch.drafts[1].quotes).toHaveLength(2);
    expect(res.batch.drafts[1].verifiedCount).toBe(2);
    expect(res.batch.drafts[1].totalCandidateQuotes).toBe(2);
  });

  it("deduplicates by highlightId or articleId + quote when moving to another draft", () => {
    const batch = makeBatch();
    // Duplicate by highlightId
    batch.drafts[1].quotes.push(
      makeQuote({ highlightId: 1, articleId: 999, quote: "Different text" }),
    );
    const res1 = moveQuoteToDraft(batch, 0, 0, 1);
    expect(res1.deduplicated).toBe(true);
    expect(res1.batch.drafts[1].quotes).toHaveLength(2);
    expect(res1.batch.drafts[0].quotes).toHaveLength(1);

    // Duplicate by articleId + quote when highlightId is null
    const batch2 = makeBatch();
    batch2.drafts[0].quotes[0] = makeQuote({
      highlightId: null,
      articleId: 102,
      quote: "Quote 3",
    });
    const res2 = moveQuoteToDraft(batch2, 0, 0, 1);
    expect(res2.deduplicated).toBe(true);
    expect(res2.batch.drafts[1].quotes).toHaveLength(1);
  });

  it("automatically sets keep = false and sourceEmptied = true when the last quote leaves", () => {
    const batch = makeBatch();
    const res = moveQuoteToDraft(batch, 1, 0, 0);

    expect(res.sourceEmptied).toBe(true);
    expect(res.batch.drafts[1].quotes).toHaveLength(0);
    expect(res.batch.drafts[1].verifiedCount).toBe(0);
    expect(res.batch.drafts[1].totalCandidateQuotes).toBe(0);
    expect(res.batch.drafts[1].keep).toBe(false);
  });

  it("appends to an existing merge draft when moving to an existing vault page already in batch", () => {
    const batch = makeBatch();
    const raftPage = batch.drafts[0].existingMatch!;
    const res = moveQuoteToExistingPage(batch, 1, 0, raftPage);

    expect(res.targetDraftIndex).toBe(0);
    expect(res.sourceEmptied).toBe(true);
    expect(res.batch.drafts).toHaveLength(2);
    expect(res.batch.drafts[0].quotes).toHaveLength(3);
    expect(res.batch.drafts[0].verifiedCount).toBe(3);
    expect(res.batch.drafts[0].totalCandidateQuotes).toBe(4);
    expect(res.batch.drafts[1].keep).toBe(false);
  });

  it("creates a new merge draft when moving to an existing vault page not yet in batch", () => {
    const batch = makeBatch();
    const typoPage = makeExistingPage();
    const res = moveQuoteToExistingPage(batch, 0, 1, typoPage);

    expect(res.targetDraftIndex).toBe(2);
    expect(res.sourceEmptied).toBe(false);
    expect(res.batch.drafts).toHaveLength(3);

    const created = res.batch.drafts[2];
    expect(created.mode).toBe("merge");
    expect(created.existingMatch).toEqual(typoPage);
    expect(created.title).toBe("Reader Typography");
    expect(created.domain).toBe("design");
    expect(created.slug).toBe("typography");
    expect(created.keep).toBe(true);
    expect(created.quotes).toHaveLength(1);
    expect(created.verifiedCount).toBe(1);
    expect(created.totalCandidateQuotes).toBe(1);
  });

  it("splits a quote into a new create draft inheriting domain with unique id and slug", () => {
    const batch = makeBatch();
    const res = splitQuoteToNewDraft(batch, 0, 0, "Local First");

    expect(res.targetDraftIndex).toBe(2);
    expect(res.sourceEmptied).toBe(false);
    expect(res.batch.drafts).toHaveLength(3);

    const created = res.batch.drafts[2];
    expect(created.mode).toBe("create");
    expect(created.domain).toBe("systems"); // inherited from source draft
    expect(created.slug).toBe("local-first-2"); // unique slug collision resolved
    expect(created.id).toBe("d3-local-first-2");
    expect(created.existingMatch).toBeNull();
    expect(created.keep).toBe(true);
    expect(created.quotes).toHaveLength(1);
    expect(created.verifiedCount).toBe(1);
  });

  it("removes a quote and marks source draft discarded if emptied", () => {
    const batch = makeBatch();
    const res = removeQuoteFromDraft(batch, 1, 0);

    expect(res.targetDraftIndex).toBeNull();
    expect(res.movedQuote?.highlightId).toBe(3);
    expect(res.sourceEmptied).toBe(true);
    expect(res.batch.drafts[1].quotes).toHaveLength(0);
    expect(res.batch.drafts[1].keep).toBe(false);
  });

  it("returns no-op on invalid indices or same-draft target", () => {
    const batch = makeBatch();
    expect(moveQuoteToDraft(batch, 0, 0, 0).batch).toBe(batch);
    expect(moveQuoteToDraft(batch, -1, 0, 1).batch).toBe(batch);
    expect(moveQuoteToDraft(batch, 0, 99, 1).batch).toBe(batch);
    expect(removeQuoteFromDraft(batch, 5, 0).batch).toBe(batch);
  });
});

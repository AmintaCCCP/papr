import { describe, expect, it } from "vitest";
import type { HighlightWithArticle } from "../types";
import {
  defaultHighlightsFilename,
  filterHighlights,
  formatHighlightsMarkdown,
  groupHighlightsByArticle,
} from "./highlightExport";

function makeHl(
  overrides: Partial<HighlightWithArticle>,
): HighlightWithArticle {
  return {
    id: 1,
    articleId: 10,
    quote: "Warm paper surfaces keep focus on the prose.",
    prefix: "",
    suffix: "",
    textOffset: 0,
    color: "yellow",
    note: "",
    createdAt: "2026-12-18T10:00:00Z",
    articleTitle: "Editorial Quiet Design",
    articleUrl: "https://example.com/editorial-quiet",
    feedId: 100,
    feedTitle: "Design Notes",
    publishedAt: "2026-12-17T08:00:00Z",
    ...overrides,
  };
}

describe("filterHighlights", () => {
  const items = [
    makeHl({
      id: 1,
      quote: "Rust memory safety",
      color: "yellow",
      note: "great point",
      feedId: 1,
      feedTitle: "Systems Weekly",
      articleTitle: "Ownership in Practice",
    }),
    makeHl({
      id: 2,
      quote: "Typography rhythm",
      color: "blue",
      note: "",
      feedId: 2,
      feedTitle: "Design Notes",
      articleTitle: "Setting Serif Type",
    }),
    makeHl({
      id: 3,
      quote: "Local-first archives",
      color: "green",
      note: "check SQLite schema",
      feedId: 1,
      feedTitle: "Systems Weekly",
      articleTitle: "Offline Software",
    }),
  ];

  it("matches across quote, note, articleTitle, and feedTitle", () => {
    expect(
      filterHighlights(items, {
        query: "sqlite",
        color: null,
        feedId: null,
        notesOnly: false,
      }).map((h) => h.id),
    ).toEqual([3]);

    expect(
      filterHighlights(items, {
        query: "serif",
        color: null,
        feedId: null,
        notesOnly: false,
      }).map((h) => h.id),
    ).toEqual([2]);
  });

  it("filters by color, feedId, and notesOnly together", () => {
    expect(
      filterHighlights(items, {
        query: "",
        color: "yellow",
        feedId: 1,
        notesOnly: true,
      }).map((h) => h.id),
    ).toEqual([1]);

    expect(
      filterHighlights(items, {
        query: "",
        color: "blue",
        feedId: null,
        notesOnly: true,
      }),
    ).toEqual([]);
  });
});

describe("groupHighlightsByArticle", () => {
  it("groups by article and orders passages by textOffset within each article", () => {
    const items = [
      makeHl({ id: 2, articleId: 10, textOffset: 120, quote: "Second" }),
      makeHl({ id: 3, articleId: 20, textOffset: 0, quote: "Other article" }),
      makeHl({ id: 1, articleId: 10, textOffset: 10, quote: "First" }),
    ];
    const groups = groupHighlightsByArticle(items);
    expect(groups).toHaveLength(2);
    expect(groups[0].articleId).toBe(10);
    expect(groups[0].highlights.map((h) => h.quote)).toEqual([
      "First",
      "Second",
    ]);
    expect(groups[1].articleId).toBe(20);
  });
});

describe("formatHighlightsMarkdown", () => {
  it("produces valid YAML frontmatter, source links, multi-line blockquotes, and notes", () => {
    const md = formatHighlightsMarkdown(
      [
        makeHl({
          id: 1,
          quote: "Line one\nLine two",
          note: "Personal reflection",
        }),
        makeHl({
          id: 2,
          articleId: 20,
          articleTitle: "No URL Post",
          articleUrl: null,
          feedTitle: "Local Feed",
          publishedAt: null,
          quote: "Plain quote",
          note: "",
        }),
      ],
      { exportedAt: "2026-12-19T04:00:00.000Z" },
    );

    expect(md).toContain('---\ntitle: "Papr Highlights"\n');
    expect(md).toContain("exportedAt: 2026-12-19T04:00:00Z\n");
    expect(md).toContain("count: 2\n");
    expect(md).toContain("tags:\n  - papr\n  - highlights\n---");
    expect(md).toContain(
      "## [Editorial Quiet Design](https://example.com/editorial-quiet)",
    );
    expect(md).toContain("*Design Notes · 2026-12-17*");
    expect(md).toContain("> Line one\n> Line two\n\nPersonal reflection");
    expect(md).toContain("## No URL Post\n\n*Local Feed*\n\n> Plain quote");
  });

  it("formats single-article exports with article metadata in frontmatter", () => {
    const md = formatHighlightsMarkdown([makeHl({ id: 1 })], {
      singleArticle: true,
      exportedAt: "2026-12-19T04:00:00Z",
    });
    expect(md).toContain('title: "Editorial Quiet Design"');
    expect(md).toContain("url: https://example.com/editorial-quiet");
    expect(md).toContain('feedTitle: "Design Notes"');
    expect(md).toContain("publishedAt: 2026-12-17");
  });
});

describe("defaultHighlightsFilename", () => {
  it("sanitizes article titles and falls back to dated Papr Highlights name", () => {
    expect(defaultHighlightsFilename({ date: "2026-12-19" })).toBe(
      "Papr Highlights 2026-12-19.md",
    );
    expect(
      defaultHighlightsFilename({ articleTitle: "A/B: Testing *Notes*" }),
    ).toBe("A_B_ Testing _Notes_ - Highlights.md");
  });
});

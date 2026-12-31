// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  extractBriefingCitations,
  extractPlainTextExcerpt,
  parseBriefingCitationHref,
  resolvePreviewSummary,
} from "./briefingSourcePreview";
import { getBriefingSourcePreviewCopy } from "./briefingSourcePreviewI18n";

describe("briefingSourcePreview", () => {
  it("parses papr://article and papr://highlight hrefs case-insensitively", () => {
    expect(parseBriefingCitationHref("papr://article/42")).toEqual({
      articleId: 42,
    });
    expect(parseBriefingCitationHref("PAPR://ARTICLE/108")).toEqual({
      articleId: 108,
    });
    expect(parseBriefingCitationHref("papr://highlight/77/402")).toEqual({
      articleId: 77,
      highlightId: 402,
    });
    expect(parseBriefingCitationHref("papr://article/0")).toBeNull();
    expect(parseBriefingCitationHref("https://example.com")).toBeNull();
    expect(parseBriefingCitationHref(null)).toBeNull();
  });

  it("extracts deduplicated citations in appearance order with labels", () => {
    const md = [
      "## Morning Summary",
      "- [Rust 1.90 Release](papr://article/101)",
      "- Revisit [Editorial Quiet](papr://highlight/77/402)",
      "- Duplicate [Rust again](papr://article/101)",
      "- Bare ref papr://article/205",
      "- External [Site](https://example.com)",
    ].join("\n");

    expect(extractBriefingCitations(md)).toEqual([
      { articleId: 101, label: "Rust 1.90 Release" },
      { articleId: 77, highlightId: 402, label: "Editorial Quiet" },
      { articleId: 205 },
    ]);
  });

  it("extracts clean plain-text excerpt from HTML and strips scripts/styles/entities", () => {
    const html = `
      <style>.x { color: red; }</style>
      <script>alert('xss')</script>
      <!-- comment -->
      <p>Hello &amp; welcome to <strong>Papr</strong>.</p>
      <p>Second &ldquo;paragraph&rdquo; with&nbsp;spaces.</p>
    `;
    expect(extractPlainTextExcerpt(html, 200)).toBe(
      "Hello & welcome to Papr. Second “paragraph” with spaces.",
    );
  });

  it("truncates long excerpts cleanly with ellipsis", () => {
    const text = `<p>${"word ".repeat(100)}</p>`;
    const excerpt = extractPlainTextExcerpt(text, 50);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(52);
  });

  it("prefers aiSummary, then extractedHtml, then contentHtml, else empty", () => {
    expect(
      resolvePreviewSummary({
        aiSummary: "  Concise AI summary.  ",
        extractedHtml: "<p>Extracted</p>",
        contentHtml: "<p>Content</p>",
      }),
    ).toEqual({ text: "Concise AI summary.", kind: "aiSummary" });

    expect(
      resolvePreviewSummary({
        aiSummary: "   ",
        extractedHtml: "<p>Clean extracted body</p>",
        contentHtml: "<p>Fallback content</p>",
      }),
    ).toEqual({ text: "Clean extracted body", kind: "excerpt" });

    expect(
      resolvePreviewSummary({
        aiSummary: null,
        extractedHtml: null,
        contentHtml: "<p>Raw feed content</p>",
      }),
    ).toEqual({ text: "Raw feed content", kind: "excerpt" });

    expect(
      resolvePreviewSummary({
        aiSummary: null,
        extractedHtml: null,
        contentHtml: null,
      }),
    ).toEqual({ text: "", kind: "empty" });
  });

  it("provides zh/en/ja copy", () => {
    expect(getBriefingSourcePreviewCopy("zh-CN").drawerTitle).toBe("来源速览");
    expect(getBriefingSourcePreviewCopy("en-US").drawerTitle).toBe(
      "Source Preview",
    );
    expect(getBriefingSourcePreviewCopy("ja-JP").drawerTitle).toBe(
      "出典プレビュー",
    );
  });
});

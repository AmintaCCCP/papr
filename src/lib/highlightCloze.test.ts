import { describe, expect, it } from "vitest";
import {
  buildClozeSegments,
  formatClozeHint,
  stripClozeMarkers,
} from "./highlightCloze";
import { getHighlightClozeCopy } from "./highlightClozeI18n";

describe("highlightCloze", () => {
  it("prioritizes explicit {{...}} and ==...== markers and strips markers on reveal", () => {
    const quote =
      "Use {{FSRS}} scheduling and ==spaced repetition== for durable memory.";
    const res = buildClozeSegments(quote);
    expect(res.hasExplicitMarkers).toBe(true);
    expect(res.blankCount).toBe(2);
    expect(
      res.segments
        .filter((s) => s.kind === "cloze")
        .map((s) => ({ text: s.text, idx: s.blankIndex })),
    ).toEqual([
      { text: "FSRS", idx: 0 },
      { text: "spaced repetition", idx: 1 },
    ]);
    expect(stripClozeMarkers(quote)).toBe(
      "Use FSRS scheduling and spaced repetition for durable memory.",
    );
  });

  it("auto-extracts 1-3 high-information spans for Chinese quotes within 45% mask cap", () => {
    const quote =
      "长文阅读场景下，35 到 42 个汉字的「版心宽度」配合 1.75 倍行高，能够显著降低长时间浏览的视觉疲劳。";
    const res = buildClozeSegments(quote);
    expect(res.hasExplicitMarkers).toBe(false);
    expect(res.blankCount).toBeGreaterThanOrEqual(1);
    expect(res.blankCount).toBeLessThanOrEqual(3);

    const maskedChars = res.segments
      .filter((s) => s.kind === "cloze")
      .reduce((sum, s) => sum + s.text.replace(/\s+/g, "").length, 0);
    const totalChars = quote.replace(/\s+/g, "").length;
    expect(maskedChars / totalChars).toBeLessThanOrEqual(0.45);
    // Reconstructed text matches original exactly
    expect(res.segments.map((s) => s.text).join("")).toBe(quote);
  });

  it("auto-extracts numbers, percentages, acronyms, and proper nouns in English quotes", () => {
    const quote =
      "SQLite WAL mode reduces write latency by 42% compared to rollback journals in local desktop apps.";
    const res = buildClozeSegments(quote);
    expect(res.hasExplicitMarkers).toBe(false);
    expect(res.blankCount).toBeGreaterThanOrEqual(1);
    expect(res.blankCount).toBeLessThanOrEqual(3);

    const clozes = res.segments
      .filter((s) => s.kind === "cloze")
      .map((s) => s.text);
    // Should capture high-signal tokens like 42% or WAL / SQLite
    expect(
      clozes.some((c) => c.includes("42%") || c === "WAL" || c === "SQLite"),
    ).toBe(true);
    expect(res.segments.map((s) => s.text).join("")).toBe(quote);
  });

  it("skips auto-cloze on very short quotes and handles empty/boundary inputs", () => {
    expect(buildClozeSegments("")).toEqual({
      segments: [],
      blankCount: 0,
      hasExplicitMarkers: false,
    });

    const short = buildClozeSegments("Earliest due card");
    expect(short.blankCount).toBe(0);
    expect(short.segments).toEqual([
      { key: "t-0", kind: "text", text: "Earliest due card" },
    ]);

    const emptyMarker = buildClozeSegments("Empty {{}} marker only");
    expect(emptyMarker.hasExplicitMarkers).toBe(false);
  });

  it("formats first-character hints cleanly for CJK and English words", () => {
    expect(formatClozeHint("测试效应")).toBe("测███");
    expect(formatClozeHint("SQLite")).toBe("S█████");
    expect(formatClozeHint("A")).toBe("A");
    expect(formatClozeHint("verylongtechnicalterm")).toBe("v██████");
  });

  it("provides zh/en/ja localized copy", () => {
    expect(getHighlightClozeCopy("zh-CN").toggleLabel).toBe("挖空复习");
    expect(getHighlightClozeCopy("en-US").toggleLabel).toBe("Cloze Recall");
    expect(getHighlightClozeCopy("ja-JP").toggleLabel).toBe("穴埋め復習");
  });
});

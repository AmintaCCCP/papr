// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { probeHighlightVariant } from "./highlightProbe";

describe("probeHighlightVariant", () => {
  const feedHtml = "<p>Short feed summary paragraph.</p>";
  const extractedHtml =
    "<p>Full extracted body with unique extracted passage here.</p>";
  const translatedHtml = "<p>这是缓存的译文段落。</p>";
  const translatedBlocks = {
    b0: "<p>这是双语译文块。</p>",
  };

  it("probes extracted body when currently viewing feed body", () => {
    const res = probeHighlightVariant({
      anchor: {
        quote: "unique extracted passage",
        prefix: "Full extracted body with ",
        suffix: " here.",
        textOffset: 25,
      },
      currentShowExtracted: false,
      currentTranslationMode: "original",
      feedHtml,
      extractedHtml,
      translatedHtml,
      translatedBlocks,
    });
    expect(res).toEqual({
      showExtracted: true,
      translationMode: "original",
    });
  });

  it("probes feed body when currently viewing extracted body", () => {
    const res = probeHighlightVariant({
      anchor: {
        quote: "feed summary",
        prefix: "Short ",
        suffix: " paragraph.",
        textOffset: 6,
      },
      currentShowExtracted: true,
      currentTranslationMode: "original",
      feedHtml,
      extractedHtml,
      translatedHtml,
      translatedBlocks,
    });
    expect(res).toEqual({
      showExtracted: false,
      translationMode: "original",
    });
  });

  it("probes cached translated view after alternate original body", () => {
    const res = probeHighlightVariant({
      anchor: {
        quote: "缓存的译文",
        prefix: "这是",
        suffix: "段落。",
        textOffset: 2,
      },
      currentShowExtracted: false,
      currentTranslationMode: "original",
      feedHtml,
      extractedHtml,
      translatedHtml,
      translatedBlocks,
    });
    expect(res).toEqual({
      showExtracted: false,
      translationMode: "translation",
    });
  });

  it("probes cached bilingual view when quote spans original and translated blocks or exists only in bilingual", () => {
    const res = probeHighlightVariant({
      anchor: {
        quote: "双语译文块",
        prefix: "这是",
        suffix: "。",
        textOffset: 30,
      },
      currentShowExtracted: false,
      currentTranslationMode: "original",
      feedHtml,
      extractedHtml,
      translatedHtml,
      translatedBlocks,
    });
    expect(res).toEqual({
      showExtracted: false,
      translationMode: "bilingual",
    });
  });

  it("prefers alternate original body over translated/bilingual when quote matches both", () => {
    const res = probeHighlightVariant({
      anchor: {
        quote: "shared token",
        prefix: "",
        suffix: "",
        textOffset: 0,
      },
      currentShowExtracted: false,
      currentTranslationMode: "original",
      feedHtml: "<p>Different feed text.</p>",
      extractedHtml: "<p>shared token in extracted.</p>",
      translatedHtml: "<p>shared token in translated.</p>",
      translatedBlocks: { b0: "<p>shared token in bilingual.</p>" },
    });
    expect(res).toEqual({
      showExtracted: true,
      translationMode: "original",
    });
  });

  it("returns null when no available variant contains the quote", () => {
    const res = probeHighlightVariant({
      anchor: {
        quote: "nonexistent quote",
        prefix: "",
        suffix: "",
        textOffset: 0,
      },
      currentShowExtracted: false,
      currentTranslationMode: "original",
      feedHtml,
      extractedHtml,
      translatedHtml,
      translatedBlocks,
    });
    expect(res).toBeNull();
  });
});

// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  defaultPosterFilename,
  formatPosterDate,
  POSTER_ASPECT_PRESETS,
  POSTER_STYLE_GROUPS,
  POSTER_TEMPLATES,
  renderQuotePoster,
  wrapPosterText,
} from "./quotePosterCanvas";

function makeMockCtx() {
  const fillTexts: string[] = [];
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    createLinearGradient: vi.fn(() => ({
      addColorStop: vi.fn(),
    })),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn((text: string) => {
      fillTexts.push(text);
    }),
    measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textBaseline: "alphabetic",
    globalAlpha: 1,
  } as unknown as CanvasRenderingContext2D;
  return { ctx, fillTexts };
}

describe("quotePosterCanvas", () => {
  it("ships 16 curated editorial templates grouped into 4 visual styles and 3 aspect ratios", () => {
    expect(POSTER_TEMPLATES.length).toBeGreaterThanOrEqual(12);
    expect(POSTER_TEMPLATES.length).toBeLessThanOrEqual(16);
    expect(POSTER_TEMPLATES.length).toBe(16);

    for (const group of POSTER_STYLE_GROUPS) {
      const members = POSTER_TEMPLATES.filter((t) => t.group === group);
      expect(members.length).toBe(4);
    }

    expect(POSTER_ASPECT_PRESETS.map((p) => p.id)).toEqual([
      "3:4",
      "1:1",
      "16:9",
    ]);
  });

  it("wraps both Latin words and CJK characters cleanly", () => {
    const { ctx } = makeMockCtx();
    const latin = wrapPosterText(ctx, "Editorial quiet design matters", 100);
    expect(latin.length).toBeGreaterThan(1);
    expect(latin.join(" ")).toBe("Editorial quiet design matters");

    const cjk = wrapPosterText(ctx, "静谧排版让阅读回归内容本身", 60);
    expect(cjk.length).toBeGreaterThan(1);
    expect(cjk.join("")).toBe("静谧排版让阅读回归内容本身");
  });

  it("renders a 2x canvas poster with optional note and attribution", () => {
    const canvas = document.createElement("canvas");
    const { ctx, fillTexts } = makeMockCtx();
    vi.spyOn(canvas, "getContext").mockReturnValue(ctx);

    const res = renderQuotePoster(
      canvas,
      {
        quote: "The page is the product.",
        note: "Key principle from Editorial Quiet",
        articleTitle: "Designing Calm Readers",
        feedTitle: "Papr Notes",
        publishedAt: "2026-12-20T09:00:00Z",
      },
      {
        templateId: "midnight-press",
        aspectRatio: "16:9",
        showNote: true,
        scale: 2,
      },
    );

    expect(res.width).toBe(1600);
    expect(res.height).toBe(900);
    expect(canvas.width).toBe(1600);
    expect(canvas.height).toBe(900);
    expect(fillTexts.join(" ")).toContain("The page is the product.");
    expect(fillTexts.join(" ")).toContain("Key principle from Editorial Quiet");
    expect(fillTexts.join(" ")).toContain("Designing Calm Readers");
    expect(fillTexts.join(" ")).toContain("Papr Notes · 2026-12-20");

    // Hiding the note omits it from drawn text
    fillTexts.length = 0;
    renderQuotePoster(
      canvas,
      {
        quote: "The page is the product.",
        note: "Key principle from Editorial Quiet",
        articleTitle: "Designing Calm Readers",
        feedTitle: "Papr Notes",
      },
      {
        templateId: "warm-folio",
        aspectRatio: "3:4",
        showNote: false,
        scale: 2,
      },
    );
    expect(canvas.width).toBe(1080);
    expect(canvas.height).toBe(1440);
    expect(fillTexts.join(" ")).not.toContain("Key principle");
  });

  it("formats dates and sanitizes default poster filenames", () => {
    expect(formatPosterDate("2026-12-20T12:34:56Z")).toBe("2026-12-20");
    expect(defaultPosterFilename("Hello: World / Test", "warm-folio")).toBe(
      "Hello- World - Test-warm-folio.png",
    );
  });
});

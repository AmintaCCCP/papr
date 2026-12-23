// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultPosterFilename,
  ensurePosterFontsLoaded,
  formatPosterDate,
  POSTER_ASPECT_PRESETS,
  POSTER_STYLE_GROUPS,
  POSTER_TEMPLATES,
  renderQuotePoster,
  truncatePosterLine,
  wrapPosterText,
} from "./quotePosterCanvas";

interface DrawnTextRecord {
  text: string;
  x: number;
  y: number;
  font: string;
}

interface DrawnRectRecord {
  x: number;
  y: number;
  w: number;
  h: number;
}

function makeMockCtx() {
  const fillTexts: string[] = [];
  const drawnTexts: DrawnTextRecord[] = [];
  const drawnRects: DrawnRectRecord[] = [];
  const moveTos: Array<{ x: number; y: number }> = [];
  const lineTos: Array<{ x: number; y: number }> = [];
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    createLinearGradient: vi.fn(() => ({
      addColorStop: vi.fn(),
    })),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      drawnRects.push({ x, y, w, h });
    }),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn((x: number, y: number) => {
      moveTos.push({ x, y });
    }),
    lineTo: vi.fn((x: number, y: number) => {
      lineTos.push({ x, y });
    }),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(function (
      this: { font: string },
      text: string,
      x: number,
      y: number,
    ) {
      fillTexts.push(text);
      drawnTexts.push({ text, x, y, font: this.font });
    }),
    measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textBaseline: "alphabetic",
    globalAlpha: 1,
  } as unknown as CanvasRenderingContext2D;
  return { ctx, fillTexts, drawnTexts, drawnRects, moveTos, lineTos };
}

describe("quotePosterCanvas", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, "fonts");
  });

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

  it("hard-breaks overly long URLs and tokens even when they appear mid-line", () => {
    const { ctx } = makeMockCtx();
    const url =
      "https://example.com/very/long/unbroken/path/for/testing/wrapping";
    const lines = wrapPosterText(ctx, `Read ${url} carefully`, 120);

    expect(lines[0]).toBe("Read");
    expect(lines.length).toBeGreaterThan(4);
    for (const line of lines) {
      expect(ctx.measureText(line).width).toBeLessThanOrEqual(120);
    }
    const middle = lines.slice(1).join("");
    expect(middle).toContain(url);
  });

  it("truncates single lines with ellipsis strictly within maxWidth", () => {
    const { ctx } = makeMockCtx();
    expect(truncatePosterLine(ctx, "Short", 100)).toBe("Short");
    const truncated = truncatePosterLine(
      ctx,
      "Very long publication feed name that overflows",
      120,
    );
    expect(truncated.endsWith("…")).toBe(true);
    expect(ctx.measureText(truncated).width).toBeLessThanOrEqual(120);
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

  it("clamps long quotes at 14px and keeps a 4-line note above the footer divider in compact 16:9 posters", () => {
    const canvas = document.createElement("canvas");
    const { ctx, drawnTexts, drawnRects, moveTos, lineTos } = makeMockCtx();
    vi.spyOn(canvas, "getContext").mockReturnValue(ctx);

    const longQuote = Array.from(
      { length: 28 },
      (_, i) => `Sentence ${i + 1} explores calm editorial reading layout.`,
    ).join(" ");
    const longNote = Array.from(
      { length: 18 },
      (_, i) => `Note detail ${i + 1} with extra reflections on typography.`,
    ).join(" ");
    const longTitle =
      "An Exceptionally Long Editorial Article Title About Typography, Reading Craft, And Print Design That Easily Spans More Than Two Full Lines In The Wide Footer Attribution Area";
    const longFeed =
      "A Very Long Independent Journalism And Design Publication Feed Title That Needs Clamping";

    renderQuotePoster(
      canvas,
      {
        quote: longQuote,
        note: longNote,
        articleTitle: longTitle,
        feedTitle: longFeed,
        publishedAt: "2026-12-20T09:00:00Z",
      },
      {
        templateId: "warm-folio",
        aspectRatio: "16:9",
        showNote: true,
        scale: 2,
      },
    );

    const pad = 48;
    const contentWidth = 800 - pad * 2; // 704

    // Quote lines must stay at 14px minimum (never 13px) and end with ellipsis
    const quoteDraws = drawnTexts.filter((d) => d.font.includes("14px"));
    const thirteenPxDraws = drawnTexts.filter((d) => d.font.includes("13px "));
    expect(quoteDraws.length).toBeGreaterThan(0);
    expect(
      thirteenPxDraws.every(
        (d) => d.font.startsWith("400 13px") || d.font.startsWith("500 13px"),
      ),
    ).toBe(true);
    expect(quoteDraws[quoteDraws.length - 1]?.text.endsWith("…")).toBe(true);
    for (const q of quoteDraws) {
      expect(ctx.measureText(q.text).width).toBeLessThanOrEqual(contentWidth);
    }

    // Note box accent bar (width === 3) must stay strictly above the footer divider
    const noteBar = drawnRects.find((r) => r.w === 3 && r.x === pad);
    expect(noteBar).toBeDefined();
    const footerDivider = lineTos.find(
      (l) =>
        l.x === 800 - pad && moveTos.some((m) => m.x === pad && m.y === l.y),
    );
    expect(footerDivider).toBeDefined();
    const footerTop = footerDivider?.y ?? 0;
    expect((noteBar?.y ?? 0) + (noteBar?.h ?? 0)).toBeLessThan(footerTop);

    // Note lines are clamped to 4 lines with ellipsis within noteMaxWidth
    const noteDraws = drawnTexts.filter(
      (d) => d.x === pad + 14 && d.font.startsWith("400 13px"),
    );
    expect(noteDraws.length).toBe(4);
    expect(noteDraws[3].text.endsWith("…")).toBe(true);
    for (const n of noteDraws) {
      expect(ctx.measureText(n.text).width).toBeLessThanOrEqual(
        contentWidth - 20,
      );
    }

    // Title lines are clamped to 2 lines with ellipsis within titleMaxWidth
    const titleDraws = drawnTexts.filter(
      (d) => d.x === pad && d.font.startsWith("500 13px"),
    );
    expect(titleDraws.length).toBe(2);
    expect(titleDraws[1].text.endsWith("…")).toBe(true);
    for (const t of titleDraws) {
      expect(ctx.measureText(t.text).width).toBeLessThanOrEqual(
        contentWidth - 64,
      );
    }

    // Meta line is truncated with ellipsis within contentWidth
    const metaDraw = drawnTexts.find(
      (d) => d.x === pad && d.font.startsWith("400 11.5px"),
    );
    expect(metaDraw).toBeDefined();
    expect(metaDraw?.text.endsWith("…")).toBe(true);
    expect(ctx.measureText(metaDraw?.text ?? "").width).toBeLessThanOrEqual(
      contentWidth,
    );
  });

  it("reserves space for the PAPR badge when truncating metaLine without an article title", () => {
    const canvas = document.createElement("canvas");
    const { ctx, drawnTexts } = makeMockCtx();
    vi.spyOn(canvas, "getContext").mockReturnValue(ctx);

    renderQuotePoster(
      canvas,
      {
        quote: "Simplicity is prerequisite for reliability.",
        articleTitle: "",
        feedTitle:
          "An Extremely Long Feed Name Without An Article Title That Would Collide With The Colophon",
        publishedAt: "2026-12-20",
      },
      {
        templateId: "warm-folio",
        aspectRatio: "3:4",
        showNote: false,
        scale: 2,
      },
    );

    const metaDraw = drawnTexts.find((d) => d.font.startsWith("400 11.5px"));
    const brandDraw = drawnTexts.find((d) => d.text === "PAPR");
    expect(metaDraw).toBeDefined();
    expect(brandDraw).toBeDefined();
    expect(metaDraw?.text.endsWith("…")).toBe(true);
    const metaRightEdge =
      (metaDraw?.x ?? 0) + ctx.measureText(metaDraw?.text ?? "").width;
    expect(metaRightEdge).toBeLessThan(brandDraw?.x ?? 0);
  });

  it("loads template web fonts via document.fonts and guards unavailable or failing FontFaceSet", async () => {
    // Missing document.fonts resolves cleanly
    await expect(
      ensurePosterFontsLoaded("warm-folio"),
    ).resolves.toBeUndefined();

    // Available document.fonts loads quote, meta, and mono fonts
    const load = vi.fn(async (_font: string) => []);
    Object.defineProperty(document, "fonts", {
      value: { load, ready: Promise.resolve() },
      configurable: true,
    });

    await ensurePosterFontsLoaded("letterpress");
    expect(load).toHaveBeenCalled();
    const specs = load.mock.calls.map((c) => String(c[0]));
    expect(
      specs.some((s) => s.includes("italic") && s.includes("Newsreader")),
    ).toBe(true);
    expect(specs.some((s) => s.includes("Inter Tight"))).toBe(true);
    expect(specs.some((s) => s.includes("JetBrains Mono"))).toBe(true);

    // Rejected font loads are swallowed gracefully
    const failingLoad = vi.fn(async () => {
      throw new Error("Font load failed");
    });
    Object.defineProperty(document, "fonts", {
      value: {
        load: failingLoad,
        ready: Promise.reject(new Error("Font ready failed")),
      },
      configurable: true,
    });
    await expect(
      ensurePosterFontsLoaded("warm-folio"),
    ).resolves.toBeUndefined();
  });

  it("formats dates and sanitizes default poster filenames", () => {
    expect(formatPosterDate("2026-12-20T12:34:56Z")).toBe("2026-12-20");
    expect(defaultPosterFilename("Hello: World / Test", "warm-folio")).toBe(
      "Hello- World - Test-warm-folio.png",
    );
  });
});

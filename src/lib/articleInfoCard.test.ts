// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  type ArticleInfoCardData,
  buildArticleInfoCardHtml,
  getArticleInfoCardDimensions,
  normalizeArticleInfoCardData,
  parseAccentSegments,
  renderArticleInfoCardPngBlob,
  renderArticleInfoCardToCanvas,
  sanitizeHttpUrl,
  stripEmoji,
  TE_CARD_PALETTE,
  truncateDisplayUrl,
} from "./articleInfoCard";

const SAMPLE_CARD: ArticleInfoCardData = {
  topMeta: "Systems Weekly · Deep Dive · Ada Lovelace",
  title: "SQLite 3.50 ==WAL2== Cuts Tail Latency Under Write Contention",
  lead: "Benchmarking 16 concurrent writers shows dual-WAL eliminates checkpoint starvation when long-running read transactions are present.",
  columns: [
    {
      index: "01",
      label: "双日志切换",
      body: "主写日志达到阈值后原子切换至第二 WAL，读写不再互相阻塞检查点。",
    },
    {
      index: "02",
      label: "长读边界",
      body: "仅在存在长读事务与持续写入并发的场景下收益显著，单写无额外提升。",
    },
    {
      index: "03",
      label: "磁盘权衡",
      body: "峰值磁盘占用约为单 WAL 的两倍，需要预留临时空间并监控检查点频率。",
    },
  ],
  metrics: [
    { label: "P99 Latency", value: "-40%" },
    { label: "Writers", value: "16 threads" },
    { label: "WAL Peak", value: "2.0x disk" },
    { label: "Scope", value: "Long reads" },
  ],
  specs: [
    { label: "Engine", value: "SQLite 3.50" },
    { label: "Mode", value: "WAL2 Dual-Log" },
    { label: "Workload", value: "Mixed OLTP + Analytics" },
    { label: "Caveat", value: "Requires WAL2 branch" },
  ],
  claim: "WAL2 解决的是长读事务阻塞检查点的结构性长尾，而非单线程吞吐瓶颈。",
  closer: "升级前请先确认 ==长读事务== 是否真实存在于你的生产写入路径。",
  sourceUrl: "https://example.com/2026/sqlite-wal2-benchmarks?ref=papr",
};

function makeMockCtx() {
  const fillTexts: Array<{
    text: string;
    fillStyle: string;
    x: number;
    y: number;
    width: number;
  }> = [];
  const fillRects: Array<{
    x: number;
    y: number;
    w: number;
    h: number;
    fillStyle: string;
  }> = [];
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    fillRect: vi.fn(function (
      this: { fillStyle: string },
      x: number,
      y: number,
      w: number,
      h: number,
    ) {
      fillRects.push({ x, y, w, h, fillStyle: this.fillStyle });
    }),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(function (
      this: { fillStyle: string },
      text: string,
      x: number,
      y: number,
    ) {
      fillTexts.push({
        text,
        fillStyle: this.fillStyle,
        x,
        y,
        width: text.length * 8,
      });
    }),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textBaseline: "top",
  } as unknown as CanvasRenderingContext2D;
  return { ctx, fillTexts, fillRects };
}

describe("articleInfoCard", () => {
  it("computes exact @2x logical and pixel dimensions for 1:1, 3:4, and 5:2", () => {
    expect(getArticleInfoCardDimensions("1:1", 2)).toEqual({
      aspect: "1:1",
      logicalWidth: 1200,
      logicalHeight: 1200,
      scale: 2,
      pixelWidth: 2400,
      pixelHeight: 2400,
    });
    expect(getArticleInfoCardDimensions("3:4", 2)).toEqual({
      aspect: "3:4",
      logicalWidth: 1200,
      logicalHeight: 1600,
      scale: 2,
      pixelWidth: 2400,
      pixelHeight: 3200,
    });
    expect(getArticleInfoCardDimensions("5:2", 2)).toEqual({
      aspect: "5:2",
      logicalWidth: 1500,
      logicalHeight: 600,
      scale: 2,
      pixelWidth: 3000,
      pixelHeight: 1200,
    });
  });

  it("strips Emoji and enforces max 2 red accents card-wide (1 title + 1 closer)", () => {
    expect(stripEmoji("🚀 SQLite ==WAL2== 🔥 测试 — 40%")).toBe(
      "SQLite ==WAL2== 测试 — 40%",
    );

    const segs = parseAccentSegments("A ==one== B ==two== C ==three==", 1);
    expect(segs.filter((s) => s.accent)).toEqual([
      { text: "one", accent: true },
    ]);
    expect(segs.map((s) => s.text).join("")).toBe("A one B two C three");

    const normalized = normalizeArticleInfoCardData({
      ...SAMPLE_CARD,
      topMeta: "📰 ==Meta== ✨",
      title: "SQLite ==WAL2== and ==Second== 🔥",
      lead: "Lead ==ignored== 🎯",
      closer: "Keep ==First== drop ==Second== ✅",
    });
    expect(normalized.topMeta).toBe("Meta");
    expect(normalized.title).toBe("SQLite ==WAL2== and Second");
    expect(normalized.titleAccent).toBe("WAL2");
    expect(normalized.lead).toBe("Lead ignored");
    expect(normalized.closer).toBe("Keep ==First== drop Second");
  });

  it("renders deterministic @2x Canvas 2D cards for all 3 aspect ratios with brand footer toggle", () => {
    for (const aspect of ["1:1", "3:4", "5:2"] as const) {
      const canvas = document.createElement("canvas");
      const { ctx, fillTexts, fillRects } = makeMockCtx();
      vi.spyOn(canvas, "getContext").mockReturnValue(ctx);

      renderArticleInfoCardToCanvas(
        SAMPLE_CARD,
        { aspect, scale: 2, showBrandFooter: true },
        canvas,
      );

      const dims = getArticleInfoCardDimensions(aspect, 2);
      expect(canvas.width).toBe(dims.pixelWidth);
      expect(canvas.height).toBe(dims.pixelHeight);

      // Paper background filled at logical dimensions
      expect(fillRects[0]).toEqual({
        x: 0,
        y: 0,
        w: dims.logicalWidth,
        h: dims.logicalHeight,
        fillStyle: TE_CARD_PALETTE.paper,
      });

      // 8x8 solid black claim prefix square exists
      expect(
        fillRects.some(
          (r) => r.w === 8 && r.h === 8 && r.fillStyle === TE_CARD_PALETTE.ink,
        ),
      ).toBe(true);

      // Red accent used only for accented phrases
      const accentedTexts = fillTexts
        .filter((t) => t.fillStyle === TE_CARD_PALETTE.accent)
        .map((t) => t.text)
        .join("");
      expect(accentedTexts).toContain("WAL2");
      expect(accentedTexts).toContain("长读事务");

      // Brand footer visible when enabled
      const allText = fillTexts.map((t) => t.text).join(" ");
      expect(allText).toContain("Summarized by Papr");
    }

    // Disabling brand footer omits it cleanly
    const canvasOff = document.createElement("canvas");
    const { ctx: ctxOff, fillTexts: textsOff } = makeMockCtx();
    vi.spyOn(canvasOff, "getContext").mockReturnValue(ctxOff);
    renderArticleInfoCardToCanvas(
      SAMPLE_CARD,
      { aspect: "1:1", showBrandFooter: false },
      canvasOff,
    );
    expect(textsOff.map((t) => t.text).join(" ")).not.toContain(
      "Summarized by Papr",
    );
  });

  it("exports PNG Blob via canvas.toBlob", async () => {
    const fakeBlob = new Blob(["png-bytes"], { type: "image/png" });
    const origCreate = document.createElement.bind(document);
    const spy = vi
      .spyOn(document, "createElement")
      .mockImplementation((tag: string) => {
        const el = origCreate(tag);
        if (tag === "canvas") {
          const { ctx } = makeMockCtx();
          vi.spyOn(el as HTMLCanvasElement, "getContext").mockReturnValue(ctx);
          (el as HTMLCanvasElement).toBlob = (cb) => cb(fakeBlob);
        }
        return el;
      });

    try {
      const blob = await renderArticleInfoCardPngBlob(SAMPLE_CARD, {
        aspect: "3:4",
        scale: 2,
      });
      expect(blob).toBe(fakeBlob);
    } finally {
      spy.mockRestore();
    }
  });

  it("builds self-contained, XSS-safe, editable offline HTML with inline QR SVG", () => {
    const xssCard: ArticleInfoCardData = {
      ...SAMPLE_CARD,
      title: 'Test ==<script>alert(1)</script>== & "quotes"',
      claim: '<img src=x onerror="alert(2)">',
      sourceUrl: "https://example.com/path?a=1&b=2",
    };

    const html = buildArticleInfoCardHtml(xssCard, {
      aspect: "3:4",
      showBrandFooter: true,
    });

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain('contenteditable="true"');
    expect(html).toContain("<svg ");
    expect(html).toContain("border-radius: 0");
    expect(html).toContain("box-shadow: none");
    expect(html).toContain("font-variant-numeric: tabular-nums");
    expect(html).toContain('data-aspect="3:4"');
    expect(html).toContain('data-show-brand-footer="true"');
    expect(html).toContain("Summarized by Papr");

    // Strict XSS escaping
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(2)&quot;&gt;");

    // Zero external network requests in stylesheet/scripts
    expect(html).not.toContain("<link ");
    expect(html).not.toContain("<script ");

    // Brand footer toggle off
    const htmlNoBrand = buildArticleInfoCardHtml(SAMPLE_CARD, {
      aspect: "5:2",
      showBrandFooter: false,
    });
    expect(htmlNoBrand).toContain('data-aspect="5:2"');
    expect(htmlNoBrand).toContain('data-show-brand-footer="false"');
    expect(htmlNoBrand).not.toContain("Summarized by Papr");
  });

  it("returns resolved 1:1 aspect on invalid runtime input", () => {
    expect(getArticleInfoCardDimensions("invalid" as "1:1", 0)).toEqual({
      aspect: "1:1",
      logicalWidth: 1200,
      logicalHeight: 1200,
      scale: 2,
      pixelWidth: 2400,
      pixelHeight: 2400,
    });
    expect(getArticleInfoCardDimensions("toString" as "1:1", -1).aspect).toBe(
      "1:1",
    );
  });

  it("strips Emoji including BMP ranges and handles unclosed == markers", () => {
    expect(stripEmoji("⌚ ⏩ ⭐ ⭕ ‼️ ⁉️ 测试 👨‍👩‍👧‍👦 👩🏻‍💻 标题")).toBe(
      "测试 标题",
    );
    const normalized = normalizeArticleInfoCardData({
      ...SAMPLE_CARD,
      title: "SQLite ==WAL2 unclosed 🔥 家庭👨‍👩‍👧‍👦",
      lead: "Lead ⌚ with ⏩ ZWJ 👩🏻‍💻",
      closer: "Closer ==accented== extra ==unclosed ⭐",
    });
    expect(normalized.title).toBe("SQLite WAL2 unclosed 家庭");
    expect(normalized.titleAccent).toBeNull();
    expect(normalized.lead).toBe("Lead with ZWJ");
    expect(normalized.closer).toBe("Closer ==accented== extra unclosed");
  });

  it("rejects non-http(s) sourceUrl schemes in normalizer and HTML exporter", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "https://example.com/\nfoo",
      "not-a-url",
    ]) {
      expect(sanitizeHttpUrl(bad)).toBe("");
      const norm = normalizeArticleInfoCardData({
        ...SAMPLE_CARD,
        sourceUrl: bad,
      });
      expect(norm.sourceUrl).toBe("");
      const html = buildArticleInfoCardHtml(
        { ...SAMPLE_CARD, sourceUrl: bad },
        { aspect: "1:1" },
      );
      expect(html).toContain('data-source-url=""');
      expect(html).not.toContain("javascript:");
      expect(html).not.toContain("file:///etc/passwd");
    }
    expect(sanitizeHttpUrl("https://papr.app/read/1")).toBe(
      "https://papr.app/read/1",
    );
    expect(sanitizeHttpUrl("http://example.com/a")).toBe(
      "http://example.com/a",
    );
  });

  it("hard-breaks and truncates 200-char unbroken tokens within maxWidth and maxLines across card sections", () => {
    const longToken = "X".repeat(200);
    const longAccentTitle = `==${"A".repeat(200)}==`;
    const longCloser = `Prefix ==${"C".repeat(200)}==`;
    const overflowCard: ArticleInfoCardData = {
      ...SAMPLE_CARD,
      title: longAccentTitle,
      lead: longToken,
      columns: [
        { index: "01", label: longToken, body: longToken },
        { index: "02", label: longToken, body: longToken },
        { index: "03", label: longToken, body: longToken },
      ],
      claim: longToken,
      closer: longCloser,
    };

    for (const aspect of ["1:1", "3:4", "5:2"] as const) {
      const dims = getArticleInfoCardDimensions(aspect, 2);
      const canvas = document.createElement("canvas");
      const { ctx, fillTexts } = makeMockCtx();
      vi.spyOn(canvas, "getContext").mockReturnValue(ctx);

      renderArticleInfoCardToCanvas(overflowCard, { aspect }, canvas);

      // Every rendered text line must end within the card's horizontal bounds
      // and must not overflow past the bottom safe margin.
      const padX = aspect === "5:2" ? 48 : 64;
      const rightEdge = dims.logicalWidth - padX;
      for (const item of fillTexts) {
        expect(item.x + item.width).toBeLessThanOrEqual(rightEdge + 20);
        expect(item.y).toBeLessThan(dims.logicalHeight - 40);
      }

      // Accented title must be truncated with an ellipsis rather than overflowing.
      const titleAccentRendered = fillTexts.filter(
        (t) => t.fillStyle === TE_CARD_PALETTE.accent && t.text.includes("A"),
      );
      expect(titleAccentRendered.length).toBeLessThanOrEqual(
        aspect === "3:4" ? 3 : 2,
      );
      expect(fillTexts.some((t) => t.text.includes("…"))).toBe(true);
    }
  });

  it("truncates long URLs cleanly for footer display", () => {
    expect(truncateDisplayUrl("https://papr.app/blog")).toBe("papr.app/blog");
    const truncated = truncateDisplayUrl(
      "https://engineering.example.com/2026/12/very/long/article/slug/with/many/segments?utm_source=test",
      36,
    );
    expect(truncated.length).toBeLessThanOrEqual(36);
    expect(truncated).toContain("…");
  });

  it("keeps TE_CARD_PALETTE.accent and --aic-accent synchronized at #c82513 with >= 4.5:1 contrast on paper", () => {
    expect(TE_CARD_PALETTE.accent).toBe("#c82513");
    const css = readFileSync("src/articleInfoCard.css", "utf8");
    expect(css).toMatch(/--aic-accent:\s*#c82513;/i);

    const relativeLuminance = (hex: string) => {
      const n = Number.parseInt(hex.slice(1), 16);
      const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const l1 = relativeLuminance(TE_CARD_PALETTE.paper);
    const l2 = relativeLuminance(TE_CARD_PALETTE.accent);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
});

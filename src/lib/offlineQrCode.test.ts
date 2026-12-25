import { describe, expect, it, vi } from "vitest";
import { drawQrToCanvas, generateQrMatrix, renderQrSvg } from "./offlineQrCode";

function assertFinderPatternAt(
  modules: boolean[][],
  r0: number,
  c0: number,
): void {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const expected =
        dr === 0 ||
        dr === 6 ||
        dc === 0 ||
        dc === 6 ||
        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
      expect(modules[r0 + dr][c0 + dc]).toBe(expected);
    }
  }
}

describe("qrCode", () => {
  it("encodes short URLs into a valid Version 1–2 matrix with 7x7 finder patterns", () => {
    const qr = generateQrMatrix("https://papr.app");
    expect(qr.size).toBe(25); // 16 bytes -> Version 2 (17 + 4*2 = 25)
    expect(qr.modules).toHaveLength(qr.size);
    for (const row of qr.modules) {
      expect(row).toHaveLength(qr.size);
    }
    assertFinderPatternAt(qr.modules, 0, 0);
    assertFinderPatternAt(qr.modules, 0, qr.size - 7);
    assertFinderPatternAt(qr.modules, qr.size - 7, 0);
    // Dark module at [size - 8][8]
    expect(qr.modules[qr.size - 8][8]).toBe(true);
  });

  it("auto-selects higher versions (up to Version 10) for long HTTPS URLs with query parameters", () => {
    const longUrl =
      "https://engineering.example.com/2026/12/sqlite-wal2-contention-benchmarks" +
      "?utm_source=papr&utm_medium=info_card&ref=desktop_reader&section=latency-p99&lang=zh-CN";
    const qr = generateQrMatrix(longUrl);
    // Length ~160 bytes -> Version 9 (17 + 4*9 = 53)
    expect((qr.size - 17) % 4).toBe(0);
    const version = (qr.size - 17) / 4;
    expect(version).toBeGreaterThanOrEqual(7);
    expect(version).toBeLessThanOrEqual(10);
    assertFinderPatternAt(qr.modules, 0, 0);
    assertFinderPatternAt(qr.modules, 0, qr.size - 7);
    assertFinderPatternAt(qr.modules, qr.size - 7, 0);
  });

  it("handles empty strings and overly long UTF-8 URLs safely without throwing", () => {
    const emptyQr = generateQrMatrix("");
    expect(emptyQr.size).toBe(21); // Version 1 (17 + 4*1)
    assertFinderPatternAt(emptyQr.modules, 0, 0);
    assertFinderPatternAt(emptyQr.modules, 0, 14);
    assertFinderPatternAt(emptyQr.modules, 14, 0);

    const hugeUrl = `https://example.com/${"文章内容".repeat(100)}`;
    const clampedQr = generateQrMatrix(hugeUrl);
    expect(clampedQr.size).toBe(57); // Version 10 (17 + 4*10)
    assertFinderPatternAt(clampedQr.modules, 0, 0);
  });

  it("produces deterministic output for identical inputs", () => {
    const url = "https://papr.app/articles/deterministic-te-card?v=1";
    const a = generateQrMatrix(url);
    const b = generateQrMatrix(url);
    expect(a).toEqual(b);
    expect(renderQrSvg(url, { size: 96 })).toBe(renderQrSvg(url, { size: 96 }));
  });

  it("renders valid crisp SVG markup with custom dimensions and quiet zone", () => {
    const svg = renderQrSvg("https://papr.app/read/42", {
      size: 120,
      quietZone: 4,
      fg: "#111111",
      bg: "#f4f3f0",
    });
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg).toContain('width="120"');
    expect(svg).toContain('height="120"');
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain('fill="#f4f3f0"');
    expect(svg).toContain('fill="#111111"');
    expect(svg).not.toContain("rx=");
  });

  it("draws QR modules onto a CanvasRenderingContext2D", () => {
    const fillRect = vi.fn();
    const ctx = {
      save: vi.fn(),
      restore: vi.fn(),
      fillRect,
      fillStyle: "",
    } as unknown as CanvasRenderingContext2D;

    drawQrToCanvas(ctx, "https://papr.app", 10, 20, 100, { quietZone: 2 });
    expect(ctx.save).toHaveBeenCalledTimes(1);
    expect(ctx.restore).toHaveBeenCalledTimes(1);
    // 1 background rect + many dark module rects
    expect(fillRect.mock.calls.length).toBeGreaterThan(100);
    expect(fillRect.mock.calls[0]).toEqual([10, 20, 100, 100]);
  });
});

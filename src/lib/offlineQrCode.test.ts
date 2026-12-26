import { describe, expect, it, vi } from "vitest";
import {
  drawQrToCanvas,
  generateQrMatrix,
  renderQrSvg,
  renderQrSvgDataUrl,
} from "./offlineQrCode";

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

function assertAlignmentPatternAt(
  modules: boolean[][],
  r0: number,
  c0: number,
): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const expected = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      expect(modules[r0 + dr][c0 + dc]).toBe(expected);
    }
  }
}

const SPEC_TABLE_M: ReadonlyArray<{
  version: number;
  totalCodewords: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
  byteCapacity: number;
  centers: readonly number[];
}> = [
  {
    version: 1,
    totalCodewords: 26,
    g1Blocks: 1,
    g1Data: 16,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 14,
    centers: [],
  },
  {
    version: 2,
    totalCodewords: 44,
    g1Blocks: 1,
    g1Data: 28,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 26,
    centers: [6, 18],
  },
  {
    version: 3,
    totalCodewords: 70,
    g1Blocks: 1,
    g1Data: 44,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 42,
    centers: [6, 22],
  },
  {
    version: 4,
    totalCodewords: 100,
    g1Blocks: 2,
    g1Data: 32,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 62,
    centers: [6, 26],
  },
  {
    version: 5,
    totalCodewords: 134,
    g1Blocks: 2,
    g1Data: 43,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 84,
    centers: [6, 30],
  },
  {
    version: 6,
    totalCodewords: 172,
    g1Blocks: 4,
    g1Data: 27,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 106,
    centers: [6, 34],
  },
  {
    version: 7,
    totalCodewords: 196,
    g1Blocks: 4,
    g1Data: 31,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 122,
    centers: [6, 22, 38],
  },
  {
    version: 8,
    totalCodewords: 242,
    g1Blocks: 2,
    g1Data: 38,
    g2Blocks: 2,
    g2Data: 39,
    byteCapacity: 152,
    centers: [6, 24, 42],
  },
  {
    version: 9,
    totalCodewords: 292,
    g1Blocks: 3,
    g1Data: 36,
    g2Blocks: 2,
    g2Data: 37,
    byteCapacity: 180,
    centers: [6, 26, 46],
  },
  {
    version: 10,
    totalCodewords: 346,
    g1Blocks: 4,
    g1Data: 43,
    g2Blocks: 1,
    g2Data: 44,
    byteCapacity: 213,
    centers: [6, 28, 50],
  },
];

function buildReservedGrid(
  version: number,
  centers: readonly number[],
): boolean[][] {
  const size = version * 4 + 17;
  const reserved = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );
  const placeFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r >= 0 && r < size && c >= 0 && c < size) reserved[r][c] = true;
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);
  for (const r0 of centers) {
    for (const c0 of centers) {
      if (reserved[r0][c0]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          reserved[r0 + dr][c0 + dc] = true;
        }
      }
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    reserved[6][i] = true;
    reserved[i][6] = true;
  }
  reserved[size - 8][8] = true;
  for (let i = 0; i < 9; i += 1) {
    reserved[8][i] = true;
    reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }
  if (version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      const row = Math.floor(i / 3);
      const col = i % 3;
      reserved[size - 11 + col][row] = true;
      reserved[row][size - 11 + col] = true;
    }
  }
  return reserved;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function decodeQrBytePayloadM(
  modules: boolean[][],
  spec: (typeof SPEC_TABLE_M)[number],
): string {
  const size = modules.length;
  // Read format bits around top-left finder and unmask with 0x5412.
  let rawFormat = 0;
  for (let i = 0; i < 15; i += 1) {
    let bit = false;
    if (i < 6) bit = modules[8][i];
    else if (i === 6) bit = modules[8][7];
    else if (i === 7) bit = modules[8][8];
    else if (i === 8) bit = modules[7][8];
    else bit = modules[14 - i][8];
    rawFormat = (rawFormat << 1) | (bit ? 1 : 0);
  }
  const format = rawFormat ^ 0x5412;
  const eccLevel = (format >> 13) & 0b11;
  expect(eccLevel).toBe(0b00); // Level M
  const mask = (format >> 10) & 0b111;

  const reserved = buildReservedGrid(spec.version, spec.centers);
  const bits: number[] = [];
  let dir = -1;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let i = 0; i < size; i += 1) {
      const r = dir === -1 ? size - 1 - i : i;
      for (const dc of [0, -1]) {
        const c = col + dc;
        if (reserved[r][c]) continue;
        const val = modules[r][c] !== maskBit(mask, r, c);
        bits.push(val ? 1 : 0);
      }
    }
    dir = -dir;
  }

  const codewords: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }

  const blockLens = [
    ...Array<number>(spec.g1Blocks).fill(spec.g1Data),
    ...Array<number>(spec.g2Blocks).fill(spec.g2Data),
  ];
  const blocks: number[][] = blockLens.map(() => []);
  const maxLen = Math.max(...blockLens);
  let idx = 0;
  for (let i = 0; i < maxLen; i += 1) {
    for (let b = 0; b < blockLens.length; b += 1) {
      if (i < blockLens[b]) {
        blocks[b].push(codewords[idx]);
        idx += 1;
      }
    }
  }
  const dataBytes = blocks.flat();
  const dataBits: number[] = [];
  for (const byte of dataBytes) {
    for (let i = 7; i >= 0; i -= 1) dataBits.push((byte >> i) & 1);
  }
  const readBits = (offset: number, len: number): number => {
    let v = 0;
    for (let i = 0; i < len; i += 1) v = (v << 1) | dataBits[offset + i];
    return v;
  };
  expect(readBits(0, 4)).toBe(0b0100); // Byte mode
  const countBits = spec.version >= 10 ? 16 : 8;
  const len = readBits(4, countBits);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = readBits(4 + countBits + i * 8, 8);
  }
  return new TextDecoder().decode(out);
}

describe("offlineQrCode", () => {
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
    // Decoded payload must be valid UTF-8 and <= 213 bytes (no split CJK char).
    const decoded = decodeQrBytePayloadM(clampedQr.modules, SPEC_TABLE_M[9]);
    expect(new TextEncoder().encode(decoded).length).toBeLessThanOrEqual(213);
    expect(hugeUrl.startsWith(decoded)).toBe(true);
    expect(decoded.includes("\uFFFD")).toBe(false);
  });

  it("places alignment patterns before timing patterns and matches exact unreserved module counts for V1–V10", () => {
    for (const spec of SPEC_TABLE_M) {
      const reserved = buildReservedGrid(spec.version, spec.centers);
      const size = spec.version * 4 + 17;
      let freeCount = 0;
      for (let r = 0; r < size; r += 1) {
        for (let c = 0; c < size; c += 1) {
          if (!reserved[r][c]) freeCount += 1;
        }
      }
      const remainderBits = spec.version >= 2 && spec.version <= 6 ? 7 : 0;
      expect(freeCount).toBe(spec.totalCodewords * 8 + remainderBits);

      const payload = "A".repeat(spec.byteCapacity);
      const qr = generateQrMatrix(payload);
      expect(qr.size).toBe(size);

      // Verify every non-finder-overlapping alignment pattern, including
      // V7–V10 edge alignment patterns centered on row/col 6.
      for (const r0 of spec.centers) {
        for (const c0 of spec.centers) {
          const inTopLeft = r0 < 9 && c0 < 9;
          const inTopRight = r0 < 9 && c0 >= size - 8;
          const inBottomLeft = r0 >= size - 8 && c0 < 9;
          if (inTopLeft || inTopRight || inBottomLeft) continue;
          assertAlignmentPatternAt(qr.modules, r0, c0);
        }
      }

      if (spec.version >= 7) {
        assertAlignmentPatternAt(qr.modules, 6, spec.centers[1]);
        assertAlignmentPatternAt(qr.modules, spec.centers[1], 6);
      }

      // Full round-trip decode confirms bitstream placement & de-interleaving.
      expect(decodeQrBytePayloadM(qr.modules, spec)).toBe(payload);
    }
  });

  it("round-trips UTF-8/CJK payloads and clamps at the exact 213-byte boundary", () => {
    // Exact 213-byte ASCII payload fits V10 intact.
    const exact213 = `https://papr.app/${"x".repeat(213 - 17)}`;
    expect(exact213.length).toBe(213);
    const qr213 = generateQrMatrix(exact213);
    expect(qr213.size).toBe(57);
    expect(decodeQrBytePayloadM(qr213.modules, SPEC_TABLE_M[9])).toBe(exact213);

    // 214-byte ASCII payload truncates cleanly to 213 bytes.
    const over214 = `${exact213}Z`;
    const qr214 = generateQrMatrix(over214);
    expect(qr214.size).toBe(57);
    expect(decodeQrBytePayloadM(qr214.modules, SPEC_TABLE_M[9])).toBe(exact213);

    // Multi-byte CJK string that fits inside Version 7 (<= 122 bytes).
    const cjk = "https://papr.app/文章/双日志架构性能基准测试分析";
    const cjkBytes = new TextEncoder().encode(cjk).length;
    expect(cjkBytes).toBeLessThanOrEqual(122);
    const qrCjk = generateQrMatrix(cjk);
    const cjkSpec = SPEC_TABLE_M.find(
      (s) => s.version === (qrCjk.size - 17) / 4,
    );
    if (!cjkSpec) {
      throw new Error(`Unexpected QR size for CJK payload: ${qrCjk.size}`);
    }
    expect(decodeQrBytePayloadM(qrCjk.modules, cjkSpec)).toBe(cjk);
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

  it("defaults SVG quietZone to 4 and draws integer pixel-snapped Canvas rectangles", () => {
    const defaultSvg = renderQrSvg("https://papr.app", { size: 100 });
    // "https://papr.app" is 16 bytes -> V2 (25 modules) + 4*2 quietZone = 33
    expect(defaultSvg).toContain('viewBox="0 0 33 33"');

    const fillRect = vi.fn();
    const ctx = {
      save: vi.fn(),
      restore: vi.fn(),
      fillRect,
      fillStyle: "",
    } as unknown as CanvasRenderingContext2D;

    drawQrToCanvas(ctx, "https://papr.app", 10, 20, 100);
    expect(ctx.save).toHaveBeenCalledTimes(1);
    expect(ctx.restore).toHaveBeenCalledTimes(1);
    // 1 background rect + many dark module rects
    expect(fillRect.mock.calls.length).toBeGreaterThan(100);
    expect(fillRect.mock.calls[0]).toEqual([10, 20, 100, 100]);
    for (const [rx, ry, rw, rh] of fillRect.mock.calls) {
      expect(Number.isInteger(rx)).toBe(true);
      expect(Number.isInteger(ry)).toBe(true);
      expect(Number.isInteger(rw)).toBe(true);
      expect(Number.isInteger(rh)).toBe(true);
      expect(rw).toBeGreaterThanOrEqual(1);
      expect(rh).toBeGreaterThanOrEqual(1);
    }
  });

  it("renders a valid UTF-8 SVG data URL with custom options", () => {
    const url = "http://192.168.1.42:8765/#token=test-token";
    const options = { size: 156, fg: "#111111", bg: "#ffffff" };
    const dataUrl = renderQrSvgDataUrl(url, options);
    const prefix = "data:image/svg+xml;charset=utf-8,";

    expect(dataUrl.startsWith(prefix)).toBe(true);
    const decodedSvg = decodeURIComponent(dataUrl.slice(prefix.length));
    expect(decodedSvg).toBe(renderQrSvg(url, options));
    expect(decodedSvg).toContain('width="156"');
    expect(decodedSvg).toContain('height="156"');
    expect(decodedSvg).toContain('fill="#ffffff"');
    expect(decodedSvg).toContain('fill="#111111"');
  });

  it("renders a valid UTF-8 SVG data URL with default options", () => {
    const url = "https://papr.app";
    const dataUrl = renderQrSvgDataUrl(url);
    const prefix = "data:image/svg+xml;charset=utf-8,";

    expect(dataUrl.startsWith(prefix)).toBe(true);
    const decodedSvg = decodeURIComponent(dataUrl.slice(prefix.length));
    expect(decodedSvg).toBe(renderQrSvg(url));
    expect(decodedSvg).toContain('width="128"');
    expect(decodedSvg).toContain('height="128"');
    expect(decodedSvg).toContain('fill="#ffffff"');
    expect(decodedSvg).toContain('fill="#111111"');
  });

  it("throws instead of truncating when strict mode receives a payload over 213 UTF-8 bytes", () => {
    expect(() =>
      renderQrSvgDataUrl("a".repeat(213), { strict: true }),
    ).not.toThrow();
    expect(() => renderQrSvgDataUrl("a".repeat(214), { strict: true })).toThrow(
      "QR payload too long",
    );
    // 107 x 2-byte UTF-8 chars = 214 bytes (JS string length 107 <= 213).
    expect(() => renderQrSvgDataUrl("é".repeat(107), { strict: true })).toThrow(
      "QR payload too long",
    );
    // Default non-strict mode still truncates instead of throwing.
    expect(() => renderQrSvgDataUrl("a".repeat(214))).not.toThrow();
  });
});

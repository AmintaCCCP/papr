import { describe, expect, it } from "vitest";
import { formatBytes, formatBytesCompact } from "./formatBytes";

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

describe("formatBytes", () => {
  it("guards against nullish, zero, negative, NaN, and non-finite inputs", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-0)).toBe("0 B");
    expect(formatBytes(-512)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
    expect(formatBytes(Number.NEGATIVE_INFINITY)).toBe("0 B");
    expect(formatBytes(null)).toBe("0 B");
    expect(formatBytes(undefined)).toBe("0 B");
  });

  it("supports custom zeroLabel for non-positive and invalid inputs", () => {
    expect(formatBytes(0, { zeroLabel: "0 KB" })).toBe("0 KB");
    expect(formatBytes(null, { zeroLabel: "0 KB" })).toBe("0 KB");
    expect(formatBytes(undefined, { zeroLabel: "0 KB" })).toBe("0 KB");
    expect(formatBytes(-1, { zeroLabel: "0 MB" })).toBe("0 MB");
  });

  it("formats B, KB, MB, and GB tiers with default precision", () => {
    expect(formatBytes(1)).toBe("1 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1023.4)).toBe("1023 B");
    expect(formatBytes(KB)).toBe("1 KB");
    expect(formatBytes(1536)).toBe("2 KB");
    expect(formatBytes(512 * KB)).toBe("512 KB");
    expect(formatBytes(MB)).toBe("1.0 MB");
    expect(formatBytes(2.5 * MB)).toBe("2.5 MB");
    expect(formatBytes(512.34 * MB)).toBe("512.3 MB");
    expect(formatBytes(GB)).toBe("1.00 GB");
    expect(formatBytes(3.75 * GB)).toBe("3.75 GB");
  });

  it("supports minUnit, maxUnit, and static or dynamic decimals", () => {
    expect(formatBytes(512, { minUnit: "KB", decimals: { KB: 1 } })).toBe(
      "0.5 KB",
    );
    expect(formatBytes(2 * GB, { maxUnit: "MB" })).toBe("2048.0 MB");
    expect(
      formatBytes(9.5 * KB, {
        maxUnit: "MB",
        decimals: {
          KB: (v) => (v < 10 ? 1 : 0),
          MB: (v) => (v < 10 ? 2 : 1),
        },
      }),
    ).toBe("9.5 KB");
    expect(
      formatBytes(10 * KB, {
        maxUnit: "MB",
        decimals: {
          KB: (v) => (v < 10 ? 1 : 0),
          MB: (v) => (v < 10 ? 2 : 1),
        },
      }),
    ).toBe("10 KB");
    expect(
      formatBytes(2.34 * MB, {
        maxUnit: "MB",
        decimals: {
          KB: (v) => (v < 10 ? 1 : 0),
          MB: (v) => (v < 10 ? 2 : 1),
        },
      }),
    ).toBe("2.34 MB");
    expect(
      formatBytes(12.56 * MB, {
        maxUnit: "MB",
        decimals: {
          KB: (v) => (v < 10 ? 1 : 0),
          MB: (v) => (v < 10 ? 2 : 1),
        },
      }),
    ).toBe("12.6 MB");
  });
});

describe("formatBytesCompact", () => {
  it("returns 0 MB for nullish, zero, negative, NaN, and non-finite inputs", () => {
    expect(formatBytesCompact(0)).toBe("0 MB");
    expect(formatBytesCompact(-10)).toBe("0 MB");
    expect(formatBytesCompact(Number.NaN)).toBe("0 MB");
    expect(formatBytesCompact(Number.POSITIVE_INFINITY)).toBe("0 MB");
    expect(formatBytesCompact(Number.NEGATIVE_INFINITY)).toBe("0 MB");
    expect(formatBytesCompact(null)).toBe("0 MB");
    expect(formatBytesCompact(undefined)).toBe("0 MB");
  });

  it("formats sub-GB values as rounded MB and >=1 GB as 2-decimal GB", () => {
    expect(formatBytesCompact(100 * KB)).toBe("0 MB");
    expect(formatBytesCompact(512 * KB)).toBe("1 MB");
    expect(formatBytesCompact(42.4 * MB)).toBe("42 MB");
    expect(formatBytesCompact(42.6 * MB)).toBe("43 MB");
    expect(formatBytesCompact(GB)).toBe("1.00 GB");
    expect(formatBytesCompact(1.5 * GB)).toBe("1.50 GB");
  });
});

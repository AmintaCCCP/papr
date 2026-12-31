export type ByteUnit = "B" | "KB" | "MB" | "GB";

export type ByteUnitPrecision = number | ((value: number) => number);

export interface FormatBytesOptions {
  /** Label returned for nullish, non-finite, or non-positive values. Defaults to `"0 B"`. */
  zeroLabel?: string;
  /** Smallest unit allowed. Defaults to `"B"`. */
  minUnit?: ByteUnit;
  /** Largest unit allowed. Defaults to `"GB"`. */
  maxUnit?: ByteUnit;
  /** Optional per-unit decimal precision (fixed digits or callback receiving the scaled value). */
  decimals?: Partial<Record<ByteUnit, ByteUnitPrecision>>;
}

const UNITS: readonly ByteUnit[] = ["B", "KB", "MB", "GB"];

const UNIT_INDEX: Record<ByteUnit, number> = {
  B: 0,
  KB: 1,
  MB: 2,
  GB: 3,
};

const DEFAULT_DECIMALS: Record<ByteUnit, number> = {
  B: 0,
  KB: 0,
  MB: 1,
  GB: 2,
};

function resolveDigits(
  unit: ByteUnit,
  value: number,
  overrides?: Partial<Record<ByteUnit, ByteUnitPrecision>>,
): number {
  const spec = overrides?.[unit] ?? DEFAULT_DECIMALS[unit];
  const digits = typeof spec === "function" ? spec(value) : spec;
  return Math.max(0, Math.floor(digits));
}

/**
 * Format a byte count into a human-readable string across B / KB / MB / GB.
 * Guards against `null`, `undefined`, `NaN`, non-finite, and non-positive values.
 */
export function formatBytes(
  bytes: number | null | undefined,
  options?: FormatBytesOptions,
): string {
  const zeroLabel = options?.zeroLabel ?? "0 B";
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) {
    return zeroLabel;
  }

  const startIdx = UNIT_INDEX[options?.minUnit ?? "B"];
  const endIdx = Math.max(startIdx, UNIT_INDEX[options?.maxUnit ?? "GB"]);

  let idx = startIdx;
  let value = bytes / 1024 ** startIdx;

  while (idx < endIdx && value >= 1024) {
    value /= 1024;
    idx += 1;
  }

  const unit = UNITS[idx];
  const digits = resolveDigits(unit, value, options?.decimals);
  const formatted =
    digits === 0 ? String(Math.round(value)) : value.toFixed(digits);
  return `${formatted} ${unit}`;
}

/** Compact MB/GB formatter (returns `"0 MB"` for non-positive or invalid values). */
export function formatBytesCompact(bytes: number | null | undefined): string {
  return formatBytes(bytes, {
    zeroLabel: "0 MB",
    minUnit: "MB",
    decimals: {
      MB: 0,
      GB: 2,
    },
  });
}

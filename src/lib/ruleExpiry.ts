// Helpers for timed filter rules (duration presets, expiration checks, and
// human-readable remaining-time classification).

export type RuleDurationPreset = "1d" | "1w" | "1m" | "forever";

export const RULE_DURATION_PRESETS: RuleDurationPreset[] = [
  "1d",
  "1w",
  "1m",
  "forever",
];

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/** Compute a UTC RFC3339 expiration timestamp for a duration preset, or `null`
 *  for `"forever"`. */
export function computeExpiresAt(
  preset: RuleDurationPreset,
  now: Date = new Date(),
): string | null {
  if (preset === "forever") return null;
  const days = preset === "1d" ? 1 : preset === "1w" ? 7 : 30;
  return new Date(now.getTime() + days * MS_PER_DAY).toISOString();
}

/** True when `expiresAt` is a valid timestamp in the past (or equal to `now`). */
export function isRuleExpired(
  expiresAt: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  if (Number.isNaN(ts)) return false;
  return ts <= now.getTime();
}

export type RuleRemaining =
  | { kind: "expired" }
  | { kind: "days"; count: number }
  | { kind: "hours"; count: number }
  | { kind: "soon" };

/** Classify how much time remains on a timed rule for localized display.
 *  Returns `null` for permanent rules (`expiresAt == null`) or unparseable
 *  timestamps. */
export function formatRuleRemaining(
  expiresAt: string | null | undefined,
  now: Date = new Date(),
): RuleRemaining | null {
  if (!expiresAt) return null;
  const ts = Date.parse(expiresAt);
  if (Number.isNaN(ts)) return null;
  const diff = ts - now.getTime();
  if (diff <= 0) return { kind: "expired" };
  if (diff >= MS_PER_DAY) {
    return { kind: "days", count: Math.ceil(diff / MS_PER_DAY) };
  }
  if (diff >= MS_PER_HOUR) {
    return { kind: "hours", count: Math.ceil(diff / MS_PER_HOUR) };
  }
  return { kind: "soon" };
}

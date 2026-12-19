import { describe, expect, it } from "vitest";
import {
  computeExpiresAt,
  formatRuleRemaining,
  isRuleExpired,
} from "./ruleExpiry";

describe("ruleExpiry", () => {
  const base = new Date("2026-05-01T12:00:00.000Z");

  it("computes RFC3339 timestamps for duration presets and null for forever", () => {
    expect(computeExpiresAt("forever", base)).toBeNull();
    expect(computeExpiresAt("1d", base)).toBe("2026-05-02T12:00:00.000Z");
    expect(computeExpiresAt("1w", base)).toBe("2026-05-08T12:00:00.000Z");
    expect(computeExpiresAt("1m", base)).toBe("2026-05-31T12:00:00.000Z");
  });

  it("detects expired vs active and permanent rules", () => {
    expect(isRuleExpired(null, base)).toBe(false);
    expect(isRuleExpired(undefined, base)).toBe(false);
    expect(isRuleExpired("not-a-date", base)).toBe(false);
    expect(isRuleExpired("2026-05-01T11:59:59.000Z", base)).toBe(true);
    expect(isRuleExpired("2026-05-01T12:00:00.000Z", base)).toBe(true);
    expect(isRuleExpired("2026-05-01T12:00:01.000Z", base)).toBe(false);
  });

  it("formats remaining time buckets", () => {
    expect(formatRuleRemaining(null, base)).toBeNull();
    expect(formatRuleRemaining("2026-05-01T11:00:00.000Z", base)).toEqual({
      kind: "expired",
    });
    expect(formatRuleRemaining("2026-05-01T12:30:00.000Z", base)).toEqual({
      kind: "soon",
    });
    expect(formatRuleRemaining("2026-05-01T15:00:00.000Z", base)).toEqual({
      kind: "hours",
      count: 3,
    });
    expect(formatRuleRemaining("2026-05-04T12:00:00.000Z", base)).toEqual({
      kind: "days",
      count: 3,
    });
  });
});

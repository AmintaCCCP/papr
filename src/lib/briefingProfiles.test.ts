import { describe, expect, it } from "vitest";
import {
  BRIEFING_PROFILE_IDS,
  countFocusChars,
  defaultBriefingEngineConfig,
  MAX_FOCUS_INSTRUCTION_CHARS,
  normalizeProfileId,
  sanitizeFocusInstruction,
  withUpdatedScheduleOverride,
} from "./briefingProfiles";
import { getBriefingProfilesCopy } from "./briefingProfilesI18n";

describe("briefingProfiles", () => {
  it("normalizes canonical and alias profile identifiers", () => {
    expect(normalizeProfileId("default")).toBe("default");
    expect(normalizeProfileId("news_flash")).toBe("news_flash");
    expect(normalizeProfileId("news-flash")).toBe("news_flash");
    expect(normalizeProfileId("tech_deep_dive")).toBe("tech_deep_dive");
    expect(normalizeProfileId("engineering")).toBe("tech_deep_dive");
    expect(normalizeProfileId("finance_brief")).toBe("finance_brief");
    expect(normalizeProfileId("markets")).toBe("finance_brief");
    expect(normalizeProfileId("unknown")).toBe("default");
    expect(normalizeProfileId(null)).toBe("default");
  });

  it("sanitizes control chars, collapses whitespace, and clamps focus instruction", () => {
    expect(sanitizeFocusInstruction(null)).toBe("");
    expect(sanitizeFocusInstruction("   \n\t\x00 ")).toBe("");
    expect(sanitizeFocusInstruction("  Focus\x07 on\nAI\t\tinfra  ")).toBe(
      "Focus on AI infra",
    );
    const overlong = "测".repeat(MAX_FOCUS_INSTRUCTION_CHARS + 30);
    const cleaned = sanitizeFocusInstruction(overlong);
    expect(countFocusChars(cleaned)).toBe(MAX_FOCUS_INSTRUCTION_CHARS);
  });

  it("updates and removes per-schedule overrides cleanly", () => {
    const base = defaultBriefingEngineConfig();
    const withOverride = withUpdatedScheduleOverride(
      base,
      7,
      "tech_deep_dive",
      "  Rust\ncompilers ",
    );
    expect(withOverride.scheduleOverrides["7"]).toEqual({
      profile: "tech_deep_dive",
      focusInstruction: "Rust compilers",
    });

    const cleared = withUpdatedScheduleOverride(withOverride, 7, null, "   ");
    expect(cleared.scheduleOverrides["7"]).toBeUndefined();
  });

  it("provides complete zh/en/ja localization copy for all 4 profiles", () => {
    for (const locale of ["zh-CN", "en-US", "ja-JP"]) {
      const copy = getBriefingProfilesCopy(locale);
      for (const id of BRIEFING_PROFILE_IDS) {
        expect(copy.profiles[id].label.length).toBeGreaterThan(0);
        expect(copy.profiles[id].description.length).toBeGreaterThan(0);
      }
      expect(copy.expandAll.length).toBeGreaterThan(0);
      expect(copy.collapseAll.length).toBeGreaterThan(0);
    }
  });
});

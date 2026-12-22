import { describe, expect, it } from "vitest";
import {
  consumeSettingsScrollTarget,
  getSettingsSection,
  matchesSettingsFilter,
  requestSettingsScrollTarget,
  resolveSettingsSection,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
} from "./settingsNav";

describe("settingsNav", () => {
  it("resolves valid section IDs, legacy aliases, and unknown fallbacks", () => {
    expect(resolveSettingsSection("semantic")).toBe("semantic");
    expect(resolveSettingsSection("triage")).toBe("triage");
    expect(resolveSettingsSection("ai")).toBe("ai");
    expect(resolveSettingsSection("search")).toBe("semantic");
    expect(resolveSettingsSection(" search ")).toBe("semantic");
    expect(resolveSettingsSection("unknown-section")).toBe("general");
    expect(resolveSettingsSection("")).toBe("general");
    expect(resolveSettingsSection(undefined)).toBe("general");
    expect(resolveSettingsSection(null)).toBe("general");
    expect(resolveSettingsSection(42)).toBe("general");
  });

  it("assigns every section to one of the four groups", () => {
    expect(SETTINGS_GROUPS.map((g) => g.id)).toEqual([
      "reading",
      "content",
      "ai",
      "system",
    ]);
    const groupIds = new Set(SETTINGS_GROUPS.map((g) => g.id));
    for (const section of SETTINGS_SECTIONS) {
      expect(groupIds.has(section.group)).toBe(true);
      expect(getSettingsSection(section.id)).toBe(section);
    }
  });

  it("matches sections by label, subtitle, or domain keywords", () => {
    const ai = getSettingsSection("ai");
    const reading = getSettingsSection("reading");
    const triage = getSettingsSection("triage");
    const semantic = getSettingsSection("semantic");

    expect(
      matchesSettingsFilter(ai, "monthly budget", "AI Models & Budget", ""),
    ).toBe(true);
    expect(matchesSettingsFilter(ai, "ollama", "AI Models & Budget", "")).toBe(
      true,
    );
    expect(matchesSettingsFilter(reading, "deepl", "Reading", "")).toBe(true);
    expect(
      matchesSettingsFilter(triage, "interest profile", "Triage & Dedup", ""),
    ).toBe(true);
    expect(matchesSettingsFilter(triage, "dedup", "Triage & Dedup", "")).toBe(
      true,
    );
    expect(matchesSettingsFilter(semantic, "e5", "Semantic Search", "")).toBe(
      true,
    );
    const integrations = getSettingsSection("integrations");
    expect(matchesSettingsFilter(integrations, "mcp", "Integrations", "")).toBe(
      true,
    );
    expect(
      matchesSettingsFilter(integrations, "claude", "Integrations", ""),
    ).toBe(true);
    expect(
      matchesSettingsFilter(integrations, "cursor", "Integrations", ""),
    ).toBe(true);
    expect(
      matchesSettingsFilter(integrations, "windsurf", "Integrations", ""),
    ).toBe(true);
    expect(
      matchesSettingsFilter(integrations, "codex", "Integrations", ""),
    ).toBe(true);
    expect(
      matchesSettingsFilter(integrations, "opencode", "Integrations", ""),
    ).toBe(true);
    expect(
      matchesSettingsFilter(reading, "zzzz-no-match", "Reading", "Body font"),
    ).toBe(false);

    const podcast = getSettingsSection("podcast");
    expect(podcast.group).toBe("reading");
    expect(
      matchesSettingsFilter(podcast, "bilingual", "Podcast & Listen", ""),
    ).toBe(true);
    expect(
      matchesSettingsFilter(podcast, "deep read", "Podcast & Listen", ""),
    ).toBe(true);
    expect(
      matchesSettingsFilter(podcast, "guided reading", "Podcast & Listen", ""),
    ).toBe(true);

    for (const kw of [
      "briefing",
      "briefings",
      "schedule",
      "schedules",
      "smtp",
      "email",
      "delivery",
      "tts",
    ]) {
      expect(
        matchesSettingsFilter(ai, kw, "AI Models & Budget", ""),
        `ai should match ${kw}`,
      ).toBe(true);
    }
    expect(
      matchesSettingsFilter(integrations, "briefing", "Integrations", ""),
    ).toBe(true);
    expect(
      matchesSettingsFilter(integrations, "delivery", "Integrations", ""),
    ).toBe(true);
  });

  it("consumes pending scroll targets once for matching element IDs", () => {
    requestSettingsScrollTarget("briefing-smtp-section");
    expect(consumeSettingsScrollTarget("other-section")).toBe(false);
    expect(consumeSettingsScrollTarget("briefing-smtp-section")).toBe(true);
    expect(consumeSettingsScrollTarget("briefing-smtp-section")).toBe(false);
  });
});

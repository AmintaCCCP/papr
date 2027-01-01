import { describe, expect, it } from "vitest";
import type { Rule } from "../types";
import {
  parseRulesBackup,
  RULE_BACKUP_VERSION,
  serializeRulesBackup,
} from "./ruleBackup";

const FEEDS = [
  { id: 1, title: "Hacker News" },
  { id: 2, title: "少数派" },
];

const SAMPLE_RULES: Rule[] = [
  {
    id: 11,
    name: "Mute Ads",
    enabled: true,
    feedId: 1,
    conditions: [
      [{ field: "title", operator: "contains", value: "Sponsored" }],
    ],
    action: "skip",
    rewrites: [],
    expiresAt: "2027-01-15T00:00:00Z",
    actionConfig: null,
    position: 0,
  },
  {
    id: 12,
    name: "Tag AI",
    enabled: true,
    feedId: 2,
    conditions: [
      [{ field: "title", operator: "contains", value: "LLM" }],
      [{ field: "content", operator: "regex", value: "(?i)transformer" }],
    ],
    action: "tag",
    rewrites: [],
    expiresAt: null,
    actionConfig: { tagName: "AI" },
    position: 1,
  },
  {
    id: 13,
    name: "Strip UTM",
    enabled: false,
    feedId: null,
    conditions: [[{ field: "url", operator: "contains", value: "utm_" }]],
    action: "rewrite",
    rewrites: [{ from: "utm_source=rss", to: "" }],
    expiresAt: null,
    actionConfig: null,
    position: 2,
  },
];

describe("ruleBackup", () => {
  it("serializes versioned JSON with feedTitle and round-trips cleanly", () => {
    const fixedDate = new Date("2026-12-31T08:00:00.000Z");
    const json = serializeRulesBackup(SAMPLE_RULES, FEEDS, fixedDate);
    const raw = JSON.parse(json);

    expect(raw.version).toBe(RULE_BACKUP_VERSION);
    expect(raw.exportedAt).toBe("2026-12-31T08:00:00.000Z");
    expect(raw.rules).toHaveLength(3);
    expect(raw.rules[0].feedTitle).toBe("Hacker News");
    expect(raw.rules[1].feedTitle).toBe("少数派");
    expect(raw.rules[2].feedTitle).toBeNull();

    // Import into a library where feed IDs changed and "少数派" is absent
    const targetFeeds = [{ id: 99, title: "  hacker news  " }];
    const parsed = parseRulesBackup(json, targetFeeds);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // "少数派" is absent from the target library, so that feed-scoped rule is
    // skipped instead of being widened to all feeds.
    expect(parsed.skipped).toBe(1);
    expect(parsed.valid).toHaveLength(2);
    expect(parsed.valid[0].feedId).toBe(99); // matched by title (case-insensitive)
    expect(parsed.valid[0].enabled).toBe(true);
    expect(parsed.valid[0].expiresAt).toBe("2027-01-15T00:00:00Z");
    expect(parsed.valid[1].feedId).toBeNull(); // global rule stays global
    expect(parsed.valid[1].enabled).toBe(false);
    expect(parsed.valid[1].expiresAt).toBeNull();
    expect(parsed.valid[1].rewrites).toEqual([
      { from: "utm_source=rss", to: "" },
    ]);
  });

  it("rejects malformed JSON and missing rules arrays gracefully", () => {
    expect(parseRulesBackup("{not-json", FEEDS)).toEqual({
      ok: false,
      errorKind: "invalid_json",
    });
    expect(parseRulesBackup(JSON.stringify({ version: 1 }), FEEDS)).toEqual({
      ok: false,
      errorKind: "invalid_format",
    });
    expect(
      parseRulesBackup(JSON.stringify({ version: 1, rules: [] }), FEEDS),
    ).toEqual({
      ok: false,
      errorKind: "empty_rules",
    });
    expect(
      parseRulesBackup(
        JSON.stringify({
          version: 2,
          rules: [
            {
              name: "Future",
              conditions: [
                [{ field: "title", operator: "contains", value: "x" }],
              ],
              action: "read",
            },
          ],
        }),
        FEEDS,
      ),
    ).toEqual({ ok: false, errorKind: "unsupported_version" });
  });

  it("skips invalid rule entries while preserving valid ones", () => {
    const mixed = JSON.stringify({
      version: 1,
      rules: [
        // Valid
        {
          name: "Good Rule",
          feedTitle: "Hacker News",
          conditions: [
            [{ field: "title", operator: "contains", value: "Rust" }],
          ],
          action: "star",
          rewrites: [],
          actionConfig: null,
        },
        // Invalid action
        {
          name: "Bad Action",
          conditions: [[{ field: "title", operator: "contains", value: "x" }]],
          action: "explode",
        },
        // Empty conditions
        {
          name: "Empty Conditions",
          conditions: [],
          action: "read",
        },
        // Blank condition value
        {
          name: "Blank Value",
          conditions: [
            [{ field: "title", operator: "contains", value: "   " }],
          ],
          action: "read",
        },
        // Invalid field
        {
          name: "Bad Field",
          conditions: [
            [{ field: "unknown", operator: "contains", value: "x" }],
          ],
          action: "read",
        },
        // Tag rule missing tagName
        {
          name: "Missing Tag",
          conditions: [[{ field: "title", operator: "contains", value: "x" }]],
          action: "tag",
          actionConfig: { tagName: "   " },
        },
        // Rewrite rule missing rewrites
        {
          name: "Missing Rewrites",
          conditions: [[{ field: "title", operator: "contains", value: "x" }]],
          action: "rewrite",
          rewrites: [],
        },
      ],
    });

    const result = parseRulesBackup(mixed, FEEDS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.valid).toHaveLength(1);
    expect(result.valid[0].name).toBe("Good Rule");
    expect(result.valid[0].feedId).toBe(1);
    expect(result.skipped).toBe(6);
  });
});

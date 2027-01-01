import { describe, expect, it } from "vitest";
import type { Rule } from "../types";
import {
  buildClonedRuleDraft,
  classifyRuleAction,
  filterRules,
  hasActiveRuleFilters,
} from "./ruleListFilter";

function makeRule(id: number, overrides: Partial<Rule> = {}): Rule {
  return {
    id,
    name: `Rule ${id}`,
    enabled: true,
    feedId: null,
    conditions: [[{ field: "title", operator: "contains", value: "AI" }]],
    action: "skip",
    rewrites: [],
    expiresAt: null,
    actionConfig: null,
    position: id,
    ...overrides,
  };
}

describe("ruleListFilter", () => {
  const now = new Date("2026-12-31T12:00:00Z");
  const feeds = new Map<number, string>([
    [10, "Hacker News"],
    [20, "Rust Blog"],
  ]);
  const webhooks = new Map<string, string>([
    ["wh-1", "Slack Alerts"],
    ["wh-2", "Discord Bot"],
  ]);

  const rules: Rule[] = [
    makeRule(1, {
      name: "Mute Crypto Spam",
      enabled: true,
      feedId: 10,
      conditions: [
        [{ field: "title", operator: "contains", value: "Bitcoin" }],
      ],
      action: "skip",
    }),
    makeRule(2, {
      name: "Tag Rust Releases",
      enabled: true,
      feedId: 20,
      conditions: [
        [{ field: "title", operator: "contains", value: "Announcing Rust" }],
      ],
      action: "tag",
      actionConfig: { tagName: "rust-release" },
    }),
    makeRule(3, {
      name: "Notify AI Breakthroughs",
      enabled: true,
      feedId: null,
      conditions: [
        [{ field: "any", operator: "contains", value: "Transformer" }],
      ],
      action: "webhook",
      actionConfig: { webhookId: "wh-1" },
    }),
    makeRule(4, {
      name: "Disabled Rewrite",
      enabled: false,
      feedId: null,
      conditions: [[{ field: "content", operator: "contains", value: "UTM" }]],
      action: "rewrite",
      rewrites: [{ from: "?utm_source=rss", to: "" }],
    }),
    makeRule(5, {
      name: "Expired Conference Mute",
      enabled: true,
      feedId: 10,
      conditions: [[{ field: "title", operator: "contains", value: "CES" }]],
      action: "read",
      expiresAt: "2026-12-30T00:00:00Z",
    }),
    makeRule(6, {
      name: "Auto Translate",
      enabled: true,
      feedId: null,
      conditions: [[{ field: "title", operator: "contains", value: "Paper" }]],
      action: "translate",
    }),
  ];

  const ctx = {
    feedTitlesById: feeds,
    webhookNamesById: webhooks,
    now,
  };

  it("classifies action categories accurately", () => {
    expect(classifyRuleAction("skip")).toBe("skip");
    expect(classifyRuleAction("read")).toBe("read");
    expect(classifyRuleAction("star")).toBe("star");
    expect(classifyRuleAction("tag")).toBe("tag");
    expect(classifyRuleAction("rewrite")).toBe("rewrite");
    expect(classifyRuleAction("notify")).toBe("auto");
    expect(classifyRuleAction("webhook")).toBe("auto");
    expect(classifyRuleAction("translate")).toBe("auto");
    expect(classifyRuleAction("summarize")).toBe("auto");
    expect(classifyRuleAction("fulltext")).toBe("auto");
    expect(classifyRuleAction("open_original")).toBe("auto");
  });

  it("detects active filters", () => {
    expect(
      hasActiveRuleFilters({ query: "   ", status: "all", action: "all" }),
    ).toBe(false);
    expect(
      hasActiveRuleFilters({ query: "rust", status: "all", action: "all" }),
    ).toBe(true);
    expect(
      hasActiveRuleFilters({ query: "", status: "expired", action: "all" }),
    ).toBe(true);
    expect(
      hasActiveRuleFilters({ query: "", status: "all", action: "auto" }),
    ).toBe(true);
  });

  it("matches keywords across name, condition value, tag name, webhook name, and feed title", () => {
    // Rule name
    expect(
      filterRules(
        rules,
        { query: "crypto", status: "all", action: "all" },
        ctx,
      ).map((r) => r.id),
    ).toEqual([1]);
    // Condition value
    expect(
      filterRules(
        rules,
        { query: "transformer", status: "all", action: "all" },
        ctx,
      ).map((r) => r.id),
    ).toEqual([3]);
    // Tag name
    expect(
      filterRules(
        rules,
        { query: "rust-release", status: "all", action: "all" },
        ctx,
      ).map((r) => r.id),
    ).toEqual([2]);
    // Webhook name
    expect(
      filterRules(
        rules,
        { query: "slack alerts", status: "all", action: "all" },
        ctx,
      ).map((r) => r.id),
    ).toEqual([3]);
    // Feed title
    expect(
      filterRules(
        rules,
        { query: "hacker news", status: "all", action: "all" },
        ctx,
      ).map((r) => r.id),
    ).toEqual([1, 5]);
  });

  it("filters by status (enabled / disabled / expired) using isRuleExpired", () => {
    expect(
      filterRules(
        rules,
        { query: "", status: "enabled", action: "all" },
        ctx,
      ).map((r) => r.id),
    ).toEqual([1, 2, 3, 6]);
    expect(
      filterRules(
        rules,
        { query: "", status: "disabled", action: "all" },
        ctx,
      ).map((r) => r.id),
    ).toEqual([4]);
    expect(
      filterRules(
        rules,
        { query: "", status: "expired", action: "all" },
        ctx,
      ).map((r) => r.id),
    ).toEqual([5]);
  });

  it("filters by action category including grouped auto actions", () => {
    expect(
      filterRules(rules, { query: "", status: "all", action: "auto" }, ctx).map(
        (r) => r.id,
      ),
    ).toEqual([3, 6]);
    expect(
      filterRules(
        rules,
        { query: "", status: "all", action: "rewrite" },
        ctx,
      ).map((r) => r.id),
    ).toEqual([4]);
  });

  it("deep-clones a rule draft with copy suffix and isolated nested objects", () => {
    const original = makeRule(9, {
      name: "Weekly Digest",
      feedId: 10,
      conditions: [
        [
          { field: "title", operator: "contains", value: "Digest" },
          { field: "author", operator: "not_eq", value: "Bot" },
        ],
      ],
      action: "rewrite",
      rewrites: [{ from: "[Ad]", to: "" }],
      expiresAt: "2026-12-31T23:59:59Z",
      actionConfig: { tagName: "digest" },
    });

    const draft = buildClonedRuleDraft(original, "（副本）", "未命名规则");
    expect(draft.name).toBe("Weekly Digest（副本）");
    expect(draft.feedId).toBe(10);
    expect(draft.action).toBe("rewrite");
    expect(draft.conditions).toEqual(original.conditions);
    expect(draft.rewrites).toEqual(original.rewrites);
    expect(draft.actionConfig).toEqual(original.actionConfig);

    // Mutating draft must not affect original
    draft.conditions[0][0].value = "Mutated";
    draft.rewrites[0].to = "Changed";
    if (draft.actionConfig) draft.actionConfig.tagName = "other";

    expect(original.conditions[0][0].value).toBe("Digest");
    expect(original.rewrites[0].to).toBe("");
    expect(original.actionConfig?.tagName).toBe("digest");
  });
});

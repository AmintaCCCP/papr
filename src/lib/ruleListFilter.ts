import type {
  Rule,
  RuleAction,
  RuleActionConfig,
  RuleCondition,
  RuleRewrite,
} from "../types";
import { isRuleExpired } from "./ruleExpiry";

export type RuleStatusFilter = "all" | "enabled" | "disabled" | "expired";
export type RuleActionFilter =
  "all" | "skip" | "read" | "star" | "tag" | "rewrite" | "auto";

export interface RuleFilterCriteria {
  query: string;
  status: RuleStatusFilter;
  action: RuleActionFilter;
}

export interface RuleFilterContext {
  feedTitlesById: ReadonlyMap<number, string>;
  webhookNamesById: ReadonlyMap<string, string>;
  now?: Date;
}

export interface ClonedRuleDraft {
  name: string;
  feedId: number | null;
  conditions: RuleCondition[][];
  action: RuleAction;
  rewrites: RuleRewrite[];
  actionConfig: RuleActionConfig | null;
}

export function classifyRuleAction(
  action: RuleAction,
): Exclude<RuleActionFilter, "all"> {
  switch (action) {
    case "skip":
    case "read":
    case "star":
    case "tag":
    case "rewrite":
      return action;
    case "notify":
    case "webhook":
    case "translate":
    case "summarize":
    case "fulltext":
    case "open_original":
      return "auto";
  }
}

export function hasActiveRuleFilters(criteria: RuleFilterCriteria): boolean {
  return (
    criteria.query.trim() !== "" ||
    criteria.status !== "all" ||
    criteria.action !== "all"
  );
}

/** Filter automation rules by case-insensitive keyword (name, condition values,
 *  tag name, webhook name, feed title), lifecycle status, and action group. */
export function filterRules(
  rules: readonly Rule[],
  criteria: RuleFilterCriteria,
  context: RuleFilterContext,
): Rule[] {
  const needle = criteria.query.trim().toLowerCase();
  const now = context.now ?? new Date();

  return rules.filter((rule) => {
    const expired = isRuleExpired(rule.expiresAt, now);

    if (criteria.status === "expired" && !expired) return false;
    if (criteria.status === "enabled" && (!rule.enabled || expired)) {
      return false;
    }
    if (criteria.status === "disabled" && rule.enabled) return false;

    if (
      criteria.action !== "all" &&
      classifyRuleAction(rule.action) !== criteria.action
    ) {
      return false;
    }

    if (needle !== "") {
      const haystacks: string[] = [rule.name];
      for (const group of rule.conditions) {
        for (const cond of group) {
          haystacks.push(cond.value);
        }
      }
      if (rule.actionConfig?.tagName) {
        haystacks.push(rule.actionConfig.tagName);
      }
      if (rule.actionConfig?.webhookId) {
        const whName = context.webhookNamesById.get(
          rule.actionConfig.webhookId,
        );
        if (whName) haystacks.push(whName);
      }
      if (rule.feedId != null) {
        const feedTitle = context.feedTitlesById.get(rule.feedId);
        if (feedTitle) haystacks.push(feedTitle);
      }

      const matched = haystacks.some((text) =>
        text.toLowerCase().includes(needle),
      );
      if (!matched) return false;
    }

    return true;
  });
}

/** Deep-clone an existing rule into a new-rule editor draft, appending a
 *  localized copy suffix and resetting expiration to permanent. */
export function buildClonedRuleDraft(
  rule: Rule,
  copySuffix: string,
  untitledFallback = "",
): ClonedRuleDraft {
  const baseName = rule.name.trim() || untitledFallback;
  return {
    name: baseName ? `${baseName}${copySuffix}` : "",
    feedId: rule.feedId,
    conditions: rule.conditions.map((group) => group.map((c) => ({ ...c }))),
    action: rule.action,
    rewrites: rule.rewrites.map((rw) => ({ ...rw })),
    actionConfig: rule.actionConfig ? { ...rule.actionConfig } : null,
  };
}

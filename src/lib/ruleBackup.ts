import {
  type Feed,
  RULE_ACTIONS,
  RULE_FIELDS,
  RULE_OPERATORS,
  type Rule,
  type RuleAction,
  type RuleActionConfig,
  type RuleCondition,
  type RuleField,
  type RuleOperator,
  type RuleRewrite,
} from "../types";

export const RULE_BACKUP_VERSION = 1;
export const RULE_BACKUP_FILENAME = "papr-rules-backup.json";

const FIELD_SET = new Set<string>(RULE_FIELDS);
const OPERATOR_SET = new Set<string>(RULE_OPERATORS);
const ACTION_SET = new Set<string>(RULE_ACTIONS);

export interface ExportedRuleEntry {
  name: string;
  enabled: boolean;
  feedTitle: string | null;
  conditions: RuleCondition[][];
  action: RuleAction;
  rewrites: RuleRewrite[];
  expiresAt: string | null;
  actionConfig: RuleActionConfig | null;
}

export interface RulesBackupPayload {
  version: number;
  exportedAt: string;
  rules: ExportedRuleEntry[];
}

export interface ImportedRuleInput {
  name: string;
  enabled: boolean;
  feedId: number | null;
  conditions: RuleCondition[][];
  action: RuleAction;
  rewrites: RuleRewrite[];
  expiresAt: string | null;
  actionConfig: RuleActionConfig | null;
}

export type ParseRulesBackupResult =
  | {
      ok: true;
      valid: ImportedRuleInput[];
      skipped: number;
    }
  | {
      ok: false;
      errorKind:
        | "invalid_json"
        | "invalid_format"
        | "unsupported_version"
        | "empty_rules";
    };

/** Serialize rules into a versioned JSON backup string, storing `feedTitle`
 *  alongside each feed-scoped rule for portable cross-library restore. */
export function serializeRulesBackup(
  rules: readonly Rule[],
  feeds: readonly Pick<Feed, "id" | "title">[],
  now: Date = new Date(),
): string {
  const titleById = new Map<number, string>();
  for (const feed of feeds) {
    titleById.set(feed.id, feed.title);
  }

  const payload: RulesBackupPayload = {
    version: RULE_BACKUP_VERSION,
    exportedAt: now.toISOString(),
    rules: rules.map((rule) => ({
      name: rule.name,
      enabled: rule.enabled,
      feedTitle:
        rule.feedId != null ? (titleById.get(rule.feedId) ?? null) : null,
      conditions: rule.conditions.map((group) => group.map((c) => ({ ...c }))),
      action: rule.action,
      rewrites: rule.rewrites.map((rw) => ({ ...rw })),
      expiresAt: rule.expiresAt,
      actionConfig: rule.actionConfig ? { ...rule.actionConfig } : null,
    })),
  };

  return JSON.stringify(payload, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCondition(raw: unknown): RuleCondition | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.field !== "string" || !FIELD_SET.has(raw.field)) return null;
  if (typeof raw.operator !== "string" || !OPERATOR_SET.has(raw.operator)) {
    return null;
  }
  if (typeof raw.value !== "string" || raw.value.trim() === "") return null;
  return {
    field: raw.field as RuleField,
    operator: raw.operator as RuleOperator,
    value: raw.value,
  };
}

function parseConditions(raw: unknown): RuleCondition[][] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const groups: RuleCondition[][] = [];
  for (const rawGroup of raw) {
    if (!Array.isArray(rawGroup) || rawGroup.length === 0) return null;
    const group: RuleCondition[] = [];
    for (const rawCond of rawGroup) {
      const cond = parseCondition(rawCond);
      if (!cond) return null;
      group.push(cond);
    }
    groups.push(group);
  }
  return groups;
}

function parseRewrites(raw: unknown, action: RuleAction): RuleRewrite[] | null {
  if (action !== "rewrite") return [];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: RuleRewrite[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return null;
    if (typeof item.from !== "string" || item.from.trim() === "") return null;
    if (typeof item.to !== "string") return null;
    out.push({ from: item.from, to: item.to });
  }
  return out;
}

function parseActionConfig(
  raw: unknown,
  action: RuleAction,
): RuleActionConfig | null | "invalid" {
  if (action === "tag") {
    if (!isRecord(raw) || typeof raw.tagName !== "string") return "invalid";
    const tagName = raw.tagName.trim();
    if (tagName === "") return "invalid";
    return { tagName };
  }
  if (action === "webhook") {
    if (!isRecord(raw) || typeof raw.webhookId !== "string") return "invalid";
    const webhookId = raw.webhookId.trim();
    if (webhookId === "") return "invalid";
    return { webhookId };
  }
  return null;
}

/** Parse and validate a JSON rules backup file, matching `feedTitle` to current
 *  feeds and skipping invalid or unmatched feed-scoped entries (never widening
 *  them to all feeds) without throwing. */
export function parseRulesBackup(
  jsonText: string,
  feeds: readonly Pick<Feed, "id" | "title">[],
): ParseRulesBackupResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, errorKind: "invalid_json" };
  }

  if (!isRecord(parsed) || !Array.isArray(parsed.rules)) {
    return { ok: false, errorKind: "invalid_format" };
  }
  if (parsed.version !== RULE_BACKUP_VERSION) {
    return { ok: false, errorKind: "unsupported_version" };
  }
  if (parsed.rules.length === 0) {
    return { ok: false, errorKind: "empty_rules" };
  }

  const feedIdByNormTitle = new Map<string, number>();
  for (const feed of feeds) {
    const key = feed.title.trim().toLowerCase();
    if (key && !feedIdByNormTitle.has(key)) {
      feedIdByNormTitle.set(key, feed.id);
    }
  }

  const valid: ImportedRuleInput[] = [];
  let skipped = 0;

  for (const entry of parsed.rules) {
    if (!isRecord(entry)) {
      skipped += 1;
      continue;
    }
    if (typeof entry.action !== "string" || !ACTION_SET.has(entry.action)) {
      skipped += 1;
      continue;
    }
    const action = entry.action as RuleAction;
    const conditions = parseConditions(entry.conditions);
    if (!conditions) {
      skipped += 1;
      continue;
    }
    const rewrites = parseRewrites(entry.rewrites, action);
    if (!rewrites) {
      skipped += 1;
      continue;
    }
    const actionConfig = parseActionConfig(entry.actionConfig, action);
    if (actionConfig === "invalid") {
      skipped += 1;
      continue;
    }

    // Legacy v1 exports may omit `enabled` (default true) and `expiresAt`
    // (default null), but when present they must keep their type.
    let enabled = true;
    if (entry.enabled !== undefined) {
      if (typeof entry.enabled !== "boolean") {
        skipped += 1;
        continue;
      }
      enabled = entry.enabled;
    }
    let expiresAt: string | null = null;
    if (entry.expiresAt !== undefined && entry.expiresAt !== null) {
      if (
        typeof entry.expiresAt !== "string" ||
        Number.isNaN(Date.parse(entry.expiresAt))
      ) {
        skipped += 1;
        continue;
      }
      expiresAt = entry.expiresAt;
    }

    const name = typeof entry.name === "string" ? entry.name : "";
    let feedId: number | null = null;
    if (typeof entry.feedTitle === "string" && entry.feedTitle.trim() !== "") {
      const matched = feedIdByNormTitle.get(
        entry.feedTitle.trim().toLowerCase(),
      );
      // A feed-scoped rule whose feed is absent must not widen to all feeds.
      if (matched === undefined) {
        skipped += 1;
        continue;
      }
      feedId = matched;
    }

    valid.push({
      name,
      enabled,
      feedId,
      conditions,
      action,
      rewrites,
      expiresAt,
      actionConfig,
    });
  }

  return { ok: true, valid, skipped };
}

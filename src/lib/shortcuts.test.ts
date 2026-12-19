import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import { formatShortcutKey, SHORTCUT_GROUPS, SHORTCUTS } from "./shortcuts";

function resolveKey(obj: Record<string, unknown>, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((acc, part) => {
    if (acc && typeof acc === "object" && part in acc) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj);
}

describe("shortcut registry", () => {
  it("lists all 23 active shortcuts across the 6 categories", () => {
    expect(SHORTCUT_GROUPS.map((g) => g.id)).toEqual([
      "navigation",
      "actions",
      "view",
      "triage",
      "topics",
      "global",
    ]);
    expect(SHORTCUTS).toHaveLength(23);
    expect(new Set(SHORTCUTS.map((s) => s.id)).size).toBe(23);
  });

  it("includes all 7 previously omitted shortcuts", () => {
    const ids = new Set(SHORTCUTS.map((s) => s.id));
    expect(ids.has("ai-chat")).toBe(true);
    expect(ids.has("citation-back")).toBe(true);
    expect(ids.has("triage-filter")).toBe(true);
    expect(ids.has("topic-view-mode")).toBe(true);
    expect(ids.has("triage-rescue")).toBe(true);
    expect(ids.has("triage-drawer")).toBe(true);
    expect(ids.has("topic-pin-milestone")).toBe(true);
  });

  it("references valid translation keys for every group and shortcut", () => {
    for (const group of SHORTCUT_GROUPS) {
      expect(typeof resolveKey(en, group.titleKey)).toBe("string");
      for (const item of group.items) {
        expect(typeof resolveKey(en, item.labelKey)).toBe("string");
        expect(item.keys.length).toBeGreaterThan(0);
      }
    }
  });

  it("formats platform modifier keys appropriately for macOS and Windows/Linux", () => {
    expect(formatShortcutKey("Mod", true)).toBe("⌘");
    expect(formatShortcutKey("Alt", true)).toBe("⌥");
    expect(formatShortcutKey("Shift", true)).toBe("⇧");
    expect(formatShortcutKey("Left", true)).toBe("←");

    expect(formatShortcutKey("Mod", false)).toBe("Ctrl");
    expect(formatShortcutKey("Alt", false)).toBe("Alt");
    expect(formatShortcutKey("Shift", false)).toBe("Shift");
    expect(formatShortcutKey("Left", false)).toBe("←");
  });
});

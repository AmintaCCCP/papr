import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import {
  formatShortcutKey,
  formatShortcutKeys,
  SHORTCUT_GROUPS,
  SHORTCUTS,
} from "./shortcuts";

function resolveKey(obj: Record<string, unknown>, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((acc, part) => {
    if (acc && typeof acc === "object" && part in acc) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj);
}

describe("shortcut registry", () => {
  it("lists all 24 active shortcuts across the 6 categories", () => {
    expect(SHORTCUT_GROUPS.map((g) => g.id)).toEqual([
      "navigation",
      "actions",
      "view",
      "triage",
      "topics",
      "global",
    ]);
    expect(SHORTCUTS).toHaveLength(24);
    expect(new Set(SHORTCUTS.map((s) => s.id)).size).toBe(24);
  });

  it("includes all previously omitted shortcuts including ?", () => {
    const ids = new Set(SHORTCUTS.map((s) => s.id));
    expect(ids.has("ai-chat")).toBe(true);
    expect(ids.has("citation-back")).toBe(true);
    expect(ids.has("triage-filter")).toBe(true);
    expect(ids.has("topic-view-mode")).toBe(true);
    expect(ids.has("triage-rescue")).toBe(true);
    expect(ids.has("triage-drawer")).toBe(true);
    expect(ids.has("topic-pin-milestone")).toBe(true);
    expect(ids.has("keyboard-shortcuts")).toBe(true);

    const globalGroup = SHORTCUT_GROUPS.find((g) => g.id === "global");
    const helpShortcut = globalGroup?.items.find(
      (i) => i.id === "keyboard-shortcuts",
    );
    expect(helpShortcut?.keys).toEqual(["?"]);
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

    expect(formatShortcutKeys(["Mod", "K"], true)).toBe("⌘K");
    expect(formatShortcutKeys(["Shift", "A"], true)).toBe("⇧A");
    expect(formatShortcutKeys(["Alt", "D"], true)).toBe("⌥D");
    expect(formatShortcutKeys(["Mod", "K"], false)).toBe("Ctrl+K");
    expect(formatShortcutKeys(["Shift", "A"], false)).toBe("Shift+A");
    expect(formatShortcutKeys(["Alt", "D"], false)).toBe("Alt+D");
    expect(formatShortcutKeys(["?"], false)).toBe("?");
    expect(formatShortcutKeys([], false)).toBe("");
  });
});

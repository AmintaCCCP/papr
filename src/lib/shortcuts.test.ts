import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import {
  findConflictsForBinding,
  findShortcutConflicts,
  formatShortcutKey,
  formatShortcutKeys,
  getEffectiveShortcutKeys,
  isCharacterKeyBinding,
  isEditableTarget,
  matchCharacterShortcut,
  matchesShortcut,
  recordShortcutFromEvent,
  SHORTCUT_BY_ID,
  SHORTCUT_GROUPS,
  SHORTCUTS,
  sanitizeShortcutOverrides,
} from "./shortcuts";

function resolveKey(obj: Record<string, unknown>, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((acc, part) => {
    if (acc && typeof acc === "object" && part in acc) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj);
}

function makeKeyEvent(
  init: Partial<KeyboardEvent> & { key: string; target?: EventTarget | null },
): KeyboardEvent {
  return {
    key: init.key,
    code: init.code ?? "",
    metaKey: init.metaKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    altKey: init.altKey ?? false,
    shiftKey: init.shiftKey ?? false,
    isComposing: init.isComposing ?? false,
    keyCode: init.keyCode ?? 0,
    defaultPrevented: init.defaultPrevented ?? false,
    target: init.target ?? null,
  } as unknown as KeyboardEvent;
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

  it("marks exactly 16 character shortcuts and keeps triage-filter & exit-focus read-only", () => {
    const charShortcuts = SHORTCUTS.filter((s) => s.isCharacterShortcut);
    expect(charShortcuts).toHaveLength(16);
    expect(SHORTCUT_BY_ID["triage-filter"].customizable).toBe(false);
    expect(SHORTCUT_BY_ID["exit-focus"].customizable).toBe(false);
    expect(SHORTCUT_BY_ID["next-article"].customizable).toBe(true);
    expect(isCharacterKeyBinding(["J"])).toBe(true);
    expect(isCharacterKeyBinding(["Shift", "A"])).toBe(true);
    expect(isCharacterKeyBinding(["?"])).toBe(true);
    expect(isCharacterKeyBinding(["Mod", "K"])).toBe(false);
    expect(isCharacterKeyBinding(["Alt", "D"])).toBe(false);
    expect(isCharacterKeyBinding(["Esc"])).toBe(false);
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

  it("resolves effective keys for WCAG 2.1.4 modes (single / alt / off) and per-action overrides", () => {
    expect(
      getEffectiveShortcutKeys("next-article", {
        characterShortcutsMode: "single",
      }),
    ).toEqual(["J"]);
    expect(
      getEffectiveShortcutKeys("next-article", {
        characterShortcutsMode: "alt",
      }),
    ).toEqual(["Alt", "J"]);
    expect(
      getEffectiveShortcutKeys("next-article", {
        characterShortcutsMode: "off",
      }),
    ).toBeNull();

    // Non-character shortcuts stay active in off and alt modes
    expect(
      getEffectiveShortcutKeys("command-palette", {
        characterShortcutsMode: "off",
      }),
    ).toEqual(["Mod", "K"]);
    expect(
      getEffectiveShortcutKeys("triage-drawer", {
        characterShortcutsMode: "alt",
      }),
    ).toEqual(["Alt", "D"]);
    expect(
      getEffectiveShortcutKeys("toggle-theme", {
        characterShortcutsMode: "alt",
      }),
    ).toEqual(["Alt", "Shift", "D"]);

    // Per-action disable and remap
    expect(
      getEffectiveShortcutKeys("star", { overrides: { star: null } }),
    ).toBeNull();
    expect(
      getEffectiveShortcutKeys("star", {
        overrides: { star: ["Mod", "S"] },
        characterShortcutsMode: "off",
      }),
    ).toEqual(["Mod", "S"]);
  });

  it("matches shortcuts across layouts, macOS Option dead keys, and editable/IME guards", () => {
    // Bare J matches in single mode, not in alt or off
    const bareJ = makeKeyEvent({ key: "j", code: "KeyJ" });
    expect(
      matchesShortcut(bareJ, "next-article", {
        characterShortcutsMode: "single",
      }),
    ).toBe(true);
    expect(
      matchesShortcut(bareJ, "next-article", { characterShortcutsMode: "alt" }),
    ).toBe(false);
    expect(
      matchesShortcut(bareJ, "next-article", { characterShortcutsMode: "off" }),
    ).toBe(false);

    // macOS Option+J produces key="∆", code="KeyJ"
    const macAltJ = makeKeyEvent({ key: "∆", code: "KeyJ", altKey: true });
    expect(
      matchesShortcut(macAltJ, "next-article", {
        characterShortcutsMode: "alt",
      }),
    ).toBe(true);

    // macOS Option+Shift+/ produces key="¿", code="Slash", shiftKey=true
    const macAltHelp = makeKeyEvent({
      key: "¿",
      code: "Slash",
      altKey: true,
      shiftKey: true,
    });
    expect(
      matchesShortcut(macAltHelp, "keyboard-shortcuts", {
        characterShortcutsMode: "alt",
      }),
    ).toBe(true);

    // Alt+D (triage-drawer) vs Alt+Shift+D (toggle-theme in alt mode) do not collide
    const altD = makeKeyEvent({ key: "∂", code: "KeyD", altKey: true });
    const altShiftD = makeKeyEvent({
      key: "Î",
      code: "KeyD",
      altKey: true,
      shiftKey: true,
    });
    expect(
      matchesShortcut(altD, "triage-drawer", { characterShortcutsMode: "alt" }),
    ).toBe(true);
    expect(
      matchesShortcut(altD, "toggle-theme", { characterShortcutsMode: "alt" }),
    ).toBe(false);
    expect(
      matchesShortcut(altShiftD, "toggle-theme", {
        characterShortcutsMode: "alt",
      }),
    ).toBe(true);
    expect(
      matchesShortcut(altShiftD, "triage-drawer", {
        characterShortcutsMode: "alt",
      }),
    ).toBe(false);

    // Editable target & IME guards
    expect(
      isEditableTarget({ tagName: "INPUT" } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableTarget({ tagName: "SELECT" } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableTarget({
        tagName: "DIV",
        isContentEditable: true,
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      matchCharacterShortcut(
        makeKeyEvent({
          key: "j",
          code: "KeyJ",
          target: { tagName: "TEXTAREA" } as unknown as EventTarget,
        }),
        "next-article",
      ),
    ).toBe(false);
    expect(
      matchCharacterShortcut(
        makeKeyEvent({ key: "j", code: "KeyJ", isComposing: true }),
        "next-article",
      ),
    ).toBe(false);
  });

  it("records key combinations while ignoring standalone modifiers and Escape", () => {
    expect(recordShortcutFromEvent(makeKeyEvent({ key: "Shift" }))).toBeNull();
    expect(recordShortcutFromEvent(makeKeyEvent({ key: "Meta" }))).toBeNull();
    expect(recordShortcutFromEvent(makeKeyEvent({ key: "Escape" }))).toBeNull();
    expect(
      recordShortcutFromEvent(
        makeKeyEvent({ key: "p", code: "KeyP", metaKey: true, shiftKey: true }),
      ),
    ).toEqual(["Mod", "Shift", "P"]);
    expect(
      recordShortcutFromEvent(
        makeKeyEvent({ key: "∆", code: "KeyJ", altKey: true }),
      ),
    ).toEqual(["Alt", "J"]);
    expect(
      recordShortcutFromEvent(
        makeKeyEvent({ key: "?", code: "Slash", shiftKey: true }),
      ),
    ).toEqual(["?"]);
  });

  it("detects binding conflicts including read-only Alt+1-4 triage filters", () => {
    expect(findShortcutConflicts({}, "single").size).toBe(0);
    expect(findShortcutConflicts({}, "alt").size).toBe(0);

    // Trying to bind star to K conflicts with prev-article
    expect(findConflictsForBinding("star", ["K"], {}, "single")).toEqual([
      "prev-article",
    ]);

    // If prev-article is disabled, K is free
    expect(
      findConflictsForBinding(
        "star",
        ["K"],
        { "prev-article": null },
        "single",
      ),
    ).toEqual([]);

    // Trying to bind star to Alt+2 conflicts with read-only triage-filter
    expect(findConflictsForBinding("star", ["Alt", "2"], {}, "single")).toEqual(
      ["triage-filter"],
    );
  });

  it("sanitizes persisted shortcut overrides defensively", () => {
    expect(
      sanitizeShortcutOverrides({
        star: ["Mod", "S"],
        "read-later": null,
        "exit-focus": ["X"],
        "triage-filter": ["Y"],
        unknown: ["Z"],
        "next-article": ["Mod"], // missing main key
        "prev-article": [],
      }),
    ).toEqual({
      star: ["Mod", "S"],
      "read-later": null,
    });
    expect(sanitizeShortcutOverrides("corrupt")).toEqual({});
    expect(sanitizeShortcutOverrides(null)).toEqual({});
  });
});

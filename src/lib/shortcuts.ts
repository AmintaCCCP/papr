// Single declarative registry of all active keyboard shortcuts in Papr.
//
// Consumed by both SettingsDialog (`ShortcutsSection`) and the `?` shortcut
// overlay (`ShortcutsOverlay`) so the reference never drifts from what is
// wired up across App.tsx, ArticleList.tsx, TriageDrawer.tsx, and Reader.tsx.

import { isMac } from "./platform";

export type ShortcutCategoryId =
  "navigation" | "actions" | "view" | "triage" | "topics" | "global";

export type ShortcutKeyToken =
  "Mod" | "Alt" | "Shift" | "Esc" | "Left" | (string & {});

export interface ShortcutEntry {
  id: string;
  category: ShortcutCategoryId;
  labelKey: string;
  keys: readonly ShortcutKeyToken[];
}

export interface ShortcutGroup {
  id: ShortcutCategoryId;
  titleKey: string;
  items: readonly ShortcutEntry[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    id: "navigation",
    titleKey: "settings.shortcuts.navigation",
    items: [
      {
        id: "next-article",
        category: "navigation",
        labelKey: "settings.shortcuts.nextArticle",
        keys: ["J"],
      },
      {
        id: "prev-article",
        category: "navigation",
        labelKey: "settings.shortcuts.prevArticle",
        keys: ["K"],
      },
      {
        id: "open-in-browser",
        category: "navigation",
        labelKey: "settings.shortcuts.openInBrowser",
        keys: ["O"],
      },
      {
        id: "toggle-read",
        category: "navigation",
        labelKey: "settings.shortcuts.toggleRead",
        keys: ["U"],
      },
      {
        id: "citation-back",
        category: "navigation",
        labelKey: "settings.shortcuts.citationBack",
        keys: ["Alt", "Left"],
      },
      {
        id: "exit-focus",
        category: "navigation",
        labelKey: "settings.shortcuts.exitFocus",
        keys: ["Esc"],
      },
    ],
  },
  {
    id: "actions",
    titleKey: "settings.shortcuts.actions",
    items: [
      {
        id: "star",
        category: "actions",
        labelKey: "settings.shortcuts.star",
        keys: ["S"],
      },
      {
        id: "read-later",
        category: "actions",
        labelKey: "settings.shortcuts.readLater",
        keys: ["B"],
      },
      {
        id: "ai-summary",
        category: "actions",
        labelKey: "settings.shortcuts.aiSummary",
        keys: ["I"],
      },
      {
        id: "mark-all-read",
        category: "actions",
        labelKey: "settings.shortcuts.markAllRead",
        keys: ["Shift", "A"],
      },
    ],
  },
  {
    id: "view",
    titleKey: "settings.shortcuts.view",
    items: [
      {
        id: "focus-reading",
        category: "view",
        labelKey: "settings.shortcuts.focusReading",
        keys: ["F"],
      },
      {
        id: "hide-read",
        category: "view",
        labelKey: "settings.shortcuts.hideRead",
        keys: ["V"],
      },
      {
        id: "toggle-theme",
        category: "view",
        labelKey: "settings.shortcuts.toggleTheme",
        keys: ["Shift", "D"],
      },
    ],
  },
  {
    id: "triage",
    titleKey: "settings.shortcuts.triage",
    items: [
      {
        id: "triage-filter",
        category: "triage",
        labelKey: "settings.shortcuts.triageFilter",
        keys: ["Alt", "1–4"],
      },
      {
        id: "triage-rescue",
        category: "triage",
        labelKey: "settings.shortcuts.triageRescue",
        keys: ["Shift", "R"],
      },
      {
        id: "triage-drawer",
        category: "triage",
        labelKey: "settings.shortcuts.triageDrawer",
        keys: ["Alt", "D"],
      },
    ],
  },
  {
    id: "topics",
    titleKey: "settings.shortcuts.topics",
    items: [
      {
        id: "topic-view-mode",
        category: "topics",
        labelKey: "settings.shortcuts.topicViewMode",
        keys: ["T"],
      },
      {
        id: "topic-pin-milestone",
        category: "topics",
        labelKey: "settings.shortcuts.topicPinMilestone",
        keys: ["M"],
      },
    ],
  },
  {
    id: "global",
    titleKey: "settings.shortcuts.global",
    items: [
      {
        id: "command-palette",
        category: "global",
        labelKey: "settings.shortcuts.commandPalette",
        keys: ["Mod", "K"],
      },
      {
        id: "ai-chat",
        category: "global",
        labelKey: "settings.shortcuts.aiChat",
        keys: ["Mod", "J"],
      },
      {
        id: "refresh-all",
        category: "global",
        labelKey: "settings.shortcuts.refreshAll",
        keys: ["Mod", "R"],
      },
      {
        id: "add-feed",
        category: "global",
        labelKey: "settings.shortcuts.addFeed",
        keys: ["A"],
      },
      {
        id: "open-settings",
        category: "global",
        labelKey: "settings.shortcuts.openSettings",
        keys: ["Mod", ","],
      },
      {
        id: "keyboard-shortcuts",
        category: "global",
        labelKey: "settings.shortcuts.keyboardShortcuts",
        keys: ["?"],
      },
    ],
  },
] as const;

export const SHORTCUTS: readonly ShortcutEntry[] = SHORTCUT_GROUPS.flatMap(
  (group) => group.items,
);

/** Format a declarative shortcut token for the active OS. */
export function formatShortcutKey(
  token: ShortcutKeyToken,
  mac = isMac,
): string {
  switch (token) {
    case "Mod":
      return mac ? "⌘" : "Ctrl";
    case "Alt":
      return mac ? "⌥" : "Alt";
    case "Shift":
      return mac ? "⇧" : "Shift";
    case "Left":
      return "←";
    case "Esc":
      return "Esc";
    default:
      return token;
  }
}

/**
 * Format a sequence of shortcut tokens into a single compact hint string for
 * the active OS (e.g. `⌘K` / `⇧A` on macOS, `Ctrl+K` / `Shift+A` on
 * Windows and Linux).
 */
export function formatShortcutKeys(
  keys: readonly ShortcutKeyToken[],
  mac = isMac,
): string {
  if (keys.length === 0) return "";
  return keys
    .map((token) => formatShortcutKey(token, mac))
    .join(mac ? "" : "+");
}

// Single declarative registry and matcher of all active keyboard shortcuts in Papr.
//
// Consumed by SettingsDialog (`ShortcutsSection`), the `?` shortcut overlay
// (`ShortcutsOverlay`), CommandPalette, and all keyboard listeners across
// App.tsx, ArticleList.tsx, TriageDrawer.tsx, and Reader.tsx so displayed
// keycaps, user overrides, WCAG 2.1.4 character-shortcut modes, and live
// dispatch never drift.

import { isComposingKey } from "./ime";
import { isMac } from "./platform";

export type ShortcutCategoryId =
  "navigation" | "actions" | "view" | "triage" | "topics" | "global";

export type ShortcutId =
  | "next-article"
  | "prev-article"
  | "open-in-browser"
  | "open-comments"
  | "toggle-read"
  | "citation-back"
  | "exit-focus"
  | "star"
  | "read-later"
  | "ai-summary"
  | "mark-all-read"
  | "focus-reading"
  | "find-in-article"
  | "hide-read"
  | "toggle-theme"
  | "triage-filter"
  | "triage-rescue"
  | "triage-drawer"
  | "topic-view-mode"
  | "topic-pin-milestone"
  | "command-palette"
  | "ai-chat"
  | "refresh-all"
  | "add-feed"
  | "open-settings"
  | "keyboard-shortcuts";

export type ShortcutKeyToken =
  | "Mod"
  | "Alt"
  | "Shift"
  | "Esc"
  | "Left"
  | "Right"
  | "Up"
  | "Down"
  | "Enter"
  | "Space"
  | "Tab"
  | "Backspace"
  | "Delete"
  | (string & {});

/** WCAG 2.2 SC 2.1.4 character-key shortcut mode.
 *  - `"single"`: default single-character shortcuts (e.g. `J`, `Shift+D`, `?`).
 *  - `"alt"`: require `Alt` (Windows/Linux) or `Option` (macOS) for character shortcuts.
 *  - `"off"`: disable all character-only shortcuts while keeping `Mod`/`Alt`/`Esc`. */
export type CharacterShortcutsMode = "single" | "alt" | "off";

export const CHARACTER_SHORTCUTS_MODES: readonly CharacterShortcutsMode[] = [
  "single",
  "alt",
  "off",
];

/** Per-shortcut user override: custom key tokens, or `null` to disable that action. */
export type ShortcutOverride = readonly ShortcutKeyToken[] | null;

export type ShortcutOverrideMap = Partial<Record<ShortcutId, ShortcutOverride>>;

export interface ShortcutMatchOptions {
  overrides?: ShortcutOverrideMap;
  characterShortcutsMode?: CharacterShortcutsMode;
}

export interface ShortcutEntry {
  id: ShortcutId;
  category: ShortcutCategoryId;
  labelKey: string;
  keys: readonly ShortcutKeyToken[];
  /** Whether the user may remap or individually disable this shortcut. */
  customizable: boolean;
  /** True for the 17 default single-character / Shift+character shortcuts governed by WCAG 2.1.4. */
  isCharacterShortcut: boolean;
  /** Physical KeyboardEvent.code for the default main key (used for Alt/Option layouts). */
  code?: string;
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
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyJ",
      },
      {
        id: "prev-article",
        category: "navigation",
        labelKey: "settings.shortcuts.prevArticle",
        keys: ["K"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyK",
      },
      {
        id: "open-in-browser",
        category: "navigation",
        labelKey: "settings.shortcuts.openInBrowser",
        keys: ["O"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyO",
      },
      {
        id: "open-comments",
        category: "navigation",
        labelKey: "settings.shortcuts.openComments",
        keys: ["Shift", "C"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyC",
      },
      {
        id: "toggle-read",
        category: "navigation",
        labelKey: "settings.shortcuts.toggleRead",
        keys: ["U"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyU",
      },
      {
        id: "citation-back",
        category: "navigation",
        labelKey: "settings.shortcuts.citationBack",
        keys: ["Alt", "Left"],
        customizable: true,
        isCharacterShortcut: false,
        code: "ArrowLeft",
      },
      {
        id: "exit-focus",
        category: "navigation",
        labelKey: "settings.shortcuts.exitFocus",
        keys: ["Esc"],
        customizable: false,
        isCharacterShortcut: false,
        code: "Escape",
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
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyS",
      },
      {
        id: "read-later",
        category: "actions",
        labelKey: "settings.shortcuts.readLater",
        keys: ["B"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyB",
      },
      {
        id: "ai-summary",
        category: "actions",
        labelKey: "settings.shortcuts.aiSummary",
        keys: ["I"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyI",
      },
      {
        id: "mark-all-read",
        category: "actions",
        labelKey: "settings.shortcuts.markAllRead",
        keys: ["Shift", "A"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyA",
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
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyF",
      },
      {
        id: "hide-read",
        category: "view",
        labelKey: "settings.shortcuts.hideRead",
        keys: ["V"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyV",
      },
      {
        id: "toggle-theme",
        category: "view",
        labelKey: "settings.shortcuts.toggleTheme",
        keys: ["Shift", "D"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyD",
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
        customizable: false,
        isCharacterShortcut: false,
      },
      {
        id: "triage-rescue",
        category: "triage",
        labelKey: "settings.shortcuts.triageRescue",
        keys: ["Shift", "R"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyR",
      },
      {
        id: "triage-drawer",
        category: "triage",
        labelKey: "settings.shortcuts.triageDrawer",
        keys: ["Alt", "D"],
        customizable: true,
        isCharacterShortcut: false,
        code: "KeyD",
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
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyT",
      },
      {
        id: "topic-pin-milestone",
        category: "topics",
        labelKey: "settings.shortcuts.topicPinMilestone",
        keys: ["M"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyM",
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
        customizable: true,
        isCharacterShortcut: false,
        code: "KeyK",
      },
      {
        id: "ai-chat",
        category: "global",
        labelKey: "settings.shortcuts.aiChat",
        keys: ["Mod", "J"],
        customizable: true,
        isCharacterShortcut: false,
        code: "KeyJ",
      },
      {
        id: "refresh-all",
        category: "global",
        labelKey: "settings.shortcuts.refreshAll",
        keys: ["Mod", "R"],
        customizable: true,
        isCharacterShortcut: false,
        code: "KeyR",
      },
      {
        id: "add-feed",
        category: "global",
        labelKey: "settings.shortcuts.addFeed",
        keys: ["A"],
        customizable: true,
        isCharacterShortcut: true,
        code: "KeyA",
      },
      {
        id: "open-settings",
        category: "global",
        labelKey: "settings.shortcuts.openSettings",
        keys: ["Mod", ","],
        customizable: true,
        isCharacterShortcut: false,
        code: "Comma",
      },
      {
        id: "keyboard-shortcuts",
        category: "global",
        labelKey: "settings.shortcuts.keyboardShortcuts",
        keys: ["?"],
        customizable: true,
        isCharacterShortcut: true,
        code: "Slash",
      },
    ],
  },
] as const;

export const SHORTCUTS: readonly ShortcutEntry[] = SHORTCUT_GROUPS.flatMap(
  (group) => group.items,
);

const EXTRA_SHORTCUTS: readonly ShortcutEntry[] = [
  {
    id: "find-in-article",
    category: "view",
    labelKey: "settings.shortcuts.findInArticle",
    keys: ["Mod", "F"],
    customizable: false,
    isCharacterShortcut: false,
    code: "KeyF",
  },
];

export const SHORTCUT_BY_ID: Readonly<Record<ShortcutId, ShortcutEntry>> =
  Object.fromEntries(
    [...SHORTCUTS, ...EXTRA_SHORTCUTS].map((entry) => [entry.id, entry]),
  ) as Record<ShortcutId, ShortcutEntry>;

const MODIFIER_TOKENS = new Set<string>(["Mod", "Alt", "Shift"]);

const NON_CHARACTER_KEYS = new Set<string>([
  "Esc",
  "Left",
  "Right",
  "Up",
  "Down",
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Space",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

const STANDALONE_MODIFIER_KEYS = new Set<string>([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Dead",
  "Unidentified",
  "Process",
]);

/** Return true if the event target is an editable form control or contentEditable region. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
  };
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** Return true if a binding consists solely of printable character key(s) (with optional Shift)
 *  and no non-printable modifier (`Mod`/`Alt`), as defined by WCAG 2.2 SC 2.1.4. */
export function isCharacterKeyBinding(
  keys: readonly ShortcutKeyToken[],
): boolean {
  if (keys.length === 0) return false;
  if (keys.includes("Mod") || keys.includes("Alt")) return false;
  const main = keys.find((k) => !MODIFIER_TOKENS.has(k));
  if (!main) return false;
  if (NON_CHARACTER_KEYS.has(main)) return false;
  return true;
}

/** Resolve the effective key tokens for a shortcut given user overrides and
 *  the active WCAG 2.1.4 character-shortcuts mode. Returns `null` if disabled. */
export function getEffectiveShortcutKeys(
  id: ShortcutId,
  options: ShortcutMatchOptions = {},
): readonly ShortcutKeyToken[] | null {
  const entry = SHORTCUT_BY_ID[id];
  if (!entry) return null;

  const { overrides, characterShortcutsMode = "single" } = options;

  let baseKeys: readonly ShortcutKeyToken[] = entry.keys;
  if (entry.customizable && overrides && id in overrides) {
    const override = overrides[id];
    if (override === null) return null;
    if (Array.isArray(override) && override.length > 0) {
      baseKeys = override;
    }
  }

  if (isCharacterKeyBinding(baseKeys)) {
    if (characterShortcutsMode === "off") return null;
    if (characterShortcutsMode === "alt") {
      return ["Alt", ...baseKeys];
    }
  }

  return baseKeys;
}

/** Map a normalized shortcut token to its physical `KeyboardEvent.code`. */
function tokenToEventCode(token: ShortcutKeyToken): string | null {
  if (/^[A-Z]$/.test(token)) return `Key${token}`;
  if (/^[0-9]$/.test(token)) return `Digit${token}`;
  if (/^F(?:[1-9]|1[0-2])$/.test(token)) return token;
  switch (token) {
    case ",":
      return "Comma";
    case ".":
      return "Period";
    case "/":
    case "?":
      return "Slash";
    case ";":
      return "Semicolon";
    case "'":
      return "Quote";
    case "[":
      return "BracketLeft";
    case "]":
      return "BracketRight";
    case "\\":
      return "Backslash";
    case "-":
      return "Minus";
    case "=":
      return "Equal";
    case "`":
      return "Backquote";
    case "Left":
      return "ArrowLeft";
    case "Right":
      return "ArrowRight";
    case "Up":
      return "ArrowUp";
    case "Down":
      return "ArrowDown";
    case "Esc":
      return "Escape";
    case "Space":
      return "Space";
    case "Enter":
      return "Enter";
    case "Tab":
      return "Tab";
    case "Backspace":
      return "Backspace";
    case "Delete":
      return "Delete";
    case "Home":
      return "Home";
    case "End":
      return "End";
    case "PageUp":
      return "PageUp";
    case "PageDown":
      return "PageDown";
    default:
      return null;
  }
}

function eventCodeToToken(
  code: string,
  shiftKey: boolean,
): ShortcutKeyToken | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F(?:[1-9]|1[0-2])$/.test(code)) return code;
  switch (code) {
    case "Comma":
      return ",";
    case "Period":
      return ".";
    case "Slash":
      return shiftKey ? "?" : "/";
    case "Semicolon":
      return ";";
    case "Quote":
      return "'";
    case "BracketLeft":
      return "[";
    case "BracketRight":
      return "]";
    case "Backslash":
      return "\\";
    case "Minus":
      return "-";
    case "Equal":
      return "=";
    case "Backquote":
      return "`";
    case "ArrowLeft":
      return "Left";
    case "ArrowRight":
      return "Right";
    case "ArrowUp":
      return "Up";
    case "ArrowDown":
      return "Down";
    case "Escape":
      return "Esc";
    case "Space":
      return "Space";
    case "Enter":
      return "Enter";
    case "Tab":
      return "Tab";
    case "Backspace":
      return "Backspace";
    case "Delete":
      return "Delete";
    case "Home":
      return "Home";
    case "End":
      return "End";
    case "PageUp":
      return "PageUp";
    case "PageDown":
      return "PageDown";
    default:
      return null;
  }
}

function normalizeMainKeyFromKey(key: string): ShortcutKeyToken | null {
  if (!key || STANDALONE_MODIFIER_KEYS.has(key)) return null;
  switch (key) {
    case "ArrowLeft":
      return "Left";
    case "ArrowRight":
      return "Right";
    case "ArrowUp":
      return "Up";
    case "ArrowDown":
      return "Down";
    case "Escape":
      return "Esc";
    case " ":
      return "Space";
    case "Enter":
    case "Tab":
    case "Backspace":
    case "Delete":
    case "Home":
    case "End":
    case "PageUp":
    case "PageDown":
      return key;
    default:
      if (/^F(?:[1-9]|1[0-2])$/.test(key)) return key;
      if (key.length === 1) {
        if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase();
        if (/^[0-9,./?;:'[\]\\\-=`]$/.test(key)) return key;
      }
      return null;
  }
}

/** Check whether a `KeyboardEvent` matches a resolved sequence of shortcut tokens. */
function matchesShortcutKeys(
  e: KeyboardEvent,
  keys: readonly ShortcutKeyToken[] | null,
): boolean {
  if (!keys || keys.length === 0) return false;

  const wantMod = keys.includes("Mod");
  const wantAlt = keys.includes("Alt");
  const wantShift = keys.includes("Shift");
  const main = keys.find((k) => !MODIFIER_TOKENS.has(k));
  if (!main) return false;

  const hasMod = e.metaKey || e.ctrlKey;
  if (hasMod !== wantMod || e.altKey !== wantAlt) return false;

  // `?` is Shift+/ on US keyboards and unshifted on some European layouts.
  // In Alt/Option mode on macOS, Option+Shift+/ produces a non-ASCII key (`¿`)
  // with `code === "Slash"` and `shiftKey === true`.
  if (main === "?") {
    if (e.key === "?") return true;
    if (wantAlt && e.code === "Slash" && e.shiftKey) return true;
    return false;
  }

  if (e.shiftKey !== wantShift) return false;

  const expectedCode = tokenToEventCode(main);
  const normalizedKey = normalizeMainKeyFromKey(e.key);
  if (normalizedKey && normalizedKey === main) {
    return true;
  }

  // Fallback to physical `e.code`:
  // - Required on macOS when Alt/Option is held (produces dead keys / diacritics).
  // - Also supports synthetic events that specify `code` without a printable `key`.
  if (
    expectedCode &&
    e.code === expectedCode &&
    (wantAlt || !e.key || e.key === "Unidentified" || e.key === "Dead")
  ) {
    return true;
  }

  return false;
}

/** Check whether a `KeyboardEvent` matches the effective binding for `id`. */
export function matchesShortcut(
  e: KeyboardEvent,
  id: ShortcutId,
  options: ShortcutMatchOptions = {},
): boolean {
  const effective = getEffectiveShortcutKeys(id, options);
  return matchesShortcutKeys(e, effective);
}

/** Capture a normalized shortcut token sequence from a `KeyboardEvent` during
 *  keybinding recording. Returns `null` for standalone modifiers, `Escape`, or
 *  unrecognized keys. */
export function recordShortcutFromEvent(
  e: KeyboardEvent,
): readonly ShortcutKeyToken[] | null {
  if (isComposingKey(e)) return null;
  if (e.key === "Escape" || e.code === "Escape") return null;
  if (STANDALONE_MODIFIER_KEYS.has(e.key)) return null;

  const mod = e.metaKey || e.ctrlKey;
  const alt = e.altKey;
  const shift = e.shiftKey;

  // On macOS, Alt/Option + letter/punctuation produces diacritics in `e.key`;
  // prefer `e.code` when Alt is held so the recorded token is ASCII.
  let main: ShortcutKeyToken | null = null;
  if (alt && e.code) {
    main = eventCodeToToken(e.code, shift);
  }
  if (!main) {
    main = normalizeMainKeyFromKey(e.key);
  }
  if (!main && e.code) {
    main = eventCodeToToken(e.code, shift);
  }
  if (!main || main === "Esc") return null;

  const tokens: ShortcutKeyToken[] = [];
  if (mod) tokens.push("Mod");
  if (alt) tokens.push("Alt");
  // `?` already implies Shift on standard keyboards; avoid redundant `["Shift", "?"]`.
  if (shift && main !== "?") tokens.push("Shift");
  tokens.push(main);
  return tokens;
}

/** Canonical signature string for comparing two shortcut bindings for equality. */
function normalizeShortcutSignature(keys: readonly ShortcutKeyToken[]): string {
  if (keys.length === 0) return "";
  const hasMod = keys.includes("Mod");
  const hasAlt = keys.includes("Alt");
  const hasShift = keys.includes("Shift");
  const main = keys.find((k) => !MODIFIER_TOKENS.has(k)) ?? "";
  const parts: string[] = [];
  if (hasMod) parts.push("Mod");
  if (hasAlt) parts.push("Alt");
  if (hasShift && main !== "?") parts.push("Shift");
  if (main) parts.push(main.length === 1 ? main.toUpperCase() : main);
  return parts.join("+");
}

function expandedSignaturesForEntry(
  id: ShortcutId,
  keys: readonly ShortcutKeyToken[] | null,
): string[] {
  if (!keys || keys.length === 0) return [];
  if (id === "triage-filter") {
    return ["Alt+1", "Alt+2", "Alt+3", "Alt+4"];
  }
  const sig = normalizeShortcutSignature(keys);
  return sig ? [sig] : [];
}

/** Compute all shortcut conflicts across the active registry for the given
 *  overrides and character-shortcuts mode. */
export function findShortcutConflicts(
  overrides: ShortcutOverrideMap = {},
  characterShortcutsMode: CharacterShortcutsMode = "single",
): Map<ShortcutId, ShortcutId[]> {
  const bySignature = new Map<string, ShortcutId[]>();
  for (const entry of [...SHORTCUTS, ...EXTRA_SHORTCUTS]) {
    const effective = getEffectiveShortcutKeys(entry.id, {
      overrides,
      characterShortcutsMode,
    });
    for (const sig of expandedSignaturesForEntry(entry.id, effective)) {
      const list = bySignature.get(sig);
      if (list) list.push(entry.id);
      else bySignature.set(sig, [entry.id]);
    }
  }

  const conflicts = new Map<ShortcutId, ShortcutId[]>();
  for (const ids of bySignature.values()) {
    if (ids.length < 2) continue;
    for (const id of ids) {
      const others = ids.filter((other) => other !== id);
      const existing = conflicts.get(id) ?? [];
      for (const other of others) {
        if (!existing.includes(other)) existing.push(other);
      }
      conflicts.set(id, existing);
    }
  }
  return conflicts;
}

/** Check whether assigning `candidateKeys` to `targetId` would conflict with
 *  any other active shortcut under the current overrides & character mode. */
export function findConflictsForBinding(
  targetId: ShortcutId,
  candidateKeys: readonly ShortcutKeyToken[],
  overrides: ShortcutOverrideMap = {},
  characterShortcutsMode: CharacterShortcutsMode = "single",
): ShortcutId[] {
  const nextOverrides: ShortcutOverrideMap = {
    ...overrides,
    [targetId]: candidateKeys,
  };
  return (
    findShortcutConflicts(nextOverrides, characterShortcutsMode).get(
      targetId,
    ) ?? []
  );
}

function isValidToken(value: unknown): value is ShortcutKeyToken {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 12 &&
    value !== "Esc"
  );
}

/** Validate and sanitize persisted `pref.shortcutOverrides` JSON from localStorage. */
export function sanitizeShortcutOverrides(raw: unknown): ShortcutOverrideMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: ShortcutOverrideMap = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const entry = SHORTCUT_BY_ID[key as ShortcutId];
    if (!entry || !entry.customizable) continue;
    if (value === null) {
      result[entry.id] = null;
      continue;
    }
    if (Array.isArray(value) && value.length > 0 && value.length <= 4) {
      const tokens = value.filter(isValidToken);
      if (tokens.length === value.length) {
        const hasMain = tokens.some((t) => !MODIFIER_TOKENS.has(t));
        if (hasMain) {
          result[entry.id] = tokens;
        }
      }
    }
  }
  return result;
}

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
    case "Right":
      return "→";
    case "Up":
      return "↑";
    case "Down":
      return "↓";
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

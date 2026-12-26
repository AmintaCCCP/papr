import type { IconName } from "../components/Icon";

export type SettingsSectionId =
  | "general"
  | "appearance"
  | "reading"
  | "podcast"
  | "subscriptions"
  | "filters"
  | "triage"
  | "ai"
  | "semantic"
  | "sync"
  | "integrations"
  | "parsers"
  | "shortcuts"
  | "notifications"
  | "advanced"
  | "about";

export type SettingsGroupId = "reading" | "content" | "ai" | "system";

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  group: SettingsGroupId;
  labelKey: string;
  subKey: string;
  icon: IconName;
  /** Searchable domain keywords (matched alongside the localized label and subtitle). */
  keywords: readonly string[];
}

export interface SettingsGroupMeta {
  id: SettingsGroupId;
  labelKey: string;
}

export const SETTINGS_OPEN_EVENT = "papr:open-settings";

const DEFAULT_SETTINGS_SECTION: SettingsSectionId = "general";

export const SETTINGS_GROUPS: readonly SettingsGroupMeta[] = [
  { id: "reading", labelKey: "settings.group.reading" },
  { id: "content", labelKey: "settings.group.content" },
  { id: "ai", labelKey: "settings.group.ai" },
  { id: "system", labelKey: "settings.group.system" },
];

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  // Reading
  {
    id: "general",
    group: "reading",
    labelKey: "settings.nav.general",
    subKey: "settings.sub.general",
    icon: "settings",
    keywords: [
      "refresh",
      "interval",
      "startup",
      "launch",
      "login",
      "mark read",
      "scroll",
      "language",
    ],
  },
  {
    id: "appearance",
    group: "reading",
    labelKey: "settings.nav.appearance",
    subKey: "settings.sub.appearance",
    icon: "globe",
    keywords: [
      "theme",
      "dark",
      "light",
      "sepia",
      "accent",
      "color",
      "density",
      "compact",
      "spacious",
      "sidebar",
    ],
  },
  {
    id: "reading",
    group: "reading",
    labelKey: "settings.nav.reading",
    subKey: "settings.sub.reading",
    icon: "book-open",
    keywords: [
      "font",
      "serif",
      "sans",
      "hyperlegible",
      "size",
      "line height",
      "width",
      "reading time",
      "open mode",
      "translation",
      "translate",
      "google",
      "deepl",
      "bing",
      "target language",
      "read aloud",
      "tts",
      "speech",
      "voice",
      "auto scroll",
    ],
  },
  {
    id: "podcast",
    group: "reading",
    labelKey: "settings.nav.podcast",
    subKey: "settings.sub.podcast",
    icon: "headphones",
    keywords: [
      "podcast",
      "listen",
      "transcript",
      "subtitle",
      "bilingual",
      "auto translate",
      "auto follow",
      "guided reading",
      "deep read",
      "timestamp",
      "auto play",
      "queue",
      "episode",
      "audio",
      "asr",
      "speech",
      "transcribe",
      "transcription",
      "qwen",
      "crispasr",
      "doubao",
      "siliconflow",
      "groq",
      "openai",
      "whisper",
    ],
  },

  // Content & Triage
  {
    id: "subscriptions",
    group: "content",
    labelKey: "settings.nav.subscriptions",
    subKey: "settings.sub.subscriptions",
    icon: "rss",
    keywords: [
      "feeds",
      "opml",
      "import",
      "export",
      "folo",
      "rss",
      "atom",
      "folders",
    ],
  },
  {
    id: "filters",
    group: "content",
    labelKey: "settings.nav.filters",
    subKey: "settings.sub.filters",
    icon: "mute",
    keywords: ["rules", "mute", "keyword", "regex", "block", "auto"],
  },
  {
    id: "triage",
    group: "content",
    labelKey: "settings.nav.triage",
    subKey: "settings.sub.triage",
    icon: "layers",
    keywords: [
      "triage",
      "interest profile",
      "tags",
      "weights",
      "threshold",
      "dedup",
      "deduplication",
      "smart deduplication",
      "duplicate",
      "candidates",
    ],
  },

  // AI & Search
  {
    id: "ai",
    group: "ai",
    labelKey: "settings.nav.ai",
    subKey: "settings.sub.ai",
    icon: "sparkle",
    keywords: [
      "ai",
      "llm",
      "models",
      "primary",
      "strong",
      "fast",
      "anthropic",
      "claude",
      "openai",
      "gpt",
      "deepseek",
      "ollama",
      "api key",
      "routing",
      "budget",
      "monthly budget",
      "usage",
      "ledger",
      "fallback",
      "summary",
      "prompt",
      "briefing",
      "briefings",
      "schedule",
      "schedules",
      "smtp",
      "email",
      "delivery",
      "tts",
      "audio",
      "speech",
      "voice",
    ],
  },
  {
    id: "semantic",
    group: "ai",
    labelKey: "settings.nav.semantic",
    subKey: "settings.sub.semantic",
    icon: "search",
    keywords: [
      "semantic",
      "search",
      "vector",
      "embedding",
      "embeddings",
      "offline",
      "e5",
      "e5 small",
      "ollama",
      "index",
      "related articles",
      "topics",
    ],
  },

  // System
  {
    id: "sync",
    group: "system",
    labelKey: "settings.nav.sync",
    subKey: "settings.sub.sync",
    icon: "refresh",
    keywords: [
      "sync",
      "miniflux",
      "freshrss",
      "inoreader",
      "fever",
      "lan",
      "cloud",
      "backup",
      "webdav",
      "icloud",
      "dropbox",
      "onedrive",
      "folder",
    ],
  },
  {
    id: "integrations",
    group: "system",
    labelKey: "settings.nav.integrations",
    subKey: "settings.sub.integrations",
    icon: "link",
    keywords: [
      "integrations",
      "obsidian",
      "eagle",
      "notion",
      "siyuan",
      "readwise",
      "webhook",
      "pocket",
      "instapaper",
      "raindrop",
      "mcp",
      "ai",
      "claude",
      "claude desktop",
      "claude code",
      "cursor",
      "windsurf",
      "codex",
      "opencode",
      "briefing",
      "delivery",
    ],
  },
  {
    id: "parsers",
    group: "system",
    labelKey: "settings.nav.parsers",
    subKey: "settings.sub.parsers",
    icon: "flask",
    keywords: [
      "parsers",
      "rsshub",
      "marketplace",
      "cookies",
      "credentials",
      "extract",
    ],
  },
  {
    id: "shortcuts",
    group: "system",
    labelKey: "settings.nav.shortcuts",
    subKey: "settings.sub.shortcuts",
    icon: "command",
    keywords: ["shortcuts", "keyboard", "hotkeys", "keybindings"],
  },
  {
    id: "notifications",
    group: "system",
    labelKey: "settings.nav.notifications",
    subKey: "settings.sub.notifications",
    icon: "inbox",
    keywords: ["notifications", "alerts", "badge", "sound", "dnd", "quiet"],
  },
  {
    id: "advanced",
    group: "system",
    labelKey: "settings.nav.advanced",
    subKey: "settings.sub.advanced",
    icon: "sort",
    keywords: [
      "advanced",
      "storage",
      "database",
      "cache",
      "vacuum",
      "retention",
      "proxy",
      "network",
      "timeout",
      "custom script",
      "scripts",
      "diagnostics",
      "diagnostic",
      "logs",
      "log",
      "export",
      "troubleshoot",
      "debug",
      "reset",
      "danger",
    ],
  },
  {
    id: "about",
    group: "system",
    labelKey: "settings.nav.about",
    subKey: "settings.sub.about",
    icon: "info",
    keywords: ["about", "version", "updates", "credits", "license"],
  },
];

const SECTION_BY_ID: Record<SettingsSectionId, SettingsSectionMeta> =
  Object.fromEntries(SETTINGS_SECTIONS.map((s) => [s.id, s])) as Record<
    SettingsSectionId,
    SettingsSectionMeta
  >;

const SETTINGS_SECTION_ALIASES: Readonly<Record<string, SettingsSectionId>> = {
  search: "semantic",
};

function isSettingsSectionId(raw: string): raw is SettingsSectionId {
  return Object.hasOwn(SECTION_BY_ID, raw);
}

/** Resolve any incoming section identifier (from deep-links, legacy events, or
 *  untrusted callers) to a valid `SettingsSectionId`. Unknown inputs fall back
 *  to `"general"` so SettingsDialog can never crash on an unrecognised ID. */
export function resolveSettingsSection(raw: unknown): SettingsSectionId {
  if (typeof raw !== "string") return DEFAULT_SETTINGS_SECTION;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_SETTINGS_SECTION;
  if (isSettingsSectionId(trimmed)) return trimmed;
  if (Object.hasOwn(SETTINGS_SECTION_ALIASES, trimmed)) {
    return SETTINGS_SECTION_ALIASES[trimmed];
  }
  return DEFAULT_SETTINGS_SECTION;
}

export function getSettingsSection(id: SettingsSectionId): SettingsSectionMeta {
  return SECTION_BY_ID[id];
}

let pendingSettingsScrollTarget: string | null = null;

/** Record a DOM element ID inside Settings that should be scrolled into view
 *  once its section mounts or becomes active. */
export function requestSettingsScrollTarget(elementId: string): void {
  pendingSettingsScrollTarget = elementId;
}

/** Consume the pending scroll target if it matches `elementId`. */
export function consumeSettingsScrollTarget(elementId: string): boolean {
  if (pendingSettingsScrollTarget !== elementId) return false;
  pendingSettingsScrollTarget = null;
  return true;
}

/** Dispatch the window-level open-settings event with a statically checked
 *  section ID. */
export function dispatchOpenSettings(section: SettingsSectionId): void {
  window.dispatchEvent(
    new CustomEvent<SettingsSectionId>(SETTINGS_OPEN_EVENT, {
      detail: section,
    }),
  );
}

/** Match a settings section against a user filter query, checking its localized
 *  label, localized subtitle, section ID, and domain keywords. */
export function matchesSettingsFilter(
  section: SettingsSectionMeta,
  query: string,
  localizedLabel: string,
  localizedSub: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (localizedLabel.toLowerCase().includes(q)) return true;
  if (localizedSub.toLowerCase().includes(q)) return true;
  if (section.id.includes(q)) return true;
  return section.keywords.some((kw) => kw.toLowerCase().includes(q));
}

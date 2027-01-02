// Global UI state. Server data (feeds, articles…) lives in React Query;
// this store holds view selection plus the appearance preferences the
// design's settings / tweaks controls drive.

import { create } from "zustand";
import * as api from "./api";
import i18n from "./i18n";
import {
  isReadingAnalyticsTrackingPaused,
  setReadingAnalyticsTrackingPaused,
} from "./lib/readingSessionTracker";
import {
  CHARACTER_SHORTCUTS_MODES,
  type CharacterShortcutsMode,
  SHORTCUT_BY_ID,
  type ShortcutId,
  type ShortcutOverride,
  type ShortcutOverrideMap,
  sanitizeShortcutOverrides,
} from "./lib/shortcuts";
import { ALL_PALETTES, getThemePreset, type Palette } from "./themes";
import type {
  AiBriefing,
  AiContextRef,
  ArticleQuery,
  ArticleSummary,
  BudgetStatus,
  PodcastAsrCloudProvider,
  PodcastAsrLocalEngine,
  PodcastAsrMode,
  SearchMode,
  TriageFilter,
} from "./types";

/** Appearance is two independent axes: a visual theme `Palette` (classic base
 *  themes Paper / Frost / Contrast plus curated multi-dimensional presets) and
 *  a light/dark `Mode`. The CSS keys off `data-palette` + `data-mode` on root.
 *
 *  `Mode` also carries `"system"`, which isn't a theme of its own — it follows
 *  the OS light/dark preference and resolves to one of the two concrete
 *  `ResolvedMode`s (see `resolveMode`) that the CSS + native backing key off. */
export type { Palette };
export type Mode = "light" | "dark" | "system";
export type ResolvedMode = "light" | "dark";
const PALETTES: Palette[] = [...ALL_PALETTES];
const MODES: Mode[] = ["light", "dark", "system"];

/** Whether the OS currently prefers a dark colour scheme. Drives `"system"`
 *  mode. `matchMedia` always exists in the Tauri webview; the guard is just
 *  defensive so a non-DOM import site can't throw. */
export function systemPrefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

/** Resolve the stored appearance preference to the concrete light/dark that the
 *  CSS `data-mode` and native window backing use. `"system"` follows the OS. */
export function resolveMode(mode: Mode): ResolvedMode {
  if (mode === "system") return systemPrefersDark() ? "dark" : "light";
  return mode;
}
export type Density = "compact" | "cozy" | "spacious";
export type ViewMode = "list" | "card" | "gallery";
export type StartupView = "all" | "unread" | "starred" | "last";
export type ReaderFont =
  | "serif"
  | "sans"
  | "hyperlegible"
  | "mono"
  | "system-serif"
  | "system-sans"
  | "custom";
export type ReaderAlign = "left" | "justify";

const READER_FONT_OPTIONS: readonly ReaderFont[] = [
  "serif",
  "sans",
  "hyperlegible",
  "mono",
  "system-serif",
  "system-sans",
  "custom",
];

/** Reader title/body typeface options. `stack` feeds the `--reader-font` CSS
 *  variable; `adjust` nudges the body font-size — sans, Hyperlegible, and mono
 *  read visually larger than the serif at the same pixel size, so they shrink a
 *  touch to keep the optical size even across choices. */
export const READER_FONTS: Record<
  ReaderFont,
  { stack: string; adjust: string }
> = {
  serif: { stack: "var(--serif)", adjust: "0px" },
  sans: { stack: "var(--ui)", adjust: "-1.5px" },
  hyperlegible: {
    stack: "'Atkinson Hyperlegible', var(--ui)",
    adjust: "-1.5px",
  },
  mono: { stack: "var(--mono)", adjust: "-2px" },
  "system-serif": {
    stack:
      "Georgia, 'Iowan Old Style', 'Songti SC', 'Noto Serif CJK SC', 'Times New Roman', serif",
    adjust: "0px",
  },
  "system-sans": {
    stack:
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Noto Sans CJK SC', sans-serif",
    adjust: "-1.5px",
  },
  custom: { stack: "var(--serif)", adjust: "0px" },
};

/** Sanitize a user-entered font family name: strip control characters and CSS
 *  syntax metacharacters (`;`, `{`, `}`, `\`, quotes, parens) and cap length. */
export function sanitizeCustomFont(raw: string): string {
  const cleaned = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: explicitly strip ASCII control chars from user font input
    .replace(/[\x00-\x1f\x7f;{}\\"'`()<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned;
}

const CSS_GENERIC_FONT_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
  "-apple-system",
  "blinkmacsystemfont",
]);

/** Format a single sanitized font family token for CSS `font-family`:
 *  CSS generic keywords stay unquoted; all named families are double-quoted. */
function formatCssFontFamily(family: string): string {
  const lower = family.toLowerCase();
  if (CSS_GENERIC_FONT_FAMILIES.has(lower)) {
    return lower === "blinkmacsystemfont" ? "BlinkMacSystemFont" : lower;
  }
  return `"${family}"`;
}

/** Resolve the effective CSS `font-family` value for `--reader-font`. When
 *  `readerFont === "custom"`, safely quotes each sanitized family name (leaving
 *  CSS generic keywords unquoted), deduplicates entries, and falls back to
 *  `var(--serif)`. */
export function resolveReaderFontStack(
  readerFont: ReaderFont,
  readerCustomFont: string,
): string {
  if (readerFont !== "custom") {
    return READER_FONTS[readerFont].stack;
  }
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const rawPart of readerCustomFont.split(",")) {
    const cleaned = sanitizeCustomFont(rawPart);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(formatCssFontFamily(cleaned));
  }
  if (parts.length === 0) return "var(--serif)";
  return `${parts.join(", ")}, var(--serif)`;
}

/** Valid ranges for the reader appearance sliders — the single source of
 *  truth shared by the Settings sliders, popover controls, persistence
 *  validation, and the `setReader` write guard, so all stay in lockstep. */
export const READER_BOUNDS = {
  size: { min: 14, max: 24 },
  leading: { min: 130, max: 200 },
  width: { min: 520, max: 840 },
  /** Hundredths of `em` (e.g. `105` -> `1.05em`). */
  paragraphGap: { min: 60, max: 200 },
  /** Thousandths of `em` (e.g. `3` -> `0.003em`). */
  letterSpacing: { min: -20, max: 80 },
} as const;

export const READER_DEFAULTS = {
  readerFont: "serif" as ReaderFont,
  readerCustomFont: "",
  readerSize: 17,
  readerLeading: 165,
  readerWidth: 680,
  readerParagraphGap: 105,
  readerLetterSpacing: 3,
  readerAlign: "left" as ReaderAlign,
} as const;

/** Valid ranges for the draggable pane widths — shared by the resize handles,
 *  persistence validation, and the `setPanel` write guard so all stay in
 *  lockstep (mirrors `READER_BOUNDS`). The article-list column can grow wide,
 *  but never so far it crowds out the reader; the sidebar stays a navigation
 *  rail. */
export const PANEL_BOUNDS = {
  sidebar: { min: 200, max: 420 },
  list: { min: 300, max: 560 },
  /** The reader's AI-chat sidebar — a conversation pane, not a reading
   *  surface: it may go narrow, but never so narrow the bubbles wrap badly. */
  aiChat: { min: 280, max: 560 },
} as const;

/** Clamp `n` into `[min, max]`. */
function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** How an article opens by default: reader view, auto-extracted full text,
 *  or the embedded web view. Individual feeds can override it (`Feed.openMode`). */
export type OpenMode = "reader" | "extracted" | "web";
const OPEN_MODES: readonly OpenMode[] = ["reader", "extracted", "web"];

/** Reader translation display mode: original text only, block-aligned
 *  bilingual view, or translation-only view. */
export type ReaderTranslationMode = "original" | "bilingual" | "translation";
const READER_TRANSLATION_MODES: readonly ReaderTranslationMode[] = [
  "original",
  "bilingual",
  "translation",
];
/** Preferred active translation display mode remembered when enabling
 *  translation in the reader. */
export type PreferredTranslationMode = "bilingual" | "translation";
const PREFERRED_TRANSLATION_MODES: readonly PreferredTranslationMode[] = [
  "bilingual",
  "translation",
];

/** Default reading tab for podcast episodes. */
export type PodcastTab = "shownotes" | "transcript" | "guide" | "deepread";
const PODCAST_TABS: readonly PodcastTab[] = [
  "shownotes",
  "transcript",
  "guide",
  "deepread",
];

/** Behavioural preferences driven by the Settings panel. */
export interface Prefs {
  showSidebarCounts: boolean;
  showCardThumbs: boolean;
  /** Minimal title-only mode in the article list: hide article summary snippets. */
  hideListSummary: boolean;
  reduceMotion: boolean;
  showReadingTime: boolean;
  markReadOnOpen: boolean;
  markReadOnScroll: boolean;
  /** Mark unread articles as read when they scroll completely past the top of the list viewport. */
  markReadOnListScroll: boolean;
  /** Mark unread articles as read after briefly hovering over them in the article list. */
  markReadOnHover: boolean;
  defaultOpenMode: OpenMode;
  startupView: StartupView;
  hideReadOnStartup: boolean;
  /** Sidebar "unread only" mode — hide feeds with no unread articles. */
  sidebarUnreadOnly: boolean;
  /** Load the AI summary automatically when an article opens — a cached one
   *  shows instantly, a missing one generates in the background. */
  autoSummarize: boolean;
  /** ⌘K retrieval mode, persisted across launches. */
  searchMode: SearchMode;
  /** Reader's "related articles" strip starts collapsed. */
  relatedCollapsed: boolean;
  /** Preferred display mode when reader translation is active. */
  translationDisplayMode: PreferredTranslationMode;
  /** Show stacked translated + original titles in article and topic lists
   *  when list translation is active. */
  listBilingualTitles: boolean;
  /** Default subtitle/transcript display mode for podcast episodes. */
  podcastSubtitleMode: ReaderTranslationMode;
  /** Auto-translate podcast transcripts using the configured provider. */
  podcastAutoTranslate: boolean;
  /** Auto-scroll active transcript cue into view during audio playback. */
  podcastAutoFollow: boolean;
  /** Show clickable inline `[mm:ss]` timestamp badges in Guided Reading & Deep Read. */
  podcastShowInlineTimestamps: boolean;
  /** Auto-play the next episode (Up Next queue or same podcast) on episode end. */
  podcastAutoPlayNext: boolean;
  /** Preferred default reading tab when opening a podcast episode. */
  podcastDefaultTab: PodcastTab;
  /** Enable AI Guided Reading (导读) and Deep Read (精读) tabs for podcast episodes. */
  podcastStudyTabsEnabled: boolean;
  /** Podcast audio transcription (ASR) mode: local on-device vs cloud. */
  podcastAsrMode: PodcastAsrMode;
  /** Local podcast ASR engine (`qwen3` vs `tinyasr`). */
  podcastAsrLocalEngine: PodcastAsrLocalEngine;
  /** Language hint for podcast audio transcription (`auto`, `zh`, `en`, `ja`, etc.). */
  podcastAsrLanguage: string;
  /** Selected cloud ASR provider preset when `podcastAsrMode === "cloud"`. */
  podcastAsrCloudProvider: PodcastAsrCloudProvider;
  /** WCAG 2.2 SC 2.1.4 character-key shortcut mode (`single` | `alt` | `off`). */
  characterShortcutsMode: CharacterShortcutsMode;
}

export const CUSTOM_CSS_MAX_BYTES = 262_144;
export const CUSTOM_CSS_STORAGE_KEY = "customCss";
export const CUSTOM_CSS_ENABLED_STORAGE_KEY = "customCssEnabled";
export const OUTLINE_ALWAYS_VISIBLE_STORAGE_KEY = "outlineAlwaysVisible";
export const SHORTCUT_OVERRIDES_STORAGE_KEY = "pref.shortcutOverrides";

export type CustomCssSaveResult =
  { ok: true } | { ok: false; reason: "too-large" | "storage-error" };

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function sanitizeCustomCss(raw: string): string {
  return raw.replaceAll("\0", "");
}

function loadCustomCss(): string {
  try {
    const raw = localStorage.getItem(CUSTOM_CSS_STORAGE_KEY);
    if (!raw) return "";
    const cleaned = sanitizeCustomCss(raw);
    return utf8ByteLength(cleaned) <= CUSTOM_CSS_MAX_BYTES ? cleaned : "";
  } catch {
    return "";
  }
}

function loadShortcutOverrides(): ShortcutOverrideMap {
  try {
    const raw = localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeShortcutOverrides(JSON.parse(raw));
  } catch {
    return {};
  }
}

function persistShortcutOverrides(overrides: ShortcutOverrideMap): void {
  try {
    if (Object.keys(overrides).length === 0) {
      localStorage.removeItem(SHORTCUT_OVERRIDES_STORAGE_KEY);
    } else {
      localStorage.setItem(
        SHORTCUT_OVERRIDES_STORAGE_KEY,
        JSON.stringify(overrides),
      );
    }
  } catch {
    /* ignore storage errors */
  }
}

const ls = {
  get: (k: string, fallback: string) => localStorage.getItem(k) ?? fallback,
  /** A persisted enum value, validated against `allowed` — a corrupt or
   *  stale value falls back instead of flowing through an unchecked cast. */
  oneOf: <T extends string>(
    k: string,
    allowed: readonly T[],
    fallback: T,
  ): T => {
    const v = localStorage.getItem(k);
    return v != null && (allowed as readonly string[]).includes(v)
      ? (v as T)
      : fallback;
  },
  /** A persisted number, clamped to `[min, max]`. localStorage is
   *  webview-writable and may hold a corrupt non-numeric value (NaN would
   *  reach a CSS variable like `--reader-size: NaNpx` and break the layout)
   *  or a stale out-of-range value from an older build with different
   *  slider limits — both would distort the reader. NaN falls back; an
   *  in-band-but-out-of-range value is clamped into range. */
  num: (k: string, fallback: number, min: number, max: number) => {
    const v = localStorage.getItem(k);
    if (v == null) return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return clamp(n, min, max);
  },
  bool: (k: string, fallback: boolean) => {
    const v = localStorage.getItem(k);
    return v == null ? fallback : v === "1";
  },
  set: (k: string, v: string | number | boolean) =>
    localStorage.setItem(
      k,
      typeof v === "boolean" ? (v ? "1" : "0") : String(v),
    ),
};

/** A prompt queued by another surface (the reader's empty-state "summarize
 *  this timeline" action) for the AI composer to send once it is open and
 *  idle. Carries the AI contexts captured when it was queued: the queue holds
 *  while a reply is still streaming, and the user may switch feed / folder /
 *  tag in the meantime — the prompt must describe the timeline it was written
 *  for, not whichever one is active when the send finally fires. */
export interface AiPendingPrompt {
  text: string;
  contexts: AiContextRef[];
}

/** One hop of the reader's in-app citation back stack: the article we left
 *  (a merged digest or any other), its scroll position at the moment we
 *  jumped to a cited article, and whether the UI should label the way back
 *  as "back to merged article" instead of "back to previous". */
export interface ReaderBackEntry {
  articleId: number;
  title: string;
  scrollTop: number;
  isMergedDigest: boolean;
  /** When set (including `null` for an unsaved streaming briefing), returning
   *  reopens the AI Briefing view instead of navigating to an article. */
  briefingId?: number | null;
}

/** The AI auto context for the active timeline (no article open) — the same
 *  mapping the composer derives for its own auto-context, kept in one place
 *  so a queued prompt's snapshot and a live send label a timeline identically. */
export function timelineContextRef(
  query: ArticleQuery,
  label: string,
): AiContextRef {
  if (query.kind === "feed") {
    return { kind: "feed", feedId: query.value, title: label };
  }
  if (query.kind === "folder") {
    return { kind: "folder", folderId: query.value, name: label };
  }
  if (query.kind === "tag") {
    return { kind: "tag", tagId: query.value, name: label };
  }
  if (query.kind === "topic") {
    return { kind: "topic", topicId: query.value, name: label };
  }
  return { kind: "view", query, label };
}

interface UiState {
  /** The active sidebar selection driving the article list. */
  query: ArticleQuery;
  /** Human-readable label of the current selection (list header). */
  queryLabel: string;
  /** Currently open article, or null. */
  selectedArticleId: number | null;
  /** Session-only multi-select triage mode for the article list. Never persisted. */
  multiSelectMode: boolean;
  /** Session-only set of article IDs selected for bulk triage actions. */
  selectedArticleIds: Set<number>;
  /** Anchor article ID for Shift+click range selection across loaded rows. */
  selectionAnchorId: number | null;
  /** Hide already-read articles in the list. */
  unreadOnly: boolean;
  /** Sort the list oldest-first instead of newest-first. */
  sortOldest: boolean;
  /** AI triage slice shown in the middle pane. `all` folds low rows into the
   *  review drawer; the other three are explicit filter pills. */
  triageFilter: TriageFilter;
  /** Offset of the first page the middle-pane list loads — its paging anchor.
   *  Normally 0 (newest first). Opening an article from search that lives far
   *  down the list jumps the anchor to that article's page so the list loads
   *  *only* that page and pages outward from there, instead of every page above
   *  it. Part of the list's React Query key, so `currentList` reads the same
   *  window the user sees. Reset to 0 on any list-context change (feed / filter
   *  / sort). */
  listAnchor: number;

  // appearance preferences
  palette: Palette;
  mode: Mode;
  density: Density;
  viewMode: ViewMode;
  readingAnalyticsPaused: boolean;
  readerFont: ReaderFont;
  readerFontCustomized: boolean;
  readerCustomFont: string;
  readerSize: number;
  readerLeading: number;
  readerLeadingCustomized: boolean;
  readerWidth: number;
  readerParagraphGap: number;
  readerLetterSpacing: number;
  readerAlign: ReaderAlign;
  /** User-authored custom CSS injected into `<style id="papr-custom-css">`. */
  customCss: string;
  /** Safe-mode toggle for applying `customCss` without deleting it. */
  customCssEnabled: boolean;

  // draggable pane widths (px)
  sidebarWidth: number;
  listWidth: number;
  /** The reader's AI-chat sidebar width. */
  aiChatWidth: number;

  // behavioural preferences
  prefs: Prefs;
  /** Per-action keyboard shortcut overrides (`null` = individually disabled). */
  shortcutOverrides: ShortcutOverrideMap;
  /** Transient flag set while Settings is recording a new keybinding. */
  recordingShortcut: boolean;

  // transient view modes
  focusMode: boolean;
  /** The inline AI summary card above the article is visible. Reset per
   *  article — the reader closes it on article switch (the auto-summarize
   *  preference re-opens it for the new article when on). */
  aiOpen: boolean;
  /** Whether the reader article outline stays open across article switches. */
  outlineAlwaysVisible: boolean;
  /** The reader's AI-chat sidebar (docked on the right) is open. */
  aiChatOpen: boolean;
  /** The AI Briefing view is active in the main area instead of list+reader. */
  briefingOpen: boolean;
  /** Optional briefing ID targeted when deep-linking to AIBriefingView (e.g. from PlayerBar). */
  selectedBriefingId: number | null;
  /** The Highlights library view is active in the middle pane alongside Reader. */
  highlightsOpen: boolean;
  /** One-shot scroll target when the user clicks a highlight in HighlightsView. */
  pendingHighlightScroll: {
    articleId: number;
    highlightId: number;
    nonce: number;
  } | null;
  /** Monotonic revision counter bumped on any highlight mutation so Reader and
   *  HighlightsView stay synchronized without requiring QueryClient in unit tests. */
  highlightsRevision: number;
  /** Highlight IDs currently hidden inside an Undo window so Reader drops them
   *  immediately while still allowing Undo to restore them. */
  pendingDeletedHighlightIds: number[];
  /** Active persisted AI chat session ID (null = fresh unsaved session). */
  aiActiveSessionId: string | null;
  /** Manually pinned / attached context chips in the global AI composer. */
  aiPinnedContexts: AiContextRef[];
  /** Optional draft prompt handed to the AI composer (e.g. from the reader's
   *  empty-state quick actions), with the AI contexts captured at queue time. */
  aiPendingPrompt: AiPendingPrompt | null;
  /** Client-side importance ordering for the article list — the reader's
   *  empty-state "sort by importance" quick action. `key` is the
   *  currentListKey() signature of the list the scores were computed for, so
   *  the ordering applies only while that exact view/filter combination is
   *  shown; switching feed or filters drops back to the default order. The
   *  scored ids drive `applyIdOrder` in lib/currentList.ts; scores are
   *  session-only and never persisted. */
  importanceOrder: { key: string; ids: number[] } | null;
  /** Topic middle pane mode: the regular virtual list or the day-grouped
   *  timeline. Persisted so switching topics keeps the chosen mode. */
  topicViewMode: "list" | "timeline";
  /** The topic detail list's displayed rows, in display order (current filter
   *  set, paged window). Mirrors what `TopicDetailList` renders so J/K and the
   *  reader's importance scorer walk the list the user actually sees — the
   *  generic `articles` cache there belongs to a hidden, unfiltered list.
   *  `null` outside topic detail mode. */
  topicDetailItems: ArticleSummary[] | null;
  /** Number of topic dialogs (editor / health) currently mounted. The reader
   *  treats a non-zero count like `modalOpen` so the native original-page
   *  webview cannot occlude them (issue #54). A counter, not a boolean: two
   *  surfaces can own a dialog at once. */
  topicModalCount: number;
  /** Whether the reader shows the reading view or the article's original
   *  page (native child webview). Lives here, not in the reader component,
   *  so the keyboard / command-palette AI-summary toggle can return to the
   *  reading view the same way the reader toolbar button does — the summary
   *  card only renders in the reading view. */
  readerView: "reader" | "web";
  /** Availability of article-scoped Reader actions, published by Reader so
   *  the Command Palette can hide entries that would otherwise silently
   *  no-op (web view / no outline / no translatable text). */
  readerCapabilities: {
    readAloud: boolean;
    outline: boolean;
    translate: boolean;
    /** The article these flags were computed for (null when none). */
    articleId: number | null;
    /** False while Reader is unmounted (e.g. the briefing view is open):
     *  its view-specific flags must not hide commands then. */
    mounted: boolean;
  };
  /** A covering modal (subscribe / settings / explore …) is open. The reader's
   *  original-page view is a native child webview that floats above the whole
   *  DOM — including modals — so it must be torn down while one is up, or it
   *  occludes the dialog (issue #54). The reader effect watches this flag. */
  modalOpen: boolean;
  /** A floating context menu is open. Same hazard as `modalOpen`: a context
   *  menu raised over the reading area would be occluded by the native
   *  original-page webview that floats above the DOM (issue #74), so the
   *  reader suspends that view while a menu is up. */
  menuOpen: boolean;
  /** A background refresh (Rust scheduler / mobile sync) landed while the user
   *  was parked on the current article list. The visible list is deliberately
   *  NOT refetched then — a mid-read refetch would drop rows out from under
   *  them (a just-opened article vanishing from an "unread only" view) — so
   *  App.tsx queues the event here instead. ArticleList drains the backlog the
   *  moment the list context actually changes (feed / filter / sort / anchor),
   *  i.e. once the user has left the list that was being protected. A plain
   *  boolean: repeat events collapse into one backlog, nothing accumulates. */
  pendingListRefresh: boolean;
  /** In-app citation hops (a `papr://article/<id>` link clicked inside a
   *  merged digest). Each entry remembers where we came from so the reader's
   *  sticky back bar (and Alt+←) can return with the scroll position intact.
   *  Deliberately NOT a query/filter change: jumping to a cited article keeps
   *  the list exactly as the user left it, even when the source is already
   *  read and the list is in "unread only" mode. */
  readerBackStack: ReaderBackEntry[];
  /** Scroll position to restore when the article with `articleId` finishes
   *  loading after a "back" hop. Consumed exactly once by the reader's
   *  useLayoutEffect. */
  pendingRestoreScrollTop: { articleId: number; scrollTop: number } | null;

  select: (query: ArticleQuery, label: string) => void;
  openArticle: (id: number | null) => void;
  setMultiSelectMode: (enabled: boolean) => void;
  toggleMultiSelectMode: () => void;
  toggleArticleSelection: (id: number) => void;
  selectArticleRange: (targetId: number, orderedIds: number[]) => void;
  selectAllLoadedArticles: (ids: number[]) => void;
  clearArticleSelection: () => void;
  /** Jump to an article cited inside the currently-read one (`papr://article/…`
   *  link), pushing the current position onto the reader back stack. Max
   *  depth 10 — older hops fall off. Never touches `query` / `unreadOnly` /
   *  `listAnchor`, so the list keeps its filters and scroll. */
  jumpToCitedArticle: (targetId: number, from: ReaderBackEntry) => void;
  /** Pop the reader back stack: return to the article we came from and book
   *  its scroll position for restore. No-op when the stack is empty. */
  returnToPreviousArticle: () => void;
  /** Consume the booked scroll restore (the reader applies it once). */
  consumeRestoreScrollTop: () => void;
  /** Drop back-stack entries (and any booked restore) pointing at articles
   *  that no longer exist — e.g. digests removed by an undo merge — so a
   *  later "back" can never open a deleted article. */
  removeBackStackEntries: (articleIds: number[]) => void;
  toggleUnreadOnly: () => void;
  toggleSort: () => void;
  setListAnchor: (offset: number) => void;
  setTriageFilter: (filter: TriageFilter) => void;

  setPalette: (p: Palette) => void;
  setMode: (m: Mode) => void;
  setDensity: (d: Density) => void;
  setViewMode: (v: ViewMode) => void;
  setReadingAnalyticsPaused: (paused: boolean) => void;
  setReaderFont: (v: ReaderFont) => void;
  setReaderCustomFont: (v: string) => void;
  setReaderAlign: (v: ReaderAlign) => void;
  setReader: (
    p: Partial<
      Pick<
        UiState,
        | "readerSize"
        | "readerLeading"
        | "readerWidth"
        | "readerParagraphGap"
        | "readerLetterSpacing"
      >
    >,
  ) => void;
  resetReaderTypography: () => void;
  setCustomCss: (css: string) => CustomCssSaveResult;
  setCustomCssEnabled: (enabled: boolean) => void;
  resetCustomCss: () => void;
  setPanel: (
    p: Partial<Pick<UiState, "sidebarWidth" | "listWidth" | "aiChatWidth">>,
  ) => void;

  setPref: (patch: Partial<Prefs>) => void;
  setShortcutOverride: (id: ShortcutId, keys: ShortcutOverride) => void;
  resetShortcut: (id: ShortcutId) => void;
  resetAllShortcuts: () => void;
  setRecordingShortcut: (recording: boolean) => void;

  setFocusMode: (v: boolean) => void;
  setOutlineAlwaysVisible: (enabled: boolean) => void;
  setAiOpen: (v: boolean) => void;
  setAiChatOpen: (v: boolean) => void;
  setBriefingOpen: (v: boolean) => void;
  openBriefing: (briefingId?: number | null) => void;
  setHighlightsOpen: (v: boolean) => void;
  openHighlight: (
    articleId: number,
    highlightId: number,
    from?: ReaderBackEntry,
  ) => void;
  consumePendingHighlightScroll: () => void;
  bumpHighlights: () => void;
  setHighlightPendingDelete: (id: number, pending: boolean) => void;
  setAiActiveSessionId: (id: string | null) => void;
  addAiContext: (ctx: AiContextRef) => void;
  removeAiContext: (index: number) => void;
  clearAiContexts: () => void;
  setAiPendingPrompt: (p: AiPendingPrompt | null) => void;
  consumeAiPendingPrompt: () => AiPendingPrompt | null;
  askAiAboutSelection: (
    articleId: number,
    title: string,
    quote: string,
  ) => void;
  /** Open the AI assistant with a selected quote pinned and queue an immediate
   *  study prompt (used by Podcast transcript / Deep Read selection actions). */
  askAiWithSelectionPrompt: (
    articleId: number,
    title: string,
    quote: string,
    prompt: string,
  ) => void;
  askAiAboutBriefing: (briefing: AiBriefing) => void;
  /** Open the AI assistant sidebar and auto-send a "summarize this timeline"
   *  prompt (the reader's empty-state quick action). The prompt rides the
   *  one-shot `aiPendingPrompt` queue with the timeline context snapshotted
   *  at click time; the composer sends it once it is open and idle, using
   *  that snapshot — even if the user has switched feeds while a previous
   *  reply was still streaming. */
  askAiSummarizeTimeline: () => void;
  setImportanceOrder: (order: { key: string; ids: number[] } | null) => void;
  setReaderView: (v: "reader" | "web") => void;
  setReaderCapabilities: (caps: UiState["readerCapabilities"]) => void;
  setModalOpen: (v: boolean) => void;
  setTopicViewMode: (v: "list" | "timeline") => void;
  setTopicDetailItems: (items: ArticleSummary[] | null) => void;
  pushTopicModal: () => void;
  popTopicModal: () => void;
  setMenuOpen: (v: boolean) => void;
  /** The latest AI budget state pushed over `ai:budget-status`, or null when
   *  there is nothing to report (under the warn threshold / no limit set). */
  budgetBanner: BudgetStatus | null;
  /** The user dismissed the soft (80%) warning for this session — stored in
   *  `sessionStorage` so a reload of the webview keeps it quiet, while the
   *  hard-cap banners are never dismissible. */
  budgetWarningDismissed: boolean;
  /** One-shot bypass armed by the banner's "Allow Once"; the next manual AI
   *  call consumes it and proceeds past a full budget exactly once. */
  budgetBypassOnce: boolean;
  setBudgetBanner: (status: BudgetStatus | null) => void;
  dismissBudgetWarning: () => void;
  armBudgetBypass: () => void;
  takeBudgetBypass: () => boolean;
  markListRefreshPending: () => void;
  consumePendingListRefresh: () => boolean;
}

const PREF_KEYS: (keyof Prefs)[] = [
  "showSidebarCounts",
  "showCardThumbs",
  "hideListSummary",
  "reduceMotion",
  "showReadingTime",
  "markReadOnOpen",
  "markReadOnScroll",
  "markReadOnListScroll",
  "markReadOnHover",
  "defaultOpenMode",
  "startupView",
  "hideReadOnStartup",
  "sidebarUnreadOnly",
  "autoSummarize",
  "searchMode",
  "relatedCollapsed",
  "translationDisplayMode",
  "listBilingualTitles",
  "podcastSubtitleMode",
  "podcastAutoTranslate",
  "podcastAutoFollow",
  "podcastShowInlineTimestamps",
  "podcastAutoPlayNext",
  "podcastDefaultTab",
  "podcastStudyTabsEnabled",
  "podcastAsrMode",
  "podcastAsrLocalEngine",
  "podcastAsrLanguage",
  "podcastAsrCloudProvider",
  "characterShortcutsMode",
];

/** Mirror the active palette + mode into the backend settings table so the Rust
 *  side can paint the native window in the matching colour *before* the webview
 *  loads on the next launch — without this, a dark user sees a brief light flash
 *  at window-create time (the `tauri.conf.json` background is a fixed light
 *  colour the backend has no other way to override). Mirrors the way `i18n.ts`
 *  persists the language for backend-localised text. */
function mirrorAppearance(palette: Palette, mode: Mode): void {
  api.setSetting("palette", palette).catch(() => {});
  // The backend paints in concrete light/dark, so mirror the *resolved* mode —
  // it has no notion of `"system"`. (The frontend re-asserts this whenever the
  // OS scheme changes while running, so the next launch's pre-paint matches.)
  api.setSetting("mode", resolveMode(mode)).catch(() => {});
}

/** Pin the backend's `dark_shade` to the single shipped shade so the native
 *  window paints the matching colour before the first webview frame (lib.rs),
 *  and any value persisted by an older build that exposed a shade picker is
 *  normalised back to "default". */
function mirrorDarkShade(): void {
  api.setSetting("dark_shade", "default").catch(() => {});
}

interface ReaderTypographyPayload {
  readerFont: ReaderFont;
  readerCustomFont: string;
  readerSize: number;
  readerLeading: number;
  readerWidth: number;
  readerParagraphGap: number;
  readerLetterSpacing: number;
  readerAlign: ReaderAlign;
}

/** Mirror reader typography preferences into SQLite settings so the mobile LAN
 *  server can expose desktop defaults via `/api/bootstrap`. */
function mirrorReaderTypography(t: ReaderTypographyPayload): void {
  api
    .setSetting(
      "reader_typography",
      JSON.stringify({
        readerFont: t.readerFont,
        readerCustomFont: t.readerCustomFont,
        readerSize: t.readerSize,
        readerLeading: t.readerLeading,
        readerWidth: t.readerWidth,
        readerParagraphGap: t.readerParagraphGap,
        readerLetterSpacing: t.readerLetterSpacing,
        readerAlign: t.readerAlign,
      }),
    )
    .catch(() => {});
}

/** Default `mode` for an install with no persisted `mode` yet: honour an
 *  explicit legacy `theme` choice, else follow the OS (`"system"`). */
function legacyModeDefault(): Mode {
  const legacy = localStorage.getItem("theme");
  if (legacy === "dark") return "dark";
  if (legacy === "light") return "light";
  return "system";
}

/** Resolve the persisted reader font, migrating the pre-0.2 boolean
 *  `useSerif` toggle (serif on/off) to the named-typeface preference. */
function loadReaderFont(): ReaderFont {
  const v = localStorage.getItem("readerFont");
  if (v != null && (READER_FONT_OPTIONS as readonly string[]).includes(v)) {
    return v as ReaderFont;
  }
  return localStorage.getItem("useSerif") === "0" ? "sans" : "serif";
}

/** Whether the reader typeface is an explicit user choice rather than a theme
 *  default. The flag postdates the persisted value, so a profile that already
 *  holds a `readerFont`/`useSerif` choice must count as customized — otherwise
 *  the first curated theme would silently rewrite an existing reader's font. */
function loadReaderFontCustomized(): boolean {
  const stored = ls.get("readerFontCustomized", "");
  if (stored !== "") return stored === "1";
  if (localStorage.getItem("useSerif") != null) return true;
  const font = localStorage.getItem("readerFont");
  return font != null && font !== READER_DEFAULTS.readerFont;
}

/** Same migration for the reader line height: a persisted value that differs
 *  from the default is an explicit choice predating `readerLeadingCustomized`. */
function loadReaderLeadingCustomized(): boolean {
  const stored = ls.get("readerLeadingCustomized", "");
  if (stored !== "") return stored === "1";
  const raw = localStorage.getItem("readerLeading");
  if (raw == null) return false;
  const leading = Number(raw);
  return Number.isFinite(leading) && leading !== READER_DEFAULTS.readerLeading;
}

function loadPrefs(): Prefs {
  return {
    showSidebarCounts: ls.bool("pref.showSidebarCounts", true),
    showCardThumbs: ls.bool("pref.showCardThumbs", true),
    hideListSummary: ls.bool("pref.hideListSummary", false),
    reduceMotion: ls.bool("pref.reduceMotion", false),
    showReadingTime: ls.bool("pref.showReadingTime", true),
    markReadOnOpen: ls.bool("pref.markReadOnOpen", true),
    markReadOnScroll: ls.bool("pref.markReadOnScroll", false),
    markReadOnListScroll: ls.bool("pref.markReadOnListScroll", false),
    markReadOnHover: ls.bool("pref.markReadOnHover", false),
    // Migrates the pre-0.15 boolean "auto-extract full text" toggle: a user
    // who had it on keeps auto-extraction as their default open mode.
    defaultOpenMode: ls.oneOf<OpenMode>(
      "pref.defaultOpenMode",
      OPEN_MODES,
      ls.bool("pref.autoExtract", false) ? "extracted" : "reader",
    ),
    startupView: ls.oneOf<StartupView>(
      "pref.startupView",
      ["all", "unread", "starred", "last"],
      "unread",
    ),
    hideReadOnStartup: ls.bool("pref.hideReadOnStartup", false),
    sidebarUnreadOnly: ls.bool("pref.sidebarUnreadOnly", false),
    autoSummarize: ls.bool("pref.autoSummarize", false),
    searchMode: ls.oneOf<SearchMode>(
      "pref.searchMode",
      ["hybrid", "exact", "semantic"],
      "hybrid",
    ),
    relatedCollapsed: ls.bool("pref.relatedCollapsed", false),
    translationDisplayMode: ls.oneOf<PreferredTranslationMode>(
      "pref.translationDisplayMode",
      PREFERRED_TRANSLATION_MODES,
      "bilingual",
    ),
    listBilingualTitles: ls.bool("pref.listBilingualTitles", true),
    podcastSubtitleMode: ls.oneOf<ReaderTranslationMode>(
      "pref.podcastSubtitleMode",
      READER_TRANSLATION_MODES,
      "original",
    ),
    podcastAutoTranslate: ls.bool("pref.podcastAutoTranslate", false),
    podcastAutoFollow: ls.bool("pref.podcastAutoFollow", true),
    podcastShowInlineTimestamps: ls.bool(
      "pref.podcastShowInlineTimestamps",
      true,
    ),
    podcastAutoPlayNext: ls.bool("pref.podcastAutoPlayNext", true),
    podcastDefaultTab: ls.oneOf<PodcastTab>(
      "pref.podcastDefaultTab",
      PODCAST_TABS,
      "transcript",
    ),
    podcastStudyTabsEnabled: ls.bool("pref.podcastStudyTabsEnabled", true),
    podcastAsrMode: ls.oneOf<PodcastAsrMode>(
      "pref.podcastAsrMode",
      ["local", "cloud"],
      "local",
    ),
    podcastAsrLocalEngine: ls.oneOf<PodcastAsrLocalEngine>(
      "pref.podcastAsrLocalEngine",
      ["qwen3", "tinyasr"],
      "qwen3",
    ),
    podcastAsrLanguage: ls.get("pref.podcastAsrLanguage", "auto"),
    podcastAsrCloudProvider: ls.oneOf<PodcastAsrCloudProvider>(
      "pref.podcastAsrCloudProvider",
      ["doubao", "siliconflow", "groq", "openai", "custom"],
      "doubao",
    ),
    characterShortcutsMode: ls.oneOf<CharacterShortcutsMode>(
      "pref.characterShortcutsMode",
      CHARACTER_SHORTCUTS_MODES,
      "single",
    ),
  };
}

export const useUi = create<UiState>((set, get) => ({
  query: { kind: "all" },
  queryLabel: i18n.t("smart.all"),
  selectedArticleId: null,
  multiSelectMode: false,
  selectedArticleIds: new Set<number>(),
  selectionAnchorId: null,
  unreadOnly: false,
  sortOldest: false,
  triageFilter: "all",
  listAnchor: 0,

  palette: ls.oneOf<Palette>("palette", PALETTES, "paper"),
  // Migrate the pre-6-theme `theme` key: a user who had explicitly chosen
  // `theme: "light"|"dark"` keeps that exact mode. A fresh install (no legacy
  // `theme` and no `mode`) defaults to `"system"`, following the OS.
  mode: ls.oneOf<Mode>("mode", MODES, legacyModeDefault()),
  density: ls.oneOf<Density>(
    "density",
    ["compact", "cozy", "spacious"],
    "cozy",
  ),
  viewMode: ls.oneOf<ViewMode>("viewMode", ["list", "card", "gallery"], "list"),
  readingAnalyticsPaused: isReadingAnalyticsTrackingPaused(),
  readerFont: loadReaderFont(),
  readerFontCustomized: loadReaderFontCustomized(),
  readerCustomFont: sanitizeCustomFont(
    ls.get("readerCustomFont", READER_DEFAULTS.readerCustomFont),
  ),
  readerSize: ls.num(
    "readerSize",
    READER_DEFAULTS.readerSize,
    READER_BOUNDS.size.min,
    READER_BOUNDS.size.max,
  ),
  readerLeading: ls.num(
    "readerLeading",
    READER_DEFAULTS.readerLeading,
    READER_BOUNDS.leading.min,
    READER_BOUNDS.leading.max,
  ),
  readerLeadingCustomized: loadReaderLeadingCustomized(),
  readerWidth: ls.num(
    "readerWidth",
    READER_DEFAULTS.readerWidth,
    READER_BOUNDS.width.min,
    READER_BOUNDS.width.max,
  ),
  readerParagraphGap: ls.num(
    "readerParagraphGap",
    READER_DEFAULTS.readerParagraphGap,
    READER_BOUNDS.paragraphGap.min,
    READER_BOUNDS.paragraphGap.max,
  ),
  readerLetterSpacing: ls.num(
    "readerLetterSpacing",
    READER_DEFAULTS.readerLetterSpacing,
    READER_BOUNDS.letterSpacing.min,
    READER_BOUNDS.letterSpacing.max,
  ),
  readerAlign: ls.oneOf<ReaderAlign>(
    "readerAlign",
    ["left", "justify"],
    READER_DEFAULTS.readerAlign,
  ),
  customCss: loadCustomCss(),
  customCssEnabled: ls.bool(CUSTOM_CSS_ENABLED_STORAGE_KEY, true),
  outlineAlwaysVisible: ls.bool(OUTLINE_ALWAYS_VISIBLE_STORAGE_KEY, false),

  sidebarWidth: ls.num(
    "sidebarWidth",
    248,
    PANEL_BOUNDS.sidebar.min,
    PANEL_BOUNDS.sidebar.max,
  ),
  listWidth: ls.num(
    "listWidth",
    388,
    PANEL_BOUNDS.list.min,
    PANEL_BOUNDS.list.max,
  ),
  aiChatWidth: ls.num(
    "aiChatWidth",
    360,
    PANEL_BOUNDS.aiChat.min,
    PANEL_BOUNDS.aiChat.max,
  ),

  prefs: loadPrefs(),
  shortcutOverrides: loadShortcutOverrides(),
  recordingShortcut: false,

  focusMode: false,
  aiOpen: false,
  aiChatOpen: false,
  briefingOpen: false,
  selectedBriefingId: null,
  highlightsOpen: false,
  pendingHighlightScroll: null,
  highlightsRevision: 0,
  pendingDeletedHighlightIds: [],
  aiActiveSessionId: null,
  aiPinnedContexts: [],
  aiPendingPrompt: null,
  importanceOrder: null,
  readerView: "reader",
  readerCapabilities: {
    readAloud: false,
    outline: false,
    translate: false,
    articleId: null,
    mounted: false,
  },
  topicViewMode:
    localStorage.getItem("topicViewMode") === "timeline" ? "timeline" : "list",
  topicDetailItems: null,
  topicModalCount: 0,
  modalOpen: false,
  menuOpen: false,
  pendingListRefresh: false,
  readerBackStack: [],
  pendingRestoreScrollTop: null,

  select: (query, label) => {
    // Remember the selection so the "open on startup: last view" preference
    // can restore it next launch.
    ls.set("lastView", JSON.stringify({ query, label }));
    // Reset the paging anchor: a new selection always opens at the newest page.
    // The citation back stack belongs to the previous article context — a
    // sidebar selection leaves it behind too, so no stale back bar survives.
    // Saved views never fold low-score rows into a drawer, so their filter
    // must be the neutral `all`; other views keep the user's current pill.
    const protectedView =
      query.kind === "starred" ||
      query.kind === "readLater" ||
      query.kind === "aiDedup";
    set({
      query,
      queryLabel: label,
      selectedArticleId: null,
      multiSelectMode: false,
      selectedArticleIds: new Set<number>(),
      selectionAnchorId: null,
      listAnchor: 0,
      triageFilter: protectedView ? "all" : get().triageFilter,
      briefingOpen: false,
      highlightsOpen: false,
      readerBackStack: [],
      pendingRestoreScrollTop: null,
    });
  },
  openArticle: (id) =>
    set((s) => ({
      selectedArticleId: id,
      briefingOpen: id != null ? false : s.briefingOpen,
      // A plain article open (list click, J/K, search) is not a citation hop —
      // drop any back stack so the reader never shows a back bar for it.
      readerBackStack: [],
      pendingRestoreScrollTop: null,
    })),
  setMultiSelectMode: (enabled) =>
    set(() =>
      enabled
        ? { multiSelectMode: true }
        : {
            multiSelectMode: false,
            selectedArticleIds: new Set<number>(),
            selectionAnchorId: null,
          },
    ),
  toggleMultiSelectMode: () => {
    const next = !get().multiSelectMode;
    get().setMultiSelectMode(next);
  },
  toggleArticleSelection: (id) =>
    set((s) => {
      const next = new Set(s.selectedArticleIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return {
        multiSelectMode: true,
        selectedArticleIds: next,
        selectionAnchorId: id,
      };
    }),
  selectArticleRange: (targetId, orderedIds) =>
    set((s) => {
      const targetIdx = orderedIds.indexOf(targetId);
      if (targetIdx === -1) return {};
      const anchorCandidate = s.selectionAnchorId ?? s.selectedArticleId;
      const anchorIdx =
        anchorCandidate != null ? orderedIds.indexOf(anchorCandidate) : -1;
      const next = new Set(s.selectedArticleIds);
      if (anchorIdx === -1) {
        next.add(targetId);
        return {
          multiSelectMode: true,
          selectedArticleIds: next,
          selectionAnchorId: targetId,
        };
      }
      const start = Math.min(anchorIdx, targetIdx);
      const end = Math.max(anchorIdx, targetIdx);
      for (let i = start; i <= end; i++) {
        next.add(orderedIds[i]);
      }
      return {
        multiSelectMode: true,
        selectedArticleIds: next,
        selectionAnchorId: anchorCandidate,
      };
    }),
  selectAllLoadedArticles: (ids) =>
    set((s) => ({
      multiSelectMode: true,
      selectedArticleIds: new Set(ids),
      selectionAnchorId: s.selectionAnchorId ?? ids[0] ?? null,
    })),
  clearArticleSelection: () =>
    set({
      multiSelectMode: false,
      selectedArticleIds: new Set<number>(),
      selectionAnchorId: null,
    }),
  jumpToCitedArticle: (targetId, from) =>
    set((s) => ({
      readerBackStack: [...s.readerBackStack.slice(-9), from],
      selectedArticleId: targetId,
      briefingOpen: false,
      pendingRestoreScrollTop: null,
    })),
  returnToPreviousArticle: () => {
    const s = get();
    if (s.readerBackStack.length === 0) return;
    const nextStack = s.readerBackStack.slice(0, -1);
    const top = s.readerBackStack[s.readerBackStack.length - 1];
    if (top.briefingId !== undefined) {
      set({
        readerBackStack: nextStack,
        briefingOpen: true,
        selectedBriefingId: top.briefingId,
        pendingRestoreScrollTop: null,
      });
      return;
    }
    set({
      readerBackStack: nextStack,
      selectedArticleId: top.articleId,
      briefingOpen: false,
      pendingRestoreScrollTop: {
        articleId: top.articleId,
        scrollTop: top.scrollTop,
      },
    });
  },
  consumeRestoreScrollTop: () => set({ pendingRestoreScrollTop: null }),
  removeBackStackEntries: (articleIds) =>
    set((s) => {
      const gone = (id: number) => articleIds.includes(id);
      const stack = s.readerBackStack.filter(
        (e) => e.briefingId !== undefined || !gone(e.articleId),
      );
      const restore =
        s.pendingRestoreScrollTop && gone(s.pendingRestoreScrollTop.articleId)
          ? null
          : s.pendingRestoreScrollTop;
      if (
        stack.length === s.readerBackStack.length &&
        restore === s.pendingRestoreScrollTop
      ) {
        return {};
      }
      return { readerBackStack: stack, pendingRestoreScrollTop: restore };
    }),
  // Toggling a filter/sort rebuilds the list, so re-anchor to the newest page
  // and clear any active multi-select selection so hidden rows are never acted on.
  toggleUnreadOnly: () =>
    set((s) => ({
      unreadOnly: !s.unreadOnly,
      listAnchor: 0,
      multiSelectMode: false,
      selectedArticleIds: new Set<number>(),
      selectionAnchorId: null,
    })),
  setTriageFilter: (filter) =>
    set({
      triageFilter: filter,
      listAnchor: 0,
      multiSelectMode: false,
      selectedArticleIds: new Set<number>(),
      selectionAnchorId: null,
    }),
  setTopicViewMode: (mode) => {
    localStorage.setItem("topicViewMode", mode);
    set({
      topicViewMode: mode,
      multiSelectMode: false,
      selectedArticleIds: new Set<number>(),
      selectionAnchorId: null,
    });
  },
  toggleSort: () =>
    set((s) => ({
      sortOldest: !s.sortOldest,
      listAnchor: 0,
      multiSelectMode: false,
      selectedArticleIds: new Set<number>(),
      selectionAnchorId: null,
    })),
  setListAnchor: (listAnchor) => set({ listAnchor }),

  setPalette: (palette) => {
    const valid = PALETTES.includes(palette) ? palette : "paper";
    const preset = getThemePreset(valid);
    let nextMode = get().mode;
    // Only an explicit light preference is switched; `"system"` must stay put so
    // the user's follow-the-OS choice survives picking a dark-first theme.
    if (preset.darkFirst && nextMode === "light") {
      nextMode = "dark";
      ls.set("mode", nextMode);
    }
    ls.set("palette", valid);
    mirrorAppearance(valid, nextMode);
    set({ palette: valid, mode: nextMode });
  },
  setMode: (mode) => {
    ls.set("mode", mode);
    mirrorAppearance(get().palette, mode);
    set({ mode });
  },
  setDensity: (density) => {
    ls.set("density", density);
    set({ density });
  },
  setViewMode: (viewMode) => {
    ls.set("viewMode", viewMode);
    set({ viewMode });
  },
  setReadingAnalyticsPaused: (readingAnalyticsPaused) => {
    setReadingAnalyticsTrackingPaused(readingAnalyticsPaused);
    set({ readingAnalyticsPaused });
  },
  setReaderFont: (readerFont) => {
    const valid = (READER_FONT_OPTIONS as readonly string[]).includes(
      readerFont,
    )
      ? readerFont
      : READER_DEFAULTS.readerFont;
    ls.set("readerFont", valid);
    ls.set("readerFontCustomized", "1");
    set({ readerFont: valid, readerFontCustomized: true });
    mirrorReaderTypography(get());
  },
  setReaderCustomFont: (raw) => {
    const readerCustomFont = sanitizeCustomFont(raw);
    ls.set("readerCustomFont", readerCustomFont);
    set({ readerCustomFont });
    mirrorReaderTypography(get());
  },
  setReaderAlign: (readerAlign) => {
    const valid: ReaderAlign = readerAlign === "justify" ? "justify" : "left";
    ls.set("readerAlign", valid);
    set({ readerAlign: valid });
    mirrorReaderTypography(get());
  },
  setReader: (p) => {
    // Clamp on write too: any caller (or a stale slider range) is kept from
    // pushing an out-of-range value into the persisted store or a CSS var.
    const next: Partial<
      Pick<
        UiState,
        | "readerSize"
        | "readerLeading"
        | "readerWidth"
        | "readerParagraphGap"
        | "readerLetterSpacing"
      >
    > = {};
    if (p.readerSize != null && Number.isFinite(p.readerSize)) {
      next.readerSize = clamp(
        p.readerSize,
        READER_BOUNDS.size.min,
        READER_BOUNDS.size.max,
      );
      ls.set("readerSize", next.readerSize);
    }
    if (p.readerLeading != null && Number.isFinite(p.readerLeading)) {
      next.readerLeading = clamp(
        p.readerLeading,
        READER_BOUNDS.leading.min,
        READER_BOUNDS.leading.max,
      );
      ls.set("readerLeading", next.readerLeading);
      ls.set("readerLeadingCustomized", "1");
    }
    if (p.readerWidth != null && Number.isFinite(p.readerWidth)) {
      next.readerWidth = clamp(
        p.readerWidth,
        READER_BOUNDS.width.min,
        READER_BOUNDS.width.max,
      );
      ls.set("readerWidth", next.readerWidth);
    }
    if (p.readerParagraphGap != null && Number.isFinite(p.readerParagraphGap)) {
      next.readerParagraphGap = clamp(
        p.readerParagraphGap,
        READER_BOUNDS.paragraphGap.min,
        READER_BOUNDS.paragraphGap.max,
      );
      ls.set("readerParagraphGap", next.readerParagraphGap);
    }
    if (
      p.readerLetterSpacing != null &&
      Number.isFinite(p.readerLetterSpacing)
    ) {
      next.readerLetterSpacing = clamp(
        p.readerLetterSpacing,
        READER_BOUNDS.letterSpacing.min,
        READER_BOUNDS.letterSpacing.max,
      );
      ls.set("readerLetterSpacing", next.readerLetterSpacing);
    }
    if (Object.keys(next).length > 0) {
      set(
        p.readerLeading != null && Number.isFinite(p.readerLeading)
          ? { ...next, readerLeadingCustomized: true }
          : next,
      );
      mirrorReaderTypography(get());
    }
  },
  resetReaderTypography: () => {
    ls.set("readerFont", READER_DEFAULTS.readerFont);
    ls.set("readerFontCustomized", "");
    ls.set("readerCustomFont", READER_DEFAULTS.readerCustomFont);
    ls.set("readerSize", READER_DEFAULTS.readerSize);
    ls.set("readerLeading", READER_DEFAULTS.readerLeading);
    ls.set("readerLeadingCustomized", "");
    ls.set("readerWidth", READER_DEFAULTS.readerWidth);
    ls.set("readerParagraphGap", READER_DEFAULTS.readerParagraphGap);
    ls.set("readerLetterSpacing", READER_DEFAULTS.readerLetterSpacing);
    ls.set("readerAlign", READER_DEFAULTS.readerAlign);
    set({
      ...READER_DEFAULTS,
      readerFontCustomized: false,
      readerLeadingCustomized: false,
    });
    mirrorReaderTypography(get());
  },
  setPanel: (p) => {
    // Clamp on write so neither a drag past the handle's guard nor a stale
    // persisted value (from an older build with different limits) can push an
    // out-of-range width into the store or its `--col-*` CSS variable.
    const next: Partial<
      Pick<UiState, "sidebarWidth" | "listWidth" | "aiChatWidth">
    > = {};
    if (p.sidebarWidth != null) {
      next.sidebarWidth = clamp(
        p.sidebarWidth,
        PANEL_BOUNDS.sidebar.min,
        PANEL_BOUNDS.sidebar.max,
      );
      ls.set("sidebarWidth", next.sidebarWidth);
    }
    if (p.listWidth != null) {
      next.listWidth = clamp(
        p.listWidth,
        PANEL_BOUNDS.list.min,
        PANEL_BOUNDS.list.max,
      );
      ls.set("listWidth", next.listWidth);
    }
    if (p.aiChatWidth != null) {
      next.aiChatWidth = clamp(
        p.aiChatWidth,
        PANEL_BOUNDS.aiChat.min,
        PANEL_BOUNDS.aiChat.max,
      );
      ls.set("aiChatWidth", next.aiChatWidth);
    }
    set(next);
  },

  setPref: (patch) => {
    for (const k of PREF_KEYS) {
      if (patch[k] !== undefined)
        ls.set(`pref.${k}`, patch[k] as string | boolean);
    }
    set((s) => ({ prefs: { ...s.prefs, ...patch } }));
  },
  setCustomCss: (css) => {
    const cleaned = sanitizeCustomCss(css);
    if (utf8ByteLength(cleaned) > CUSTOM_CSS_MAX_BYTES) {
      return { ok: false, reason: "too-large" };
    }
    try {
      if (cleaned.length === 0) {
        localStorage.removeItem(CUSTOM_CSS_STORAGE_KEY);
      } else {
        localStorage.setItem(CUSTOM_CSS_STORAGE_KEY, cleaned);
      }
    } catch {
      return { ok: false, reason: "storage-error" };
    }
    set({ customCss: cleaned });
    return { ok: true };
  },
  setCustomCssEnabled: (customCssEnabled) => {
    try {
      ls.set(CUSTOM_CSS_ENABLED_STORAGE_KEY, customCssEnabled);
    } catch {
      /* ignore storage errors */
    }
    set({ customCssEnabled });
  },
  setOutlineAlwaysVisible: (outlineAlwaysVisible) => {
    try {
      ls.set(OUTLINE_ALWAYS_VISIBLE_STORAGE_KEY, outlineAlwaysVisible);
    } catch {
      /* ignore storage errors */
    }
    set({ outlineAlwaysVisible });
  },
  resetCustomCss: () => {
    try {
      localStorage.removeItem(CUSTOM_CSS_STORAGE_KEY);
      localStorage.removeItem(CUSTOM_CSS_ENABLED_STORAGE_KEY);
    } catch {
      /* ignore storage errors */
    }
    set({ customCss: "", customCssEnabled: true });
  },
  setShortcutOverride: (id, keys) => {
    const entry = SHORTCUT_BY_ID[id];
    if (!entry || !entry.customizable) return;
    set((s) => {
      const next: ShortcutOverrideMap = { ...s.shortcutOverrides };
      if (keys === null) {
        next[id] = null;
      } else if (keys.length > 0) {
        next[id] = [...keys];
      } else {
        delete next[id];
      }
      persistShortcutOverrides(next);
      return { shortcutOverrides: next };
    });
  },
  resetShortcut: (id) => {
    set((s) => {
      if (!(id in s.shortcutOverrides)) return s;
      const next: ShortcutOverrideMap = { ...s.shortcutOverrides };
      delete next[id];
      persistShortcutOverrides(next);
      return { shortcutOverrides: next };
    });
  },
  resetAllShortcuts: () => {
    persistShortcutOverrides({});
    set({ shortcutOverrides: {} });
  },
  setRecordingShortcut: (recordingShortcut) => set({ recordingShortcut }),

  setFocusMode: (focusMode) => set({ focusMode }),
  setAiOpen: (aiOpen) => set({ aiOpen }),
  setAiChatOpen: (aiChatOpen) => set({ aiChatOpen }),
  setBriefingOpen: (briefingOpen) =>
    set((s) => ({
      briefingOpen,
      highlightsOpen: briefingOpen ? false : s.highlightsOpen,
      focusMode: briefingOpen ? false : s.focusMode,
      ...(briefingOpen
        ? {
            multiSelectMode: false,
            selectedArticleIds: new Set<number>(),
            selectionAnchorId: null,
          }
        : {}),
    })),
  openBriefing: (briefingId) =>
    set({
      briefingOpen: true,
      selectedBriefingId: briefingId ?? null,
      highlightsOpen: false,
      focusMode: false,
    }),
  setHighlightsOpen: (highlightsOpen) =>
    set((s) => ({
      highlightsOpen,
      briefingOpen: highlightsOpen ? false : s.briefingOpen,
      focusMode: highlightsOpen ? false : s.focusMode,
      ...(highlightsOpen
        ? {
            multiSelectMode: false,
            selectedArticleIds: new Set<number>(),
            selectionAnchorId: null,
          }
        : {}),
    })),
  openHighlight: (articleId, highlightId, from) =>
    set((s) => ({
      selectedArticleId: articleId,
      briefingOpen: false,
      readerView: "reader",
      readerBackStack: from ? [...s.readerBackStack.slice(-19), from] : [],
      pendingRestoreScrollTop: null,
      pendingHighlightScroll: {
        articleId,
        highlightId,
        nonce: (s.pendingHighlightScroll?.nonce ?? 0) + 1,
      },
    })),
  consumePendingHighlightScroll: () => set({ pendingHighlightScroll: null }),
  bumpHighlights: () =>
    set((s) => ({ highlightsRevision: s.highlightsRevision + 1 })),
  setHighlightPendingDelete: (id, pending) =>
    set((s) => ({
      pendingDeletedHighlightIds: pending
        ? s.pendingDeletedHighlightIds.includes(id)
          ? s.pendingDeletedHighlightIds
          : [...s.pendingDeletedHighlightIds, id]
        : s.pendingDeletedHighlightIds.filter((x) => x !== id),
    })),
  setAiActiveSessionId: (aiActiveSessionId) => set({ aiActiveSessionId }),
  addAiContext: (ctx) =>
    set((s) => {
      const key = JSON.stringify(ctx);
      if (s.aiPinnedContexts.some((c) => JSON.stringify(c) === key)) return s;
      return { aiPinnedContexts: [...s.aiPinnedContexts, ctx] };
    }),
  removeAiContext: (index) =>
    set((s) => ({
      aiPinnedContexts: s.aiPinnedContexts.filter((_, i) => i !== index),
    })),
  clearAiContexts: () => set({ aiPinnedContexts: [] }),
  consumeAiPendingPrompt: () => {
    const p = get().aiPendingPrompt;
    if (p != null) set({ aiPendingPrompt: null });
    return p;
  },
  askAiAboutSelection: (articleId, title, quote) =>
    set((s) => {
      const nextCtx: AiContextRef = {
        kind: "selection",
        articleId,
        title,
        quote,
      };
      const filtered = s.aiPinnedContexts.filter((c) => c.kind !== "selection");
      return {
        aiChatOpen: true,
        aiPinnedContexts: [...filtered, nextCtx],
      };
    }),
  askAiWithSelectionPrompt: (articleId, title, quote, prompt) =>
    set((s) => {
      const nextCtx: AiContextRef = {
        kind: "selection",
        articleId,
        title,
        quote,
      };
      const filtered = s.aiPinnedContexts.filter((c) => c.kind !== "selection");
      const contexts = [...filtered, nextCtx];
      return {
        aiChatOpen: true,
        aiPinnedContexts: contexts,
        aiPendingPrompt: {
          text: prompt,
          contexts,
        },
      };
    }),
  askAiAboutBriefing: (briefing) =>
    set((s) => {
      const nextCtx: AiContextRef = {
        kind: "briefing",
        briefingId: briefing.id,
        title: briefing.title,
        content: briefing.content,
      };
      const filtered = s.aiPinnedContexts.filter((c) => c.kind !== "briefing");
      return {
        aiChatOpen: true,
        aiPinnedContexts: [...filtered, nextCtx],
      };
    }),
  askAiSummarizeTimeline: () =>
    set((s) => {
      // Snapshot the timeline context NOW — the click time. The prompt queues
      // while a reply may still be streaming, and the user can switch feed /
      // folder / tag before the composer goes idle; sending would otherwise
      // attach the then-current timeline and mislabel the summary. Pinned
      // chips ride along as they were at click time; a timeline that is
      // already pinned is not prepended twice.
      const timeline = timelineContextRef(s.query, s.queryLabel);
      const key = JSON.stringify(timeline);
      const contexts = s.aiPinnedContexts.some((c) => JSON.stringify(c) === key)
        ? [...s.aiPinnedContexts]
        : [timeline, ...s.aiPinnedContexts];
      return {
        aiChatOpen: true,
        aiPendingPrompt: {
          text: i18n.t("ai.summarizeTimelinePrompt"),
          contexts,
        },
      };
    }),
  setImportanceOrder: (importanceOrder) => set({ importanceOrder }),
  setReaderView: (readerView) => set({ readerView }),
  setReaderCapabilities: (readerCapabilities) => set({ readerCapabilities }),
  setModalOpen: (modalOpen) => set({ modalOpen }),
  setAiPendingPrompt: (aiPendingPrompt) => set({ aiPendingPrompt }),
  setTopicDetailItems: (topicDetailItems) => set({ topicDetailItems }),
  pushTopicModal: () =>
    set((s) => ({ topicModalCount: s.topicModalCount + 1 })),
  popTopicModal: () =>
    set((s) => ({ topicModalCount: Math.max(0, s.topicModalCount - 1) })),
  setMenuOpen: (menuOpen) => set({ menuOpen }),
  budgetBanner: null,
  budgetWarningDismissed:
    sessionStorage.getItem("budgetWarningDismissed") === "1",
  setBudgetBanner: (status) => {
    // A fresh call that reports "ok" clears any stale banner; a new warning
    // re-arms the dismissal only if the user hasn't dismissed it this session.
    if (status == null || status.state === "ok") {
      set({ budgetBanner: null });
      return;
    }
    set({ budgetBanner: status });
  },
  dismissBudgetWarning: () => {
    sessionStorage.setItem("budgetWarningDismissed", "1");
    set({ budgetWarningDismissed: true });
  },
  budgetBypassOnce: false,
  armBudgetBypass: () => set({ budgetBypassOnce: true }),
  takeBudgetBypass: () => {
    if (!get().budgetBypassOnce) return false;
    set({ budgetBypassOnce: false });
    return true;
  },
  markListRefreshPending: () => set({ pendingListRefresh: true }),
  consumePendingListRefresh: () => {
    if (!get().pendingListRefresh) return false;
    set({ pendingListRefresh: false });
    return true;
  },
}));

// Seed the backend's appearance copy on startup so an existing install — whose
// theme has lived only in localStorage until now — still gets the native
// launch background themed correctly from the next launch onward.
mirrorAppearance(useUi.getState().palette, useUi.getState().mode);
mirrorDarkShade();
mirrorReaderTypography(useUi.getState());

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useEinkMode } from "../einkMode";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import {
  filterBriefingsForPalette,
  filterHighlights,
  filterTags,
  filterTopics,
  formatHighlightLabel,
  getKnowledgeCopy,
  KNOWLEDGE_CATEGORIES,
  type KnowledgeCategory,
  type KnowledgeSourceKey,
  safeAiListBriefings,
  safeListAllHighlights,
  safeListTags,
  safeListTopics,
} from "../lib/commandPaletteKnowledge";
import { feedHost, relTime } from "../lib/feedMeta";
import { isComposingKey } from "../lib/ime";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { registerOverlayEscape } from "../lib/overlay";
import { dispatchOpenSettings } from "../lib/settingsNav";
import {
  formatShortcutKeys,
  getEffectiveShortcutKeys,
  type ShortcutId,
  type ShortcutKeyToken,
} from "../lib/shortcuts";
import { useReflectiveLcd } from "../reflectiveLcd";
import { useUi } from "../store";
import type { ArticleSummary, Feed, SearchMode } from "../types";
import FeedAvatar from "./FeedAvatar";
import Icon, { type IconName } from "./Icon";
import "./CommandPaletteKnowledge.css";

export type CommandAction =
  | "mark-all-read"
  | "toggle-theme"
  | "toggle-focus"
  | "toggle-ai"
  | "toggle-ai-chat"
  | "open-briefing"
  | "open-highlights"
  | "reader-read-aloud"
  | "reader-outline"
  | "reader-typography"
  | "reader-translate"
  | "refresh"
  | "add-feed"
  | "explore-feeds"
  | "rsshub-marketplace"
  | "new-folder"
  | "opml"
  | "open-settings"
  | "open-shortcuts"
  | "triage-run"
  | "triage-filter-all"
  | "triage-filter-pick"
  | "triage-filter-untriaged"
  | "triage-filter-low"
  | "triage-toggle-drawer"
  | "triage-rescue"
  | "triage-criteria";

interface Props {
  open: boolean;
  onClose: () => void;
  onAction: (action: CommandAction) => void;
  onNavigateFeed: (feed: Feed) => void;
  onNavigateArticle: (article: ArticleSummary) => void;
}

interface Item {
  id: string;
  group:
    | "action"
    | "savedView"
    | "feed"
    | "article"
    | "highlight"
    | "topic"
    | "tag"
    | "briefing";
  icon: IconName | null;
  feed?: Feed;
  label: string;
  hint?: string;
  /** Retrieval leg label for an article hit ("both"/"semantic"/"lexical"). */
  matchSource?: "both" | "semantic" | "lexical";
  similarityPct?: number | null;
  run: () => void;
}

const DSL_OPERATOR_RE =
  /(?:^|\s)-?(?:state|tag|feed|folder|has|saved|triage|score|type|author|site|domain):/i;
const INCOMPLETE_DSL_OPERATOR_RE =
  /(?:^|\s)-?(?:state|tag|feed|folder|has|saved|triage|score|type|author|site|domain):$/i;

function hasDslSyntax(query: string): boolean {
  return DSL_OPERATOR_RE.test(query);
}

function hasIncompleteDslOperator(query: string): boolean {
  return INCOMPLETE_DSL_OPERATOR_RE.test(query.trim());
}

/** Hybrid → exact → semantic, in the Tab / pill cycle order. */
const SEARCH_MODES: SearchMode[] = ["hybrid", "exact", "semantic"];

const EINK_COMMAND_KEYWORDS = [
  "eink",
  "e-ink",
  "paper",
  "carta",
  "墨水屏",
  "电子纸",
] as const;

export interface CommandActionDef {
  icon: IconName;
  labelKey: string;
  shortcutId?: ShortcutId;
  keys?: readonly ShortcutKeyToken[];
  action: CommandAction;
  keywords?: readonly string[];
  /** True when the action requires an open article in the Reader. */
  articleScoped?: boolean;
}

export const COMMAND_ACTIONS: readonly CommandActionDef[] = [
  {
    icon: "check-all",
    labelKey: "commandPalette.actionMarkAllRead",
    shortcutId: "mark-all-read",
    keys: ["Shift", "A"],
    action: "mark-all-read",
  },
  {
    icon: "globe",
    labelKey: "commandPalette.actionToggleTheme",
    shortcutId: "toggle-theme",
    keys: ["Shift", "D"],
    action: "toggle-theme",
  },
  {
    icon: "focus",
    labelKey: "commandPalette.actionToggleFocus",
    shortcutId: "focus-reading",
    keys: ["F"],
    action: "toggle-focus",
  },
  {
    icon: "sparkle",
    labelKey: "commandPalette.actionToggleAi",
    shortcutId: "ai-summary",
    keys: ["I"],
    action: "toggle-ai",
    articleScoped: true,
  },
  {
    icon: "volume",
    labelKey: "commandPalette.actionReadAloud",
    action: "reader-read-aloud",
    articleScoped: true,
  },
  {
    icon: "list",
    labelKey: "commandPalette.actionToggleOutline",
    action: "reader-outline",
    articleScoped: true,
  },
  {
    icon: "text",
    labelKey: "commandPalette.actionToggleTypography",
    action: "reader-typography",
    articleScoped: true,
  },
  {
    icon: "globe",
    labelKey: "commandPalette.actionToggleTranslate",
    action: "reader-translate",
    articleScoped: true,
  },
  {
    icon: "chat",
    labelKey: "commandPalette.actionToggleAiChat",
    shortcutId: "ai-chat",
    keys: ["Mod", "J"],
    action: "toggle-ai-chat",
  },
  {
    icon: "sparkle",
    labelKey: "commandPalette.actionOpenBriefing",
    action: "open-briefing",
  },
  {
    icon: "highlighter",
    labelKey: "commandPalette.actionOpenHighlights",
    action: "open-highlights",
  },
  {
    icon: "refresh",
    labelKey: "commandPalette.actionRefresh",
    shortcutId: "refresh-all",
    keys: ["Mod", "R"],
    action: "refresh",
  },
  {
    icon: "plus",
    labelKey: "commandPalette.actionAddFeed",
    shortcutId: "add-feed",
    keys: ["A"],
    action: "add-feed",
  },
  {
    icon: "globe",
    labelKey: "commandPalette.actionExploreFeeds",
    action: "explore-feeds",
  },
  {
    icon: "rss",
    labelKey: "commandPalette.actionRsshubMarketplace",
    action: "rsshub-marketplace",
  },
  {
    icon: "folder",
    labelKey: "commandPalette.actionNewFolder",
    action: "new-folder",
  },
  {
    icon: "open",
    labelKey: "commandPalette.actionOpml",
    action: "opml",
  },
  {
    icon: "settings",
    labelKey: "commandPalette.actionOpenSettings",
    shortcutId: "open-settings",
    keys: ["Mod", ","],
    action: "open-settings",
  },
  {
    icon: "command",
    labelKey: "commandPalette.actionKeyboardShortcuts",
    shortcutId: "keyboard-shortcuts",
    keys: ["?"],
    action: "open-shortcuts",
  },
  {
    icon: "sparkle",
    labelKey: "commandPalette.actionTriageRun",
    action: "triage-run",
  },
  {
    icon: "sparkle",
    labelKey: "commandPalette.actionTriageFilterAll",
    keys: ["Alt", "1"],
    action: "triage-filter-all",
  },
  {
    icon: "sparkle",
    labelKey: "commandPalette.actionTriageFilterPick",
    keys: ["Alt", "2"],
    action: "triage-filter-pick",
  },
  {
    icon: "sparkle",
    labelKey: "commandPalette.actionTriageFilterUntriaged",
    keys: ["Alt", "3"],
    action: "triage-filter-untriaged",
  },
  {
    icon: "sparkle",
    labelKey: "commandPalette.actionTriageFilterLow",
    keys: ["Alt", "4"],
    action: "triage-filter-low",
  },
  {
    icon: "sort",
    labelKey: "commandPalette.actionTriageToggleDrawer",
    shortcutId: "triage-drawer",
    keys: ["Alt", "D"],
    action: "triage-toggle-drawer",
  },
  {
    icon: "pin",
    labelKey: "commandPalette.actionTriageRescue",
    shortcutId: "triage-rescue",
    keys: ["Shift", "R"],
    action: "triage-rescue",
  },
  {
    icon: "settings",
    labelKey: "commandPalette.actionTriageCriteria",
    action: "triage-criteria",
    keywords: ["triage", "criteria", "profile", "revote", "分诊", "标准"],
  },
];

export default function CommandPalette({
  open,
  onClose,
  onAction,
  onNavigateFeed,
  onNavigateArticle,
}: Props) {
  const { t, i18n } = useTranslation();
  const kCopy = getKnowledgeCopy(i18n.language);
  // The "Toggle AI summary" action only does anything while an article is
  // open (its handler in App.tsx no-ops otherwise). Listing it unconditionally
  // would let the user pick a command that silently does nothing — so hide it
  // when there is no article to summarise.
  const hasArticle = useUi((s) => s.selectedArticleId != null);
  // Reader publishes these flags only while it is mounted and only for the
  // selected article. While it is unmounted (e.g. the briefing view),
  // App.handleCommand closes the briefing and dispatches the event after the
  // remount, so keep the commands available instead of filtering on a stale
  // snapshot.
  const readerCaps = useUi((s) => s.readerCapabilities);
  const readerCapsMatch = useUi(
    (s) =>
      s.readerCapabilities.mounted &&
      s.readerCapabilities.articleId === s.selectedArticleId,
  );
  const searchMode = useUi((s) => s.prefs.searchMode);
  const characterShortcutsMode = useUi((s) => s.prefs.characterShortcutsMode);
  const shortcutOverrides = useUi((s) => s.shortcutOverrides);
  const setPref = useUi((s) => s.setPref);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [category, setCategory] = useState<KnowledgeCategory>("all");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const cpRef = useRef<HTMLDivElement>(null);
  // True while the selection just moved by keyboard. Mouse hover also sets
  // `active`, but scrolling the list to a hovered row yanks content under
  // the cursor — and can land a different row under it, cascading more hover
  // events. So the scroll-into-view effect below only fires for keyboard nav.
  const keyboardNav = useRef(false);

  useFocusTrap(cpRef, open);

  useEffect(() => {
    if (!open) return;
    // Return focus to whatever was focused when the palette opened (the
    // ⌘K trigger lives nowhere in particular), so closing it doesn't drop
    // the user on <body>.
    const trigger = document.activeElement as HTMLElement | null;
    setQuery("");
    setDebounced("");
    setCategory("all");
    setActive(0);
    const id = setTimeout(() => inputRef.current?.focus(), 30);
    return () => {
      clearTimeout(id);
      trigger?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 180);
    return () => clearTimeout(t);
  }, [query]);

  const feeds = useQuery({
    queryKey: ["feeds"],
    queryFn: api.listFeeds,
    enabled: open,
  });

  const savedViews = useQuery({
    queryKey: ["saved-views"],
    queryFn: () =>
      typeof api.listSavedViews === "function"
        ? api.listSavedViews()
        : Promise.resolve([]),
    enabled: open,
  });

  const highlightsQuery = useQuery({
    queryKey: ["cp-highlights"],
    queryFn: safeListAllHighlights,
    enabled: open,
  });

  const topicsQuery = useQuery({
    queryKey: ["cp-topics"],
    queryFn: safeListTopics,
    enabled: open,
  });

  const tagsQuery = useQuery({
    queryKey: ["cp-tags"],
    queryFn: safeListTags,
    enabled: open,
  });

  const briefingsQuery = useQuery({
    queryKey: ["cp-briefings"],
    queryFn: safeAiListBriefings,
    enabled: open,
  });

  const isDslQuery = hasDslSyntax(debounced);
  const isIncompleteDsl = isDslQuery && hasIncompleteDslOperator(debounced);

  const articleResults = useQuery({
    queryKey: ["cp-search", debounced, searchMode],
    queryFn: () => api.searchArticlesHybrid(debounced, searchMode, 10),
    enabled: open && debounced.length > 0 && !isDslQuery,
  });

  const dslResults = useQuery({
    queryKey: ["cp-search-dsl", debounced],
    queryFn: () =>
      typeof api.searchArticlesDsl === "function"
        ? api.searchArticlesDsl(debounced, 10)
        : Promise.resolve([]),
    enabled: open && debounced.length > 0 && isDslQuery && !isIncompleteDsl,
  });

  // Lightweight index status for the footer strip; the model download itself
  // is managed in Settings → AI.
  const indexStatus = useQuery({
    queryKey: ["embedding-status"],
    queryFn: api.embeddingGetStatus,
    enabled: open,
    staleTime: 15_000,
    // The background indexer keeps making progress while the palette is open;
    // without polling the footer would stay at the count from opening it.
    refetchInterval: open ? 5_000 : false,
  });

  const cycleMode = () => {
    const index = SEARCH_MODES.indexOf(searchMode);
    setPref({ searchMode: SEARCH_MODES[(index + 1) % SEARCH_MODES.length] });
  };

  const openSemanticSettings = () => {
    onClose();
    dispatchOpenSettings("semantic");
  };

  const liveQuery = query.trim().toLowerCase();
  const debouncedLower = debounced.toLowerCase();
  const activeArticleFetching = isDslQuery
    ? !isIncompleteDsl && dslResults.isFetching
    : articleResults.isFetching;
  const activeArticleError = isDslQuery
    ? !isIncompleteDsl && dslResults.isError
    : articleResults.isError;
  const isArticleSearchPending =
    liveQuery.length > 0 &&
    (liveQuery !== debouncedLower || activeArticleFetching);
  const hasArticleSearchError =
    liveQuery.length > 0 && liveQuery === debouncedLower && activeArticleError;
  const showDslTypingHint =
    liveQuery.length > 0 && liveQuery === debouncedLower && isIncompleteDsl;

  const items: Item[] = useMemo(() => {
    const q = liveQuery;
    const rawTrimmed = query.trim();
    const out: Item[] = [];
    const includeAll = category === "all";
    const knowledgeLimit = includeAll ? 6 : 12;

    if (includeAll) {
      for (const a of COMMAND_ACTIONS) {
        // Skip article-scoped actions when nothing is open — they would no-op.
        if (a.articleScoped && !hasArticle) continue;
        // …and (when Reader is mounted for the selected article) the reader
        // actions whose precondition is currently false (web view, no outline,
        // or no translatable text) — those would also silently no-op.
        if (readerCapsMatch) {
          if (a.action === "reader-read-aloud" && !readerCaps.readAloud)
            continue;
          if (a.action === "reader-outline" && !readerCaps.outline) continue;
          if (a.action === "reader-translate" && !readerCaps.translate)
            continue;
        }
        const label = t(a.labelKey);
        if (
          q &&
          !label.toLowerCase().includes(q) &&
          !a.keywords?.some((kw) => kw.toLowerCase().includes(q))
        ) {
          continue;
        }
        const effectiveKeys = a.shortcutId
          ? getEffectiveShortcutKeys(a.shortcutId, {
              overrides: shortcutOverrides,
              characterShortcutsMode,
            })
          : (a.keys ?? null);
        out.push({
          id: `act-${a.action}`,
          group: "action",
          icon: a.icon,
          label,
          hint: effectiveKeys?.length ? formatShortcutKeys(effectiveKeys) : "",
          run: () => onAction(a.action),
        });
      }

      const einkLabel = t("eink.toolbarButton");
      if (
        !q ||
        einkLabel.toLowerCase().includes(q) ||
        EINK_COMMAND_KEYWORDS.some((kw) => kw.toLowerCase().includes(q))
      ) {
        out.push({
          id: "act-toggle-eink",
          group: "action",
          icon: "book-open",
          label: einkLabel,
          hint: "",
          run: () => useEinkMode.getState().toggleEnabled(),
        });
      }

      const lcdLabel = t("lcd.commandToggle");
      if (
        !q ||
        lcdLabel.toLowerCase().includes(q) ||
        ["lcd", "stn", "fstn", "reflective", "液晶"].some((kw) =>
          kw.toLowerCase().includes(q),
        )
      ) {
        out.push({
          id: "act-toggle-lcd",
          group: "action",
          icon: "book-open",
          label: lcdLabel,
          hint: "",
          run: () => useReflectiveLcd.getState().toggleEnabled(),
        });
      }
    }

    if (
      (includeAll || category === "article") &&
      rawTrimmed.length > 0 &&
      hasDslSyntax(rawTrimmed)
    ) {
      out.push({
        id: "act-save-smart-view",
        group: "action",
        icon: "sparkle",
        label: t("savedViews.saveCurrentQuery"),
        hint: rawTrimmed,
        run: () => {
          window.dispatchEvent(
            new CustomEvent("papr:open-saved-view-dialog", {
              detail: { queryText: rawTrimmed },
            }),
          );
        },
      });
    }

    if (includeAll) {
      const matchedSavedViews = (savedViews.data ?? [])
        .filter(
          (sv) =>
            !q ||
            sv.name.toLowerCase().includes(q) ||
            sv.queryText.toLowerCase().includes(q),
        )
        .slice(0, 6);
      for (const sv of matchedSavedViews) {
        out.push({
          id: `saved-view-${sv.id}`,
          group: "savedView",
          icon: "sparkle",
          label: sv.name,
          hint: sv.queryText,
          run: () =>
            useUi
              .getState()
              .select({ kind: "savedView", value: sv.id }, sv.name),
        });
      }

      const matchedFeeds = (feeds.data ?? [])
        .filter(
          (f) =>
            !q ||
            f.title.toLowerCase().includes(q) ||
            feedHost(f).toLowerCase().includes(q),
        )
        .slice(0, 6);
      for (const f of matchedFeeds) {
        out.push({
          id: `feed-${f.id}`,
          group: "feed",
          icon: null,
          feed: f,
          label: f.title,
          hint: feedHost(f),
          run: () => onNavigateFeed(f),
        });
      }
    }

    if ((includeAll || category === "article") && q && q === debouncedLower) {
      if (isDslQuery && !isIncompleteDsl) {
        for (const a of dslResults.data ?? []) {
          out.push({
            id: `article-${a.id}`,
            group: "article",
            icon: a.isStarred ? "star-fill" : "rss",
            label: a.title,
            hint: relTime(a.publishedAt),
            run: () => onNavigateArticle(a),
          });
        }
      } else if (!isDslQuery) {
        for (const hit of articleResults.data ?? []) {
          const a = hit.article;
          out.push({
            id: `article-${a.id}`,
            group: "article",
            icon: a.isStarred ? "star-fill" : "rss",
            label: a.title,
            hint: relTime(a.publishedAt),
            matchSource: hit.matchSource,
            similarityPct: hit.similarityPct,
            run: () => onNavigateArticle(a),
          });
        }
      }
    }

    if (includeAll || category === "highlight") {
      const matchedHighlights = filterHighlights(
        highlightsQuery.data ?? [],
        q,
        knowledgeLimit,
      );
      for (const hl of matchedHighlights) {
        out.push({
          id: `highlight-${hl.id}`,
          group: "highlight",
          icon: "highlighter",
          label: formatHighlightLabel(hl),
          hint: hl.articleTitle || relTime(hl.createdAt),
          run: () => useUi.getState().openHighlight(hl.articleId, hl.id),
        });
      }
    }

    if (includeAll || category === "topic") {
      const matchedTopics = filterTopics(
        topicsQuery.data ?? [],
        q,
        knowledgeLimit,
      );
      for (const topic of matchedTopics) {
        out.push({
          id: `topic-${topic.id}`,
          group: "topic",
          icon: "layers",
          label: topic.name,
          hint: kCopy.unreadCount(topic.unreadCount, topic.articleCount),
          run: () =>
            useUi
              .getState()
              .select({ kind: "topic", value: topic.id }, topic.name),
        });
      }
    }

    if (includeAll || category === "tag") {
      const matchedTags = filterTags(tagsQuery.data ?? [], q, knowledgeLimit);
      for (const tag of matchedTags) {
        out.push({
          id: `tag-${tag.id}`,
          group: "tag",
          icon: "tag",
          label: `#${tag.name}`,
          hint: kCopy.articleCount(tag.articleCount),
          run: () =>
            useUi.getState().select({ kind: "tag", value: tag.id }, tag.name),
        });
      }
    }

    if (includeAll || category === "briefing") {
      const matchedBriefings = filterBriefingsForPalette(
        briefingsQuery.data ?? [],
        q,
        knowledgeLimit,
      );
      for (const b of matchedBriefings) {
        out.push({
          id: `briefing-${b.id}`,
          group: "briefing",
          icon: "sparkle",
          label: b.title,
          hint: [b.scopeLabel, relTime(b.createdAt)]
            .filter(Boolean)
            .join(" · "),
          run: () => useUi.getState().openBriefing(b.id),
        });
      }
    }

    return out;
  }, [
    query,
    liveQuery,
    debouncedLower,
    category,
    isDslQuery,
    isIncompleteDsl,
    hasArticle,
    readerCaps,
    readerCapsMatch,
    shortcutOverrides,
    characterShortcutsMode,
    savedViews.data,
    feeds.data,
    articleResults.data,
    dslResults.data,
    highlightsQuery.data,
    topicsQuery.data,
    tagsQuery.data,
    briefingsQuery.data,
    onAction,
    onNavigateFeed,
    onNavigateArticle,
    kCopy,
    t,
  ]);

  useEffect(() => {
    if (active >= items.length) setActive(0);
  }, [items.length, active]);

  // A new query reselects the first row — reset `active` and scroll the list
  // back to the top so that row is visible (the `keyboardNav`-gated effect
  // below deliberately ignores this non-keyboard `active` reset).
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional liveQuery/category reset trigger
  useEffect(() => {
    setActive(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [liveQuery, category]);

  // Keep the keyboard-selected row visible when arrowing past the fold.
  // Skipped for mouse-driven selection changes — see `keyboardNav`.
  useEffect(() => {
    if (!keyboardNav.current) return;
    keyboardNav.current = false;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-cp-index="${active}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  // Hooks must run on every render — this component early-returns while
  // closed, so the backdrop-close props are built unconditionally up here
  // instead of inline at the JSX site (a conditional hook call would crash
  // React the moment `open` flips).
  const backdropProps = useBackdropClose(onClose);

  // The palette is a modal overlay: Escape must close the topmost overlay via
  // the shared LIFO stack (its React onKeyDown only covers focus inside it).
  useEffect(() => {
    if (!open) return;
    return registerOverlayEscape(onClose);
  }, [open, onClose]);

  if (!open) return null;

  const modeGroupLabelKey = "commandPalette.modeGroupLabel";
  const run = (it: Item) => {
    it.run();
    onClose();
  };

  const handleKey = (e: React.KeyboardEvent) => {
    if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      (e.key === "m" || e.key === "M" || e.code === "KeyM") &&
      !isComposingKey(e.nativeEvent)
    ) {
      // Alt+M cycles the retrieval mode without trapping standard Tab focus.
      e.preventDefault();
      cycleMode();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      keyboardNav.current = true;
      setActive((i) => (i + 1) % Math.max(items.length, 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      keyboardNav.current = true;
      setActive((i) => (i - 1 + items.length) % Math.max(items.length, 1));
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      // `isComposing` skips the Enter that only confirms an IME candidate
      // (CJK search input) — without it the first result fires mid-typing.
      e.preventDefault();
      const it = items[active];
      if (it) run(it);
    } else if (e.key === "Escape" && !isComposingKey(e.nativeEvent)) {
      // The same guard skips the Escape that only cancels an IME candidate
      // — closing the palette would drop the typed query.
      e.preventDefault();
      onClose();
    }
  };

  const failedKnowledgeSources: Array<{
    key: KnowledgeSourceKey;
    label: string;
    refetch: () => Promise<unknown>;
  }> = [];
  if (
    (category === "all" || category === "highlight") &&
    highlightsQuery.isError
  ) {
    failedKnowledgeSources.push({
      key: "highlights",
      label: kCopy.sources.highlights,
      refetch: () => highlightsQuery.refetch(),
    });
  }
  if ((category === "all" || category === "topic") && topicsQuery.isError) {
    failedKnowledgeSources.push({
      key: "topics",
      label: kCopy.sources.topics,
      refetch: () => topicsQuery.refetch(),
    });
  }
  if ((category === "all" || category === "tag") && tagsQuery.isError) {
    failedKnowledgeSources.push({
      key: "tags",
      label: kCopy.sources.tags,
      refetch: () => tagsQuery.refetch(),
    });
  }
  if (
    (category === "all" || category === "briefing") &&
    briefingsQuery.isError
  ) {
    failedKnowledgeSources.push({
      key: "briefings",
      label: kCopy.sources.briefings,
      refetch: () => briefingsQuery.refetch(),
    });
  }

  const retryArticleSearch = () => {
    if (isDslQuery) {
      void dslResults.refetch();
    } else {
      void articleResults.refetch();
    }
    inputRef.current?.focus();
  };

  const retryFailedKnowledgeSources = () => {
    for (const src of failedKnowledgeSources) {
      void src.refetch();
    }
    inputRef.current?.focus();
  };

  let flat = -1;
  const renderGroup = (key: Item["group"], title: string) => {
    const list = items.filter((i) => i.group === key);
    if (list.length === 0) return null;
    return (
      // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
      <div key={key} role="group" aria-label={title}>
        <div className="cp-group-title" aria-hidden="true">
          {title}
        </div>
        {list.map((it) => {
          flat++;
          const idx = flat;
          return (
            // biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption
            // biome-ignore lint/a11y/useFocusableInteractive: pre-existing accessibility pattern preserved during Biome adoption
            <div
              key={it.id}
              data-cp-index={idx}
              id={`cp-option-${idx}`}
              role="option"
              aria-selected={idx === active}
              className={`cp-item ${idx === active ? "active" : ""}`}
              onMouseEnter={() => setActive(idx)}
              onClick={() => run(it)}
            >
              <span className="cp-ico">
                {it.feed ? (
                  <FeedAvatar
                    title={it.feed.title}
                    faviconUrl={it.feed.faviconUrl}
                    seed={it.feed.id}
                  />
                ) : (
                  <Icon name={it.icon ?? "rss"} size={15} />
                )}
              </span>
              <span className="cp-label">{it.label}</span>
              {it.matchSource && (
                <span
                  className={`cp-hit-badge is-${it.matchSource}`}
                  title={t("commandPalette.groupArticles")}
                >
                  {it.matchSource === "both"
                    ? t("commandPalette.matchBoth", {
                        pct: it.similarityPct ?? 0,
                      })
                    : it.matchSource === "semantic"
                      ? t("commandPalette.matchSemantic", {
                          pct: it.similarityPct ?? 0,
                        })
                      : t("commandPalette.matchLexical")}
                </span>
              )}
              {it.hint && <span className="cp-hint">{it.hint}</span>}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div
      className="cp-backdrop"
      data-papr-overlay="modal"
      data-papr-overlay-id="command-palette"
      {...backdropProps}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */}
      <div
        className="cp"
        role="dialog"
        aria-modal="true"
        aria-label={t("commandPalette.dialogLabel")}
        ref={cpRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cp-input">
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKey}
            placeholder={t("commandPalette.searchPlaceholder")}
            aria-label={t("commandPalette.searchPlaceholder")}
            {...NO_AUTOCORRECT}
            role="combobox"
            aria-expanded={items.length > 0}
            aria-controls="cp-listbox"
            aria-activedescendant={
              items.length > 0 ? `cp-option-${active}` : undefined
            }
            aria-autocomplete="list"
          />
          {/* biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption */}
          <div
            className="cp-mode-tabs"
            role="group"
            aria-label={t(modeGroupLabelKey, {
              defaultValue: "Search mode",
            })}
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              const buttons = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>(
                  "button.cp-mode-tab",
                ),
              );
              const currentIdx = buttons.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              if (currentIdx === -1 || buttons.length === 0) return;
              e.preventDefault();
              const delta = e.key === "ArrowRight" ? 1 : -1;
              const nextIdx =
                (currentIdx + delta + buttons.length) % buttons.length;
              buttons[nextIdx]?.focus();
              const nextMode = SEARCH_MODES[nextIdx];
              if (nextMode) setPref({ searchMode: nextMode });
            }}
          >
            {SEARCH_MODES.map((mode) => (
              <button
                key={mode}
                type="button"
                className={`cp-mode-tab ${searchMode === mode ? "on" : ""}`}
                aria-pressed={searchMode === mode}
                onClick={() => setPref({ searchMode: mode })}
              >
                {t(
                  `commandPalette.mode${mode[0].toUpperCase()}${mode.slice(1)}`,
                )}
              </button>
            ))}
          </div>
          <span className="cp-esc">ESC</span>
        </div>
        <div className="cp-category-bar">
          {/* biome-ignore lint/a11y/useSemanticElements: segmented filter pills follow CommandPalette mode-tabs pattern */}
          <div
            className="cp-category-pills"
            role="group"
            aria-label={kCopy.filterGroupLabel}
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              const buttons = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>(
                  "button.cp-category-pill",
                ),
              );
              const currentIdx = buttons.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              if (currentIdx === -1 || buttons.length === 0) return;
              e.preventDefault();
              const delta = e.key === "ArrowRight" ? 1 : -1;
              const nextIdx =
                (currentIdx + delta + buttons.length) % buttons.length;
              buttons[nextIdx]?.focus();
              const nextCat = KNOWLEDGE_CATEGORIES[nextIdx];
              if (nextCat) setCategory(nextCat);
            }}
          >
            {KNOWLEDGE_CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                className={`cp-category-pill ${category === cat ? "on" : ""}`}
                aria-pressed={category === cat}
                onClick={() => {
                  setCategory(cat);
                  inputRef.current?.focus();
                }}
              >
                {kCopy.categories[cat]}
              </button>
            ))}
          </div>
        </div>
        <div className="cp-list" ref={listRef}>
          <div
            id="cp-listbox"
            role="listbox"
            aria-label={t("commandPalette.dialogLabel")}
          >
            {items.length > 0 && (
              <>
                {renderGroup("action", t("commandPalette.groupActions"))}
                {renderGroup("savedView", t("savedViews.sectionTitle"))}
                {renderGroup("feed", t("commandPalette.groupFeeds"))}
                {renderGroup("article", t("commandPalette.groupArticles"))}
                {renderGroup("highlight", kCopy.groups.highlight)}
                {renderGroup("topic", kCopy.groups.topic)}
                {renderGroup("tag", kCopy.groups.tag)}
                {renderGroup("briefing", kCopy.groups.briefing)}
              </>
            )}
          </div>
          {items.length === 0 ? (
            <div className="cp-empty">
              {isArticleSearchPending ? (
                <span role="status" aria-live="polite">
                  {t("commandPalette.searching")}
                </span>
              ) : showDslTypingHint ? (
                <span role="status" aria-live="polite">
                  {t("savedViews.queryHint")}
                </span>
              ) : hasArticleSearchError ? (
                <>
                  <span role="status" aria-live="polite">
                    {t("commandPalette.searchError")}
                  </span>{" "}
                  <button
                    type="button"
                    className="s-btn"
                    onClick={retryArticleSearch}
                  >
                    {t("common.retry")}
                  </button>
                </>
              ) : searchMode === "semantic" &&
                indexStatus.data &&
                !indexStatus.data.modelReady ? (
                <span role="status" aria-live="polite">
                  {t("commandPalette.semanticNeedsModel")}
                </span>
              ) : searchMode === "semantic" ? (
                <span role="status" aria-live="polite">
                  {t("commandPalette.semanticEmpty")}
                </span>
              ) : (
                <span role="status" aria-live="polite">
                  {t("commandPalette.noResults")}
                </span>
              )}
            </div>
          ) : (
            <>
              {isArticleSearchPending && (
                <div className="cp-notice" role="status" aria-live="polite">
                  {t("commandPalette.searching")}
                </div>
              )}
              {!isArticleSearchPending && showDslTypingHint && (
                <div className="cp-notice" role="status" aria-live="polite">
                  {t("savedViews.queryHint")}
                </div>
              )}
              {/* The article search failing must not be masked just because an
                  action or feed still matched the query — `items.length` would
                  then be non-zero and the empty-state error branch above never
                  shows. Surface the failure as a trailing notice instead, so a
                  partial result list still tells the user article search broke
                  rather than silently omitting matches. */}
              {!isArticleSearchPending && hasArticleSearchError && (
                <div className="cp-notice">
                  <Icon name="alert" size={13} />
                  <span role="status" aria-live="polite">
                    {t("commandPalette.searchError")}
                  </span>
                  <button
                    type="button"
                    className="s-btn"
                    onClick={retryArticleSearch}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              )}
            </>
          )}
          {failedKnowledgeSources.length > 0 && (
            <div className="cp-notice cp-source-error">
              <Icon name="alert" size={13} />
              <span role="status" aria-live="polite">
                {kCopy.partialErrorPrefix}
                {failedKnowledgeSources.map((s) => s.label).join(", ")}
              </span>
              <button
                type="button"
                className="s-btn"
                onClick={retryFailedKnowledgeSources}
              >
                {kCopy.retry}
              </button>
            </div>
          )}
        </div>
        {indexStatus.data && (
          <div className="cp-index-footer">
            {indexStatus.data.downloading ? (
              <span>
                <Icon name="sparkle" size={12} />
                {t("commandPalette.indexProgress", {
                  pct: Math.round(indexStatus.data.downloadPct),
                })}
              </span>
            ) : indexStatus.data.modelReady ? (
              <span>
                <Icon name="sparkle" size={12} />
                {t("commandPalette.indexReady", {
                  indexed: indexStatus.data.indexedCount,
                  total: indexStatus.data.totalEligible,
                })}
              </span>
            ) : (
              <button
                type="button"
                className="cp-enable-semantic"
                onClick={openSemanticSettings}
              >
                {t("commandPalette.indexEnableCta")}
              </button>
            )}
          </div>
        )}
        <div className="cp-footer">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> {t("commandPalette.footerSelect")}
          </span>
          <span>
            <kbd>⏎</kbd> {t("commandPalette.footerOpen")}
          </span>
          <span>
            <kbd>esc</kbd> {t("commandPalette.footerClose")}
          </span>
          <div className="u-flex-1" />
          <span>{t("commandPalette.footerHint")}</span>
        </div>
      </div>
    </div>
  );
}

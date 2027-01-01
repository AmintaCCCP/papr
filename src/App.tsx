import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "./api";
import type { AddSourceTab } from "./components/AddFeedDialog";
import ArticleList from "./components/ArticleList";
import BudgetGuardBanner from "./components/BudgetGuardBanner";
import type { CommandAction } from "./components/CommandPalette";
import EinkOverlay from "./components/EinkOverlay";
import { ErrorBoundary } from "./components/ErrorBoundary";
import Icon from "./components/Icon";
import PlatformAuthBanner from "./components/PlatformAuthBanner";
import Reader from "./components/Reader";
import ReflectiveLcdOverlay from "./components/ReflectiveLcdOverlay";
import ResizeHandle from "./components/ResizeHandle";
import Sidebar from "./components/Sidebar";
import { initEinkMode } from "./einkMode";
import { useArticleActions } from "./hooks/articleActions";
import { initReflectiveLcd } from "./reflectiveLcd";
import "./einkMode.css";
import { pushMarkReadUndoToast } from "./lib/bulkUndo";
import { readCurrentItems } from "./lib/currentList";
import { isComposingKey } from "./lib/ime";
import { hasActiveOverlay, isOverlayOpen } from "./lib/overlay";
import { isSafeWebUrl } from "./lib/safeUrl";
import {
  resolveSettingsSection,
  SETTINGS_OPEN_EVENT,
  type SettingsSectionId,
} from "./lib/settingsNav";
import {
  formatShortcutKeys,
  getEffectiveShortcutKeys,
  isEditableTarget,
  matchesShortcut,
  type ShortcutId,
} from "./lib/shortcuts";
import { usePlayer } from "./player";
import {
  setPodcastAsrQueryClient,
  subscribePodcastAsrProgress,
} from "./podcastAsr";
import type { ResolvedMode } from "./store";
import {
  PANEL_BOUNDS,
  READER_FONTS,
  resolveMode,
  resolveReaderFontStack,
  systemPrefersDark,
  useUi,
} from "./store";
import { getThemePreset } from "./themes";
import { reportError, toast as toastApi, useToasts } from "./toast";
import type { ArticleQuery, ArticleSummary, Feed } from "./types";

const AddFeedDialog = lazy(() => import("./components/AddFeedDialog"));
const AIBriefingView = lazy(() => import("./components/AIBriefingView"));
const AIChatPanel = lazy(() => import("./components/AIChatPanel"));
const CommandPalette = lazy(() => import("./components/CommandPalette"));
const EditFeedDialog = lazy(() => import("./components/EditFeedDialog"));
const FeedHealthDialog = lazy(() => import("./components/FeedHealthDialog"));
const HighlightsView = lazy(() => import("./components/HighlightsView"));
const PlayerBar = lazy(() => import("./components/PlayerBar"));
const PromptDialog = lazy(() => import("./components/PromptDialog"));
const ReadingAnalyticsDialog = lazy(
  () => import("./components/ReadingAnalyticsDialog"),
);
const SettingsDialog = lazy(() => import("./components/SettingsDialog"));
const ShortcutsOverlay = lazy(() => import("./components/ShortcutsOverlay"));
const TriageCriteriaDialog = lazy(
  () => import("./components/TriageCriteriaDialog"),
);
const WelcomeCanvas = lazy(() => import("./components/WelcomeCanvas"));

// "#RRGGBB" → [r, g, b]. Used to hand the native backing colour to the
// set_native_backing command, which paints macOS surfaces the JS setters miss.
function hexRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

export default function App() {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const palette = useUi((s) => s.palette);
  const mode = useUi((s) => s.mode);
  const density = useUi((s) => s.density);
  // OS colour scheme, tracked live so `mode: "system"` follows it without a
  // restart. Only matters while `mode === "system"`, but the listener is cheap
  // and always mounted so a switch to System takes effect immediately.
  const [systemDark, setSystemDark] = useState(systemPrefersDark);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = () => setSystemDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  // The concrete light/dark actually applied: `mode` unless it's "system", in
  // which case the OS decides.
  const effectiveMode: ResolvedMode =
    mode === "system" ? (systemDark ? "dark" : "light") : mode;
  const readerFont = useUi((s) => s.readerFont);
  const readerFontCustomized = useUi((s) => s.readerFontCustomized);
  const readerCustomFont = useUi((s) => s.readerCustomFont);
  const readerSize = useUi((s) => s.readerSize);
  const readerLeading = useUi((s) => s.readerLeading);
  const readerLeadingCustomized = useUi((s) => s.readerLeadingCustomized);
  const readerWidth = useUi((s) => s.readerWidth);
  const readerParagraphGap = useUi((s) => s.readerParagraphGap);
  const readerLetterSpacing = useUi((s) => s.readerLetterSpacing);
  const readerAlign = useUi((s) => s.readerAlign);
  const aiChatOpen = useUi((s) => s.aiChatOpen);
  const setAiChatOpen = useUi((s) => s.setAiChatOpen);
  // First-open latch: defer loading the AIChatPanel chunk until first open,
  // then keep it mounted across subsequent toggles so chat state stays in memory.
  const [aiChatMounted, setAiChatMounted] = useState(aiChatOpen);
  if (aiChatOpen && !aiChatMounted) {
    setAiChatMounted(true);
  }
  const briefingOpen = useUi((s) => s.briefingOpen);
  const highlightsOpen = useUi((s) => s.highlightsOpen);
  const highlightsRevision = useUi((s) => s.highlightsRevision);
  const feedsQuery = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const isZeroFeed = feedsQuery.isSuccess && feedsQuery.data.length === 0;
  const reduceMotion = useUi((s) => s.prefs.reduceMotion);
  const focusMode = useUi((s) => s.focusMode);
  const customCss = useUi((s) => s.customCss);
  const customCssEnabled = useUi((s) => s.customCssEnabled);

  const [refreshing, setRefreshing] = useState(false);
  const [cpOpen, setCpOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [settings, setSettings] = useState<{
    open: boolean;
    section?: SettingsSectionId;
  }>({
    open: false,
  });
  const [addSource, setAddSource] = useState<{
    open: boolean;
    tab?: AddSourceTab;
  }>({ open: false });
  // Feed URL handed over by a `papr://subscribe` deep link (browser extension).
  const [addFeedUrl, setAddFeedUrl] = useState<string | undefined>(undefined);
  const [newFolder, setNewFolder] = useState(false);
  // The sidebar's feed-edit dialog (URL + per-feed settings). Owned here — not
  // in the Sidebar — so its open state joins the modal mirror below and the
  // reader's floating webview hides while it is up.
  const [editFeed, setEditFeed] = useState<Feed | null>(null);
  const [feedHealthOpen, setFeedHealthOpen] = useState(false);
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const [triageCriteriaOpen, setTriageCriteriaOpen] = useState(false);
  const triageCriteriaRafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (triageCriteriaRafRef.current !== null) {
        cancelAnimationFrame(triageCriteriaRafRef.current);
        triageCriteriaRafRef.current = null;
      }
    };
  }, []);

  // Mirror "any covering modal is open" into the store. The reader's
  // original-page view is a native child webview that floats above the whole
  // DOM, so it would occlude a dialog opened over the reader (issue #54). The
  // reader watches this flag and tears the view down while a modal is up.
  const setModalOpen = useUi((s) => s.setModalOpen);
  const topicModalCount = useUi((s) => s.topicModalCount);
  useEffect(() => {
    setModalOpen(
      cpOpen ||
        shortcutsOpen ||
        settings.open ||
        addSource.open ||
        newFolder ||
        !!editFeed ||
        feedHealthOpen ||
        analyticsOpen ||
        triageCriteriaOpen ||
        topicModalCount > 0,
    );
  }, [
    cpOpen,
    shortcutsOpen,
    settings.open,
    addSource.open,
    newFolder,
    editFeed,
    feedHealthOpen,
    analyticsOpen,
    triageCriteriaOpen,
    topicModalCount,
    setModalOpen,
  ]);

  // ── apply appearance to the document root ──
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.palette = palette;
    root.dataset.mode = effectiveMode;
    root.dataset.density = density;
    // Keep the backend's pre-paint copy on the *resolved* mode, so an OS scheme
    // change while running (mode: "system") is reflected on the next launch too.
    api.setSetting("mode", effectiveMode).catch(() => {});
    const preset = getThemePreset(palette);
    const a = preset.accents[effectiveMode];
    root.style.setProperty("--accent", a.accent);
    root.style.setProperty("--accent-soft", a.soft);
    root.style.setProperty("--accent-ink", a.ink);
    // Keep the native window backing on the themed reader colour. The webview is
    // non-opaque on macOS (see backing.rs), so a live resize exposes the NSWindow
    // background in the strip the webview hasn't repainted yet — use --reader so
    // that strip blends with the reader pane it sits next to. (On Win/Linux the
    // webview is opaque, so setBackgroundColor here mainly covers their own
    // resize/overscroll; harmless on macOS where it's the NSWindow colour.)
    const backing = preset.backing[effectiveMode];
    getCurrentWindow()
      .setBackgroundColor(backing)
      .catch(() => {});
    getCurrentWebview()
      .setBackgroundColor(backing)
      .catch(() => {});
    // macOS only: the calls above can't reach `underPageBackgroundColor`, the
    // overscroll/resize *gutter* that otherwise stays stuck on the light config
    // colour and flashes white at a fast-resize edge. set_native_backing pins it
    // (plus drawsBackground + NSWindow) in one shot; a no-op off macOS.
    const [r, g, b] = hexRgb(backing);
    invoke("set_native_backing", { r, g, b }).catch(() => {});
  }, [palette, effectiveMode, density]);

  // ── dismiss the boot splash once the app shell has mounted ──
  useEffect(() => {
    const el = document.getElementById("app-loading");
    if (!el) return;
    el.classList.add("hide");
    const timer = window.setTimeout(() => el.remove(), 360);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.reduceMotion = String(reduceMotion);
  }, [reduceMotion]);

  useEffect(() => {
    initEinkMode();
    initReflectiveLcd();
  }, []);

  // ── live custom CSS injection (with ?safeCss=1 recovery bypass) ──
  useEffect(() => {
    const STYLE_ID = "papr-custom-css";
    const safeMode =
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("safeCss") === "1";
    const activeCss = !safeMode && customCssEnabled ? customCss.trim() : "";
    const existing = document.getElementById(STYLE_ID);

    if (!activeCss) {
      existing?.remove();
      return;
    }

    const styleEl =
      existing instanceof HTMLStyleElement
        ? existing
        : document.createElement("style");
    styleEl.id = STYLE_ID;
    styleEl.textContent = activeCss;
    if (!styleEl.isConnected) {
      document.head.appendChild(styleEl);
    }
  }, [customCss, customCssEnabled]);

  // Apply the startup view preference once, on first mount.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const { startupView, hideReadOnStartup } = useUi.getState().prefs;
    // Smart-view header labels in the *current* UI language. Smart-view
    // selections persist a translated label into `lastView`; re-deriving it
    // here keeps the header correct after a language switch (a feed/folder/tag
    // label is a proper name, so that case keeps the persisted value).
    const labels: Record<string, string> = {
      all: t("smart.all"),
      unread: t("smart.unread"),
      starred: t("smart.starred"),
      readLater: t("smart.readLater"),
      aiDedup: t("smart.aiDedup"),
    };
    if (startupView !== "last" && labels[startupView]) {
      useUi
        .getState()
        .select({ kind: startupView } as ArticleQuery, labels[startupView]);
    } else if (startupView === "last") {
      // Restore the view that was open when the app last closed.
      try {
        const raw = localStorage.getItem("lastView");
        if (raw) {
          const saved = JSON.parse(raw) as {
            query?: ArticleQuery;
            label?: string;
          };
          if (saved.query?.kind) {
            // The persisted label was captured in whatever language was
            // active when the view was last selected — for a smart view it
            // would now be stale if the user has since changed languages, so
            // re-translate it from the current locale.
            const label = labels[saved.query.kind] ?? saved.label ?? "";
            useUi.getState().select(saved.query, label);
          }
        }
      } catch {
        /* ignore a corrupt persisted value */
      }
    }
    if (hideReadOnStartup && !useUi.getState().unreadOnly) {
      useUi.getState().toggleUnreadOnly();
    }
  }, []);

  useEffect(() => {
    const root = document.documentElement.style;
    const preset = getThemePreset(palette);
    const effectiveFont =
      !readerFontCustomized && preset.recommendedTypography?.readerFont
        ? preset.recommendedTypography.readerFont
        : readerFont;
    const effectiveLeading =
      !readerLeadingCustomized && preset.recommendedTypography?.readerLeading
        ? preset.recommendedTypography.readerLeading
        : readerLeading;
    const font = READER_FONTS[effectiveFont];
    root.setProperty(
      "--reader-font",
      resolveReaderFontStack(effectiveFont, readerCustomFont),
    );
    root.setProperty("--reader-font-adjust", font.adjust);
    root.setProperty("--reader-size", `${readerSize}px`);
    root.setProperty("--reader-leading", String(effectiveLeading / 100));
    root.setProperty("--reader-width", `${readerWidth}px`);
    root.setProperty(
      "--reader-paragraph-gap",
      `${(readerParagraphGap / 100).toFixed(2)}em`,
    );
    root.setProperty(
      "--reader-letter-spacing",
      `${(readerLetterSpacing / 1000).toFixed(3)}em`,
    );
    root.setProperty("--reader-align", readerAlign);
    root.setProperty(
      "--reader-hyphens",
      readerAlign === "justify" ? "auto" : "manual",
    );
  }, [
    palette,
    readerFont,
    readerFontCustomized,
    readerCustomFont,
    readerSize,
    readerLeading,
    readerLeadingCustomized,
    readerWidth,
    readerParagraphGap,
    readerLetterSpacing,
    readerAlign,
  ]);

  // ── apply the draggable pane widths as the grid CSS variables ──
  // Applied once on mount and kept synced via `useUi.subscribe` outside React
  // state so pointer drags and programmatic `setPanel` calls never re-render
  // `App` or its workspace panes.
  useEffect(() => {
    const root = document.documentElement.style;
    const init = useUi.getState();
    root.setProperty("--col-sidebar", `${init.sidebarWidth}px`);
    root.setProperty("--col-list", `${init.listWidth}px`);
    root.setProperty("--col-ai-chat", `${init.aiChatWidth}px`);

    return useUi.subscribe((state, prev) => {
      if (state.sidebarWidth !== prev.sidebarWidth) {
        root.setProperty("--col-sidebar", `${state.sidebarWidth}px`);
      }
      if (state.listWidth !== prev.listWidth) {
        root.setProperty("--col-list", `${state.listWidth}px`);
      }
      if (state.aiChatWidth !== prev.aiChatWidth) {
        root.setProperty("--col-ai-chat", `${state.aiChatWidth}px`);
      }
    });
  }, []);

  // ── toast ──
  // The store owns the queue; ToastHost owns the dwell timer and live region.
  const showToast = toastApi.show;

  // Article-action failures route to an error toast, not a silent default one.
  const actions = useArticleActions(toastApi.error);

  // ── background refresh events from the Rust scheduler & mobile web client ──
  // Feeds / counts refresh immediately (live sidebar numbers are harmless),
  // but the visible article list is NOT refetched here: the user may be parked
  // on it mid-read, and a refetch would drop rows out from under them — with
  // "unread only" on, the article they just opened goes read and vanishes,
  // losing their place. Those events queue behind `pendingListRefresh`
  // instead; ArticleList drains the backlog when the list context changes
  // (feed / folder / tag / filter / sort / anchor), i.e. once the user has
  // left the list that was being protected. User-initiated refreshes (⌘R,
  // mark-all-read) still refetch immediately — explicit intent.
  useEffect(() => {
    // A refresh emits `feeds-updated` every few seconds for as long as its
    // slower legs run, so invalidate once per burst instead of once per event;
    // otherwise the sidebar refetched its whole query set for minutes.
    const invalidateSidebarCounts = () => {
      qc.invalidateQueries({ queryKey: ["feeds"] });
      qc.invalidateQueries({ queryKey: ["folders"] });
      qc.invalidateQueries({ queryKey: ["counts"] });
      qc.invalidateQueries({ queryKey: ["tags"] });
    };
    // Topic lanes follow `feeds-updated` through Sidebar's own listener (the
    // single owner of those keys); `mobile-sync` has no such listener, so
    // that path invalidates them here.
    const invalidateTopics = () => {
      qc.invalidateQueries({ queryKey: ["topics"] });
      qc.invalidateQueries({ queryKey: ["topic-articles"] });
      qc.invalidateQueries({ queryKey: ["article-topics"] });
    };
    let disposed = false;
    let flush: number | null = null;
    const scheduleRefresh = () => {
      // Record the pending list refresh at once: a navigation in the next
      // 500 ms must see the flag, and no later timer tick can re-trigger the
      // list's effect for it. Only the query invalidation is coalesced.
      useUi.getState().markListRefreshPending();
      if (flush != null) return;
      flush = window.setTimeout(() => {
        flush = null;
        if (disposed) return;
        invalidateSidebarCounts();
      }, 500);
    };
    const unlisteners: Array<() => void> = [];
    const register = (p: Promise<() => void>) => {
      void p
        .then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        })
        .catch(() => {});
    };

    register(listen("feeds-updated", scheduleRefresh));
    register(
      listen("mobile-sync", () => {
        if (disposed) return;
        if (flush != null) {
          window.clearTimeout(flush);
          flush = null;
        }
        invalidateSidebarCounts();
        invalidateTopics();
        useUi.getState().markListRefreshPending();
        qc.invalidateQueries({ queryKey: ["article"] });
        qc.invalidateQueries({ queryKey: ["cp-search"] });
      }),
    );
    return () => {
      disposed = true;
      if (flush != null) window.clearTimeout(flush);
      for (const fn of unlisteners) fn();
    };
  }, [qc]);

  // ── podcast ASR global progress & QueryClient binding ──
  useEffect(() => {
    setPodcastAsrQueryClient(qc);
    const unsubscribe = subscribePodcastAsrProgress();
    return () => {
      unsubscribe();
      setPodcastAsrQueryClient(null);
    };
  }, [qc]);

  // ── "Settings…" from the menu-bar tray & briefing notification deep-link ──
  useEffect(() => {
    const un = listen("tray-open-settings", () => setSettings({ open: true }));
    const unBriefing = listen<{ briefingId?: number | null }>(
      "open-briefing",
      (ev) => {
        useUi.getState().openBriefing(ev.payload?.briefingId ?? null);
      },
    );
    return () => {
      un.then((f) => f());
      unBriefing.then((f) => f());
    };
  }, []);

  // ── papr://subscribe deep links from the browser extension (F6) ──
  useEffect(() => {
    const un = listen<string>("deep-link-subscribe", (e) => {
      setAddFeedUrl(e.payload);
      setAddSource({ open: true, tab: "feed" });
    });
    // A cold-start link arrives during the backend's `setup()` — before this
    // listener exists — so the `emit` above is dropped. The backend buffers
    // that URL; drain it once on mount so a launch-by-deep-link still opens
    // the Add-feed dialog.
    api
      .takePendingDeepLink()
      .then((url) => {
        if (url) {
          setAddFeedUrl(url);
          setAddSource({ open: true, tab: "feed" });
        }
      })
      .catch(() => {});
    return () => {
      un.then((f) => f());
    };
  }, []);

  // ── papr://clip deep links from the browser extension or OS ──
  useEffect(() => {
    const runClip = (rawUrl: string) => {
      const url = rawUrl.trim();
      if (!url) return;
      toastApi.show(t("clip.clippingToast"));
      api
        .clipUrl(url)
        .then((res) => {
          qc.invalidateQueries({ queryKey: ["articles"] });
          qc.invalidateQueries({ queryKey: ["counts"] });
          qc.invalidateQueries({ queryKey: ["feeds"] });
          if (res.isFallbackBookmark) {
            toastApi.show(t("clip.savedBookmarkToast", { title: res.title }));
          } else if (res.alreadyExisted) {
            toastApi.show(t("clip.updatedToast", { title: res.title }));
          } else {
            toastApi.show(t("clip.savedToast", { title: res.title }));
          }
        })
        .catch(reportError);
    };

    const un = listen<string>("deep-link-clip", (e) => {
      runClip(e.payload);
    });
    if (typeof api.takePendingClipLink === "function") {
      api
        .takePendingClipLink()
        .then((url) => {
          if (url) runClip(url);
        })
        .catch(() => {});
    }
    return () => {
      un.then((f) => f());
    };
  }, [qc, t]);

  // ── Window drag-and-drop for local documents (.md/.txt/.epub/.pdf) ──
  useEffect(() => {
    const webview = getCurrentWebview();
    if (typeof webview?.onDragDropEvent !== "function") return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    const SUPPORTED_EXTS = /\.(md|markdown|txt|epub|pdf)$/i;
    webview
      .onDragDropEvent((event) => {
        if (event.payload.type !== "drop") return;
        const paths = event.payload.paths.filter((p) => SUPPORTED_EXTS.test(p));
        if (paths.length === 0) return;
        api
          .importLocalDocuments(paths)
          .then((results) => {
            qc.invalidateQueries({ queryKey: ["feeds"] });
            qc.invalidateQueries({ queryKey: ["articles"] });
            qc.invalidateQueries({ queryKey: ["counts"] });
            const ok = results.filter((r) => !r.error).length;
            const failed = results.length - ok;
            if (ok > 0 && failed === 0) {
              toastApi.show(t("localDocs.importedToast", { count: ok }));
            } else if (ok > 0) {
              toastApi.show(
                t("localDocs.importedPartialToast", { ok, failed }),
              );
            } else if (failed > 0) {
              toastApi.error(
                results[0]?.error || t("localDocs.importFailedToast"),
              );
            }
          })
          .catch(reportError);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [qc, t]);

  // ── Auto-update: one quiet check shortly after launch ──
  // Delayed so it doesn't compete with the first feed refresh for bandwidth;
  // `silent` keeps a missing release feed (or a dev build) from raising noise.
  useEffect(() => {
    const id = window.setTimeout(() => {
      void import("./lib/updater").then(({ checkForUpdates }) =>
        checkForUpdates({ silent: true }),
      );
    }, 4000);
    return () => window.clearTimeout(id);
  }, []);

  // A ref — not the `refreshing` state — is the concurrency guard: it must be
  // read-and-set synchronously, and the kick-off has side effects (a network
  // refresh, a toast). A setState updater must stay pure; React invokes it
  // twice under StrictMode, which previously fired the refresh twice in dev.
  // `refreshing` state is kept purely to drive the sidebar spinner.
  const refreshingRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  const doRefresh = useCallback(
    (scope?: { feedId?: number; folderId?: number }) => {
      if (refreshingRef.current) return;
      refreshingRef.current = true;
      setRefreshing(true);
      showToast(
        scope?.feedId != null
          ? t("app.refreshingFeed")
          : scope?.folderId != null
            ? t("app.refreshingFolder")
            : t("app.refreshing"),
      );
      api
        .refreshFeeds(undefined, scope)
        .then((n) => {
          // Refresh only the caches a feed fetch can actually change — a bare
          // `invalidateQueries()` would also refetch unrelated queries (rules,
          // FreshRSS status, the open feed-discovery search).
          actions.refreshAfterFetch();
          showToast(
            n > 0 ? t("app.foundNew", { count: n }) : t("app.upToDate"),
          );
        })
        .catch(reportError)
        .finally(() => {
          refreshingRef.current = false;
          setRefreshing(false);
        });
    },
    [actions, showToast, t],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  const markAllRead = useCallback(async () => {
    try {
      const changedIds = await api.markAllRead(useUi.getState().query);
      actions.refreshAfterBulk();
      if (changedIds.length > 0) {
        pushMarkReadUndoToast({
          text: t("app.markedRead", { count: changedIds.length }),
          changedIds,
          onAfterRestore: actions.refreshAfterBulk,
        });
      } else {
        showToast(t("app.nothingToMark"));
      }
    } catch (e) {
      reportError(e);
    }
  }, [actions, showToast, t]);

  const openSettings = useCallback(
    (section?: string) =>
      setSettings({
        open: true,
        section:
          section !== undefined ? resolveSettingsSection(section) : undefined,
      }),
    [],
  );
  const closeSettings = useCallback(() => setSettings({ open: false }), []);
  const openAddSource = useCallback(
    (tab: AddSourceTab = "feed") => setAddSource({ open: true, tab }),
    [],
  );
  const handleAddFeed = useCallback(
    () => openAddSource("feed"),
    [openAddSource],
  );
  const handleExplore = useCallback(
    () => openAddSource("explore"),
    [openAddSource],
  );
  const handleSearchClick = useCallback(() => setCpOpen(true), []);
  const handleEditFeed = useCallback((feed: Feed) => setEditFeed(feed), []);
  const handleOpenFeedHealth = useCallback(() => setFeedHealthOpen(true), []);
  const handleOpenAnalytics = useCallback(() => setAnalyticsOpen(true), []);
  const handleCloseAiChat = useCallback(
    () => setAiChatOpen(false),
    [setAiChatOpen],
  );
  const getSidebarWidth = useCallback(() => useUi.getState().sidebarWidth, []);
  const commitSidebarWidth = useCallback(
    (w: number) => useUi.getState().setPanel({ sidebarWidth: w }),
    [],
  );
  const getListWidth = useCallback(() => useUi.getState().listWidth, []);
  const commitListWidth = useCallback(
    (w: number) => useUi.getState().setPanel({ listWidth: w }),
    [],
  );

  // The rescue toast's "track as topic" CTA asks PR-04 for topic swimlanes.
  // Until that ships, fall back to a plain tag so the button is never dead.
  useEffect(() => {
    const onCreateTopic = (e: Event) => {
      if (e.defaultPrevented) return;
      const detail = (e as CustomEvent<{ tag?: string; articleId?: number }>)
        .detail;
      const tag = detail?.tag?.trim();
      if (!tag) return;
      e.preventDefault();
      const articleId = detail?.articleId ?? useUi.getState().selectedArticleId;
      void (async () => {
        try {
          const existing = await api.listTags();
          const found = existing.find(
            (t) => t.name.toLowerCase() === tag.toLowerCase(),
          );
          const tagId = found ? found.id : await api.createTag(tag);
          if (articleId != null) {
            await api.setArticleTag(articleId, tagId, true);
            void qc.invalidateQueries({ queryKey: ["article", articleId] });
            void qc.invalidateQueries({ queryKey: ["articles"] });
          }
          toastApi.show(t("triage.taggedFallbackToast", { tag }));
        } catch (err) {
          reportError(err);
        }
      })();
    };
    window.addEventListener("papr:create-topic-from-tag", onCreateTopic);
    return () =>
      window.removeEventListener("papr:create-topic-from-tag", onCreateTopic);
  }, [qc, t]);

  useEffect(() => {
    const onOpenCriteria = () => setTriageCriteriaOpen(true);
    window.addEventListener("papr:open-triage-criteria", onOpenCriteria);
    return () =>
      window.removeEventListener("papr:open-triage-criteria", onOpenCriteria);
  }, []);

  // The budget banner lives outside the settings dialog; it asks App to open
  // the AI section rather than owning that state itself. A topic dialog asking
  // for Settings is the same request — it closes itself in the same tick (it
  // has its own Escape handler, and two stacked focus traps fight), so Settings
  // must be opened by its host, never on top of a topic dialog.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<unknown>).detail;
      setSettings({ open: true, section: resolveSettingsSection(detail) });
    };
    window.addEventListener(SETTINGS_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(SETTINGS_OPEN_EVENT, onOpen);
  }, []);

  // Toggle the AI summary card. The card renders inline in the reading view,
  // so from the original-page view this first returns there — the same
  // behavior as the reader toolbar button; toggling blind from the web view
  // would flip state with no visible feedback and pop the card open later.
  const toggleAiSummary = () => {
    const st = useUi.getState();
    if (st.selectedArticleId == null) return;
    if (st.readerView === "web") {
      st.setReaderView("reader");
      st.setAiOpen(true);
    } else {
      st.setAiOpen(!st.aiOpen);
    }
  };

  // Keep Sidebar highlight count in sync whenever HighlightLayer or
  // HighlightsView creates, edits, or deletes a highlight.
  useEffect(() => {
    if (highlightsRevision === 0) return;
    void qc.invalidateQueries({ queryKey: ["counts"] });
  }, [highlightsRevision, qc]);

  // ── command-palette actions ──
  const handleCommand = (action: CommandAction) => {
    // ArticleList owns the triage listener events. If the briefing or
    // highlights view replaced it, close it and deliver the command on the
    // next tick, once ArticleList has mounted — otherwise it silently does nothing.
    const dispatchToList = (name: string) => {
      const st = useUi.getState();
      if (st.briefingOpen || st.highlightsOpen) {
        st.setBriefingOpen(false);
        st.setHighlightsOpen(false);
        window.setTimeout(() => window.dispatchEvent(new Event(name)), 0);
      } else {
        window.dispatchEvent(new Event(name));
      }
    };
    const dispatchToReader = (name: string) => {
      const st = useUi.getState();
      if (st.selectedArticleId == null) return;
      if (st.briefingOpen) {
        st.setBriefingOpen(false);
        window.setTimeout(() => window.dispatchEvent(new Event(name)), 0);
      } else {
        window.dispatchEvent(new Event(name));
      }
    };
    switch (action) {
      case "mark-all-read":
        markAllRead();
        break;
      case "toggle-theme":
        // Flip to the opposite of what's *shown* — so from "system" it lands on
        // an explicit light/dark rather than appearing to do nothing.
        useUi.getState().setMode(effectiveMode === "dark" ? "light" : "dark");
        break;
      case "toggle-focus":
        useUi.getState().setFocusMode(!useUi.getState().focusMode);
        break;
      case "toggle-ai":
        toggleAiSummary();
        break;
      case "toggle-ai-chat":
        useUi.getState().setAiChatOpen(!useUi.getState().aiChatOpen);
        break;
      case "open-briefing":
        useUi.getState().setBriefingOpen(true);
        break;
      case "open-highlights":
        useUi.getState().setHighlightsOpen(true);
        break;
      case "reader-read-aloud":
        dispatchToReader("papr:reader-read-aloud");
        break;
      case "reader-outline":
        dispatchToReader("papr:reader-toggle-outline");
        break;
      case "reader-typography":
        dispatchToReader("papr:reader-toggle-typography");
        break;
      case "reader-translate":
        dispatchToReader("papr:reader-toggle-translate");
        break;
      case "refresh":
        doRefresh();
        break;
      case "add-feed":
        openAddSource("feed");
        break;
      case "explore-feeds":
        openAddSource("explore");
        break;
      case "rsshub-marketplace":
        openAddSource("rsshub");
        break;
      case "new-folder":
        setNewFolder(true);
        break;
      case "opml":
        openSettings("subscriptions");
        break;
      case "open-settings":
        openSettings();
        break;
      case "open-shortcuts":
        setShortcutsOpen(true);
        break;
      case "triage-run":
        dispatchToList("papr:triage-run");
        break;
      case "triage-filter-all":
        useUi.getState().setTriageFilter("all");
        break;
      case "triage-filter-pick":
        useUi.getState().setTriageFilter("pick");
        break;
      case "triage-filter-untriaged":
        useUi.getState().setTriageFilter("untriaged");
        break;
      case "triage-filter-low":
        useUi.getState().setTriageFilter("low");
        break;
      case "triage-toggle-drawer":
        dispatchToList("papr:triage-toggle-drawer");
        break;
      case "triage-rescue":
        dispatchToList("papr:triage-rescue");
        break;
      case "triage-criteria":
        // Let CommandPalette finish unmounting and restoring focus to the
        // pre-palette control before TriageCriteriaDialog's focus trap
        // captures document.activeElement.
        if (triageCriteriaRafRef.current !== null) {
          cancelAnimationFrame(triageCriteriaRafRef.current);
        }
        triageCriteriaRafRef.current = requestAnimationFrame(() => {
          triageCriteriaRafRef.current = null;
          setTriageCriteriaOpen(true);
        });
        break;
    }
  };

  const navigateFeed = (feed: Feed) => {
    useUi.getState().select({ kind: "feed", value: feed.id }, feed.title);
  };
  const navigateArticle = (a: ArticleSummary) => {
    if (a.sourceType === "ai_dedup") {
      // A merged digest in the global/folder virtual source must not become
      // the list query — the source is hidden from the sidebar, so switching
      // to it would render a list that can't be navigated back from.
      useUi.getState().select({ kind: "all" }, t("smart.all"));
    } else {
      useUi.getState().select({ kind: "feed", value: a.feedId }, a.feedTitle);
    }
    useUi.getState().openArticle(a.id);
  };

  // ── global keyboard shortcuts (design app.jsx parity) ──
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const st = useUi.getState();
      // While the user is recording a new keybinding in Settings, suspend all
      // global shortcut dispatch so the recorded key does not trigger actions.
      if (st.recordingShortcut) return;

      const inField = isEditableTarget(e.target);
      const shortcutOpts = {
        overrides: st.shortcutOverrides,
        characterShortcutsMode: st.prefs.characterShortcutsMode,
      };

      // Application-global shortcuts (⌘K / ⌘, / ⌘R / ⌘J by default) fire even
      // from inside inputs when bound with a non-printable modifier, so ⌘K and
      // ⌘, can still close their own dialogs. If the user remaps one to a bare
      // character key, guard it against editable targets and overlays.
      const matchesGlobal = (id: ShortcutId): boolean => {
        const effective = getEffectiveShortcutKeys(id, shortcutOpts);
        if (!effective) return false;
        if (!effective.includes("Mod")) {
          if (inField || isComposingKey(e) || hasActiveOverlay()) return false;
        }
        return matchesShortcut(e, id, shortcutOpts);
      };

      // ⌘K / ⌘, open their own modal. Firing them while another modal is
      // already open would stack a second dialog on top — two focus traps
      // then fight over the keyboard, and dismissing the inner one drops
      // focus to nowhere. So suppress the *open* half when a blocking modal
      // is up; the *close* (toggle-off) half stays live so ⌘K still shuts
      // the command palette and ⌘, still shuts Settings.
      if (matchesGlobal("command-palette")) {
        e.preventDefault();
        const cpOpen = isOverlayOpen("command-palette");
        if (!cpOpen && (st.topicModalCount > 0 || hasActiveOverlay())) return;
        setCpOpen((o) => !o);
        return;
      }
      if (matchesGlobal("open-settings")) {
        e.preventDefault();
        // Only the real Settings toggles closed here; any other covering
        // overlay (including topic dialogs, reader popovers, or lightbox)
        // blocks the open instead.
        const settingsOpen = isOverlayOpen("settings");
        if (!settingsOpen && (st.topicModalCount > 0 || hasActiveOverlay()))
          return;
        setSettings((s) => ({ open: !s.open }));
        return;
      }
      if (matchesGlobal("refresh-all")) {
        e.preventDefault();
        doRefresh();
        return;
      }
      if (matchesGlobal("ai-chat")) {
        e.preventDefault();
        st.setAiChatOpen(!st.aiChatOpen);
        return;
      }

      // Past this point only non-modal workspace shortcuts remain. Never fire
      // while typing into an editable field, composing in an IME, or while any
      // interactive overlay owns the keyboard.
      if (inField || isComposingKey(e) || hasActiveOverlay()) return;

      if (
        st.topicModalCount === 0 &&
        matchesShortcut(e, "keyboard-shortcuts", shortcutOpts)
      ) {
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }

      // Alt+← returns along the reader's in-app citation back stack (the
      // sticky back bar's keyboard twin). Overlays including `.lightbox` are
      // already filtered out by `hasActiveOverlay()` above.
      if (matchesShortcut(e, "citation-back", shortcutOpts)) {
        if (st.readerBackStack.length > 0) {
          e.preventDefault();
          st.returnToPreviousArticle();
          return;
        }
      }

      if (st.briefingOpen) {
        if (e.key.toLowerCase() === "escape" && !e.defaultPrevented) {
          st.setBriefingOpen(false);
        } else if (matchesShortcut(e, "toggle-theme", shortcutOpts)) {
          e.preventDefault();
          st.setMode(resolveMode(st.mode) === "dark" ? "light" : "dark");
        }
        return;
      }

      if (st.highlightsOpen) {
        if (e.key.toLowerCase() === "escape" && !e.defaultPrevented) {
          st.setFocusMode(false);
          st.setAiOpen(false);
        } else if (matchesShortcut(e, "toggle-theme", shortcutOpts)) {
          e.preventDefault();
          st.setMode(resolveMode(st.mode) === "dark" ? "light" : "dark");
        } else if (matchesShortcut(e, "focus-reading", shortcutOpts)) {
          e.preventDefault();
          st.setFocusMode(!st.focusMode);
        }
        return;
      }

      const items = readCurrentItems(qc);
      const idx = items.findIndex((a) => a.id === st.selectedArticleId);
      const sel = idx >= 0 ? items[idx] : undefined;
      const go = (delta: number) => {
        if (items.length === 0) return;
        const next =
          items[Math.min(items.length - 1, Math.max(0, idx + delta))];
        if (next) st.openArticle(next.id);
      };

      if (matchesShortcut(e, "next-article", shortcutOpts)) {
        e.preventDefault();
        go(idx < 0 ? 0 : 1);
      } else if (matchesShortcut(e, "prev-article", shortcutOpts)) {
        e.preventDefault();
        go(-1);
      } else if (matchesShortcut(e, "open-in-browser", shortcutOpts)) {
        if (isSafeWebUrl(sel?.url)) {
          e.preventDefault();
          openUrl(sel.url).catch(() => {});
        }
      } else if (matchesShortcut(e, "star", shortcutOpts)) {
        if (sel) {
          e.preventDefault();
          actions.setStarred(sel.id, !sel.isStarred);
          const starBadge = formatShortcutKeys(
            getEffectiveShortcutKeys("star", shortcutOpts) ?? [],
          );
          showToast(
            sel.isStarred ? t("app.starRemoved") : t("app.starred"),
            starBadge || undefined,
          );
        }
      } else if (matchesShortcut(e, "read-later", shortcutOpts)) {
        if (sel) {
          e.preventDefault();
          actions.setReadLater(sel.id, !sel.readLater);
          const readLaterBadge = formatShortcutKeys(
            getEffectiveShortcutKeys("read-later", shortcutOpts) ?? [],
          );
          showToast(
            sel.readLater ? t("app.readLaterRemoved") : t("app.readLaterAdded"),
            readLaterBadge || undefined,
          );
        }
      } else if (matchesShortcut(e, "toggle-read", shortcutOpts)) {
        if (sel) {
          e.preventDefault();
          actions.setRead(sel.id, !sel.isRead);
        }
      } else if (matchesShortcut(e, "ai-summary", shortcutOpts)) {
        if (st.selectedArticleId != null) {
          e.preventDefault();
          toggleAiSummary();
        }
      } else if (matchesShortcut(e, "focus-reading", shortcutOpts)) {
        e.preventDefault();
        st.setFocusMode(!st.focusMode);
      } else if (matchesShortcut(e, "hide-read", shortcutOpts)) {
        e.preventDefault();
        st.toggleUnreadOnly();
      } else if (matchesShortcut(e, "mark-all-read", shortcutOpts)) {
        e.preventDefault();
        markAllRead();
      } else if (matchesShortcut(e, "add-feed", shortcutOpts)) {
        e.preventDefault();
        openAddSource("feed");
      } else if (matchesShortcut(e, "toggle-theme", shortcutOpts)) {
        e.preventDefault();
        st.setMode(resolveMode(st.mode) === "dark" ? "light" : "dark");
      } else if (e.key.toLowerCase() === "escape" && !e.defaultPrevented) {
        // Skip the Escape that was already consumed by an overlay or only
        // cancels an IME candidate window — it must not collapse focus mode
        // or the AI card.
        if (st.multiSelectMode || st.selectedArticleIds.size > 0) {
          e.preventDefault();
          st.clearArticleSelection();
        } else {
          st.setFocusMode(false);
          st.setAiOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // `t` is listed so the shortcut toasts re-bind after a language change.
    // `cpOpen` is intentionally absent — the handler only ever calls
    // setCpOpen (a functional update), so it doesn't depend on the value;
    // listing it would needlessly re-bind the listener on every ⌘K.
  }, [qc, actions, doRefresh, markAllRead, showToast, t]);

  return (
    <>
      <div className="app-shell">
        <a className="skip-link" href="#main-content">
          {t("common.skipToContent")}
        </a>
        <BudgetGuardBanner />
        <PlatformAuthBanner />
        <div
          className={`window ${focusMode ? "focus" : ""} ${aiChatOpen ? "with-ai-chat" : ""} ${isZeroFeed ? "welcome-mode" : briefingOpen ? "briefing-mode" : ""}`}
        >
          <SidebarBoundary briefingOpen={briefingOpen}>
            <Sidebar
              onAddFeed={handleAddFeed}
              onOpenSettings={openSettings}
              onSearchClick={handleSearchClick}
              onEditFeed={handleEditFeed}
              onOpenFeedHealth={handleOpenFeedHealth}
              onOpenAnalytics={handleOpenAnalytics}
              onOpenExplore={handleExplore}
              onRefresh={doRefresh}
              refreshing={refreshing}
              onToast={showToast}
            />
          </SidebarBoundary>
          {isZeroFeed ? (
            <ErrorBoundary variant="pane" resetKeys={[isZeroFeed]}>
              <Suspense fallback={null}>
                <WelcomeCanvas
                  onOpenExplore={handleExplore}
                  onToast={showToast}
                />
              </Suspense>
            </ErrorBoundary>
          ) : briefingOpen ? (
            <ErrorBoundary variant="pane" resetKeys={[briefingOpen]}>
              <Suspense fallback={null}>
                <AIBriefingView />
              </Suspense>
            </ErrorBoundary>
          ) : (
            <>
              {highlightsOpen ? (
                <ErrorBoundary variant="pane" resetKeys={[highlightsOpen]}>
                  <Suspense fallback={null}>
                    <HighlightsView onToast={showToast} />
                  </Suspense>
                </ErrorBoundary>
              ) : (
                <ArticleListBoundary briefingOpen={briefingOpen}>
                  <ArticleList onToast={showToast} />
                </ArticleListBoundary>
              )}
              <ReaderBoundary briefingOpen={briefingOpen}>
                <Reader onToast={showToast} />
              </ReaderBoundary>
            </>
          )}
          {aiChatMounted && (
            <AIChatBoundary aiChatOpen={aiChatOpen}>
              <Suspense fallback={null}>
                <AIChatPanel open={aiChatOpen} onClose={handleCloseAiChat} />
              </Suspense>
            </AIChatBoundary>
          )}
          {/* Pane resize handles. Hidden in focus mode (the sidebar + list are
              hidden then, collapsing the grid to a single reader column). They
              sit at the column boundaries via the `left` offset below. */}
          {!focusMode && (
            <>
              <div
                className="resize-handle-slot"
                style={{ left: "var(--col-sidebar)" }}
              >
                <ResizeHandle
                  cssVar="--col-sidebar"
                  getWidth={getSidebarWidth}
                  side="right"
                  min={PANEL_BOUNDS.sidebar.min}
                  max={PANEL_BOUNDS.sidebar.max}
                  onCommit={commitSidebarWidth}
                  label={t("app.resizeSidebar")}
                />
              </div>
              {!briefingOpen && !isZeroFeed && (
                <div
                  className="resize-handle-slot"
                  style={{ left: "calc(var(--col-sidebar) + var(--col-list))" }}
                >
                  <ResizeHandle
                    cssVar="--col-list"
                    getWidth={getListWidth}
                    side="right"
                    min={PANEL_BOUNDS.list.min}
                    max={PANEL_BOUNDS.list.max}
                    onCommit={commitListWidth}
                    label={t("app.resizeList")}
                  />
                </div>
              )}
            </>
          )}
        </div>
        <PlayerBarBoundary>
          <Suspense fallback={null}>
            <PlayerBar />
          </Suspense>
        </PlayerBarBoundary>
      </div>

      <ErrorBoundary
        variant="pane"
        className="pane-error--modal"
        overlayScope="modal"
        resetKeys={[
          cpOpen,
          shortcutsOpen,
          settings.open,
          settings.section,
          addSource.open,
          addSource.tab ?? null,
          editFeed?.id ?? null,
          feedHealthOpen,
          analyticsOpen,
          newFolder,
          triageCriteriaOpen,
        ]}
        onDismiss={() => {
          setCpOpen(false);
          setShortcutsOpen(false);
          setSettings({ open: false });
          setAddSource({ open: false });
          setAddFeedUrl(undefined);
          setEditFeed(null);
          setFeedHealthOpen(false);
          setAnalyticsOpen(false);
          setNewFolder(false);
          setTriageCriteriaOpen(false);
        }}
      >
        <Suspense fallback={null}>
          {cpOpen && (
            <CommandPalette
              open={cpOpen}
              onClose={() => setCpOpen(false)}
              onAction={handleCommand}
              onNavigateFeed={navigateFeed}
              onNavigateArticle={navigateArticle}
            />
          )}

          {shortcutsOpen && (
            <ShortcutsOverlay onClose={() => setShortcutsOpen(false)} />
          )}

          {settings.open && (
            <SettingsDialog
              onClose={closeSettings}
              onToast={showToast}
              initialSection={settings.section}
              onAddFeed={() => {
                setSettings({ open: false });
                openAddSource("feed");
              }}
              onOpenMarketplace={() => {
                setSettings({ open: false });
                openAddSource("rsshub");
              }}
              onOpenFeedHealth={() => {
                setSettings({ open: false });
                setFeedHealthOpen(true);
              }}
            />
          )}

          {addSource.open && (
            <AddFeedDialog
              onClose={() => {
                setAddSource({ open: false });
                setAddFeedUrl(undefined);
              }}
              onToast={showToast}
              initialUrl={addFeedUrl}
              initialTab={addSource.tab}
              onOpenArticle={(articleId) => {
                setAddSource({ open: false });
                setAddFeedUrl(undefined);
                useUi.getState().openArticle(articleId);
              }}
              onOpenEngineSettings={() => {
                // Both the RSSHub route marketplace entry and the local engine
                // installer live together in Settings → Parsers.
                setAddSource({ open: false });
                setAddFeedUrl(undefined);
                openSettings("parsers");
              }}
            />
          )}

          {editFeed && (
            <EditFeedDialog
              feed={editFeed}
              onToast={showToast}
              onClose={() => setEditFeed(null)}
            />
          )}

          {feedHealthOpen && (
            <FeedHealthDialog
              onClose={() => setFeedHealthOpen(false)}
              onEditFeed={(feedId) => {
                const target = feedsQuery.data?.find((f) => f.id === feedId);
                setFeedHealthOpen(false);
                if (target) setEditFeed(target);
              }}
              onOpenFeed={(feedId) => {
                const target = feedsQuery.data?.find((f) => f.id === feedId);
                setFeedHealthOpen(false);
                if (target) navigateFeed(target);
              }}
            />
          )}

          {analyticsOpen && (
            <ReadingAnalyticsDialog onClose={() => setAnalyticsOpen(false)} />
          )}

          {newFolder && (
            <PromptDialog
              title={t("app.newFolderTitle")}
              placeholder={t("app.folderNamePlaceholder")}
              onSubmit={(v) =>
                api
                  .createFolder(v)
                  .then(() => {
                    qc.invalidateQueries({ queryKey: ["folders"] });
                    showToast(t("app.folderCreated"));
                  })
                  .catch(reportError)
              }
              onClose={() => setNewFolder(false)}
            />
          )}

          {triageCriteriaOpen && (
            <TriageCriteriaDialog
              onClose={() => setTriageCriteriaOpen(false)}
            />
          )}
        </Suspense>
      </ErrorBoundary>

      <ToastHost />
      <EinkOverlay />
      <ReflectiveLcdOverlay />
    </>
  );
}

/** Isolated pane error boundaries that subscribe to navigation state locally so
 *  switching feeds or articles clears a crashed pane without re-rendering App. */
function SidebarBoundary({
  briefingOpen,
  children,
}: {
  briefingOpen: boolean;
  children: React.ReactNode;
}) {
  const query = useUi((s) => s.query);
  const queryValue = "value" in query ? query.value : null;
  return (
    <ErrorBoundary
      variant="pane"
      resetKeys={[query.kind, queryValue, briefingOpen]}
    >
      {children}
    </ErrorBoundary>
  );
}

function ArticleListBoundary({
  briefingOpen,
  children,
}: {
  briefingOpen: boolean;
  children: React.ReactNode;
}) {
  const query = useUi((s) => s.query);
  const unreadOnly = useUi((s) => s.unreadOnly);
  const sortOldest = useUi((s) => s.sortOldest);
  const triageFilter = useUi((s) => s.triageFilter);
  const listAnchor = useUi((s) => s.listAnchor);
  const queryValue = "value" in query ? query.value : null;
  return (
    <ErrorBoundary
      variant="pane"
      resetKeys={[
        query.kind,
        queryValue,
        unreadOnly,
        sortOldest,
        triageFilter,
        listAnchor,
        briefingOpen,
      ]}
    >
      {children}
    </ErrorBoundary>
  );
}

function ReaderBoundary({
  briefingOpen,
  children,
}: {
  briefingOpen: boolean;
  children: React.ReactNode;
}) {
  const selectedArticleId = useUi((s) => s.selectedArticleId);
  return (
    <ErrorBoundary variant="pane" resetKeys={[selectedArticleId, briefingOpen]}>
      {children}
    </ErrorBoundary>
  );
}

function AIChatBoundary({
  aiChatOpen,
  children,
}: {
  aiChatOpen: boolean;
  children: React.ReactNode;
}) {
  const selectedArticleId = useUi((s) => s.selectedArticleId);
  return (
    <ErrorBoundary variant="pane" resetKeys={[aiChatOpen, selectedArticleId]}>
      {children}
    </ErrorBoundary>
  );
}

function PlayerBarBoundary({ children }: { children: React.ReactNode }) {
  const track = usePlayer((s) => s.track);
  const trackKey =
    track?.kind === "audio"
      ? track.src
      : track?.kind === "tts"
        ? track.bodyVersion
        : null;
  return (
    <ErrorBoundary
      variant="pane"
      className="pane-error--player"
      resetKeys={[track?.kind ?? null, track?.articleId ?? null, trackKey]}
      onDismiss={() => usePlayer.getState().close()}
    >
      {track !== null ? children : null}
    </ErrorBoundary>
  );
}

/** Isolated toast host so showing or dismissing a toast never re-renders App
 *  or any workspace pane. */
export function ToastHost() {
  const { t } = useTranslation();
  const toasts = useToasts((s) => s.toasts);
  const dismissToast = useToasts((s) => s.dismiss);
  const pauseToast = useToasts((s) => s.pause);
  const resumeToast = useToasts((s) => s.resume);

  useEffect(() => {
    const root = document.documentElement;
    if (toasts.length > 0) {
      root.style.setProperty("--toast-bottom-inset", "56px");
    } else {
      root.style.removeProperty("--toast-bottom-inset");
    }
    return () => {
      root.style.removeProperty("--toast-bottom-inset");
    };
  }, [toasts.length]);

  // Partition into polite (`role="status"`) and assertive (`role="alert"`)
  // live regions. Within the polite region, place ephemeral `info` on top of
  // protected items (and newer protected items above older ones) so appearing
  // or disappearing routine notices never shift an active Undo button.
  const politeToasts = [
    ...toasts.filter(
      (item) => item.tone !== "error" && item.priority === "info",
    ),
    ...toasts
      .filter((item) => item.tone !== "error" && item.priority !== "info")
      .reverse(),
  ];
  const alertToasts = toasts.filter((item) => item.tone === "error").reverse();

  const renderPill = (item: (typeof toasts)[number]) => (
    // biome-ignore lint/a11y/noStaticElementInteractions: hover and focus only pause the auto-dismiss countdown
    <div
      className={`toast${item.tone === "error" ? " toast-error" : ""}${
        item.priority === "undo" ? " toast-undo" : ""
      }`}
      key={item.id}
      onMouseEnter={() => pauseToast(item.id, "hover")}
      onMouseLeave={() => resumeToast(item.id, "hover")}
      onFocus={() => pauseToast(item.id, "focus")}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          resumeToast(item.id, "focus");
        }
      }}
    >
      {item.tone === "error" && (
        <span className="toast-ico" aria-hidden="true">
          <Icon name="alert" size={14} />
        </span>
      )}
      <span className="toast-text">{item.text}</span>
      {item.kbd && (
        // biome-ignore lint/a11y/noAriaHiddenOnFocusable: decorative shortcut hint in toast
        <kbd aria-hidden="true">{item.kbd}</kbd>
      )}
      {item.action && (
        <button
          type="button"
          className="toast-action"
          onClick={() => {
            item.action?.run();
            dismissToast(item.id, "action");
          }}
        >
          {item.action.label}
        </button>
      )}
      {item.secondaryAction && (
        <button
          type="button"
          className="toast-action toast-action-secondary"
          onClick={() => {
            item.secondaryAction?.run();
            dismissToast(item.id, "action");
          }}
        >
          {item.secondaryAction.label}
        </button>
      )}
      {(item.tone === "error" || item.action || item.secondaryAction) && (
        <button
          type="button"
          className="toast-dismiss"
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={() => dismissToast(item.id, "close")}
        >
          <Icon name="x" size={13} />
        </button>
      )}
    </div>
  );

  return (
    <div className="toast-stack">
      <div className="toast-region" role="status" aria-live="polite">
        {politeToasts.map(renderPill)}
      </div>
      <div className="toast-region" role="alert" aria-live="assertive">
        {alertToasts.map(renderPill)}
      </div>
    </div>
  );
}

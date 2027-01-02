import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useDedupJob } from "../dedup";
import { useEinkMode } from "../einkMode";
import { useArticleActions } from "../hooks/articleActions";
import { useAnchoredPopover } from "../hooks/useAnchoredPopover";
import { useAutoTranslateOnOpen } from "../hooks/useAutoTranslate";
import { useDismiss } from "../hooks/useDismiss";
import { useMenuKeyboard } from "../hooks/useMenuKeyboard";
import { LANGUAGES } from "../i18n";
import { interleaveBilingualHtml } from "../lib/bilingualHtml";
import { copyTextToClipboard } from "../lib/clipboard";
import {
  extractCommentsHost,
  getCommentsEntryCopy,
  resolveCommentsUrl,
} from "../lib/commentsLink";
import { currentListKey, loadedListRows } from "../lib/currentList";
import { errorCode, errorText, persistedErrorText } from "../lib/errors";
import { fullDate } from "../lib/feedMeta";
import { formatBytes } from "../lib/formatBytes";
import { probeHighlightVariant } from "../lib/highlightProbe";
import { imageDataUrl } from "../lib/imageBytes";
import {
  classifyBodyImage,
  isActionableImageUrl,
  isHttpImageUrl,
  resolveArticleImageUrl as resolveArticleImageSrc,
  resolveOriginalImageUrl,
} from "../lib/imageUrl";
import { isComposingKey } from "../lib/ime";
import {
  type ActiveIntegration,
  activeIntegrations,
  builtinReady,
  parseIntegrations,
} from "../lib/integrations";
import { normalizeBcp47Lang } from "../lib/lang";
import { renderMarkdown } from "../lib/markdown";
import { hasActiveOverlay, useAnyOverlayOpen } from "../lib/overlay";
import {
  isParserSourceType,
  PARSER_META,
  type ParserKey,
} from "../lib/parsers";
import { isMac } from "../lib/platform";
import {
  formatDurationBadge,
  linkifyTimestampsInHtml,
  parseTranscriptCuesFromHtml,
  resolvePodcastChapters,
} from "../lib/podcast";
import {
  formatAsrEngineSummary,
  getCloudAsrPreset,
  isTinyAsrReadyForLanguage,
} from "../lib/podcastAsr";
import {
  clearReaderFindHighlights,
  getSelectedFindSeed,
} from "../lib/readerFind";
import { getReaderFindCopy } from "../lib/readerFindI18n";
import {
  computeRemainingMinutes,
  extractFootnoteData,
  isFootnoteLink,
} from "../lib/readerFootnote";
import { getReaderFootnoteCopy } from "../lib/readerFootnoteI18n";
import { getReaderListPolishCopy } from "../lib/readerListPolishI18n";
import {
  flushReadingSession,
  isArticlePlayingAudio,
  isReadingAnalyticsTrackingPaused,
  subscribeAudioPlayback,
  subscribeTrackingPaused,
} from "../lib/readingSessionTracker";
import {
  enhanceArticleHtml,
  hasCodeBlocks,
  hasMathDelimiters,
} from "../lib/richRender";
import { isSafeExternalUrl, isSafeWebUrl } from "../lib/safeUrl";
import { exportArticleMarkdown } from "../lib/save";
import { dispatchOpenSettings } from "../lib/settingsNav";
import {
  formatShortcutKeys,
  isEditableTarget,
  matchesShortcut,
} from "../lib/shortcuts";
import { tagColor } from "../lib/tagColors";
import { getTinyAsrStatus } from "../lib/tinyasrApi";
import { normalizeTitle } from "../lib/titleNormalize";
import {
  applyTtsHighlight,
  clearTtsHighlight,
  type DomSentence,
  extractSentencesFromElement,
  extractSentencesFromHtml,
  findSentenceAtPoint,
  hasReadableTextInElement,
  hasReadableTextInHtml,
} from "../lib/tts";
import {
  buildYoutubeEmbedConfig,
  computeYoutubeViewBounds,
  extractYoutubeId,
  shouldUseNativeYoutubeView,
  shouldUseYoutubeEmbedBridge,
  type YoutubeViewBounds,
} from "../lib/youtube";
import { type AudioTrack, usePlayer } from "../player";
import { usePodcastAsr } from "../podcastAsr";
import { useReflectiveLcd } from "../reflectiveLcd";
import {
  type PodcastTab,
  type PreferredTranslationMode,
  type ReaderTranslationMode,
  useUi,
} from "../store";
import { reportError, toast, UNDO_MS, useToasts } from "../toast";
import {
  countTranslatableBlocks,
  hasPartialTranslationCache,
  useTranslationJobs,
} from "../translation";
import type { ArticleDetail, Highlight } from "../types";
import ReaderOutlineSidebar from "./ReaderOutlineSidebar";
import "./CommentsEntry.css";
import ConfirmDialog from "./ConfirmDialog";
import ContextMenu, { type MenuEntry } from "./ContextMenu";
import HighlightLayer from "./HighlightLayer";
import Icon from "./Icon";
import { IntegrationIcon } from "./IntegrationIcon";
import ReaderChaptersPopover from "./ReaderChaptersPopover";
import ReaderFindBar from "./ReaderFindBar";
import {
  type ActiveFootnoteState,
  ReaderFootnotePopover,
  ReaderFootnoteReturnBar,
} from "./ReaderFootnotePopover";
import RelatedArticles from "./RelatedArticles";
import TagPicker from "./TagPicker";
import {
  type TranslationControlPhase,
  TranslationStatusBar,
} from "./TranslationStatusBar";
import TriageBadge from "./TriageBadge";

const ArticleInfoCardModal = lazy(() => import("./ArticleInfoCardModal"));
const Lightbox = lazy(() => import("./Lightbox"));
const MutePhrasePopover = lazy(() => import("./MutePhrasePopover"));
const PodcastStudyPanel = lazy(() => import("./PodcastStudyPanel"));
const PodcastTranscriptView = lazy(() => import("./PodcastTranscriptView"));
const ReaderTypographyPopover = lazy(() => import("./ReaderTypographyPopover"));

interface Props {
  onToast: (msg: string) => void;
}

/** How many of the loaded window's rows the importance scorer rates per run —
 *  the reply is one JSON object per row, so this bounds the completion's token
 *  cost (the backend gives the call the 2048-token chat budget for it). Rows
 *  beyond the scored slice keep their own relative order (applyIdOrder). */
const IMPORTANCE_SCORE_LIMIT = 40;

function formatYtTimestamp(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0
    ? `${hrs}:${pad(mins)}:${pad(secs)}`
    : `${pad(mins)}:${pad(secs)}`;
}

const IMAGE_PROXY_HOST_RE = /(?:cdnfile|rssfile)\.sspai\.com/i;

function needsImageProxy(src: string): boolean {
  try {
    const host = new URL(src).hostname.toLowerCase();
    return host === "cdnfile.sspai.com" || host === "rssfile.sspai.com";
  } catch {
    return false;
  }
}

interface ParsedBodyMeta {
  plainText: string;
  leadsWithMedia: boolean;
  hasReadableText: boolean;
}

const EMPTY_BODY_META: ParsedBodyMeta = {
  plainText: "",
  leadsWithMedia: false,
  hasReadableText: false,
};

const YOUTUBE_AUTH_ERROR_CODES = new Set([
  "youtubeSignInRequired",
  "youtubeAuthInvalid",
]);

const YOUTUBE_PLAYABILITY_ERROR_CODES = new Set([
  "youtubeSignInRequired",
  "youtubeAuthInvalid",
  "youtubeUnplayable",
  "youtubeLiveOffline",
  "youtubeUnavailable",
]);

/** Parse an HTML body once into an inert document to extract both:
 *  - Plain, entity-decoded text (`plainText`) for reading-time estimates and
 *    the auto-extraction stub threshold. A bare `replace(/<[^>]+>/g, " ")`
 *    tag-strip leaves HTML entities intact, inflating estimates on entity-heavy
 *    articles.
 *  - Whether the body opens with visual media (`leadsWithMedia`: image / video
 *    / iframe / picture before any non-whitespace text node) so the redundant
 *    list-thumbnail hero can be suppressed (issue #97). */
function parseBodyMeta(html: string): ParsedBodyMeta {
  if (!html) return EMPTY_BODY_META;
  // DOMParser documents are inert — nothing here executes or loads.
  const doc = new DOMParser().parseFromString(html, "text/html");
  const plainText = doc.body.textContent ?? "";
  let leadsWithMedia = false;
  const walker = doc.createTreeWalker(
    doc.body,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      if ((node.textContent ?? "").trim().length > 0) break;
    } else if (node instanceof Element) {
      if (["IMG", "VIDEO", "IFRAME", "PICTURE"].includes(node.tagName)) {
        leadsWithMedia = true;
        break;
      }
    }
  }
  return {
    plainText,
    leadsWithMedia,
    hasReadableText: hasReadableTextInElement(doc.body),
  };
}

/** Safeguard for already-stored X/Twitter posts: if an `<a href="https://...">`
 *  has visible text that is still a `t.co` short URL while its `href` already
 *  points to the expanded non-`t.co` `http(s)` destination, replace the visible
 *  text with `href` so SQLite-cached tweets show the real URL immediately. */
export function rewriteTcoLinkText(html: string): string {
  if (!html || !/https?:\/\/t\.co\//i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  let changed = false;
  for (const anchor of doc.body.querySelectorAll("a[href]")) {
    const rawHref = anchor.getAttribute("href")?.trim();
    if (!rawHref) continue;
    let parsedHref: URL;
    try {
      parsedHref = new URL(rawHref);
    } catch {
      continue;
    }
    if (parsedHref.protocol !== "http:" && parsedHref.protocol !== "https:") {
      continue;
    }
    const host = parsedHref.hostname.toLowerCase();
    if (host === "t.co" || host.endsWith(".t.co")) continue;
    const text = (anchor.textContent ?? "").trim();
    if (/^https?:\/\/t\.co\/\S+$/i.test(text)) {
      anchor.setAttribute("data-orig-text", text);
      anchor.textContent = rawHref;
      changed = true;
    }
  }
  return changed ? doc.body.innerHTML : html;
}

/** Compare two URLs / selected link strings ignoring surrounding whitespace
 *  and trailing slashes so deduplication treats `https://x.com/` and
 *  `https://x.com` as the same target. */
export function urlsMatchIgnoringTrailingSlash(
  a?: string | null,
  b?: string | null,
): boolean {
  if (!a || !b) return false;
  const norm = (s: string) => s.trim().replace(/\/+$/, "");
  const na = norm(a);
  const nb = norm(b);
  return Boolean(na) && na === nb;
}

/** CJK ideographs + Japanese kana + Korean Hangul — scripts read by the
 *  character, not the whitespace-delimited word. */
const CJK_CHAR = /[぀-ヿ㐀-鿿가-힯豈-﫿]/u;
/** Global-flagged variant of `CJK_CHAR` for stripping every CJK glyph. */
const CJK_CHAR_GLOBAL = new RegExp(CJK_CHAR.source, "gu");

/** Estimate reading time in minutes for an article body's plain text.
 *
 *  A mixed-script estimate: CJK scripts have no word spacing, so they are
 *  counted by the character (~480 chars/min); latin-script text is counted by
 *  the whitespace-delimited word (~220 wpm). The two contributions are *summed*
 *  — the previous `Math.max(words/220, chars/480)` always lost for English
 *  (a 1000-word article spans ~5500 chars, so `chars/480` ≈ 11 dwarfed the
 *  true `words/220` ≈ 4.5), inflating every latin-script article ~2-3×. */
function estimateReadMinutes(text: string): number {
  let cjkChars = 0;
  for (const ch of text) {
    if (CJK_CHAR.test(ch)) cjkChars++;
  }
  // Words, with CJK characters stripped so they are not also counted as
  // single-character "words" by the latin path.
  const latinWords = text
    .replace(CJK_CHAR_GLOBAL, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const minutes = cjkChars / 480 + latinWords / 220;
  return Math.max(2, Math.round(minutes));
}

/** Decode a URL fragment, tolerating a malformed `%` escape. A real-world
 *  anchor can carry a literal percent (`#100%-growth`, `#section-50%`), which
 *  is not a valid escape sequence — `decodeURIComponent` throws `URIError` on
 *  it. The bare value still works as an `id` lookup, so fall back to it rather
 *  than letting the throw escape the click handler and kill the link. */
function decodeFragment(frag: string): string {
  try {
    return decodeURIComponent(frag);
  } catch {
    return frag;
  }
}

/** Pull the in-page fragment out of a link click, or null if it isn't one.
 *
 *  Two shapes count as in-page: a bare `#frag` href, and — because the body
 *  HTML is sanitized with the article's URL as the rewrite base — an absolute
 *  `https://site/article#frag` that resolves to the very article being read.
 *  `sourceUrl` is the article's own URL, used to recognise that second case.
 */
function inPageFragment(raw: string, sourceUrl: string | null): string | null {
  if (raw[0] === "#") return decodeFragment(raw.slice(1));
  if (!sourceUrl) return null;
  try {
    const u = new URL(raw);
    const b = new URL(sourceUrl);
    if (u.hash && u.origin === b.origin && u.pathname === b.pathname) {
      return decodeFragment(u.hash.slice(1));
    }
  } catch {
    /* not a parseable absolute URL — treat as external */
  }
  return null;
}

/** Build a click handler for links inside injected HTML (article body, AI
 *  summary). In-page anchor links (footnotes, tables of contents) scroll to
 *  their target within the reader; internal citation links
 *  (`papr://article/<id>`, emitted by AI-dedup merged bodies) hop to that
 *  article inside the app via `onInternalArticle` when provided (the anchor
 *  element rides along so `data-ai-position` can resolve stale citations);
 *  everything else opens in the external browser — a bare <a> click would
 *  otherwise navigate the Tauri webview away from the app entirely (or, for a
 *  fragment link, to a bogus `app://…#frag`). */
function makeLinkClickHandler(
  sourceUrl: string | null,
  onInternalArticle?: (targetId: number, link: HTMLAnchorElement) => void,
  onFootnoteClick?: (
    link: HTMLAnchorElement,
    hash: string,
    root: HTMLElement,
  ) => boolean,
) {
  return (e: React.MouseEvent) => {
    const link = (e.target as HTMLElement).closest("a");
    if (!link) return;
    const raw = link.getAttribute("href");
    if (!raw) return;
    e.preventDefault();

    const hash = inPageFragment(raw, sourceUrl);
    if (hash != null) {
      if (hash === "") return; // bare `#` — no element to reach
      const root = link.closest<HTMLElement>(".article-body, .ai-prose");
      if (root && onFootnoteClick?.(link, hash, root)) {
        return;
      }
      // getElementById can't be scoped to the body, so match by id or the
      // legacy `<a name>` form within the rendered content.
      const target = root?.querySelector(
        `[id="${CSS.escape(hash)}"], a[name="${CSS.escape(hash)}"]`,
      );
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }

    // In-app citation hop (AI-dedup merged articles reference their source
    // articles with `papr://article/<id>`). The sanitizer only ever lets
    // through that exact shape, so a strict match here is safe.
    const internal = /^papr:\/\/article\/(\d+)$/i.exec(raw.trim());
    if (internal && onInternalArticle) {
      onInternalArticle(Number(internal[1]), link);
      return;
    }

    if (isSafeExternalUrl(link.href)) {
      openUrl(link.href).catch(() => {});
    }
  };
}

// 1x1 transparent SVG used when a body image fails both direct load and
// backend proxy recovery. Replacing the broken `src` suppresses the browser's
// native broken-image glyph while keeping the element's reserved aspect-ratio
// frame intact (so reading prose never shifts) and preserving `data-papr-src`.
const BROKEN_IMG_PLACEHOLDER_SRC =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1'/%3E";

interface OutlineHeading {
  index: number;
  level: number;
  text: string;
  el: HTMLHeadingElement;
}

function syncArticleMetaWrapStarts(el: HTMLDivElement): void {
  const items = Array.from(el.children) as HTMLElement[];
  for (const item of items) {
    delete item.dataset.wrapStart;
  }
  let prevTop: number | null = null;
  for (const item of items) {
    const top = item.offsetTop;
    if (prevTop !== null && top > prevTop + 2) {
      item.dataset.wrapStart = "true";
    }
    prevTop = top;
  }
}

function ArticleMetaRow({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el) syncArticleMetaWrapStarts(el);
  });

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => syncArticleMetaWrapStarts(el));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={ref} className="article-meta">
      {children}
    </div>
  );
}

function Reader({ onToast }: Props) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions(toast.error);
  const id = useUi((s) => s.selectedArticleId);
  const focusMode = useUi((s) => s.focusMode);
  const setFocusMode = useUi((s) => s.setFocusMode);
  const aiOpen = useUi((s) => s.aiOpen);
  const setAiOpen = useUi((s) => s.setAiOpen);
  const aiChatOpen = useUi((s) => s.aiChatOpen);
  const setAiChatOpen = useUi((s) => s.setAiChatOpen);
  const autoSummarize = useUi((s) => s.prefs.autoSummarize);
  const markReadOnOpen = useUi((s) => s.prefs.markReadOnOpen);
  const markReadOnScroll = useUi((s) => s.prefs.markReadOnScroll);
  const showReadingTime = useUi((s) => s.prefs.showReadingTime);
  const defaultOpenMode = useUi((s) => s.prefs.defaultOpenMode);
  const reduceMotion = useUi((s) => s.prefs.reduceMotion);
  // List context + importance ordering — the empty-state quick actions below
  // (Folo-style) act on the timeline the user just navigated to. The same
  // fields drive the list's own rendering (ArticleList / readCurrentItems).
  const query = useUi((s) => s.query);
  const unreadOnly = useUi((s) => s.unreadOnly);
  const sortOldest = useUi((s) => s.sortOldest);
  const triageFilter = useUi((s) => s.triageFilter);
  const importanceOrder = useUi((s) => s.importanceOrder);
  const setImportanceOrder = useUi((s) => s.setImportanceOrder);
  const [importanceSorting, setImportanceSorting] = useState(false);
  const [hasTimelineArticles, setHasTimelineArticles] = useState(
    () => loadedListRows(qc).length > 0,
  );
  useEffect(() => {
    let active = true;
    const sync = () => {
      const next = loadedListRows(qc).length > 0;
      queueMicrotask(() => {
        if (active) setHasTimelineArticles(next);
      });
    };
    sync();
    const unsubCache = qc.getQueryCache().subscribe((event) => {
      if (event.type === "updated" || event.type === "removed") {
        sync();
      }
    });
    const unsubUi = useUi.subscribe(sync);
    return () => {
      active = false;
      unsubCache();
      unsubUi();
    };
  }, [qc]);
  // In-app citation hops (a papr://article/… link inside a merged digest):
  // when non-empty the reader shows the sticky back bar and Alt+← returns.
  const readerBackStack = useUi((s) => s.readerBackStack);

  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);

  // ── Local Reading Session Tracker (foreground active time) ──
  // Tracks active reading duration without cluttering the reader toolbar.
  // Pauses when the window is hidden/blurred, after 90s of inactivity, or
  // while audio/TTS is actively playing the same article (Listen-and-Read dedup).
  useEffect(() => {
    if (id == null) return;
    const IDLE_MS = 90_000;
    const FLUSH_INTERVAL_MS = 60_000;

    let segmentStartMs: number | null = null;
    let lastActivityMs = Date.now();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let flushTimer: ReturnType<typeof setInterval> | null = null;

    const canTrackNow = (): boolean => {
      if (isReadingAnalyticsTrackingPaused()) return false;
      if (typeof document !== "undefined" && document.hidden) return false;
      if (typeof document !== "undefined" && !document.hasFocus()) return false;
      if (Date.now() - lastActivityMs >= IDLE_MS) return false;
      if (isArticlePlayingAudio(id)) return false;
      return true;
    };

    const flushSegment = () => {
      if (segmentStartMs == null) return;
      const now = Date.now();
      const elapsedSecs = Math.floor((now - segmentStartMs) / 1000);
      const startedAtMs = segmentStartMs;
      segmentStartMs = null;
      if (elapsedSecs > 0) {
        flushReadingSession(id, "reading", elapsedSecs, new Date(startedAtMs));
      }
    };

    const syncRunning = () => {
      if (canTrackNow()) {
        if (segmentStartMs == null) {
          segmentStartMs = Date.now();
        }
      } else {
        flushSegment();
      }
    };

    const resetIdleTimer = () => {
      lastActivityMs = Date.now();
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        flushSegment();
      }, IDLE_MS);
      syncRunning();
    };

    const onVisibility = () => syncRunning();
    const onFocus = () => resetIdleTimer();
    const onBlur = () => flushSegment();

    resetIdleTimer();
    flushTimer = setInterval(() => {
      if (segmentStartMs != null && canTrackNow()) {
        flushSegment();
        segmentStartMs = Date.now();
      }
    }, FLUSH_INTERVAL_MS);

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerdown", resetIdleTimer, { passive: true });
    window.addEventListener("keydown", resetIdleTimer, { passive: true });
    window.addEventListener("wheel", resetIdleTimer, { passive: true });
    const unsubAudio = subscribeAudioPlayback(() => syncRunning());
    const unsubPaused = subscribeTrackingPaused((paused) => {
      if (paused) {
        flushSegment();
      } else {
        lastActivityMs = Date.now();
        syncRunning();
      }
    });

    return () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      if (flushTimer !== null) clearInterval(flushTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerdown", resetIdleTimer);
      window.removeEventListener("keydown", resetIdleTimer);
      window.removeEventListener("wheel", resetIdleTimer);
      unsubAudio();
      unsubPaused();
      flushSegment();
    };
  }, [id]);

  const [reimportingDoc, setReimportingDoc] = useState(false);
  const [activeFootnote, setActiveFootnote] =
    useState<ActiveFootnoteState | null>(null);
  const [footnoteReturnTop, setFootnoteReturnTop] = useState<number | null>(
    null,
  );
  const footnoteJumpIgnoreUntilRef = useRef(0);
  const footnoteJumpLandedTopRef = useRef<number | null>(null);
  const scrollRatioRef = useRef(0);
  const readMinutesRef = useRef(0);
  const languageRef = useRef(i18n.language);
  languageRef.current = i18n.language;
  const remainingTimeRef = useRef<HTMLSpanElement>(null);
  const lastRemainingTextRef = useRef("");
  const lastProgressPctRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const cancelScrollRaf = useCallback(() => {
    if (scrollRafRef.current != null) {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);
  const syncRemainingTimeDom = useCallback((ratio: number) => {
    const el = remainingTimeRef.current;
    if (!el) return;
    const mins = computeRemainingMinutes(readMinutesRef.current, ratio);
    const text =
      mins === null
        ? ""
        : getReaderFootnoteCopy(languageRef.current).remainingMinutes(mins);
    if (text !== lastRemainingTextRef.current || el.textContent !== text) {
      lastRemainingTextRef.current = text;
      el.textContent = text;
    }
  }, []);
  const applyScrollProgress = useCallback(
    (ratio: number) => {
      scrollRatioRef.current = ratio;
      if (progressFillRef.current) {
        progressFillRef.current.style.transform = `scaleX(${ratio})`;
      }
      const pct = Math.round(ratio * 100);
      if (pct !== lastProgressPctRef.current) {
        lastProgressPctRef.current = pct;
        progressBarRef.current?.setAttribute("aria-valuenow", String(pct));
      }
      syncRemainingTimeDom(ratio);
    },
    [syncRemainingTimeDom],
  );
  const [showBackToTop, setShowBackToTop] = useState(false);
  const showBackToTopRef = useRef(false);
  const updateScrolled = useCallback((next: boolean) => {
    if (scrolledRef.current !== next) {
      scrolledRef.current = next;
      setScrolled(next);
    }
  }, []);
  const updateShowBackToTop = useCallback((next: boolean) => {
    if (showBackToTopRef.current !== next) {
      showBackToTopRef.current = next;
      setShowBackToTop(next);
    }
  }, []);
  const [outlineHeadings, setOutlineHeadings] = useState<OutlineHeading[]>([]);
  const outlineHeadingsRef = useRef<OutlineHeading[]>([]);
  const outlineAlwaysVisible = useUi((s) => s.outlineAlwaysVisible);
  const setOutlineAlwaysVisible = useUi((s) => s.setOutlineAlwaysVisible);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineNarrowMode, setOutlineNarrowMode] = useState(false);
  const [infoCardOpen, setInfoCardOpen] = useState(false);
  const outlineOpenRef = useRef(false);
  const [activeHeadingIdx, setActiveHeadingIdx] = useState(0);
  const outlineBtnRef = useRef<HTMLButtonElement>(null);
  const readerStageRef = useRef<HTMLDivElement>(null);
  const polishCopy = getReaderListPolishCopy(i18n.language);
  // Which body to show when an extraction exists follows the default open
  // mode: "reader" (the default) shows the feed's own content and extraction
  // is opt-in via the toolbar button; "extracted" shows the full text.
  const [showExtracted, setShowExtracted] = useState(
    defaultOpenMode === "extracted",
  );
  const preferredTranslationMode = useUi((s) => s.prefs.translationDisplayMode);
  const setPref = useUi((s) => s.setPref);
  const [translationMode, setTranslationMode] =
    useState<ReaderTranslationMode>("original");
  const isTranslatedView = translationMode !== "original";
  // Reading vs. the article's original web page, shown in an in-app iframe.
  // Sites that set X-Frame-Options / CSP frame-ancestors refuse to load this
  // way — the in-frame hint points those back to "open in browser".
  const readerView = useUi((s) => s.readerView);
  const setReaderView = useUi((s) => s.setReaderView);
  const outlineVisible =
    readerView !== "web" &&
    outlineHeadings.length >= 2 &&
    (outlineNarrowMode ? outlineOpen : outlineOpen || outlineAlwaysVisible);
  useEffect(() => {
    outlineHeadingsRef.current = outlineHeadings;
  }, [outlineHeadings]);
  useEffect(() => {
    outlineOpenRef.current = outlineVisible;
  }, [outlineVisible]);
  const pendingHighlightScroll = useUi((s) => s.pendingHighlightScroll);
  const highlightJumpArticleRef = useRef<number | null>(null);
  const probedHighlightArticleRef = useRef<number | null>(null);
  if (id != null && pendingHighlightScroll?.articleId === id) {
    highlightJumpArticleRef.current = id;
  }
  const [tagPick, setTagPick] = useState<{ x: number; y: number } | null>(null);
  const [mutePopover, setMutePopover] = useState<{
    phrase: string;
    x: number;
    y: number;
  } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    // Set when the right-click landed on an article image, link, or over a text
    // selection, so the menu can offer targeted actions.
    imageUrl?: string;
    imageDisplaySrc?: string;
    // The image's data-source-url when it belongs to a merged digest — the
    // original article's URL, which hotlink protection wants as the Referer
    // when the image is saved (the digest itself has no page URL).
    imageUrlReferer?: string;
    imageAlt?: string;
    linkUrl?: string;
    selection?: string;
    hasActiveRange?: boolean;
    selectionRects?: {
      left: number;
      top: number;
      width: number;
      height: number;
    }[];
  } | null>(null);
  // Full-screen image viewer: the article's image srcs + the one to open on
  // (issue #87). Null when closed.
  const [lightbox, setLightbox] = useState<{
    srcs: string[];
    items: {
      url: string;
      originalUrl?: string;
      displaySrc?: string;
      referer?: string;
      alt?: string;
    }[];
    index: number;
  } | null>(null);
  // Floating article image action toolbar state when hovering/focusing an image.
  const [hoveredImage, setHoveredImage] = useState<{
    url: string;
    displaySrc?: string;
    referer?: string;
    alt?: string;
    top: number;
    left: number;
  } | null>(null);
  const [copyingImageUrl, setCopyingImageUrl] = useState<string | null>(null);
  const copyingImageRef = useRef<string | null>(null);
  const [savingImageUrl, setSavingImageUrl] = useState<string | null>(null);
  const savingImageRef = useRef<string | null>(null);
  const [savingEagleUrl, setSavingEagleUrl] = useState<string | null>(null);
  const savingEagleRef = useRef<string | null>(null);
  const [heroStatus, setHeroStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  // data: URL of a hero image recovered through the backend after the webview
  // failed to load it directly (see the body-image retry effect below). A data:
  // URL (not blob:) so the bytes stay inline and survive the webview dropping
  // blob backing data under memory pressure — the same fix as body images.
  const [heroDataUrl, setHeroDataUrl] = useState<string | null>(null);
  const [webviewState, setWebviewState] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [webviewRetryTick, setWebviewRetryTick] = useState(0);
  const [proxiedBody, setProxiedBody] = useState<{
    source: string;
    html: string;
  } | null>(null);
  const proxiedImageCacheRef = useRef<Map<string, string>>(new Map());
  const [enhancedBody, setEnhancedBody] = useState<{
    source: string;
    html: string;
  } | null>(null);
  const [typoOpen, setTypoOpen] = useState(false);
  const typoBtnRef = useRef<HTMLButtonElement>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuBtnRef = useRef<HTMLButtonElement>(null);
  const moreMenuPopRef = useRef<HTMLDivElement>(null);
  const [exportingDoc, setExportingDoc] = useState(false);
  const exportingDocRef = useRef(false);
  const einkEnabled = useEinkMode((s) => s.enabled);
  const lcdEnabled = useReflectiveLcd((s) => s.enabled);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyMountVersion, setBodyMountVersion] = useState(0);
  const setBodyRef = useCallback((node: HTMLDivElement | null) => {
    if (bodyRef.current === node) return;
    bodyRef.current = node;
    setBodyMountVersion((v) => v + 1);
  }, []);
  const ytSlotRef = useRef<HTMLDivElement>(null);
  const ytFrameHostRef = useRef<HTMLDivElement>(null);
  const ytIframeRef = useRef<HTMLIFrameElement>(null);
  const ytLifecycleChainRef = useRef<Promise<void>>(Promise.resolve());
  const ytSyncBoundsRef = useRef<((immediate?: boolean) => void) | null>(null);
  const [ytNativeFailed, setYtNativeFailed] = useState(false);
  const [ytSignedIn, setYtSignedIn] = useState(false);
  const [ytNeedsReauth, setYtNeedsReauth] = useState(false);
  const ytSignedInRef = useRef(false);
  ytSignedInRef.current = ytSignedIn;
  const ytNeedsReauthRef = useRef(false);
  ytNeedsReauthRef.current = ytNeedsReauth;
  const [activeYtSec, setActiveYtSec] = useState<number | null>(null);
  const [ytSlotAbove, setYtSlotAbove] = useState(false);
  const [ytMiniDismissed, setYtMiniDismissed] = useState(false);
  const [ytDockAllowed, setYtDockAllowed] = useState(true);
  const [ytMiniPos, setYtMiniPos] = useState<{
    right: number;
    bottom: number;
  } | null>(null);
  const [ytExtractIssue, setYtExtractIssue] = useState<{
    articleId: number;
    kind: "no_captions" | "error";
    message: string | null;
    code?: string | null;
  } | null>(null);
  // Preserves the active text selection (or right-clicked link visual state)
  // across WKWebView's right-mousedown / contextmenu / right-mouseup cycle.
  const ctxSavedRangeRef = useRef<Range | null>(null);
  const ctxSavedTextRef = useRef("");
  const lastSelectionRangeRef = useRef<Range | null>(null);
  const lastSelectionTextRef = useRef("");
  const lastSelectionCollapsedAtRef = useRef<number>(0);
  const rightClickActiveRef = useRef(false);
  const restoringSelectionRef = useRef(false);
  const ctxMenuRef = useRef(ctxMenu);
  ctxMenuRef.current = ctxMenu;
  const ctxActiveLinkRef = useRef<HTMLAnchorElement | null>(null);
  const ctxSyntheticLinkRef = useRef(false);
  const ctxRafRef = useRef<number | null>(null);

  const isRangeUsable = useCallback((r: Range | null): r is Range => {
    if (!r) return false;
    if (r.startContainer && !r.startContainer.isConnected) return false;
    if (r.endContainer && !r.endContainer.isConnected) return false;
    return true;
  }, []);

  const rangeInsideScroller = useCallback((r: Range): boolean => {
    return (
      !r.commonAncestorContainer ||
      Boolean(scrollRef.current?.contains(r.commonAncestorContainer))
    );
  }, []);

  const measureSelectionRects = useCallback(
    (
      range: Range | null,
    ): { left: number; top: number; width: number; height: number }[] => {
      const scroller = scrollRef.current;
      if (!range || !scroller || typeof range.getClientRects !== "function")
        return [];
      const scrollerRect = scroller.getBoundingClientRect();
      const seen = new Set<string>();
      const rects: {
        left: number;
        top: number;
        width: number;
        height: number;
      }[] = [];
      for (const r of Array.from(range.getClientRects())) {
        if (r.width <= 0 || r.height <= 0) continue;
        const left = r.left - scrollerRect.left + scroller.scrollLeft;
        const top = r.top - scrollerRect.top + scroller.scrollTop;
        const key = `${Math.round(left)}:${Math.round(top)}:${Math.round(r.width)}:${Math.round(r.height)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rects.push({ left, top, width: r.width, height: r.height });
      }
      return rects;
    },
    [],
  );

  const applyCtxVisualHighlight = useCallback(
    (range: Range | null, useCssHighlight: boolean = true) => {
      if (!isRangeUsable(range)) return;
      restoringSelectionRef.current = true;
      try {
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range.cloneRange());
        }
      } catch {
        // Ignore invalid/detached range errors in synthetic tests or stale DOM.
      } finally {
        restoringSelectionRef.current = false;
      }
      if (!useCssHighlight) return;
      try {
        const highlights = (
          CSS as unknown as {
            highlights?: { set: (name: string, hl: unknown) => void };
          }
        )?.highlights;
        const HighlightCtor = (
          globalThis as unknown as {
            Highlight?: new (...ranges: Range[]) => unknown;
          }
        ).Highlight;
        if (highlights && HighlightCtor) {
          highlights.set(
            "papr-ctx-selection",
            new HighlightCtor(range.cloneRange()),
          );
        }
      } catch {
        // Ignore if CSS Custom Highlight API is unavailable.
      }
    },
    [isRangeUsable],
  );

  const clearCtxVisualHighlight = useCallback(() => {
    rightClickActiveRef.current = false;
    if (ctxRafRef.current != null) {
      window.cancelAnimationFrame(ctxRafRef.current);
      ctxRafRef.current = null;
    }
    try {
      const highlights = (
        CSS as unknown as { highlights?: { delete: (name: string) => void } }
      )?.highlights;
      highlights?.delete("papr-ctx-selection");
    } catch {
      // Ignore if CSS Custom Highlight API is unavailable.
    }
    if (ctxActiveLinkRef.current) {
      ctxActiveLinkRef.current.removeAttribute("data-ctx-active");
      ctxActiveLinkRef.current = null;
    }
    const wasSynthetic = ctxSyntheticLinkRef.current;
    ctxSyntheticLinkRef.current = false;
    ctxSavedRangeRef.current = null;
    ctxSavedTextRef.current = "";
    if (wasSynthetic) {
      restoringSelectionRef.current = true;
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // Ignore selection clear failures.
      } finally {
        restoringSelectionRef.current = false;
      }
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    lastSelectionRangeRef.current = null;
    lastSelectionTextRef.current = "";
    lastSelectionCollapsedAtRef.current = 0;
    rightClickActiveRef.current = false;

    const onSelectionChange = () => {
      if (restoringSelectionRef.current) return;
      const sel = window.getSelection();
      if (
        ctxMenuRef.current &&
        !ctxSyntheticLinkRef.current &&
        isRangeUsable(ctxSavedRangeRef.current)
      ) {
        const curText = sel && !sel.isCollapsed ? sel.toString().trim() : "";
        if (
          !sel ||
          sel.isCollapsed ||
          (ctxSavedTextRef.current && curText !== ctxSavedTextRef.current)
        ) {
          const useCssHighlight = !ctxMenuRef.current.selectionRects?.length;
          applyCtxVisualHighlight(ctxSavedRangeRef.current, useCssHighlight);
        }
        return;
      }
      if (rightClickActiveRef.current) return;
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const r = sel.getRangeAt(0);
        if (rangeInsideScroller(r)) {
          lastSelectionRangeRef.current = r.cloneRange();
          lastSelectionTextRef.current = sel.toString().trim();
          lastSelectionCollapsedAtRef.current = 0;
        }
      } else if (lastSelectionCollapsedAtRef.current === 0) {
        lastSelectionCollapsedAtRef.current = Date.now();
      }
    };

    const onWindowMouseDown = (e: MouseEvent) => {
      if (e.button === 0 && !e.ctrlKey) {
        const target = e.target as Element | null;
        if (target?.closest?.(".ctx-menu")) return;
        lastSelectionRangeRef.current = null;
        lastSelectionTextRef.current = "";
        lastSelectionCollapsedAtRef.current = 0;
        rightClickActiveRef.current = false;
        if (ctxMenuRef.current) {
          ctxSavedRangeRef.current = null;
          ctxSavedTextRef.current = "";
        }
      }
    };

    const onWindowMouseUp = (e: MouseEvent) => {
      if (e.button === 2 || rightClickActiveRef.current) {
        rightClickActiveRef.current = false;
        if (
          ctxMenuRef.current &&
          !ctxSyntheticLinkRef.current &&
          isRangeUsable(ctxSavedRangeRef.current)
        ) {
          const saved = ctxSavedRangeRef.current.cloneRange();
          const useCssHighlight = !ctxMenuRef.current.selectionRects?.length;
          applyCtxVisualHighlight(saved, useCssHighlight);
          if (ctxRafRef.current != null) {
            window.cancelAnimationFrame(ctxRafRef.current);
          }
          ctxRafRef.current = window.requestAnimationFrame(() => {
            ctxRafRef.current = null;
            applyCtxVisualHighlight(saved, useCssHighlight);
          });
        }
      }
    };

    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("mousedown", onWindowMouseDown, true);
    window.addEventListener("mouseup", onWindowMouseUp, true);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("mousedown", onWindowMouseDown, true);
      window.removeEventListener("mouseup", onWindowMouseUp, true);
    };
  }, [id, applyCtxVisualHighlight, isRangeUsable, rangeInsideScroller]);

  useEffect(() => {
    if (!ctxMenu) {
      clearCtxVisualHighlight();
    }
  }, [ctxMenu, clearCtxVisualHighlight]);

  useEffect(() => () => clearCtxVisualHighlight(), [clearCtxVisualHighlight]);
  // Host element the native original-page child webview is positioned over.
  const pageHostRef = useRef<HTMLDivElement>(null);
  // Article id we already auto-marked read via scroll, so a flurry of scroll
  // events near the foot doesn't fire `setRead` repeatedly before the
  // optimistic cache patch lands.
  const scrollMarkedRef = useRef<number | null>(null);
  // Single-flight guard for the rescue banner: a rapid double click must not
  // fire two requests, two toasts and two create-topic events.
  const rescuingFromTriageRef = useRef(false);
  // Article id we already auto-loaded the summary for (see the auto-summarize
  // effect), so dismissing the card keeps it closed for this article.
  const autoSummarizedRef = useRef<number | null>(null);
  const playTrack = usePlayer((s) => s.play);
  const playAndSeek = usePlayer((s) => s.playAndSeek);
  const enqueueTrack = usePlayer((s) => s.enqueue);
  const playerTrack = usePlayer((s) => s.track);
  const playerPlaying = usePlayer((s) => s.playing);
  const playerQueue = usePlayer((s) => s.queue);
  const ttsAutoScroll = usePlayer((s) => s.autoScroll);
  const jumpToSentence = usePlayer((s) => s.jumpToSentence);
  const playingSrc =
    playerPlaying && playerTrack?.kind === "audio" ? playerTrack.src : null;
  const ttsSentencesRef = useRef<DomSentence[]>([]);
  const [ttsDomVersion, setTtsDomVersion] = useState(0);
  const [ttsOverlayRects, setTtsOverlayRects] = useState<
    Array<{ top: number; left: number; width: number; height: number }>
  >([]);

  const article = useQuery({
    queryKey: ["article", id],
    queryFn: () => api.getArticle(id as number),
    enabled: id != null,
  });
  const a: ArticleDetail | undefined = article.data;
  const commentsUrl = useMemo(
    () => resolveCommentsUrl(a?.commentsUrl, a?.url),
    [a?.commentsUrl, a?.url],
  );
  const commentsHost = useMemo(
    () => extractCommentsHost(commentsUrl),
    [commentsUrl],
  );
  const commentsCopy = useMemo(
    () => getCommentsEntryCopy(i18n.language),
    [i18n.language],
  );

  const pinTopicMilestone = (topicId: number) => {
    if (id == null) return;
    // The save runs against this article and this editor session; its callback
    // must not clear a draft the user has since opened for another one.
    const savedFor = id;
    const session = pinSessionRef.current;
    // The draft can keep changing while the save is in flight (same article,
    // same session) — only clear it when it still holds the saved text.
    const version = noteVersionRef.current;
    const note = topicNote.trim();
    void api
      .topicPinMilestone(topicId, savedFor, note)
      .then(() => {
        onToast(t("topics.milestoneSaved"));
        if (
          idRef.current === savedFor &&
          pinSessionRef.current === session &&
          noteVersionRef.current === version
        ) {
          setTopicPinId(null);
          setTopicNote("");
        }
        void qc.invalidateQueries({ queryKey: ["article-topics", savedFor] });
        void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
        void qc.invalidateQueries({ queryKey: ["topic-articles", topicId] });
        void qc.invalidateQueries({ queryKey: ["topics"] });
      })
      .catch(reportError);
  };

  const unpinTopicMilestone = (topicId: number) => {
    if (id == null) return;
    void api
      .topicUnpinMilestone(topicId, id)
      .then(() => {
        onToast(t("topics.milestoneRemoved"));
        void qc.invalidateQueries({ queryKey: ["article-topics", id] });
        void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
        void qc.invalidateQueries({ queryKey: ["topic-articles", topicId] });
        void qc.invalidateQueries({ queryKey: ["topics"] });
      })
      .catch(reportError);
  };

  const articleTopics = useQuery({
    queryKey: ["article-topics", id],
    queryFn: () => api.topicListForArticle(id as number),
    enabled: id != null,
  });
  const [topicPinId, setTopicPinId] = useState<number | null>(null);
  const [topicNote, setTopicNote] = useState("");
  // Which open of the milestone editor a save belongs to. The article id alone
  // is not enough: reopening the editor (even for the same article) starts a
  // new session whose draft an older save must not clear.
  const pinSessionRef = useRef(0);
  // Bumped on every edit of the draft, so a save response knows whether the
  // text it saved is still the text on screen.
  const noteVersionRef = useRef(0);
  const openPinEditor = (topicId: number) => {
    pinSessionRef.current += 1;
    noteVersionRef.current += 1;
    setTopicPinId(topicId);
    setTopicNote("");
  };
  // Latest article id for async callbacks that must not act on a stale one.
  const idRef = useRef(id);
  idRef.current = id;

  // `M` pins the open article as a milestone. In a topic view the current
  // topic wins; otherwise the first matched topic is used.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingKey(e)) return;
      const st = useUi.getState();
      if (st.recordingShortcut) return;
      if (isEditableTarget(e.target)) return;
      if (hasActiveOverlay()) return;
      // A topic editor / health dialog owns the keyboard while it is up: its
      // M would otherwise mount this bar's autofocus input behind the dialog
      // and pull focus out of it.
      if (st.topicModalCount > 0) return;
      if (
        !matchesShortcut(e, "topic-pin-milestone", {
          overrides: st.shortcutOverrides,
          characterShortcutsMode: st.prefs.characterShortcutsMode,
        })
      ) {
        return;
      }
      const topics = articleTopics.data;
      if (!topics || topics.length === 0) return;
      e.preventDefault();
      const preferred =
        query.kind === "topic"
          ? topics.find((tp) => tp.topicId === query.value)
          : undefined;
      openPinEditor((preferred ?? topics[0]).topicId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [articleTopics.data, query]);

  // `Shift+C` opens the article's native community discussion URL in the
  // system browser when present and no input or dialog owns the keyboard.
  useEffect(() => {
    if (!commentsUrl) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingKey(e)) return;
      const st = useUi.getState();
      if (st.recordingShortcut) return;
      if (isEditableTarget(e.target)) return;
      if (hasActiveOverlay()) return;
      if (st.topicModalCount > 0) return;
      if (
        !matchesShortcut(e, "open-comments", {
          overrides: st.shortcutOverrides,
          characterShortcutsMode: st.prefs.characterShortcutsMode,
        })
      ) {
        return;
      }
      e.preventDefault();
      openUrl(commentsUrl).catch(() => {});
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [commentsUrl]);

  // Enabled integrations — the toolbar renders one button each. The raw
  // settings blob is shared with the settings dialog's query key, so an edit
  // there updates these buttons without an extra fetch.
  const integrationsQ = useQuery({
    queryKey: ["integrations"],
    queryFn: () => api.getSetting("integrations"),
  });
  const integrationSettings = useMemo(
    () => parseIntegrations(integrationsQ.data ?? null),
    [integrationsQ.data],
  );
  const integrations = useMemo(
    () => activeIntegrations(integrationSettings),
    [integrationSettings],
  );
  const eagleConfig = integrationSettings.builtins.eagle;
  const eagleEnabled = builtinReady("eagle", eagleConfig);
  const useAiSummary = integrationSettings.useAiSummary;
  // The one integration currently sending — its button spins and the rest
  // pause, so two sends can't race the article switch beneath them. The ref
  // guard also closes the double-click race before the state round-trips.
  const [runningIntegration, setRunningIntegration] = useState<string | null>(
    null,
  );
  const runningRef = useRef<string | null>(null);
  const runIntegration = async (item: ActiveIntegration, articleId: number) => {
    if (runningRef.current) return;
    runningRef.current = item.id;
    setRunningIntegration(item.id);
    const label = item.nameKey ? t(item.nameKey) : item.name;
    try {
      const out = await api.runIntegration({
        kind: item.kind,
        useAiSummary,
        config: item.config,
        articleId,
      });
      if (isSafeExternalUrl(out.url)) {
        const url = out.url;
        useToasts.getState().push({
          text: t("reader.integrationDone", { name: label }),
          tone: "default",
          priority: "info",
          duration: 6000,
          action: {
            label: t("common.open"),
            run: () => void openUrl(url).catch(() => {}),
          },
        });
      } else {
        toast.show(t("reader.integrationDone", { name: label }));
      }
    } catch (e) {
      toast.error(`${label}: ${errorText(e)}`);
    } finally {
      runningRef.current = null;
      setRunningIntegration(null);
    }
  };

  // Feed list, so the article's source feed can be checked for its per-feed
  // auto-translate flag. Shared cache key with the sidebar — no extra fetch.
  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  // Open-time rule actions for this article (`translate` / `summarize` /
  // `fulltext` / `open_original`), resolved against the live rules when the
  // article opens — so editing a rule affects matching articles old and new,
  // with no per-article state (rule edits invalidate this cache). The gate
  // below is `isFetching`, not `isLoading`: a cached-but-stale set (an
  // earlier open of the same article, invalidated by a rule edit) must not
  // be applied while this open's refetch is still running. A failed fetch —
  // first load *or* background refetch, where TanStack Query keeps the
  // previous (possibly stale) data around — degrades to "no rule actions".
  const ruleActionsQ = useQuery({
    queryKey: ["ruleActions", id],
    queryFn: () => api.getRuleActions(id!),
    enabled: !!id,
  });
  const ruleActions = ruleActionsQ.isError ? [] : (ruleActionsQ.data ?? []);
  const ruleAutoTranslate = ruleActions.includes("translate");
  const ruleAutoSummarize = ruleActions.includes("summarize");
  const autoTranslateFeed = !!(
    a && feeds.data?.find((f) => f.id === a.feedId)?.autoTranslate
  );
  // Effective open mode (issue #110): the feed's own setting, falling back to
  // the global default. A matching rule (`fulltext` → auto extraction,
  // `open_original` → embedded web view) is the most specific intent, so it
  // wins over both; `open_original` beats `fulltext` when rules ask for both.
  // `undefined` while the article, feed list or this open's rule fetch is
  // still in flight, so the open-mode/auto-extract effects below don't fire
  // before the whole picture is known. A failed feed list degrades to "no
  // feed override" (the global default) instead of stalling the effects for
  // good.
  const feedOpenMode = feeds.isError
    ? null
    : a && feeds.data
      ? (feeds.data.find((f) => f.id === a.feedId)?.openMode ?? null)
      : undefined;
  const ruleOpenMode = ruleActionsQ.isFetching
    ? undefined
    : ruleActions.includes("open_original")
      ? "web"
      : ruleActions.includes("fulltext")
        ? "extracted"
        : null;
  const openMode =
    feedOpenMode === undefined || ruleOpenMode === undefined
      ? undefined
      : (ruleOpenMode ?? feedOpenMode ?? defaultOpenMode);

  const contentMeta = useMemo(
    () => parseBodyMeta(a?.contentHtml || ""),
    [a?.contentHtml],
  );
  const extractedMeta = useMemo(
    () =>
      a?.extractedHtml && a.extractedHtml === a?.contentHtml
        ? contentMeta
        : parseBodyMeta(a?.extractedHtml || ""),
    [a?.extractedHtml, a?.contentHtml, contentMeta],
  );

  const readMinutes = useMemo(() => {
    return estimateReadMinutes(
      a?.extractedHtml ? extractedMeta.plainText : contentMeta.plainText,
    );
    // Recompute when the body changes — including after full-text extraction
    // replaces the short feed snippet, which keeps the same article id.
  }, [a?.extractedHtml, extractedMeta.plainText, contentMeta.plainText]);

  useEffect(() => {
    readMinutesRef.current = readMinutes;
    languageRef.current = i18n.language;
    if (readerView === "web" || !showReadingTime) return;
    syncRemainingTimeDom(scrollRatioRef.current);
  }, [
    readMinutes,
    showReadingTime,
    readerView,
    i18n.language,
    syncRemainingTimeDom,
  ]);

  // Reset scroll + extraction view on article change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    setShowExtracted(useUi.getState().prefs.defaultOpenMode === "extracted");
    setTranslationMode("original");
    setReaderView("reader");
    cancelScrollRaf();
    updateScrolled(false);
    applyScrollProgress(0);
    updateShowBackToTop(false);
    setOutlineOpen(false);
    setActiveFootnote(null);
    setFootnoteReturnTop(null);
    footnoteJumpLandedTopRef.current = null;
    setActiveHeadingIdx(0);
    setTagPick(null);
    setMutePopover(null);
    setMoreMenuOpen(false);
    setInfoCardOpen(false);
    setHoveredImage(null);
    setHeroStatus("loading");
    setHeroDataUrl(null);
    setWebviewState("loading");
    setYtSlotAbove(false);
    setYtMiniDismissed(false);
    setYtExtractIssue(null);
    scrollMarkedRef.current = null;
    // The summary card is per-article: close it so the next article starts
    // fresh (the auto-summarize preference re-opens it below when enabled).
    // The global docked AI assistant stays open across article switches so it
    // can follow the new article via auto-context.
    setAiOpen(false);
    autoSummarizedRef.current = null;
    // The milestone editor is per-article too: a draft typed for the previous
    // article must not survive the switch and be pinned to this one.
    setTopicPinId(null);
    setTopicNote("");
    // The open-mode marker resets with the view it books: the reset above
    // already put the reader back on the default body, so the next open of
    // the *same* article must re-apply its open mode (a mid-read feeds
    // refetch still can't yank the view — the marker is consumed right after
    // the effect applies it). The auto-translate marker lives in
    // useAutoTranslateOnOpen and resets with its view state there.
    openModeAppliedRef.current = null;
    highlightJumpArticleRef.current =
      id != null && useUi.getState().pendingHighlightScroll?.articleId === id
        ? id
        : null;
    probedHighlightArticleRef.current = null;
    // Scroll is NOT reset here — the layout effect below owns it in one place,
    // so a "return to previous article" restore (booked as
    // pendingRestoreScrollTop) can't be raced back to 0 after paint.
  }, [id]);

  // Scroll management in one pre-paint pass: returning from a cited article
  // restores the exact position booked in the store; any other article switch
  // starts at the top. Both run in a useLayoutEffect (not useEffect) so the
  // scroll position is committed before the first paint — a post-paint reset
  // would visibly flash, and a restore would lose to any earlier reset.
  const lastScrolledIdRef = useRef<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useLayoutEffect(() => {
    if (!a || !scrollRef.current) return;
    const pending = useUi.getState().pendingRestoreScrollTop;
    if (pending && pending.articleId === a.id) {
      scrollRef.current.scrollTop = pending.scrollTop;
      useUi.getState().consumeRestoreScrollTop();
      lastScrolledIdRef.current = a.id;
      return;
    }
    if (lastScrolledIdRef.current !== a.id) {
      scrollRef.current.scrollTop = 0;
      lastScrolledIdRef.current = a.id;
    }
    // `readerView` is a dependency: returning to a cached digest from a source
    // article's web view commits with the scroll container still unmounted
    // (the view reset to "reader" happens in the passive effect above), so
    // this effect must re-run once the container actually mounts.
  }, [a?.id, readerView]);

  // Apply the effective open mode once the article (and the feed list) is
  // available — declared after the reset above so it wins the same commit.
  // Applied once per open, so the toolbar toggles keep working afterwards
  // and a feeds refetch never yanks the view back mid-read.
  const openModeAppliedRef = useRef<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (!a || openMode === undefined || openModeAppliedRef.current === a.id)
      return;
    openModeAppliedRef.current = a.id;
    const keepReaderForHighlight =
      useUi.getState().pendingHighlightScroll?.articleId === a.id ||
      highlightJumpArticleRef.current === a.id;
    if (openMode === "web" && a.url) {
      if (!keepReaderForHighlight) setReaderView("web");
    } else if (probedHighlightArticleRef.current !== a.id) {
      setShowExtracted(openMode === "extracted");
    }
  }, [a, openMode]);

  useEffect(() => {
    if (
      a &&
      pendingHighlightScroll?.articleId === a.id &&
      readerView !== "reader"
    ) {
      setReaderView("reader");
    }
  }, [a, pendingHighlightScroll, readerView, setReaderView]);

  // Drive the native original-page child webview (page_view.rs) while in web
  // mode. It floats above the DOM, so we measure the host rect and keep the
  // webview aligned to it across window/sidebar resizes. (Switching articles
  // resets readerView to "reader" above, so a.url is stable within a session.)
  const articleUrl = a?.url ?? null;
  // Anything that floats over the reading area must suspend the page view: the
  // child webview floats above the whole DOM, so it would otherwise occlude a
  // covering modal (subscribe / settings / explore — issue #54), a context
  // menu raised over the reader (issue #74), or the tag picker. (The AI
  // summary card is inline in the article, so it doesn't count.) We *hide*
  // the webview rather than tear it down, so dismissing the overlay reveals
  // the already-loaded page instantly instead of reloading it (the bounds
  // keep syncing while hidden, below).
  const modalOpen = useUi((s) => s.modalOpen);
  const menuOpen = useUi((s) => s.menuOpen);
  const domOverlayOpen = useAnyOverlayOpen();
  const overlayOpen =
    modalOpen || menuOpen || tagPick != null || domOverlayOpen;
  // Read the latest value inside the lifecycle effect without making it a
  // dependency — overlays toggle visibility (below), never the webview's life.
  const overlayOpenRef = useRef(overlayOpen);
  overlayOpenRef.current = overlayOpen;

  // Webview lifecycle: create on entering web mode (or when the article's URL
  // changes), destroy on leaving. Bounds track the host across resizes even
  // while hidden, so re-showing never lands the page at a stale rect.
  // biome-ignore lint/correctness/useExhaustiveDependencies: webviewRetryTick intentionally retriggers api.openPageView on Retry
  useEffect(() => {
    const host = pageHostRef.current;
    if (readerView !== "web" || !isSafeWebUrl(articleUrl) || !host) return;

    const bounds = () => {
      const r = host.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    };
    let open = false;
    let cancelled = false;
    setWebviewState("loading");
    api.openPageView(articleUrl, bounds()).then(
      () => {
        open = true;
        // If teardown ran while this open was still in flight, the cleanup's
        // closePageView fired against a not-yet-created webview (a no-op) and
        // would leave this one orphaned above the DOM — close it now.
        if (cancelled) {
          api.closePageView().catch(() => {});
          return;
        }
        setWebviewState("ready");
        // Created visible by default; if an overlay is already up (e.g. a
        // modal was open when web mode was toggled on), hide it at once.
        if (overlayOpenRef.current)
          api.setPageViewVisible(false).catch(() => {});
      },
      () => {
        if (cancelled) return;
        setWebviewState("error");
      },
    );

    const sync = () => {
      if (open && !cancelled) api.setPageViewBounds(bounds()).catch(() => {});
    };
    const ro = new ResizeObserver(sync);
    ro.observe(host);
    window.addEventListener("resize", sync);

    return () => {
      cancelled = true;
      ro.disconnect();
      window.removeEventListener("resize", sync);
      api.closePageView().catch(() => {});
    };
  }, [readerView, articleUrl, webviewRetryTick]);

  // Visibility: toggle the webview as overlays come and go, without reloading.
  // No-op (backend-side) when no webview is open.
  useEffect(() => {
    if (readerView !== "web" || !articleUrl) return;
    api.setPageViewVisible(!overlayOpen).catch(() => {});
  }, [overlayOpen, readerView, articleUrl]);

  // Event-driven load/error handling and backend proxy recovery for article-
  // body images. The webview sends no Referer (see sanitize.rs) — right for
  // blacklist-style hotlink protection (*.sinaimg.cn) but fatal on hosts that
  // *require* one (cdnfile.sspai.com 403s a bare request). A failed image gets
  // one retry through the backend (`api.fetchImage`) and is swapped to an
  // inline data: URL with the original URL preserved in `data-papr-src` for
  // context-menu copy/save actions. Images that still fail stay inside a
  // quiet, non-collapsing placeholder frame (`data-papr-state="error"`) rather
  // than collapsing via `display: none`, so reading prose never shifts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const pageUrl = a?.url;
    let alive = true;
    const markFailed = (img: HTMLImageElement, originalSrc: string) => {
      if (
        originalSrc &&
        !img.dataset.paprSrc &&
        /^https?:\/\//.test(originalSrc)
      ) {
        img.dataset.paprSrc = originalSrc;
      }
      img.dataset.paprState = "error";
      img.removeAttribute("srcset");
      if (img.getAttribute("src") !== BROKEN_IMG_PLACEHOLDER_SRC) {
        img.src = BROKEN_IMG_PLACEHOLDER_SRC;
      }
      const trigger = img.closest("button.reader-img-trigger");
      if (trigger) {
        trigger.replaceWith(img);
      }
    };
    const recover = async (img: HTMLImageElement) => {
      if (img.dataset.paprState === "error") return;
      const src = img.dataset.paprSrc || img.getAttribute("src") || "";
      if (img.dataset.paprRetried || !/^https?:\/\//.test(src)) {
        markFailed(img, src);
        return;
      }
      img.dataset.paprRetried = "1";
      img.dataset.paprState = "loading";
      try {
        // A merged digest's images carry the *original* article URL in
        // data-source-url — hotlink protection checks that Referer, not the
        // digest's (nonexistent) page URL.
        const referer = img.getAttribute("data-source-url") || pageUrl;
        const buf = await api.fetchImage(src, referer);
        if (!alive) return;
        img.dataset.paprSrc = src;
        img.src = imageDataUrl(src, buf);
      } catch {
        if (!alive) return;
        markFailed(img, src);
      }
    };
    const applyImageClassification = (img: HTMLImageElement) => {
      if (img.dataset.paprState === "error") return;
      const kind = classifyBodyImage(img);
      img.dataset.paprImgKind = kind;
      if (kind === "inline") {
        const trigger = img.closest("button.reader-img-trigger");
        if (trigger && trigger.childElementCount === 1) {
          trigger.replaceWith(img);
        }
      }
    };
    const onLoad = (e: Event) => {
      const img = e.currentTarget as HTMLImageElement;
      if (img.dataset.paprState === "error") return;
      img.dataset.paprState = "loaded";
      applyImageClassification(img);
    };
    const onError = (e: Event) =>
      void recover(e.currentTarget as HTMLImageElement);
    const watched: HTMLImageElement[] = [];
    el.querySelectorAll("img").forEach((img) => {
      img.addEventListener("load", onLoad);
      img.addEventListener("error", onError);
      watched.push(img);
      applyImageClassification(img);
      if (img.complete) {
        if (img.naturalWidth > 0) {
          if (img.dataset.paprState !== "error") {
            img.dataset.paprState = "loaded";
            applyImageClassification(img);
          }
        } else {
          void recover(img);
        }
      } else {
        img.dataset.paprState = "loading";
      }
    });
    return () => {
      alive = false;
      watched.forEach((img) => {
        img.removeEventListener("load", onLoad);
        img.removeEventListener("error", onError);
      });
    };
  }, [
    a?.id,
    a?.url,
    showExtracted,
    a?.extractedHtml,
    translationMode,
    a?.translatedHtml,
  ]);

  // Same proactive proxy for the reader hero. These hosts need a Referer that
  // only the Rust fetch path can provide; waiting for `onError` leaves a broken
  // image visible in WKWebView on some builds.
  useEffect(() => {
    if (
      !a?.imageUrl ||
      heroDataUrl ||
      heroStatus === "error" ||
      !needsImageProxy(a.imageUrl)
    )
      return;
    let alive = true;
    const articleId = a.id;
    api
      .fetchImage(a.imageUrl, a.url)
      .then((buf) => {
        if (!alive || useUi.getState().selectedArticleId !== articleId) return;
        setHeroDataUrl(imageDataUrl(a.imageUrl!, buf));
      })
      .catch(() => {
        if (!alive || useUi.getState().selectedArticleId !== articleId) return;
        setHeroStatus("error");
      });
    return () => {
      alive = false;
    };
  }, [a?.id, a?.imageUrl, a?.url, heroDataUrl, heroStatus]);

  // Mark as read once when an unread article is opened (if the user opted in).
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (a && !a.isRead && markReadOnOpen) actions.setRead(a.id, true);
  }, [a?.id]);

  // The extracted article id travels as the mutation variable, not via the
  // `a` closure: extraction is async and the user can switch articles before
  // it resolves. Keying onSuccess off the live `a` would invalidate the wrong
  // article (the extracted text never shows on return) and toast "full text
  // extracted" while reading an unrelated, un-extracted article.
  const extract = useMutation({
    mutationFn: (articleId: number) => api.extractFulltext(articleId),
    onMutate: (articleId) => {
      setYtExtractIssue((prev) =>
        prev?.articleId === articleId ? null : prev,
      );
    },
    onSuccess: (data, articleId) => {
      qc.invalidateQueries({ queryKey: ["article", articleId] });
      // Only the article still on screen should flip into the extracted view
      // and surface the toast.
      if (useUi.getState().selectedArticleId === articleId) {
        if (typeof data === "string" && data.trim().length === 0) {
          setYtExtractIssue({ articleId, kind: "no_captions", message: null });
          return;
        }
        setYtExtractIssue(null);
        setShowExtracted(true);
        onToast(t("reader.fullTextExtracted"));
      }
    },
    onError: (e, articleId) => {
      const code = errorCode(e);
      if (code === "youtubeAuthInvalid") {
        setYtNeedsReauth(true);
      }
      if (useUi.getState().selectedArticleId === articleId) {
        setYtExtractIssue({
          articleId,
          kind: code === "youtubeNoCaptions" ? "no_captions" : "error",
          message:
            code && YOUTUBE_PLAYABILITY_ERROR_CODES.has(code)
              ? errorText(e)
              : null,
          code,
        });
      }
      reportError(e);
    },
  });

  // The default translation target + engine, switched inline from the toolbar
  // The default target language + engine come from Settings. The toolbar can
  // override them per translation, but only temporarily: the override is not
  // written back and resets to the default when switching articles. The article's
  // cached `translatedLang` (and any running job's `lang`) is compared against the
  // effective `targetLang` to decide whether a translation is current for it.
  const translateSetting = useQuery({
    queryKey: ["setting", "translate_target_lang"],
    queryFn: () => api.getSetting("translate_target_lang"),
  });
  const defaultLang = translateSetting.data || i18n.language;
  const engineSetting = useQuery({
    queryKey: ["setting", "translate_engine"],
    queryFn: () => api.getSetting("translate_engine"),
  });
  const defaultEngine = engineSetting.data || "llm";
  // `null` = follow the default; a string = a temporary per-article override.
  const [tmpLang, setTmpLang] = useState<string | null>(null);
  const [tmpEngine, setTmpEngine] = useState<string | null>(null);
  const targetLang = tmpLang ?? defaultLang;
  const engine = tmpEngine ?? defaultEngine;
  // Both translate settings must have finished loading before an *automatic*
  // translation may start: while they are in flight, `targetLang` / `engine`
  // above are only the UI-language / "llm" fallbacks, so a rule- or feed-
  // driven translate would start with the wrong configuration and consume
  // the once-per-open marker. A failed settings query skips auto-translate
  // for this session (the toolbar toggle stays available) instead of
  // guessing.
  const translateConfigReady =
    translateSetting.isSuccess && engineSetting.isSuccess;
  // Drop the temporary overrides when the article changes so each article opens
  // on the configured defaults.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    setTmpLang(null);
    setTmpEngine(null);
  }, [id]);

  // Background translation jobs run independently of this view, so several
  // articles can translate at once and switching away never interrupts one.
  const startTranslate = useTranslationJobs((s) => s.translate);
  const cancelTranslate = useTranslationJobs((s) => s.cancel);
  const job = useTranslationJobs((s) => (id != null ? s.jobs[id] : undefined));

  // Parser articles (X, xiaohongshu, kuaishou — see `parsers.ts`) are
  // rendered entirely by their parser, and that rendering is the final
  // content — there is no web page behind it worth extracting. A URL fetch
  // for these permalinks returns the logged-out SPA shell (or, for xiaohongshu
  // / kuaishou, a login or captcha wall), so an extraction stored by an
  // earlier version must never win over the card, and the extract/toggle
  // controls are hidden below.
  // A merged digest that lives on a parser feed (dedup run started in an
  // X / 小红书 / 快手 view) is NOT a parser post: its source type describes the
  // feed it was filed under, but the body is our synthesized long-form
  // article and the standard title header must render.
  const isXPost =
    a?.sourceType != null &&
    isParserSourceType(a.sourceType) &&
    a.articleKind !== "ai_merged";
  // Whether a full-text extraction for the current article is still "in play":
  // in flight (auto or manual), or planned and not finished successfully.
  // While it is, the auto-translate and auto-summary effects hold off — their
  // input is the article body, and starting them on the feed's stub would
  // translate the excerpt and cache that result for good (the translation
  // cache is keyed by language, not content), or summarise an empty body
  // (ai_summarize fails with noArticleBody and the card's failed state blocks
  // the auto retry). A *failed* planned extraction falls back to the stub: the
  // article's extraction was attempted, so waiting would skip the behaviour
  // for good. Declared here (next to the extract mutation and `isXPost` it
  // reads) and consumed by the two effects below and the auto-extract effect.
  const extractionPlanned =
    openMode === "extracted" &&
    !!a?.url &&
    !a?.extractedHtml &&
    !isXPost &&
    (feedOpenMode === "extracted" ||
      ruleOpenMode === "extracted" ||
      contentMeta.plainText.trim().length < 800);
  const extractionBlocking =
    extract.isPending ||
    (extractionPlanned && !(extract.isError && extract.variables === a?.id));
  // The source badge carries each parser platform's own glyph (PARSER_META),
  // not a hardcoded X — xiaohongshu and kuaishou articles are parser posts
  // too, and "X" would mislabel them.
  const parserGlyph =
    a && isParserSourceType(a.sourceType)
      ? PARSER_META[a.sourceType as ParserKey].glyph
      : "X";
  // Auto-load the summary (Folo-style): with the preference on — or a matching
  // rule asking for `summarize` — the card appears once the article is ready.
  // "Ready" waits for the effective open mode (so the article isn't summarised
  // from the feed's stub while it is still unknown whether a full-text
  // extraction will run and replace it — the summary is cached on the row),
  // for this open's rule fetch (`isFetching`, so a stale cached set is never
  // honoured), and for any planned/in-flight full-text extraction
  // (`extractionBlocking`) to settle. A cached summary shows instantly, a
  // missing one starts generating (see AISummary). Fires once per open and
  // only while the card is closed, so dismissing it keeps it closed for this
  // article; switching away and back loads it again.
  const autoSummarizeNow = autoSummarize || ruleAutoSummarize;
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (
      !a ||
      openMode === undefined ||
      ruleActionsQ.isFetching ||
      extractionBlocking ||
      !autoSummarizeNow
    )
      return;
    // A merged digest is already the distilled form of its sources — auto-
    // summarizing the summary wastes a generation for no new information.
    // The toolbar button still lets the user summarize it manually.
    if (a.articleKind === "ai_merged") return;
    if (autoSummarizedRef.current === a.id) return;
    autoSummarizedRef.current = a.id;
    setAiOpen(true);
  }, [
    a?.id,
    autoSummarizeNow,
    openMode,
    ruleActionsQ.isFetching,
    extractionBlocking,
  ]);
  const hasExtracted = !!a?.extractedHtml && !isXPost;
  const canTranslate = !!(a?.extractedHtml || a?.contentHtml);
  const baseBody = isXPost
    ? a?.contentHtml || ""
    : (showExtracted && a?.extractedHtml ? a.extractedHtml : a?.contentHtml) ||
      "";
  const jobForTarget = job && job.lang === targetLang ? job : undefined;
  const translating = jobForTarget?.status === "translating";
  const cancelling = jobForTarget?.status === "cancelling";
  const translationActive = translating || cancelling;
  const cachedValid = !!a?.translatedHtml && a.translatedLang === targetLang;
  const partialCachedValid = hasPartialTranslationCache(a, targetLang);
  const pausedByJob = jobForTarget?.status === "cancelled";
  const isPaused =
    pausedByJob || (!translationActive && !cachedValid && partialCachedValid);
  const translatedBody =
    jobForTarget?.html || (cachedValid ? (a?.translatedHtml ?? "") : "");
  // The title must come from the same translation run as the body on screen:
  // a fresh job's title paired with a still-cached body (or the reverse) would
  // show two different translations at once. So when the displayed body comes
  // from the job (streaming or finished) take the job's title — the original
  // heading stays until the job's own title event lands — and when the body
  // comes from the DB cache take the cached title. Rows cached before title
  // translation have neither — the original title shows.
  const bodyFromJob =
    !!jobForTarget &&
    (!!jobForTarget.html ||
      Object.keys(jobForTarget.blocks).length > 0 ||
      translationActive);
  const translatedBlocks = useMemo<Record<string, string>>(() => {
    if (bodyFromJob) return jobForTarget.blocks;
    if (
      (cachedValid || partialCachedValid) &&
      a?.translatedBlocks &&
      a.translatedBlocks.length > 0
    ) {
      const map: Record<string, string> = {};
      for (const b of a.translatedBlocks) {
        map[b.key] = b.html;
      }
      return map;
    }
    return {};
  }, [
    bodyFromJob,
    jobForTarget?.blocks,
    cachedValid,
    partialCachedValid,
    a?.translatedBlocks,
  ]);
  const hasBlocks = Object.keys(translatedBlocks).length > 0;
  const translatedTitle = !isTranslatedView
    ? ""
    : bodyFromJob
      ? jobForTarget.title
      : cachedValid
        ? (a?.translatedTitle ?? "")
        : "";
  const hasTranslation = !!translatedBody || hasBlocks;
  const showToggle = hasTranslation || translationActive || isPaused;
  const isLegacyCachedOnly =
    translationMode === "bilingual" &&
    cachedValid &&
    !hasBlocks &&
    !translationActive;
  const sourceBlockCount = useMemo(
    () => (isPaused ? countTranslatableBlocks(baseBody) : 0),
    [isPaused, baseBody],
  );
  // A reopened article (or one whose job was cleared) has no in-memory
  // counters, so derive the paused progress from the cached blocks instead of
  // showing "Paused 0/N".
  const needsCachedPauseCounters =
    isPaused &&
    !pausedByJob &&
    sourceBlockCount > 0 &&
    Object.keys(translatedBlocks).length > 0;
  const statusPhase: TranslationControlPhase = cancelling
    ? "cancelling"
    : translating
      ? "translating"
      : isPaused
        ? "paused"
        : "done";
  const statusDone = needsCachedPauseCounters
    ? Object.keys(translatedBlocks).length
    : translationActive || pausedByJob
      ? (jobForTarget?.done ?? 0)
      : Object.keys(translatedBlocks).length;
  const statusTotal = needsCachedPauseCounters
    ? sourceBlockCount
    : translationActive || pausedByJob
      ? (jobForTarget?.total ?? 0)
      : sourceBlockCount;
  const statusRemaining =
    statusTotal > 0 ? Math.max(0, statusTotal - statusDone) : 0;
  const normalizedTargetLang = useMemo(
    () => normalizeBcp47Lang(targetLang),
    [targetLang],
  );
  const bilingualBody = useMemo(
    () =>
      translationMode === "bilingual" && hasBlocks
        ? interleaveBilingualHtml(
            baseBody,
            translatedBlocks,
            normalizedTargetLang,
          )
        : "",
    [
      translationMode,
      hasBlocks,
      baseBody,
      translatedBlocks,
      normalizedTargetLang,
    ],
  );
  const body =
    translationMode === "original"
      ? baseBody
      : translationMode === "bilingual"
        ? bilingualBody ||
          (translationActive ? baseBody : translatedBody || baseBody)
        : translatedBody ||
          (translationActive
            ? `<p><em>${t("reader.translating")}</em></p>`
            : baseBody);
  const preparedBody = useMemo(() => rewriteTcoLinkText(body), [body]);
  const probeHighlightVariantForArticle = useCallback(
    (hl: Highlight): boolean => {
      if (!a || hl.articleId !== a.id) return false;
      const matched = probeHighlightVariant({
        anchor: {
          quote: hl.quote,
          prefix: hl.prefix,
          suffix: hl.suffix,
          textOffset: hl.textOffset,
        },
        currentShowExtracted: showExtracted,
        currentTranslationMode: translationMode,
        feedHtml: a.contentHtml || "",
        extractedHtml: hasExtracted ? a.extractedHtml || "" : "",
        translatedHtml: translatedBody,
        translatedBlocks,
        transformHtml: rewriteTcoLinkText,
      });
      if (!matched) return false;
      probedHighlightArticleRef.current = a.id;
      if (matched.showExtracted !== showExtracted) {
        setShowExtracted(matched.showExtracted);
      }
      if (matched.translationMode !== translationMode) {
        setTranslationMode(matched.translationMode);
      }
      return true;
    },
    [
      a,
      hasExtracted,
      showExtracted,
      translationMode,
      translatedBody,
      translatedBlocks,
    ],
  );
  const rawDisplayBody =
    proxiedBody?.source === preparedBody ? proxiedBody.html : preparedBody;
  const displayBody =
    enhancedBody?.source === rawDisplayBody
      ? enhancedBody.html
      : rawDisplayBody;
  const noContentHtml = `<p><em>${t("reader.noContent")}</em></p>`;

  useEffect(() => {
    if (
      !rawDisplayBody ||
      (!hasCodeBlocks(rawDisplayBody) && !hasMathDelimiters(rawDisplayBody))
    ) {
      setEnhancedBody(null);
      return;
    }
    let alive = true;
    enhanceArticleHtml(rawDisplayBody)
      .then((html) => {
        if (!alive) return;
        setEnhancedBody(
          html === rawDisplayBody ? null : { source: rawDisplayBody, html },
        );
      })
      .catch(() => {
        if (alive) setEnhancedBody(null);
      });
    return () => {
      alive = false;
    };
  }, [rawDisplayBody]);

  useEffect(() => {
    if (readerView === "web") setTypoOpen(false);
  }, [readerView]);

  const audioEnclosures = useMemo(() => {
    const seen = new Set<string>();
    const out: NonNullable<typeof a>["enclosures"] = [];
    for (const enc of a?.enclosures ?? []) {
      if (!enc.mimeType?.toLowerCase().startsWith("audio")) continue;
      const url = enc.url?.trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push(enc);
    }
    return out;
  }, [a?.enclosures]);
  const hasPrimaryAudio = Boolean(a && audioEnclosures.length > 0);
  const podcastCues = useMemo(
    () => parseTranscriptCuesFromHtml(a?.extractedHtml),
    [a?.extractedHtml],
  );
  const hasPodcastTranscript = podcastCues.length > 0;
  const canLoadPodcastTranscript =
    Boolean(a?.transcriptUrl) && !hasPodcastTranscript;
  const { data: fetchedStructuredChapters } = useQuery({
    queryKey: ["podcast-chapters", a?.id, a?.chaptersUrl],
    queryFn: () =>
      a && typeof api.fetchPodcastChapters === "function"
        ? api.fetchPodcastChapters(a.id)
        : Promise.resolve([]),
    enabled: Boolean(
      hasPrimaryAudio &&
        a?.chaptersUrl &&
        !a?.chaptersJson &&
        typeof api.fetchPodcastChapters === "function",
    ),
    staleTime: 10 * 60_000,
  });

  const podcastChapters = useMemo(() => {
    if (!hasPrimaryAudio) return [];
    return resolvePodcastChapters({
      fetchedChapters: fetchedStructuredChapters,
      chaptersJson: a?.chaptersJson,
      showNotesHtml: a?.contentHtml,
    }).chapters;
  }, [
    hasPrimaryAudio,
    fetchedStructuredChapters,
    a?.chaptersJson,
    a?.contentHtml,
  ]);

  const primaryAudioTrack = useMemo<AudioTrack | null>(() => {
    if (!a || audioEnclosures.length === 0) return null;
    return {
      kind: "audio",
      articleId: a.id,
      feedId: a.feedId,
      title: a.title,
      feedTitle: a.feedTitle,
      src: audioEnclosures[0].url,
      artwork: a.imageUrl,
      durationSecs: a.durationSecs ?? null,
      chapters: podcastChapters.length > 0 ? podcastChapters : undefined,
    };
  }, [a, audioEnclosures, podcastChapters]);

  useEffect(() => {
    if (a?.id != null && podcastChapters.length > 0) {
      usePlayer.getState().setTrackChapters(a.id, podcastChapters);
    }
  }, [a?.id, podcastChapters]);

  const { data: podcastDownload } = useQuery({
    queryKey: ["podcast-download", a?.id],
    queryFn: () =>
      a && typeof api.getPodcastDownload === "function"
        ? api.getPodcastDownload(a.id)
        : Promise.resolve(null),
    enabled: Boolean(
      primaryAudioTrack &&
        a?.id != null &&
        typeof api.getPodcastDownload === "function",
    ),
    staleTime: 30_000,
  });

  const [downloadProgress, setDownloadProgress] = useState<{
    articleId: number;
    downloadedBytes: number;
    totalBytes: number | null;
    status: string;
  } | null>(null);
  const [confirmDeleteDownload, setConfirmDeleteDownload] = useState<{
    articleId: number;
    sizeBytes: number;
  } | null>(null);

  useEffect(() => {
    setConfirmDeleteDownload(null);
    if (!hasPrimaryAudio || a?.id == null) {
      setDownloadProgress(null);
      return;
    }
    const targetId = a.id;
    setDownloadProgress((prev) =>
      prev && prev.articleId === targetId ? prev : null,
    );
    let active = true;
    let unlisten: (() => void) | null = null;
    listen<{
      articleId: number;
      downloadedBytes: number;
      totalBytes: number | null;
      status: string;
    }>("podcast-download-progress", (event) => {
      if (!active || event.payload.articleId !== targetId) return;
      if (
        event.payload.status === "completed" ||
        event.payload.status === "failed" ||
        event.payload.status === "cancelled"
      ) {
        setDownloadProgress((prev) =>
          prev?.articleId === targetId ? null : prev,
        );
        void qc.invalidateQueries({ queryKey: ["podcast-download", targetId] });
        void qc.invalidateQueries({ queryKey: ["podcast-downloads"] });
      } else {
        setDownloadProgress(event.payload);
      }
    })
      .then((fn) => {
        if (!active) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [hasPrimaryAudio, a?.id, qc]);

  const startPodcastDownload = useMutation({
    mutationFn: (articleId: number) => api.downloadPodcastEpisode(articleId),
    onSuccess: (_res, articleId) => {
      setDownloadProgress((prev) =>
        prev?.articleId === articleId ? null : prev,
      );
      void qc.invalidateQueries({ queryKey: ["podcast-download", articleId] });
      void qc.invalidateQueries({ queryKey: ["podcast-downloads"] });
      onToast(t("reader.podcastDownloadedToast"));
    },
    onError: (err, articleId) => {
      setDownloadProgress((prev) =>
        prev?.articleId === articleId ? null : prev,
      );
      void qc.invalidateQueries({ queryKey: ["podcast-download", articleId] });
      void qc.invalidateQueries({ queryKey: ["podcast-downloads"] });
      if (errorCode(err) === "podcastDownloadCancelled") {
        return;
      }
      onToast(errorText(err));
    },
  });

  const cancelPodcastDownloadMut = useMutation({
    mutationFn: (articleId: number) => api.cancelPodcastDownload(articleId),
    onSettled: (_res, _err, articleId) => {
      setDownloadProgress((prev) =>
        prev?.articleId === articleId ? null : prev,
      );
      void qc.invalidateQueries({ queryKey: ["podcast-download", articleId] });
      void qc.invalidateQueries({ queryKey: ["podcast-downloads"] });
    },
  });

  const deletePodcastDownloadMut = useMutation({
    mutationFn: (articleId: number) => api.deletePodcastDownload(articleId),
    onSuccess: (_res, articleId) => {
      void qc.invalidateQueries({ queryKey: ["podcast-download", articleId] });
      void qc.invalidateQueries({ queryKey: ["podcast-downloads"] });
      onToast(t("reader.podcastCacheDeletedToast"));
    },
    onError: (err) => {
      onToast(errorText(err));
    },
  });
  const podcastDefaultTab = useUi((s) => s.prefs.podcastDefaultTab);
  const podcastStudyTabsEnabled = useUi((s) => s.prefs.podcastStudyTabsEnabled);
  const podcastSubtitleMode = useUi((s) => s.prefs.podcastSubtitleMode);
  const podcastAutoTranslate = useUi((s) => s.prefs.podcastAutoTranslate);
  const podcastAsrMode = useUi((s) => s.prefs.podcastAsrMode);
  const podcastAsrLocalEngine = useUi((s) => s.prefs.podcastAsrLocalEngine);
  const podcastAsrLanguage = useUi((s) => s.prefs.podcastAsrLanguage);
  const podcastAsrCloudProvider = useUi((s) => s.prefs.podcastAsrCloudProvider);
  const podcastShowInlineTimestamps = useUi(
    (s) => s.prefs.podcastShowInlineTimestamps,
  );
  const podcastAutoFollow = useUi((s) => s.prefs.podcastAutoFollow);
  const [podcastView, setPodcastView] = useState<PodcastTab>("shownotes");
  const isPodcastTranscriptView =
    (hasPodcastTranscript || Boolean(primaryAudioTrack)) &&
    podcastView === "transcript";
  const isPodcastStudyView =
    Boolean(primaryAudioTrack) &&
    podcastStudyTabsEnabled &&
    (podcastView === "guide" || podcastView === "deepread");
  const canUseReaderFind =
    Boolean(a) &&
    readerView !== "web" &&
    !isPodcastTranscriptView &&
    !isPodcastStudyView;

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findFocusTrigger, setFindFocusTrigger] = useState(0);

  const closeReaderFind = useCallback(() => {
    clearReaderFindHighlights(bodyRef.current);
    setFindOpen(false);
  }, []);

  const openReaderFind = useCallback(() => {
    const seed = getSelectedFindSeed(bodyRef.current);
    if (seed) setFindQuery(seed);
    setFindOpen(true);
    setFindFocusTrigger((n) => n + 1);
  }, []);

  // Reset find state and clear any temporary search highlights on article change
  // or when leaving standard article body view (e.g., web iframe / podcast transcript).
  // biome-ignore lint/correctness/useExhaustiveDependencies: id intentionally triggers cleanup when switching articles
  useEffect(() => {
    clearReaderFindHighlights(bodyRef.current);
    setFindOpen(false);
    setFindQuery("");
  }, [id]);

  useEffect(() => {
    if (!canUseReaderFind && findOpen) {
      closeReaderFind();
    }
  }, [canUseReaderFind, findOpen, closeReaderFind]);

  // `Mod+F` opens/focuses the in-article floating find bar when viewing a
  // standard article body with no modal/overlay owning the keyboard.
  useEffect(() => {
    if (!canUseReaderFind) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingKey(e)) return;
      const st = useUi.getState();
      if (st.recordingShortcut) return;
      if (hasActiveOverlay()) return;
      if (st.topicModalCount > 0) return;

      if (
        matchesShortcut(e, "find-in-article", {
          overrides: st.shortcutOverrides,
          characterShortcutsMode: st.prefs.characterShortcutsMode,
        })
      ) {
        const targetEl = e.target instanceof Element ? e.target : null;
        const inFindBar = Boolean(targetEl?.closest(".reader-find-bar"));
        if (isEditableTarget(e.target) && !inFindBar) return;
        e.preventDefault();
        openReaderFind();
        return;
      }

      if (findOpen && e.key === "Escape") {
        e.preventDefault();
        closeReaderFind();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canUseReaderFind, findOpen, openReaderFind, closeReaderFind]);

  const [chaptersOpen, setChaptersOpen] = useState(false);
  const chaptersWrapRef = useRef<HTMLDivElement>(null);
  const chaptersBtnRef = useRef<HTMLButtonElement>(null);
  const podcastAutoTranslatedRef = useRef<number | null>(null);
  const podcastSubtitleInitRef = useRef<number | null>(null);
  const asrRunningForId = usePodcastAsr((s) =>
    id != null ? s.transcriptions[id]?.status === "running" : false,
  );

  // Reset podcast sub-view & chapters popover when switching articles,
  // honoring the user's Podcast Settings (`podcastDefaultTab` + `podcastStudyTabsEnabled`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: id intentionally triggers per-article reset
  useEffect(() => {
    setChaptersOpen(false);
    const preferred = podcastDefaultTab;
    const studyEnabled = podcastStudyTabsEnabled;
    if (asrRunningForId) {
      setPodcastView("transcript");
    } else if (
      studyEnabled &&
      (preferred === "guide" || preferred === "deepread") &&
      primaryAudioTrack
    ) {
      setPodcastView(preferred);
    } else if (preferred === "shownotes") {
      setPodcastView("shownotes");
    } else if (hasPodcastTranscript) {
      setPodcastView("transcript");
    } else {
      setPodcastView("shownotes");
    }
  }, [
    id,
    hasPodcastTranscript,
    primaryAudioTrack,
    podcastDefaultTab,
    podcastStudyTabsEnabled,
    // asrRunningForId is intentionally read but not in deps: a job
    // starting/finishing for the same article is handled by the effect below,
    // so cancel/error does not reset the sub-view the user is on.
  ]);

  // A running background ASR job for the open episode forces the transcript
  // tab, without resetting the sub-view when the job later errors or cancels.
  // biome-ignore lint/correctness/useExhaustiveDependencies: id re-applies live job state on article switch
  useEffect(() => {
    if (asrRunningForId) setPodcastView("transcript");
  }, [id, asrRunningForId]);

  // Apply default podcast subtitle display mode & optional auto-translate once
  // per episode when a transcript is present.
  useEffect(() => {
    if (!a || !hasPodcastTranscript) return;
    if (podcastSubtitleInitRef.current !== a.id) {
      podcastSubtitleInitRef.current = a.id;
      if (podcastSubtitleMode !== "original" && hasTranslation) {
        setTranslationMode(podcastSubtitleMode);
      }
    }
    if (
      podcastAutoTranslate &&
      podcastAutoTranslatedRef.current !== a.id &&
      !hasTranslation &&
      !translating &&
      !extractionBlocking
    ) {
      podcastAutoTranslatedRef.current = a.id;
      startTranslate(a.id, targetLang, engine, false);
      setTranslationMode(
        podcastSubtitleMode === "original" ? "bilingual" : podcastSubtitleMode,
      );
    }
  }, [
    a,
    hasPodcastTranscript,
    hasTranslation,
    translating,
    extractionBlocking,
    podcastSubtitleMode,
    podcastAutoTranslate,
    targetLang,
    engine,
    startTranslate,
  ]);

  const closeChapters = useCallback(() => {
    setChaptersOpen(false);
    const active = document.activeElement;
    if (
      chaptersBtnRef.current &&
      (!active ||
        active === document.body ||
        chaptersWrapRef.current?.contains(active))
    ) {
      chaptersBtnRef.current.focus();
    }
  }, []);

  useDismiss(chaptersWrapRef, closeChapters, {
    enabled: chaptersOpen,
    defer: false,
  });

  const handleSelectChapter = useCallback(
    (startSec: number) => {
      if (primaryAudioTrack) {
        playAndSeek(primaryAudioTrack, startSec);
      }
      closeChapters();
    },
    [closeChapters, playAndSeek, primaryAudioTrack],
  );

  const [officialTranscriptError, setOfficialTranscriptError] = useState<{
    articleId: number;
    message: string;
  } | null>(null);

  const loadPodcastTranscript = useMutation({
    mutationFn: (articleId: number) => api.fetchPodcastTranscript(articleId),
    onMutate: (articleId) => {
      setOfficialTranscriptError((prev) =>
        prev?.articleId === articleId ? null : prev,
      );
    },
    onSuccess: (_res, articleId) => {
      setOfficialTranscriptError((prev) =>
        prev?.articleId === articleId ? null : prev,
      );
      void qc.invalidateQueries({ queryKey: ["article", articleId] });
      if (useUi.getState().selectedArticleId !== articleId) return;
      setShowExtracted(true);
      setPodcastView("transcript");
    },
    onError: (err, articleId) => {
      const msg = errorText(err);
      onToast(msg);
      if (useUi.getState().selectedArticleId === articleId) {
        setOfficialTranscriptError({ articleId, message: msg });
        setPodcastView("transcript");
      }
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: id intentionally clears per-article transcript error on article switch
  useEffect(() => {
    setOfficialTranscriptError(null);
  }, [id]);

  const officialTranscriptErrorForThis =
    officialTranscriptError && officialTranscriptError.articleId === a?.id
      ? officialTranscriptError.message
      : null;
  const loadingOfficialTranscriptForThis = Boolean(
    a &&
      loadPodcastTranscript.isPending &&
      loadPodcastTranscript.variables === a.id,
  );

  const { data: podcastAsrConfig } = useQuery({
    queryKey: ["podcast-asr-config"],
    queryFn: () => api.getPodcastAsrConfig(),
    enabled: Boolean(primaryAudioTrack),
    staleTime: 30_000,
  });

  useEffect(() => {
    const onAsrChanged = () => {
      void qc.invalidateQueries({ queryKey: ["podcast-asr-config"] });
      void qc.invalidateQueries({ queryKey: ["tinyasr-status"] });
    };
    window.addEventListener("papr:podcast-asr-changed", onAsrChanged);
    return () => {
      window.removeEventListener("papr:podcast-asr-changed", onAsrChanged);
    };
  }, [qc]);

  const asrJob = usePodcastAsr((s) =>
    a?.id != null ? (s.transcriptions[a.id] ?? null) : null,
  );
  const asrRunningForThis = asrJob?.status === "running";
  const effectiveAsrMode = podcastAsrConfig?.mode ?? podcastAsrMode;
  const effectiveAsrLocalEngine =
    podcastAsrConfig?.localEngine ?? podcastAsrLocalEngine;
  const effectiveAsrLanguage = podcastAsrConfig?.language ?? podcastAsrLanguage;
  const effectiveAsrCloudProvider =
    podcastAsrConfig?.cloudProvider ?? podcastAsrCloudProvider;

  const { data: tinyAsrStatus } = useQuery({
    queryKey: ["tinyasr-status"],
    queryFn: () => getTinyAsrStatus(),
    enabled:
      Boolean(primaryAudioTrack) &&
      effectiveAsrMode === "local" &&
      effectiveAsrLocalEngine === "tinyasr",
    staleTime: 15_000,
  });

  const asrEngineLabel = useMemo(
    () =>
      formatAsrEngineSummary(
        effectiveAsrMode,
        effectiveAsrCloudProvider,
        t,
        effectiveAsrLocalEngine,
      ),
    [effectiveAsrMode, effectiveAsrCloudProvider, effectiveAsrLocalEngine, t],
  );
  const asrMissingReason = useMemo<"cloud" | "tinyasr" | null>(() => {
    if (effectiveAsrMode === "cloud") {
      if (!podcastAsrConfig) return null;
      const preset = getCloudAsrPreset(podcastAsrConfig.cloudProvider);
      if (!podcastAsrConfig.cloudBaseUrl.trim()) return "cloud";
      if (preset.needsKey && !podcastAsrConfig.hasCloudApiKey) return "cloud";
      return null;
    }
    if (effectiveAsrLocalEngine === "tinyasr" && tinyAsrStatus) {
      if (!isTinyAsrReadyForLanguage(tinyAsrStatus, effectiveAsrLanguage)) {
        return "tinyasr";
      }
    }
    return null;
  }, [
    effectiveAsrMode,
    effectiveAsrLocalEngine,
    effectiveAsrLanguage,
    podcastAsrConfig,
    tinyAsrStatus,
  ]);
  const asrNeedsConfig = asrMissingReason !== null;
  const asrMissingConfigMessage =
    asrMissingReason === "tinyasr"
      ? t("reader.podcastAsrMissingTinyAsr")
      : t("reader.podcastAsrMissingConfig");

  const startPodcastAsr = useCallback(
    (forceAsr?: boolean) => {
      if (!a || !primaryAudioTrack) return;
      setOfficialTranscriptError((prev) =>
        prev?.articleId === a.id ? null : prev,
      );
      setPodcastView("transcript");
      usePodcastAsr.getState().startTranscription(a.id, {
        queryClient: qc,
        articleTitle: a.title,
        forceAsr,
      });
    },
    [a, primaryAudioTrack, qc],
  );

  const cancelPodcastAsrRun = useCallback(() => {
    if (!a) return;
    usePodcastAsr.getState().cancelTranscription(a.id);
  }, [a]);

  const bodyHtml = useMemo(() => {
    const raw = displayBody || noContentHtml;
    if (
      primaryAudioTrack &&
      displayBody &&
      !(hasPodcastTranscript && podcastView === "transcript")
    ) {
      return { __html: linkifyTimestampsInHtml(raw) };
    }
    return { __html: raw };
  }, [
    displayBody,
    noContentHtml,
    primaryAudioTrack,
    hasPodcastTranscript,
    podcastView,
  ]);

  // Wrap eligible non-link images in a native button so keyboard users can
  // focus and open them in Lightbox (WCAG 2.1.1).
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run whenever article body HTML or DOM mount changes
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    const imgs = root.querySelectorAll<HTMLImageElement>("img");
    for (const im of imgs) {
      if (im.closest("a[href], button")) continue;
      if (im.style.display === "none" || im.dataset.paprState === "error") {
        continue;
      }
      if (classifyBodyImage(im) === "inline") {
        im.dataset.paprImgKind = "inline";
        continue;
      }
      const parent = im.parentNode;
      if (!parent) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "reader-img-trigger";
      const altText = im.getAttribute("alt")?.trim();
      btn.setAttribute(
        "aria-label",
        altText
          ? t("reader.openImageWithAlt", { alt: altText })
          : t("reader.openImage"),
      );
      parent.insertBefore(btn, im);
      btn.appendChild(im);
    }
  }, [bodyHtml, bodyMountVersion, t]);
  const hasBilingualBlocksInBody =
    translationMode === "bilingual" &&
    /class\s*=\s*["'][^"']*\bpapr-bilingual-tr\b/.test(bilingualBody);
  const isShowingTranslatedBody =
    translationMode === "bilingual"
      ? hasBilingualBlocksInBody || (!translating && Boolean(translatedBody))
      : translationMode === "translation" && Boolean(translatedBody);
  const ttsLangHint = isShowingTranslatedBody ? targetLang : undefined;
  const ttsExtractOptions = useMemo(
    () => ({
      bilingualFilter: hasBilingualBlocksInBody
        ? ("translated" as const)
        : ("all" as const),
    }),
    [hasBilingualBlocksInBody],
  );
  const ttsBodyKey = preparedBody;
  const hasReadableText = useMemo(() => {
    if (!preparedBody) return false;
    if (a?.contentHtml && preparedBody === a.contentHtml) {
      return contentMeta.hasReadableText;
    }
    if (a?.extractedHtml && preparedBody === a.extractedHtml) {
      return extractedMeta.hasReadableText;
    }
    return hasReadableTextInHtml(preparedBody);
  }, [
    preparedBody,
    a?.contentHtml,
    a?.extractedHtml,
    contentMeta.hasReadableText,
    extractedMeta.hasReadableText,
  ]);
  const isTtsForArticle =
    playerTrack?.kind === "tts" &&
    a != null &&
    playerTrack.articleId != null &&
    playerTrack.articleId === a.id &&
    playerTrack.bodyVersion === ttsBodyKey;

  // Publish which article-scoped palette commands can actually run, so the
  // Command Palette can hide the others instead of silently no-oping.
  const canReadAloud = Boolean(a && hasReadableText);
  const canToggleOutline = readerView !== "web" && outlineHeadings.length >= 2;
  const canToggleTranslate = Boolean(a && canTranslate);
  useEffect(() => {
    useUi.getState().setReaderCapabilities({
      readAloud: canReadAloud,
      outline: canToggleOutline,
      translate: canToggleTranslate,
      articleId: a?.id ?? null,
      mounted: true,
    });
  }, [a?.id, canReadAloud, canToggleOutline, canToggleTranslate]);
  useEffect(
    () => () => {
      useUi.setState((s) => ({
        readerCapabilities: { ...s.readerCapabilities, mounted: false },
      }));
    },
    [],
  );

  const activeArticleId = a?.id ?? null;
  // Stop stale TTS playback when the open article's visible body changes
  // (e.g. Original / Bilingual / Translation / Extracted Full Text) while
  // leaving podcast tracks and other articles' TTS sessions untouched.
  useEffect(() => {
    if (
      playerTrack?.kind === "tts" &&
      activeArticleId !== null &&
      playerTrack.articleId === activeArticleId &&
      playerTrack.bodyVersion !== ttsBodyKey
    ) {
      usePlayer.getState().close();
    }
  }, [playerTrack, activeArticleId, ttsBodyKey]);

  const startOrToggleReadAloud = () => {
    if (!a || !hasReadableText) return;
    if (readerView === "web") {
      setReaderView("reader");
    }
    const sentences =
      readerView === "reader" && bodyRef.current
        ? extractSentencesFromElement(
            bodyRef.current,
            ttsLangHint,
            ttsExtractOptions,
          ).map((s) => s.text)
        : extractSentencesFromHtml(
            preparedBody,
            ttsLangHint,
            ttsExtractOptions,
          );
    if (sentences.length === 0) return;
    playTrack({
      kind: "tts",
      articleId: a.id,
      title: a.title,
      feedTitle: a.feedTitle,
      sentences,
      lang: ttsLangHint,
      bodyVersion: ttsBodyKey,
    });
  };

  const clearTtsOverlay = useCallback(() => {
    setTtsOverlayRects((prev) => (prev.length === 0 ? prev : []));
  }, []);

  // Re-index live DOM sentence ranges whenever TTS is active for the open
  // article and the body DOM updates (e.g. HighlightLayer wrapping or unwrapping
  // `mark[data-hl]` elements, or image proxying).
  // biome-ignore lint/correctness/useExhaustiveDependencies: displayBody intentionally triggers re-indexing when body HTML swaps
  useEffect(() => {
    if (!isTtsForArticle || readerView !== "reader") {
      ttsSentencesRef.current = [];
      clearTtsHighlight();
      clearTtsOverlay();
      return;
    }
    const el = bodyRef.current;
    if (!el) return;

    const rebuild = () => {
      ttsSentencesRef.current = extractSentencesFromElement(
        el,
        ttsLangHint,
        ttsExtractOptions,
      );
      setTtsDomVersion((v) => v + 1);
    };
    rebuild();

    let queued = false;
    const observer = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (bodyRef.current === el) rebuild();
      });
    });
    observer.observe(el, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      clearTtsHighlight();
      clearTtsOverlay();
    };
  }, [
    isTtsForArticle,
    readerView,
    displayBody,
    ttsLangHint,
    ttsExtractOptions,
    clearTtsOverlay,
  ]);

  // Highlight the active sentence non-destructively (CSS Custom Highlight API
  // with coordinate-overlay fallback) and smoothly auto-scroll it into view.
  // Subscribe imperatively to `sentenceIndex` so advancing TTS sentences does
  // not re-render the entire Reader component tree.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ttsDomVersion re-syncs ranges after HighlightLayer DOM mutations
  useEffect(() => {
    if (!isTtsForArticle || readerView !== "reader") {
      clearTtsHighlight();
      clearTtsOverlay();
      return;
    }

    const syncSentenceHighlight = (sentenceIndex: number) => {
      const el = bodyRef.current;
      if (!el) return;

      let sentences = ttsSentencesRef.current;
      const candidate = sentences[sentenceIndex];
      if (
        !candidate ||
        !candidate.startNode.isConnected ||
        !candidate.endNode.isConnected
      ) {
        sentences = extractSentencesFromElement(
          el,
          ttsLangHint,
          ttsExtractOptions,
        );
        ttsSentencesRef.current = sentences;
      }
      const active = sentences[sentenceIndex];
      if (!active) {
        clearTtsHighlight();
        clearTtsOverlay();
        return;
      }

      let range: Range;
      try {
        range = active.toRange();
      } catch {
        clearTtsHighlight();
        clearTtsOverlay();
        return;
      }

      const usedNative = applyTtsHighlight(range);
      if (usedNative) {
        clearTtsOverlay();
      } else if (
        scrollRef.current &&
        typeof range.getClientRects === "function"
      ) {
        const scroller = scrollRef.current;
        const scrollerRect = scroller.getBoundingClientRect();
        const rects = Array.from(range.getClientRects())
          .filter((r) => r.width > 0 && r.height > 0)
          .map((r) => ({
            top: r.top - scrollerRect.top + scroller.scrollTop,
            left: r.left - scrollerRect.left + scroller.scrollLeft,
            width: r.width,
            height: r.height,
          }));
        setTtsOverlayRects(rects);
      }

      if (
        ttsAutoScroll &&
        playerPlaying &&
        scrollRef.current &&
        typeof range.getBoundingClientRect === "function"
      ) {
        const scroller = scrollRef.current;
        const rect = range.getBoundingClientRect();
        const sRect = scroller.getBoundingClientRect();
        if (rect.height > 0 || rect.width > 0) {
          const margin = 56;
          if (
            rect.top < sRect.top + margin ||
            rect.bottom > sRect.bottom - margin
          ) {
            const targetTop =
              scroller.scrollTop +
              (rect.top - sRect.top) -
              Math.max(48, sRect.height * 0.3);
            scroller.scrollTo({
              top: Math.max(0, targetTop),
              behavior: "smooth",
            });
          }
        }
      }
    };

    syncSentenceHighlight(usePlayer.getState().sentenceIndex);
    return usePlayer.subscribe((state, prev) => {
      if (state.sentenceIndex !== prev.sentenceIndex) {
        syncSentenceHighlight(state.sentenceIndex);
      }
    });
  }, [
    isTtsForArticle,
    readerView,
    ttsAutoScroll,
    playerPlaying,
    ttsDomVersion,
    ttsLangHint,
    ttsExtractOptions,
    clearTtsOverlay,
  ]);
  // Whether the body already opens with its own image/video — if so, the hero
  // thumbnail is suppressed to avoid a redundant top image (issue #97).
  const leadsWithMedia =
    !isXPost && showExtracted && a?.extractedHtml
      ? extractedMeta.leadsWithMedia
      : contentMeta.leadsWithMedia;

  // Clear cached proxied image data URLs when switching articles so inlined
  // image strings do not accumulate in memory across articles.
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear cache strictly when article id changes
  useEffect(() => {
    proxiedImageCacheRef.current.clear();
  }, [a?.id]);

  // For hosts that require a Referer (notably 少数派's image CDN), proxy image
  // URLs before injecting the HTML. This avoids relying on WKWebView's image
  // error events for parser-inserted nodes, which are not reliable in release
  // builds. The fetched bytes are inlined as data: URLs (not blob:) so they
  // survive the webview dropping blob backing data while scrolling.
  useEffect(() => {
    if (!preparedBody || !IMAGE_PROXY_HOST_RE.test(preparedBody)) {
      setProxiedBody(null);
      return;
    }
    const doc = new DOMParser().parseFromString(preparedBody, "text/html");
    const imgs = Array.from(doc.body.querySelectorAll("img")).filter((img) => {
      const src = img.getAttribute("src") || "";
      return /^https?:\/\//.test(src) && needsImageProxy(src);
    });
    if (imgs.length === 0) {
      setProxiedBody(null);
      return;
    }

    const applyProxiedDataUrl = (
      img: HTMLImageElement,
      src: string,
      dataUrl: string,
    ) => {
      img.dataset.paprSrc = src;
      img.setAttribute("src", dataUrl);
      img.removeAttribute("srcset");
      img.removeAttribute("referrerpolicy");
    };

    const cache = proxiedImageCacheRef.current;
    const uncached: Array<{
      img: HTMLImageElement;
      src: string;
      referer: string | undefined;
      cacheKey: string;
    }> = [];

    for (const img of imgs) {
      const src = img.getAttribute("src") || "";
      // Same data-source-url Referer preference as the retry path above —
      // merged-digest figures need the source article's page as Referer.
      const referer =
        img.getAttribute("data-source-url") || a?.url || undefined;
      const cacheKey = `${referer ?? ""}\0${src}`;
      const cached = cache.get(cacheKey);
      if (cached) {
        applyProxiedDataUrl(img, src, cached);
      } else {
        uncached.push({ img, src, referer, cacheKey });
      }
    }

    if (uncached.length === 0) {
      setProxiedBody({ source: preparedBody, html: doc.body.innerHTML });
      return;
    }

    let alive = true;
    const inFlight = new Map<string, Promise<string>>();
    Promise.all(
      uncached.map(async ({ img, src, referer, cacheKey }) => {
        try {
          let req = inFlight.get(cacheKey);
          if (!req) {
            req = api
              .fetchImage(src, referer)
              .then((buf) => imageDataUrl(src, buf));
            inFlight.set(cacheKey, req);
          }
          const dataUrl = await req;
          if (!alive) return;
          cache.set(cacheKey, dataUrl);
          applyProxiedDataUrl(img, src, dataUrl);
        } catch {
          if (!alive) return;
          img.style.display = "none";
        }
      }),
    ).then(() => {
      if (alive)
        setProxiedBody({ source: preparedBody, html: doc.body.innerHTML });
    });

    return () => {
      alive = false;
    };
  }, [preparedBody, a?.url]);

  // When a translation finishes, refetch the article so its persisted
  // `translatedHtml` lands in the cache — the toggle then keeps working after
  // the in-memory job is gone (e.g. reopening the article in a later session).
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (id == null || !job) return;
    if (job.status === "done" || job.status === "cancelled") {
      qc.invalidateQueries({ queryKey: ["article", id] });
    } else if (
      jobForTarget?.status === "error" &&
      !cachedValid &&
      !partialCachedValid
    ) {
      // The translation failed (a toast already surfaced why) — drop back to the
      // original so the view isn't stuck on an empty "translating…" state.
      setTranslationMode("original");
    }
  }, [id, job?.status, jobForTarget?.status, cachedValid, partialCachedValid]);

  // With an "extracted" open mode in effect, a summary-only feed item is
  // upgraded to the full page the moment it's opened, so the reader never
  // shows a two-line stub. Skipped when the feed already carries the whole
  // article, when there is no source URL to fetch, or once attempted for this
  // article — so a failed fetch isn't retried on every re-render.
  const autoExtractedRef = useRef<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    // `extractionPlanned` (above) owns the whole "should this article be
    // extracted on open" decision — open mode, parser-post exclusion, the
    // stub-body bar and the explicit per-feed / per-rule asks — so this
    // effect and the translate/summarize gates can never drift apart. (The
    // bar measures the *decoded* text via `bodyPlainText`, not the raw
    // markup: entity-heavy stubs are over-counted by a bare tag-strip, and
    // an explicit per-feed "extracted" or a rule's `fulltext` skips the bar
    // entirely — the user asked for the page's own text even when the feed
    // body looks complete.)
    if (!a || !extractionPlanned) return;
    if (autoExtractedRef.current === a.id || extract.isPending) return;
    autoExtractedRef.current = a.id;
    extract.mutate(a.id);
    // `extract.isPending` in the deps: switching to this article while
    // another article's extraction is still running skips the mutate above —
    // without the dep, that earlier settle wouldn't re-run the effect and
    // this article would never be extracted (nor un-block translate /
    // summarize, which wait on `extractionBlocking`).
  }, [
    a?.id,
    a?.extractedHtml,
    a?.contentHtml,
    openMode,
    feedOpenMode,
    ruleOpenMode,
    isXPost,
    extract.isPending,
  ]);

  // Auto-translate on open: when the article's source feed opts in — or a
  // matching rule asks for `translate` — translate it into the configured
  // target once the article is ready. "Ready" waits for the effective open
  // mode (so it can't start while it is still unknown whether a full-text
  // extraction will run — `ai_translate` reads the body at call time, and a
  // start before extraction lands would translate the feed's stub and cache
  // that result for good, the translation cache being keyed by language, not
  // content), for this open's rule fetch (`isFetching`, so a stale cached
  // set is never honoured), for the translate settings to load
  // (`translateConfigReady` — the fallbacks above would start the job in the
  // wrong language/engine), and for any planned/in-flight full-text
  // extraction to settle (`extractionBlocking`). A failed planned extraction
  // falls back to the stub. Fires once per open (the marker resets with the
  // view on article change), only when there's a body to translate and a
  // usable cached translation in the target language isn't already present —
  // so a feed left untouched still shows its original text, and reopening a
  // cached article doesn't re-spend an API call. The toolbar toggle still
  // lets the reader flip back to the original at any time.
  // A merged digest is generated in the user's target language already —
  // never auto-translate it again, even when its host feed opts in.
  const autoTranslateNow =
    a?.articleKind !== "ai_merged" && (autoTranslateFeed || ruleAutoTranslate);
  // Auto-translate on open (see useAutoTranslateOnOpen + decideAutoTranslate
  // for the full gating order and its tests): starts once the article is
  // ready — effective open mode known, this open's rule fetch settled,
  // translate settings loaded (never the loading fallbacks), extraction
  // settled — then either surfaces a cached translation or starts a job with
  // the saved configuration. The hook owns the once-per-open marker; the
  // toolbar toggle still lets the reader flip back to the original at any
  // time.
  useAutoTranslateOnOpen({
    requested: autoTranslateNow,
    articleId: a?.id ?? null,
    openModeKnown: openMode !== undefined,
    rulesFetching: ruleActionsQ.isFetching,
    configReady: translateConfigReady,
    extractionBlocking,
    canTranslate,
    hasCachedTranslation:
      cachedValid ||
      (jobForTarget?.status === "done" &&
        (!!jobForTarget.html || Object.keys(jobForTarget.blocks).length > 0)),
    targetLang,
    engine,
    onStart: startTranslate,
    onSurface: () => setTranslationMode(preferredTranslationMode),
  });

  // Mark the current article read once its foot is reached. Also fires for an
  // article short enough to need no scrolling at all (`scrollHeight` already
  // within `clientHeight`) — that case produces no `scroll` event, so without
  // a render-time check a fully-visible short article would never be marked
  // read despite "mark read on scroll" being on.
  const markReadIfAtFoot = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !markReadOnScroll || !a || a.isRead) return;
    if (scrollMarkedRef.current === a.id) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      scrollMarkedRef.current = a.id;
      actions.setRead(a.id, true);
    }
  }, [markReadOnScroll, a, actions]);

  const syncScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 0) {
      updateScrolled(false);
      applyScrollProgress(0);
      updateShowBackToTop(false);
    } else {
      const ratio = Math.min(1, Math.max(0, el.scrollTop / maxScroll));
      updateScrolled(el.scrollTop > 8);
      applyScrollProgress(ratio);
      updateShowBackToTop(el.scrollTop > 400);
    }
    if (footnoteJumpIgnoreUntilRef.current > 0) {
      if (Date.now() < footnoteJumpIgnoreUntilRef.current) {
        footnoteJumpLandedTopRef.current = el.scrollTop;
      } else {
        const landed = footnoteJumpLandedTopRef.current;
        if (landed != null && Math.abs(el.scrollTop - landed) > 320) {
          footnoteJumpIgnoreUntilRef.current = 0;
          footnoteJumpLandedTopRef.current = null;
          setFootnoteReturnTop(null);
        }
      }
    }
    const headings = outlineHeadingsRef.current;
    if (outlineOpenRef.current && headings.length > 0) {
      const liveNodes = bodyRef.current?.querySelectorAll<HTMLHeadingElement>(
        "h1, h2, h3, h4, h5, h6",
      );
      const threshold = el.getBoundingClientRect().top + 80;
      let active = 0;
      for (const h of headings) {
        const node = h.el.isConnected ? h.el : liveNodes?.[h.index];
        if (!node) continue;
        if (node.getBoundingClientRect().top <= threshold) {
          active = h.index;
        } else {
          break;
        }
      }
      setActiveHeadingIdx(active);
    }
  }, [applyScrollProgress, updateScrolled, updateShowBackToTop]);

  // Extract h1–h6 headings from the rendered article body without mutating any
  // DOM nodes or text content so HighlightLayer text-node offsets stay intact.
  useEffect(() => {
    if (readerView === "web") {
      cancelScrollRaf();
      outlineHeadingsRef.current = [];
      setOutlineHeadings((prev) => (prev.length === 0 ? prev : []));
      setOutlineOpen(false);
      setActiveFootnote(null);
      setFootnoteReturnTop(null);
      footnoteJumpLandedTopRef.current = null;
      setActiveHeadingIdx(0);
      applyScrollProgress(0);
      updateShowBackToTop(false);
      return;
    }
    const bodyEl = bodyRef.current;
    if (!bodyEl || !a?.id || !displayBody) {
      outlineHeadingsRef.current = [];
      setOutlineHeadings((prev) => (prev.length === 0 ? prev : []));
      setOutlineOpen(false);
      setActiveHeadingIdx(0);
      return;
    }
    const nodes = Array.from(
      bodyEl.querySelectorAll<HTMLHeadingElement>("h1, h2, h3, h4, h5, h6"),
    );
    const extracted: OutlineHeading[] = [];
    for (const headingEl of nodes) {
      const text = (headingEl.textContent ?? "").trim();
      if (!text) continue;
      const level = Number(headingEl.tagName.slice(1)) || 2;
      extracted.push({
        index: extracted.length,
        level,
        text,
        el: headingEl,
      });
    }
    outlineHeadingsRef.current = extracted;
    setOutlineHeadings((prev) =>
      prev.length === 0 && extracted.length === 0 ? prev : extracted,
    );
    setActiveHeadingIdx(0);
    if (extracted.length < 2) {
      setOutlineOpen(false);
    }
    syncScrollState();
  }, [
    a?.id,
    displayBody,
    readerView,
    syncScrollState,
    cancelScrollRaf,
    applyScrollProgress,
    updateShowBackToTop,
  ]);

  // Sync active heading once when the outline becomes visible so it immediately
  // highlights the heading at the current scroll position.
  const prevOutlineVisibleRef = useRef(false);
  useEffect(() => {
    const wasVisible = prevOutlineVisibleRef.current;
    prevOutlineVisibleRef.current = outlineVisible;
    if (!wasVisible && outlineVisible) {
      syncScrollState();
    }
  }, [outlineVisible, syncScrollState]);

  // Measure the reader body stage width so the outline renders side-by-side on
  // desktop widths (>= 680px) and falls back to a compact drawer on narrow widths.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach observer when reader stage mounts for a new article or view mode
  useEffect(() => {
    const stage = readerStageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const updateWidth = (w: number) => {
      if (w <= 0) return;
      setOutlineNarrowMode(w < 680);
    };
    updateWidth(stage.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateWidth(entry.contentRect.width);
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, [a?.id, readerView]);

  const closeOutline = useCallback(() => {
    setOutlineOpen(false);
    if (outlineAlwaysVisible) {
      setOutlineAlwaysVisible(false);
    }
  }, [outlineAlwaysVisible, setOutlineAlwaysVisible]);

  // Escape dismisses a transient outline or narrow outline drawer.
  useEffect(() => {
    if (!outlineVisible) return;
    if (outlineAlwaysVisible && !outlineNarrowMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e)) return;
      e.preventDefault();
      setOutlineOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [outlineVisible, outlineAlwaysVisible, outlineNarrowMode]);

  const toggleOutlineVisibility = useCallback(() => {
    setActiveFootnote(null);
    if (outlineVisible) {
      setOutlineOpen(false);
      if (outlineAlwaysVisible) {
        setOutlineAlwaysVisible(false);
      }
    } else {
      setOutlineOpen(true);
    }
  }, [outlineVisible, outlineAlwaysVisible, setOutlineAlwaysVisible]);

  // Listen for article-scoped Command Palette actions dispatched from App.tsx.
  const readerCmdRef = useRef({
    readAloud: () => {},
    toggleOutline: () => {},
    toggleTypography: () => {},
    toggleTranslate: () => {},
  });
  readerCmdRef.current = {
    readAloud: () => {
      startOrToggleReadAloud();
    },
    toggleOutline: () => {
      if (readerView === "web") return;
      if (outlineHeadingsRef.current.length >= 2) {
        toggleOutlineVisibility();
      }
    },
    toggleTypography: () => {
      if (!a) return;
      setTypoOpen((v) => !v);
    },
    toggleTranslate: () => {
      if (!a || !canTranslate) return;
      if (isTranslatedView) {
        setTranslationMode("original");
      } else if (cachedValid || partialCachedValid) {
        setTranslationMode(preferredTranslationMode);
      } else {
        startTranslate(a.id, targetLang, engine, false);
        setTranslationMode((cur) =>
          cur === "original" ? preferredTranslationMode : cur,
        );
      }
    },
  };

  useEffect(() => {
    const onReadAloud = () => readerCmdRef.current.readAloud();
    const onToggleOutline = () => readerCmdRef.current.toggleOutline();
    const onToggleTypography = () => readerCmdRef.current.toggleTypography();
    const onToggleTranslate = () => readerCmdRef.current.toggleTranslate();
    window.addEventListener("papr:reader-read-aloud", onReadAloud);
    window.addEventListener("papr:reader-toggle-outline", onToggleOutline);
    window.addEventListener(
      "papr:reader-toggle-typography",
      onToggleTypography,
    );
    window.addEventListener("papr:reader-toggle-translate", onToggleTranslate);
    return () => {
      window.removeEventListener("papr:reader-read-aloud", onReadAloud);
      window.removeEventListener("papr:reader-toggle-outline", onToggleOutline);
      window.removeEventListener(
        "papr:reader-toggle-typography",
        onToggleTypography,
      );
      window.removeEventListener(
        "papr:reader-toggle-translate",
        onToggleTranslate,
      );
    };
  }, []);

  const syncScrollStateRef = useRef(syncScrollState);
  syncScrollStateRef.current = syncScrollState;
  const markReadIfAtFootRef = useRef(markReadIfAtFoot);
  markReadIfAtFootRef.current = markReadIfAtFoot;

  const onScroll = useCallback(() => {
    if (scrollRafRef.current != null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      syncScrollStateRef.current();
      markReadIfAtFootRef.current();
    });
  }, []);

  useEffect(() => () => cancelScrollRaf(), [cancelScrollRaf]);

  const scrollToTop = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: 0, behavior: reduceMotion ? "instant" : "smooth" });
    } else {
      el.scrollTop = 0;
    }
  };

  const jumpToHeading = (heading: OutlineHeading) => {
    setActiveHeadingIdx(heading.index);
    const targetEl = heading.el.isConnected
      ? heading.el
      : bodyRef.current?.querySelectorAll<HTMLHeadingElement>(
          "h1, h2, h3, h4, h5, h6",
        )[heading.index];
    if (targetEl && typeof targetEl.scrollIntoView === "function") {
      targetEl.scrollIntoView({
        behavior: reduceMotion ? "instant" : "smooth",
        block: "start",
      });
    }
  };

  // A short article that fits the viewport never fires `scroll`, so check the
  // foot condition once the body has laid out (article switch, extract toggle,
  // extraction finishing). The check is deferred briefly so body images have a
  // chance to load — measuring `scrollHeight` before they do could read a
  // too-small height and mark a genuinely long article read prematurely. The
  // `scrollMarkedRef` guard keeps it idempotent.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const timer = window.setTimeout(markReadIfAtFoot, 400);
    return () => window.clearTimeout(timer);
  }, [markReadIfAtFoot, showExtracted, a?.extractedHtml, a?.contentHtml]);

  const copyLink = async () => {
    if (!a?.url) return;
    const ok = await copyTextToClipboard(a.url);
    onToast(
      ok ? t("reader.linkCopied") : polishCopy.readerMore.copyArticleUrlFailed,
    );
  };
  const copyText = (text: string, toastKey: string) => {
    navigator.clipboard.writeText(text).then(
      () => onToast(t(toastKey)),
      () => {},
    );
  };
  const resolveArticleImageUrl = (raw: string): string =>
    resolveArticleImageSrc(raw, a?.url);

  // Copy an article image bitmap to the system clipboard (Tauri Rust command
  // on desktop, ClipboardItem with PNG conversion fallback on web).
  const copyImage = async (
    rawUrl: string,
    referer?: string,
    displaySrc?: string,
  ) => {
    const resolved = resolveArticleImageUrl(rawUrl);
    if (!resolved || copyingImageRef.current === resolved) return;
    copyingImageRef.current = resolved;
    setCopyingImageUrl(resolved);
    try {
      const { copyArticleImage } = await import("../lib/imageActions");
      await copyArticleImage({
        url: resolved,
        displaySrc,
        referer,
        articleUrl: a?.url,
      });
      toast.show(t("reader.imageCopied"));
    } catch (e) {
      const code = errorCode(e);
      toast.error(code ? errorText(e) : t("reader.imageCopyFailed"));
    } finally {
      if (copyingImageRef.current === resolved) {
        copyingImageRef.current = null;
        setCopyingImageUrl(null);
      }
    }
  };

  // Save a feed image to disk. On Tauri desktop, fetch and native save dialog
  // both run in Rust (`save_image`) with Referer fallback; on web, triggers a
  // browser download. Dialog cancellation returns `false` silently.
  const saveImage = async (
    rawUrl: string,
    referer?: string,
    alt?: string,
    displaySrc?: string,
  ) => {
    const resolved = resolveArticleImageUrl(rawUrl);
    if (!resolved || savingImageRef.current === resolved) return;
    savingImageRef.current = resolved;
    setSavingImageUrl(resolved);
    try {
      const { saveArticleImage } = await import("../lib/imageActions");
      const saved = await saveArticleImage({
        url: resolved,
        displaySrc,
        referer,
        articleUrl: a?.url,
        alt,
      });
      if (saved) toast.show(t("reader.imageSaved"));
    } catch (e) {
      const code = errorCode(e);
      toast.error(code ? errorText(e) : t("reader.imageSaveFailed"));
    } finally {
      if (savingImageRef.current === resolved) {
        savingImageRef.current = null;
        setSavingImageUrl(null);
      }
    }
  };
  const saveImageToEagle = async (
    rawUrl: string,
    referer?: string,
    alt?: string,
  ) => {
    const resolved = resolveArticleImageUrl(rawUrl);
    if (!resolved || savingEagleRef.current === resolved) return;
    savingEagleRef.current = resolved;
    setSavingEagleUrl(resolved);
    try {
      await api.saveImagesToEagle({
        urls: [resolved],
        website: a?.url ?? null,
        title: alt?.trim() || a?.title || null,
        referer: referer || a?.url || null,
        endpoint: eagleConfig.endpoint ?? null,
      });
      toast.show(t("reader.eagleImageSaved"));
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      if (savingEagleRef.current === resolved) {
        savingEagleRef.current = null;
        setSavingEagleUrl(null);
      }
    }
  };
  const share = () => {
    if (!a?.url) return;
    if (navigator.share) {
      navigator.share({ title: a.title, url: a.url }).catch((e) => {
        // A user-cancelled share rejects with AbortError — only fall back to
        // copying the link on a genuine failure (e.g. share unsupported).
        if ((e as Error)?.name !== "AbortError") copyLink();
      });
    } else {
      copyLink();
    }
  };

  const closeMoreMenu = useCallback(() => setMoreMenuOpen(false), []);
  const moreMenuPos = useAnchoredPopover({
    open: moreMenuOpen,
    anchorRef: moreMenuBtnRef,
    popoverRef: moreMenuPopRef,
    onClose: closeMoreMenu,
    fallbackWidth: 224,
    fallbackHeight: 340,
    offsetY: 12,
  });
  const onMoreMenuKeyDown = useMenuKeyboard(moreMenuPopRef, moreMenuOpen);

  const handleExportArticlePdf = () => {
    if (!a || exportingDocRef.current) return;
    setMoreMenuOpen(false);
    exportingDocRef.current = true;
    setExportingDoc(true);
    const articleSnapshot = a;
    const bodySnapshot = displayBody;
    void import("../lib/exportDocument")
      .then(({ buildArticlePrintDocument, exportDocumentAsPdf }) => {
        const doc = buildArticlePrintDocument(articleSnapshot, bodySnapshot);
        return exportDocumentAsPdf(doc);
      })
      .then(
        (status) => {
          if (status === "saved") onToast(t("export.pdfSaved"));
        },
        (err) => reportError(err),
      )
      .finally(() => {
        exportingDocRef.current = false;
        setExportingDoc(false);
      });
  };

  const handleExportArticleMarkdown = () => {
    if (!a || exportingDocRef.current) return;
    setMoreMenuOpen(false);
    exportingDocRef.current = true;
    setExportingDoc(true);
    void exportArticleMarkdown(a.id, hasExtracted && showExtracted)
      .then(
        (saved) => {
          if (saved) onToast(t("export.markdownSaved"));
        },
        (err) => reportError(err),
      )
      .finally(() => {
        exportingDocRef.current = false;
        setExportingDoc(false);
      });
  };

  // Jump to an article cited by the one on screen (a `papr://article/<id>`
  // link). Pushes the current reading position onto the reader back stack so
  // the sticky back bar (and Alt+←) can return with scroll restored. The list
  // keeps its filters — the hop deliberately never touches query/unreadOnly.
  // The target id must be one of the digest's *still-live* sources: row ids
  // are reusable, so a citation whose original was deleted (its provenance
  // row now null) must not open whatever unrelated article reused the id —
  // it falls back to the snapshot URL by citation position instead.
  const handleInternalJump = useCallback(
    (targetId: number, link?: HTMLAnchorElement) => {
      if (!a || targetId === a.id) return;
      if (a.articleKind === "ai_merged") {
        const sources = a.mergedSources ?? [];
        if (!sources.some((s) => s.articleId === targetId)) {
          const position = Number(link?.getAttribute("data-ai-position") ?? 0);
          const snapshot =
            sources.find((s) => s.position === position)?.url ?? null;
          if (isSafeExternalUrl(snapshot)) {
            openUrl(snapshot).catch(() => {});
          } else {
            onToast(t("dedup.sourceUnavailable"));
          }
          return;
        }
      }
      useUi.getState().jumpToCitedArticle(targetId, {
        articleId: a.id,
        title: a.title,
        scrollTop: scrollRef.current?.scrollTop ?? 0,
        isMergedDigest: a.articleKind === "ai_merged",
      });
    },
    [a, onToast, t],
  );

  // Undo this merged digest from the reader: delete it and restore all of its
  // source articles to unread, then open the first restored one. The guard
  // keeps a double-click from firing two IPC deletes for the same id.
  const [undoingMerge, setUndoingMerge] = useState(false);
  const handleUndoMerge = useCallback(async () => {
    if (!a || undoingMerge) return;
    const digestId = a.id;
    setUndoingMerge(true);
    try {
      const res = await api.dedupUndoMerge(digestId);
      actions.refreshAfterBulk();
      // The digest is gone: nothing in the dedup bar or the reader back
      // stack may keep pointing at it.
      useDedupJob.getState().mergedDigestRemoved(digestId);
      useUi.getState().removeBackStackEntries([digestId]);
      // Only auto-open the first restored source when the user is still on
      // the digest this undo started from — a navigation made while the IPC
      // call was in flight must not be overridden (nor lose its back stack).
      if (useUi.getState().selectedArticleId === digestId) {
        useUi.getState().openArticle(res.restoredArticleIds[0] ?? null);
      }
      onToast(t("dedup.undoneToast", { count: res.restoredArticleIds.length }));
    } catch (e) {
      reportError(e);
    } finally {
      setUndoingMerge(false);
    }
  }, [a, undoingMerge, actions, onToast, t]);

  // Permanently delete this merged digest without restoring its originals to unread.
  const [deletingDigest, setDeletingDigest] = useState(false);
  const [confirmDeleteDigest, setConfirmDeleteDigest] = useState(false);
  const handleDeleteDigest = useCallback(async () => {
    if (!a || deletingDigest) return;
    const digestId = a.id;
    setDeletingDigest(true);
    try {
      const removed = await api.dedupDeleteDigest(digestId);
      if (removed > 0) {
        actions.refreshAfterBulk();
        void qc.invalidateQueries({ queryKey: ["dedup-digest-stats"] });
        useDedupJob.getState().mergedDigestRemoved(digestId);
        useUi.getState().removeBackStackEntries([digestId]);
        if (useUi.getState().selectedArticleId === digestId) {
          useUi.getState().openArticle(null);
        }
        onToast(t("dedup.deletedToast"));
      }
    } catch (e) {
      reportError(e);
    } finally {
      setDeletingDigest(false);
    }
  }, [a, deletingDigest, actions, qc, onToast, t]);

  const ytUrlId = extractYoutubeId(a?.url ?? null);
  const ytId = a?.sourceType === "youtube" ? ytUrlId : null;
  const isYoutubeArticle = Boolean(ytId || ytUrlId);
  const tauriDesktop = shouldUseNativeYoutubeView();
  const useNativeYtView = tauriDesktop && !ytNativeFailed;
  const useYtBridge = !tauriDesktop && shouldUseYoutubeEmbedBridge();
  const enqueueYtLifecycle = useCallback((task: () => Promise<void>) => {
    ytLifecycleChainRef.current = ytLifecycleChainRef.current
      .catch(() => {})
      .then(task);
    return ytLifecycleChainRef.current;
  }, []);
  const ytEmbedOriginQuery = useQuery({
    queryKey: ["youtube-embed-origin"],
    queryFn: async () => {
      try {
        return await api.getYoutubeEmbedOrigin();
      } catch (err) {
        console.error("[papr] YouTube embed bridge failed:", err);
        throw err;
      }
    },
    enabled: Boolean(ytId) && useYtBridge,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: 1,
    retryDelay: 50,
  });
  const ytBridgePending = useYtBridge && ytEmbedOriginQuery.isPending;
  const ytPlayerFailed =
    (tauriDesktop && ytNativeFailed) ||
    (useYtBridge && ytEmbedOriginQuery.isError);
  const ytEmbed = ytId
    ? buildYoutubeEmbedConfig(
        ytId,
        useYtBridge ? (ytEmbedOriginQuery.data ?? null) : null,
      )
    : null;
  const ytTargetOrigin = ytEmbed?.targetOrigin ?? null;

  // Article-body clicks: transcript timestamp buttons seek the embedded YouTube
  // player in place; an image opens the full-screen viewer (issue #87), with
  // the article's other images available for ← / → navigation; anything else
  // falls through to the link handler (in-page anchors, external links).
  const seekYoutubePlayer = useCallback(
    (seconds: number) => {
      if (useNativeYtView) {
        enqueueYtLifecycle(() => api.seekYoutubeView(seconds).catch(() => {}));
        return;
      }
      const win = ytIframeRef.current?.contentWindow;
      if (!win || !ytTargetOrigin) return;
      win.postMessage(
        JSON.stringify({
          event: "command",
          func: "seekTo",
          args: [seconds, true],
        }),
        ytTargetOrigin,
      );
      win.postMessage(
        JSON.stringify({
          event: "command",
          func: "playVideo",
          args: [],
        }),
        ytTargetOrigin,
      );
    },
    [useNativeYtView, ytTargetOrigin, enqueueYtLifecycle],
  );

  // Reset the active transcript cue and native-webview fallback flag when
  // switching articles.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset state whenever the displayed article changes
  useEffect(() => {
    setActiveYtSec(null);
    setYtNativeFailed(false);
  }, [a?.id]);

  const hasYtTranscript =
    Boolean(ytId) &&
    hasExtracted &&
    showExtracted &&
    (/\byt-transcript\b/.test(displayBody) ||
      /\byt-transcript\b/.test(baseBody));
  const ytDocked = Boolean(
    ytId &&
      readerView !== "web" &&
      hasYtTranscript &&
      ytSlotAbove &&
      !ytMiniDismissed &&
      ytDockAllowed,
  );
  const ytOverlayOpen =
    overlayOpen ||
    lightbox != null ||
    (outlineVisible && outlineNarrowMode) ||
    typoOpen ||
    activeFootnote != null ||
    mutePopover != null;
  const ytOverlayOpenRef = useRef(ytOverlayOpen);
  ytOverlayOpenRef.current = ytOverlayOpen;
  const ytDockedRef = useRef(ytDocked);
  ytDockedRef.current = ytDocked;

  // Drive the native YouTube child webview (`yt_embed.rs`) in Tauri desktop
  // builds so `http://localhost:<port>/embed/<id>` runs as a true top-level
  // document without a `tauri://localhost` ancestor (which triggers YouTube
  // Error 153 in macOS WKWebView). Bounds are intersected against
  // `.reader-scroll` while inline (or the viewport while docked) and hidden
  // whenever scrolled off-screen or covered by any modal/menu/popover/lightbox.
  useEffect(() => {
    if (!useNativeYtView || !ytId || readerView === "web") return;
    const host = ytFrameHostRef.current;
    if (!host) return;

    const scroller = scrollRef.current;
    const playerEl = host.parentElement;
    let open = false;
    let cancelled = false;
    let rafId: number | null = null;
    let lastBounds: YoutubeViewBounds | null = null;

    const measureBounds = (): YoutubeViewBounds => {
      const frameRect = host.getBoundingClientRect();
      const clipRect = scroller?.getBoundingClientRect() ?? null;
      const anyOverlay = ytOverlayOpenRef.current || hasActiveOverlay();
      return computeYoutubeViewBounds(
        frameRect,
        clipRect,
        { width: window.innerWidth, height: window.innerHeight },
        ytDockedRef.current,
        anyOverlay,
      );
    };

    const sendBoundsNow = () => {
      if (!open || cancelled) return;
      const next = measureBounds();
      if (
        lastBounds &&
        lastBounds.x === next.x &&
        lastBounds.y === next.y &&
        lastBounds.width === next.width &&
        lastBounds.height === next.height &&
        lastBounds.visible === next.visible
      ) {
        return;
      }
      lastBounds = next;
      enqueueYtLifecycle(async () => {
        if (!open || cancelled) return;
        await api.setYoutubeViewBounds(next).catch(() => {});
      });
    };

    const scheduleSync = (immediate = false) => {
      if (immediate) {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        sendBoundsNow();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        sendBoundsNow();
      });
    };

    ytSyncBoundsRef.current = scheduleSync;

    const initialBounds = measureBounds();
    lastBounds = initialBounds;
    enqueueYtLifecycle(async () => {
      if (cancelled) return;
      await api.openYoutubeView(ytId, initialBounds);
      if (cancelled) {
        await api.closeYoutubeView().catch(() => {});
        return;
      }
      open = true;
      sendBoundsNow();
    }).catch((err) => {
      if (cancelled) return;
      console.error("[papr] Native YouTube child webview failed:", err);
      setYtNativeFailed(true);
    });

    const onLayoutEvent = () => scheduleSync(false);
    scroller?.addEventListener("scroll", onLayoutEvent, { passive: true });
    window.addEventListener("resize", onLayoutEvent);
    playerEl?.addEventListener("animationend", onLayoutEvent);

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(onLayoutEvent)
        : null;
    ro?.observe(host);
    if (scroller) ro?.observe(scroller);

    return () => {
      cancelled = true;
      open = false;
      ytSyncBoundsRef.current = null;
      if (rafId !== null) cancelAnimationFrame(rafId);
      scroller?.removeEventListener("scroll", onLayoutEvent);
      window.removeEventListener("resize", onLayoutEvent);
      playerEl?.removeEventListener("animationend", onLayoutEvent);
      ro?.disconnect();
      enqueueYtLifecycle(async () => {
        await api.closeYoutubeView().catch(() => {});
      });
    };
  }, [useNativeYtView, ytId, readerView, enqueueYtLifecycle]);

  // Immediately hide/show or reposition the native YouTube child webview when
  // overlays or mini-player docking state changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: state values intentionally trigger bounds/visibility sync
  useEffect(() => {
    if (!useNativeYtView || !ytId || readerView === "web") return;
    ytSyncBoundsRef.current?.(ytOverlayOpen);
  }, [
    useNativeYtView,
    ytId,
    readerView,
    ytOverlayOpen,
    ytDocked,
    ytMiniPos,
    ytMiniDismissed,
  ]);

  // Track YouTube session state in Tauri desktop builds and react when the
  // in-app `yt-signin` window completes sign-in or closes.
  useEffect(() => {
    if (!tauriDesktop || !isYoutubeArticle) return;
    let active = true;
    let authVersion = 0;
    const initVersion = authVersion;
    void api
      .getPlatformAuthStatus("youtube")
      .then((status) => {
        if (!active || !status || authVersion !== initVersion) return;
        const signedIn = Boolean(status.signedIn);
        const needsReauth = Boolean(status.needsReauth);
        ytSignedInRef.current = signedIn;
        ytNeedsReauthRef.current = needsReauth;
        setYtSignedIn(signedIn);
        setYtNeedsReauth(needsReauth);
      })
      .catch(() => {});

    const applyYoutubeAuthUpdate = (
      signedIn: boolean,
      needsReauth: boolean,
    ) => {
      const prev = ytSignedInRef.current;
      const prevNeedsReauth = ytNeedsReauthRef.current;
      ytSignedInRef.current = signedIn;
      ytNeedsReauthRef.current = needsReauth;
      setYtSignedIn(signedIn);
      setYtNeedsReauth(needsReauth);
      setActiveYtSec(null);
      if (signedIn && !needsReauth) {
        setYtExtractIssue((cur) =>
          cur?.code && YOUTUBE_AUTH_ERROR_CODES.has(cur.code) ? null : cur,
        );
        if (!prev || prevNeedsReauth) {
          onToast(t("reader.ytSignedInToast"));
        }
      }
    };

    let unlistenYt: (() => void) | null = null;
    let unlistenPlatform: (() => void) | null = null;
    void listen<{ signedIn?: boolean }>("youtube-auth-changed", (event) => {
      if (!active) return;
      authVersion += 1;
      const next = Boolean(event.payload?.signedIn);
      // Closing `yt-signin` unverified emits `{ signedIn: true }` while
      // backend `needs_reauth` stays `true`. Let `platform-auth-changed`
      // drive clearing `ytNeedsReauth`, auth errors, and the signed-in toast.
      if (ytNeedsReauthRef.current) {
        setYtSignedIn(next);
        if (!next) ytSignedInRef.current = false;
        return;
      }
      applyYoutubeAuthUpdate(next, false);
    })
      .then((fn) => {
        if (active) {
          unlistenYt = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    void listen<{
      platform?: string;
      signedIn?: boolean;
      needsReauth?: boolean;
    }>("platform-auth-changed", (event) => {
      if (!active || event.payload?.platform !== "youtube") return;
      authVersion += 1;
      applyYoutubeAuthUpdate(
        Boolean(event.payload.signedIn),
        Boolean(event.payload.needsReauth),
      );
    })
      .then((fn) => {
        if (active) {
          unlistenPlatform = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      unlistenYt?.();
      unlistenPlatform?.();
    };
  }, [tauriDesktop, isYoutubeArticle, onToast, t]);

  const handleYoutubeSignin = useCallback(() => {
    void api.openYoutubeSignin().catch((err) => {
      console.error("[papr] YouTube sign-in window failed:", err);
      onToast(t("reader.ytSignInFailed"));
    });
  }, [onToast, t]);

  const handleYoutubeReload = useCallback(() => {
    setActiveYtSec(null);
    if (ytNativeFailed) {
      setYtNativeFailed(false);
      return;
    }
    enqueueYtLifecycle(() => api.reloadYoutubeView().catch(() => {}));
  }, [ytNativeFailed, enqueueYtLifecycle]);

  // Observe the inline YouTube video slot inside the reader scroll container so
  // we can dock the existing iframe when scrolled past while reading a transcript.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach observer when the YouTube article or reader view mounts
  useEffect(() => {
    const slot = ytSlotRef.current;
    const scroller = scrollRef.current;
    if (!ytId || readerView === "web" || !slot || !scroller) {
      setYtSlotAbove(false);
      return;
    }
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        if (entry.isIntersecting) {
          setYtSlotAbove(false);
        } else {
          const rootTop = entry.rootBounds?.top ?? 0;
          setYtSlotAbove(entry.boundingClientRect.bottom <= rootTop);
        }
      },
      { root: scroller, threshold: 0 },
    );
    observer.observe(slot);
    return () => observer.disconnect();
  }, [ytId, readerView, a?.id]);

  // Keep the docked mini-player pinned to the bottom-right corner of the reader
  // pane (even when AI chat or the audio player bar resizes the layout) and
  // disable floating docking on narrow viewports where it would cover prose.
  const ytDockAllowedRef = useRef(ytDockAllowed);
  ytDockAllowedRef.current = ytDockAllowed;
  const ytMiniPosRef = useRef(ytMiniPos);
  ytMiniPosRef.current = ytMiniPos;
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when reader layout or docking state changes
  useEffect(() => {
    if (!ytId || readerView === "web") return;
    const syncDockMetrics = () => {
      const scroller = scrollRef.current;
      const scrollerWidth = scroller?.clientWidth ?? 0;
      const allowed =
        window.innerWidth >= 900 &&
        (scrollerWidth === 0 || scrollerWidth >= 520);
      if (ytDockAllowedRef.current !== allowed) {
        setYtDockAllowed(allowed);
      }
      if (!ytDocked) return;
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const next = {
            right: Math.max(
              20,
              Math.round(window.innerWidth - rect.right + 20),
            ),
            bottom: Math.max(
              20,
              Math.round(window.innerHeight - rect.bottom + 20),
            ),
          };
          const cur = ytMiniPosRef.current;
          if (!cur || cur.right !== next.right || cur.bottom !== next.bottom) {
            setYtMiniPos((prev) =>
              prev && prev.right === next.right && prev.bottom === next.bottom
                ? prev
                : next,
            );
          }
        } else if (ytMiniPosRef.current !== null) {
          setYtMiniPos((prev) => (prev === null ? prev : null));
        }
      }
    };
    syncDockMetrics();
    window.addEventListener("resize", syncDockMetrics);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && scrollRef.current) {
      ro = new ResizeObserver(syncDockMetrics);
      ro.observe(scrollRef.current);
    }
    return () => {
      window.removeEventListener("resize", syncDockMetrics);
      ro?.disconnect();
    };
  }, [ytId, readerView, a?.id, ytDocked]);

  const handleYtReturnToTop = useCallback(() => {
    const slot = ytSlotRef.current;
    if (slot && typeof slot.scrollIntoView === "function") {
      slot.scrollIntoView({
        behavior: reduceMotion ? "instant" : "smooth",
        block: "start",
      });
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: 0, behavior: reduceMotion ? "instant" : "smooth" });
    } else {
      el.scrollTop = 0;
    }
  }, [reduceMotion]);

  // Keep the rendered transcript DOM's `.is-active` class synchronized with
  // `activeYtSec` whenever the active cue or sanitized body HTML changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-apply active cue class whenever displayBody re-renders
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    const buttons = root.querySelectorAll<HTMLButtonElement>(
      "button[data-yt-start]",
    );
    for (const btn of buttons) {
      const sec = Number.parseInt(btn.dataset.ytStart ?? "", 10);
      const active = activeYtSec !== null && sec === activeYtSec;
      btn.classList.toggle("is-active", active);
      btn.closest(".yt-cue")?.classList.toggle("is-active", active);
    }
  }, [activeYtSec, displayBody]);

  const handleFootnoteClick = useCallback(
    (link: HTMLAnchorElement, hash: string, root: HTMLElement): boolean => {
      if (!isFootnoteLink(link, hash, root)) return false;
      const extracted = extractFootnoteData(link, hash, root);
      if (!extracted) return false;
      setOutlineOpen(false);
      setTypoOpen(false);
      setActiveFootnote({
        data: extracted,
        anchorEl: link,
        anchorRect: link.getBoundingClientRect(),
      });
      return true;
    },
    [],
  );

  const handleJumpToFootnoteEnd = useCallback(() => {
    if (!activeFootnote) return;
    const scroller = scrollRef.current;
    if (scroller) {
      setFootnoteReturnTop(scroller.scrollTop);
      footnoteJumpIgnoreUntilRef.current = Date.now() + 900;
      footnoteJumpLandedTopRef.current = null;
    }
    const targetEl = activeFootnote.data.targetEl;
    setActiveFootnote(null);
    if (targetEl.isConnected && typeof targetEl.scrollIntoView === "function") {
      targetEl.scrollIntoView({
        behavior: reduceMotion ? "instant" : "smooth",
        block: "start",
      });
    }
  }, [activeFootnote, reduceMotion]);

  const handleReturnFromFootnote = useCallback(() => {
    const savedTop = footnoteReturnTop;
    setFootnoteReturnTop(null);
    footnoteJumpIgnoreUntilRef.current = 0;
    footnoteJumpLandedTopRef.current = null;
    const scroller = scrollRef.current;
    if (scroller && savedTop != null) {
      if (typeof scroller.scrollTo === "function") {
        scroller.scrollTo({
          top: savedTop,
          behavior: reduceMotion ? "instant" : "smooth",
        });
      } else {
        scroller.scrollTop = savedTop;
      }
    }
  }, [footnoteReturnTop, reduceMotion]);

  const linkClick = makeLinkClickHandler(
    a?.url ?? null,
    handleInternalJump,
    handleFootnoteClick,
  );
  const handleBodyClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const root = bodyRef.current;
    const tsBtn = target.closest(
      "button[data-yt-start]",
    ) as HTMLButtonElement | null;
    if (tsBtn && root?.contains(tsBtn)) {
      const raw = tsBtn.dataset.ytStart ?? "";
      if (/^\d+$/.test(raw)) {
        const seconds = Number.parseInt(raw, 10);
        if (Number.isFinite(seconds) && seconds >= 0) {
          e.preventDefault();
          setActiveYtSec(seconds);
          setYtMiniDismissed(false);
          seekYoutubePlayer(seconds);
          return;
        }
      }
    }
    const podTsBtn = target.closest(
      "button[data-podcast-start]",
    ) as HTMLButtonElement | null;
    if (podTsBtn && root?.contains(podTsBtn) && primaryAudioTrack) {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        const raw = podTsBtn.dataset.podcastStart ?? "";
        if (/^\d+$/.test(raw)) {
          const seconds = Number.parseInt(raw, 10);
          if (Number.isFinite(seconds) && seconds >= 0) {
            e.preventDefault();
            playAndSeek(primaryAudioTrack, seconds);
            return;
          }
        }
      }
    }
    const imgTrigger = target.closest(
      "button.reader-img-trigger",
    ) as HTMLButtonElement | null;
    const img = (imgTrigger?.querySelector("img") ??
      target.closest("img")) as HTMLImageElement | null;
    if (img && root?.contains(img) && img.dataset.paprImgKind !== "inline") {
      // Use the src the DOM actually renders — a proxied data: URL when the
      // original hotlink-protected host needed a Referer — and skip hidden /
      // broken / inline icon images so the gallery matches what the reader shows.
      const imgs = Array.from(
        root.querySelectorAll<HTMLImageElement>("img"),
      ).filter(
        (im) =>
          im.style.display !== "none" &&
          im.dataset.paprState !== "error" &&
          im.dataset.paprImgKind !== "inline" &&
          (im.currentSrc || im.getAttribute("src")),
      );
      const index = imgs.indexOf(img);
      if (index >= 0) {
        e.preventDefault();
        setHoveredImage(null);
        setLightbox({
          srcs: imgs.map((im) => im.currentSrc || im.src),
          items: imgs.map((im) => {
            const displaySrc =
              im.currentSrc || im.getAttribute("src") || undefined;
            const resolvedOriginal = resolveOriginalImageUrl(im, a?.url);
            const fallbackUrl =
              im.dataset.paprSrc ||
              im.currentSrc ||
              im.getAttribute("src") ||
              "";
            return {
              url: resolvedOriginal || fallbackUrl,
              originalUrl: resolvedOriginal || undefined,
              displaySrc,
              referer: im.getAttribute("data-source-url") || undefined,
              alt: im.getAttribute("alt")?.trim() || undefined,
            };
          }),
          index,
        });
        return;
      }
    }

    // Click-to-jump while read-aloud is active for this article: ignore text
    // selections, links, buttons, media, and user highlight marks so normal
    // reading interactions stay intact.
    if (
      isTtsForArticle &&
      root &&
      !target.closest(
        "a[href], button, input, select, textarea, video, audio, summary, mark[data-hl]",
      )
    ) {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        let sentences = ttsSentencesRef.current;
        if (sentences.length === 0 || !sentences[0].startNode.isConnected) {
          sentences = extractSentencesFromElement(
            root,
            ttsLangHint,
            ttsExtractOptions,
          );
          ttsSentencesRef.current = sentences;
        }
        const hit = findSentenceAtPoint(
          sentences,
          e.clientX,
          e.clientY,
          e.target as Node,
        );
        if (hit) {
          jumpToSentence(hit.index);
          return;
        }
      }
    }

    linkClick(e);
  };

  // ── empty-state quick actions (Folo-style) ──
  // Both act on the timeline currently selected in the sidebar; they only
  // make sense with an explicit list context, which every query kind here is
  // (all / unread / starred / readLater / feed / folder / tag).
  const listKey = currentListKey(query, unreadOnly, sortOldest, triageFilter);
  // The topic sub-views own their own query and sort, and neither re-reads
  // importanceOrder — offering the action there would spend a model call and
  // then leave the order unchanged, so the entry is hidden.
  const importanceSupported = query.kind !== "topic";
  const importanceActive =
    importanceOrder != null &&
    importanceOrder.key === listKey &&
    importanceOrder.ids.length > 0;

  // Open the AI assistant and auto-send a timeline-summary prompt (queued via
  // aiPendingPrompt; AIChatPanel sends it once open and idle, with the
  // current view attached as its auto context).
  const summarizeTimeline = () => {
    useUi.getState().askAiSummarizeTimeline();
  };

  // Score the top of the loaded window for importance, then reorder the
  // displayed window score-descending (client-side, via the store — ArticleList
  // and J/K navigation both follow). Clicking the same entry again restores
  // the default order. Scores are session-only; nothing is persisted.
  const toggleImportanceSort = async () => {
    if (importanceSorting || !importanceSupported) return;
    if (importanceActive) {
      setImportanceOrder(null);
      return;
    }
    setImportanceSorting(true);
    try {
      // Rate the rows the user has actually loaded — the same cache slice
      // ArticleList renders. The window's start is wherever the paging anchor
      // sits (an article opened from search anchors the list at its page), so
      // a fixed "first 40 of the timeline" could rate rows with no overlap
      // with what's on screen. Rows beyond the scored slice stay in their own
      // relative order via applyIdOrder.
      const rows = loadedListRows(qc).slice(0, IMPORTANCE_SCORE_LIMIT);
      if (rows.length === 0) {
        toast.show(t("reader.emptyNoArticles"));
        return;
      }
      const st = useUi.getState();
      const ratings = await api.aiRateArticles(
        rows.map((r) => ({
          id: r.id,
          title: r.title ?? "",
          feedTitle: r.feedTitle ?? "",
          snippet: r.snippet ?? "",
        })),
        // A "Allow Once" from the budget banner bypasses the cap for this run.
        useUi.getState().takeBudgetBypass(),
      );
      const scoreById = new Map(ratings.map((r) => [r.id, r.score]));
      // Scored articles by score desc (ties keep the feed's own order), then
      // anything the model skipped, in the original order — applyIdOrder
      // re-applies this shape against whatever pages are loaded.
      const ranked = rows
        .map((r, i) => ({ id: r.id, i, score: scoreById.get(r.id) ?? -1 }))
        .sort((x, y) => y.score - x.score || x.i - y.i)
        .map((e) => e.id);
      setImportanceOrder({
        key: currentListKey(
          st.query,
          st.unreadOnly,
          st.sortOldest,
          st.triageFilter,
        ),
        ids: ranked,
      });
    } catch (e) {
      reportError(e);
    } finally {
      setImportanceSorting(false);
    }
  };

  // The sticky back bar for in-app citation hops. Rendered in BOTH early
  // branches and the main branch below, so even when a cited original has
  // been cleaned up by retention (detail fetch fails) the user can still
  // return to the merged digest they were reading.
  const backBar =
    readerBackStack.length > 0 ? (
      <div className="reader-back-bar">
        <button
          type="button"
          className="reader-back-btn"
          onClick={() => useUi.getState().returnToPreviousArticle()}
        >
          <Icon name="arrow-left" size={13} />
          <span className="reader-back-label">
            {readerBackStack[readerBackStack.length - 1].isMergedDigest
              ? t("dedup.backToMerged", {
                  title: readerBackStack[readerBackStack.length - 1].title,
                })
              : t("dedup.backToPrevious", {
                  title: readerBackStack[readerBackStack.length - 1].title,
                })}
          </span>
          <kbd className="reader-back-kbd">Alt+←</kbd>
        </button>
      </div>
    ) : null;

  const openAiAssistant = () => {
    if (readerView === "web") {
      setReaderView("reader");
    }
    setAiChatOpen(true);
  };

  if (id == null) {
    const kbd = {
      fontFamily: "var(--mono)",
      fontSize: 10,
      padding: "1px 5px",
      border: "1px solid var(--hair)",
      borderRadius: 3,
    };
    return (
      <main className="reader" id="main-content" tabIndex={-1}>
        <div
          className="reader-toolbar"
          {...(isMac && { "data-tauri-drag-region": true })}
        >
          <div className="tb-spacer" />
          {!aiChatOpen && (
            <button
              type="button"
              className="reader-ai-entry-btn"
              data-testid="reader-ai-entry-btn"
              title={t("reader.tbAiChat")}
              aria-label={t("reader.tbAiChat")}
              onClick={openAiAssistant}
            >
              <Icon name="sparkle" size={13} />
              <span>{t("reader.tbAiAssistant")}</span>
            </button>
          )}
        </div>
        <div className="empty u-flex-1">
          <div className="glyph">
            <Icon name="rss" size={22} />
          </div>
          <h1 className="empty-title">{t("reader.emptyStartTitle")}</h1>
          {hasTimelineArticles && (
            // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
            <div
              className="empty-actions"
              role="group"
              aria-label={t("reader.emptyActionsLabel")}
            >
              <button
                type="button"
                className="empty-action"
                onClick={summarizeTimeline}
              >
                <Icon name="sparkle" size={14} />
                <span>{t("reader.emptySummarizeTimeline")}</span>
              </button>
              {importanceSupported && (
                <button
                  type="button"
                  className={`empty-action${importanceActive ? " on" : ""}`}
                  onClick={() => void toggleImportanceSort()}
                  disabled={importanceSorting}
                >
                  <Icon
                    name={
                      importanceSorting
                        ? "refresh"
                        : importanceActive
                          ? "check-all"
                          : "sort"
                    }
                    size={14}
                    className={importanceSorting ? "spinning" : undefined}
                  />
                  <span>
                    {importanceSorting
                      ? t("common.loading")
                      : importanceActive
                        ? t("reader.emptyRestoreOrder")
                        : t("reader.emptySortByImportance")}
                  </span>
                </button>
              )}
            </div>
          )}
          <div className="reader-empty-sub">
            {t("reader.emptyHintPrefix")} <kbd style={kbd}>J</kbd> /{" "}
            <kbd style={kbd}>K</kbd> {t("reader.emptyHintSuffix")}
          </div>
        </div>
      </main>
    );
  }

  // An article is selected but its detail isn't loaded yet — still fetching
  // or the fetch failed. Surface that explicitly instead of falling through
  // to the "select an article" empty state, which would be misleading.
  if (!a) {
    return (
      <main className="reader" id="main-content" tabIndex={-1}>
        <div
          className="reader-toolbar"
          {...(isMac && { "data-tauri-drag-region": true })}
        >
          <div className="tb-spacer" />
          {!aiChatOpen && (
            <button
              type="button"
              className="reader-ai-entry-btn"
              data-testid="reader-ai-entry-btn"
              title={t("reader.tbAiChat")}
              aria-label={t("reader.tbAiChat")}
              onClick={openAiAssistant}
            >
              <Icon name="sparkle" size={13} />
              <span>{t("reader.tbAiAssistant")}</span>
            </button>
          )}
        </div>
        {backBar}
        {article.isError ? (
          <div className="empty u-flex-1">
            <div className="glyph">
              <Icon name="alert" size={22} />
            </div>
            <h1 className="empty-message">
              {readerBackStack.length > 0
                ? t("dedup.sourceUnavailable")
                : t("reader.loadError")}
            </h1>
            <button
              type="button"
              className="empty-retry"
              onClick={() => article.refetch()}
              disabled={article.isFetching}
            >
              <Icon name="refresh" size={12} />
              {t("common.retry")}
            </button>
          </div>
        ) : (
          <div className="reader-scroll">
            <h1 className="sr-only">{t("common.loading")}</h1>
            <div className="article reader-content" aria-hidden="true">
              <div className="sk-line" style={{ width: "28%" }} />
              <div
                className="sk-line"
                style={{ width: "82%", height: 24, marginBottom: 18 }}
              />
              <div
                className="sk-line"
                style={{ width: "44%", marginBottom: 30 }}
              />
              {Array.from({ length: 9 }).map((_, i) => (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
                  key={i}
                  className="sk-line"
                  style={{ width: i % 3 === 2 ? "58%" : "100%", height: 12 }}
                />
              ))}
            </div>
          </div>
        )}
      </main>
    );
  }

  // `hasExtracted`, `canTranslate`, `body`, `displayBody` and the translation
  // state are computed above (before the early returns) so the image-proxy and
  // recovery effects can depend on them.

  // Translate into `lang` with `eng` and show the result in the user's
  // preferred translation mode (`bilingual` or `translation`). Defaults come
  // from Settings; the toolbar passes temporary overrides here (not persisted).
  const run = (lang: string, eng: string, force = false) => {
    if (!canTranslate) return;
    startTranslate(a.id, lang, eng, force);
    setTranslationMode((cur) =>
      cur === "original" ? preferredTranslationMode : cur,
    );
  };

  const selectTranslationMode = (mode: PreferredTranslationMode) => {
    setTranslationMode(mode);
    setPref({ translationDisplayMode: mode });
  };

  const selectPodcastSubtitleMode = (mode: ReaderTranslationMode) => {
    if (mode === "original") {
      setTranslationMode("original");
      return;
    }
    setTranslationMode(mode);
    if (!hasTranslation && !translating && canTranslate) {
      startTranslate(a.id, targetLang, engine, false);
    }
  };

  const rescueFromTriage = async () => {
    if (rescuingFromTriageRef.current) return;
    rescuingFromTriageRef.current = true;
    try {
      const tags = await api.triageRescueArticle(a.id);
      void qc.invalidateQueries({ queryKey: ["article", a.id] });
      void qc.invalidateQueries({ queryKey: ["articles"] });
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      void qc.invalidateQueries({ queryKey: ["triage-low"] });
      toast.show(t("triage.rescuedToast"));
      const top = tags[0];
      if (top) {
        window.dispatchEvent(
          new CustomEvent("papr:create-topic-from-tag", {
            // Cancelable so Sidebar's handler can claim the event and App's
            // plain-tag fallback (which bails on defaultPrevented) stays off.
            cancelable: true,
            detail: { tag: top, articleId: a.id },
          }),
        );
      }
    } catch (e) {
      reportError(e);
    } finally {
      rescuingFromTriageRef.current = false;
    }
  };

  // (`isXPost` is computed above, alongside the body selection it also gates:
  // an X article is a single rendered tweet card, so the generic title line —
  // which would only repeat the handle — is dropped below as well.)

  const navRows = loadedListRows(qc);
  const currentNavIdx = navRows.findIndex((row) => row.id === a.id);
  const prevArticle =
    currentNavIdx > 0 ? (navRows[currentNavIdx - 1] ?? null) : null;
  const nextArticle =
    currentNavIdx >= 0 && currentNavIdx < navRows.length - 1
      ? (navRows[currentNavIdx + 1] ?? null)
      : null;
  const normalizedArticleTitle = normalizeTitle(a.title);
  const normalizedTranslatedTitle = translatedTitle
    ? normalizeTitle(translatedTitle)
    : "";
  const normalizedDisplayTitle =
    normalizedTranslatedTitle || normalizedArticleTitle;
  const normalizedPrevTitle = prevArticle
    ? normalizeTitle(prevArticle.title)
    : "";
  const normalizedNextTitle = nextArticle
    ? normalizeTitle(nextArticle.title)
    : "";

  const anyDisplayModeActive = einkEnabled || lcdEnabled;
  const showInlineExtractPrompt =
    !isXPost &&
    !ytId &&
    !primaryAudioTrack &&
    !hasExtracted &&
    isSafeWebUrl(a.url) &&
    a.articleKind !== "ai_merged" &&
    contentMeta.plainText.trim().length > 0 &&
    contentMeta.plainText.trim().length < 800;

  return (
    <main className="reader" id="main-content" tabIndex={-1}>
      <div
        className={`reader-toolbar ${scrolled ? "scrolled" : ""}`}
        {...(isMac && { "data-tauri-drag-region": true })}
      >
        <div className="reader-tb-left">
          <button
            type="button"
            className="tb-btn"
            disabled={!prevArticle}
            title={
              prevArticle
                ? `${t("reader.tbPrevArticle")}: ${normalizedPrevTitle}`
                : t("reader.tbPrevArticle")
            }
            aria-label={t("reader.tbPrevArticle")}
            onClick={() => {
              if (prevArticle) useUi.getState().openArticle(prevArticle.id);
            }}
          >
            <Icon name="chevron-left" size={14} />
          </button>
          <button
            type="button"
            className="tb-btn"
            disabled={!nextArticle}
            title={
              nextArticle
                ? `${t("reader.tbNextArticle")}: ${normalizedNextTitle}`
                : t("reader.tbNextArticle")
            }
            aria-label={t("reader.tbNextArticle")}
            onClick={() => {
              if (nextArticle) useUi.getState().openArticle(nextArticle.id);
            }}
          >
            <Icon name="chevron-right" size={14} />
          </button>

          {readerView !== "web" && showReadingTime && readMinutes >= 1 && (
            <span ref={remainingTimeRef} className="reader-remaining-time">
              {getReaderFootnoteCopy(i18n.language).remainingMinutes(
                computeRemainingMinutes(readMinutes, scrollRatioRef.current) ??
                  readMinutes,
              )}
            </span>
          )}
        </div>

        <div className="tb-spacer" />

        <div className="reader-tb-right">
          <button
            type="button"
            className={`tb-btn ${a.isStarred ? "on" : ""}`}
            onClick={() => actions.setStarred(a.id, !a.isStarred)}
            title={t("reader.tbStar")}
            aria-label={t("reader.tbStar")}
            aria-pressed={a.isStarred}
          >
            <Icon name={a.isStarred ? "star-fill" : "star"} size={15} />
          </button>
          <button
            type="button"
            className={`tb-btn ${a.readLater ? "on" : ""}`}
            onClick={() => actions.setReadLater(a.id, !a.readLater)}
            title={t("reader.tbReadLater")}
            aria-label={t("reader.tbReadLater")}
            aria-pressed={a.readLater}
          >
            <Icon name={a.readLater ? "bookmark-fill" : "bookmark"} size={15} />
          </button>
          <button
            type="button"
            className={`tb-btn ${a.tags.length > 0 ? "on" : ""}`}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setTagPick((p) => (p ? null : { x: r.left, y: r.bottom + 12 }));
            }}
            title={t("reader.tbTags")}
            aria-label={t("reader.tbTags")}
            aria-haspopup="menu"
            aria-expanded={tagPick != null}
          >
            <Icon name="tag" size={15} />
          </button>
          <button
            type="button"
            className={`tb-btn ${aiOpen ? "on" : ""}`}
            title={t("reader.tbAiSummary")}
            aria-label={t("reader.tbAiSummary")}
            aria-pressed={aiOpen}
            onClick={() => {
              if (readerView === "web") {
                setReaderView("reader");
                setAiOpen(true);
                return;
              }
              setAiOpen(!aiOpen);
            }}
          >
            <Icon name={aiOpen ? "sparkle-fill" : "sparkle"} size={15} />
          </button>
          <button
            type="button"
            className={`tb-btn ${isTranslatedView ? "on" : ""}`}
            title={t("reader.tbTranslate")}
            aria-label={t("reader.tbTranslate")}
            aria-pressed={isTranslatedView}
            disabled={!canTranslate}
            onClick={() =>
              isTranslatedView
                ? setTranslationMode("original")
                : cachedValid || partialCachedValid
                  ? setTranslationMode(preferredTranslationMode)
                  : run(targetLang, engine)
            }
          >
            <Icon name="globe" size={15} />
          </button>
          <HighlightLayer
            // Keyed by article id so the export menu / popovers reset cleanly
            // when the reader switches articles.
            key={a.id}
            articleId={a.id}
            articleTitle={a.title}
            articleUrl={a.url}
            feedTitle={a.feedTitle}
            publishedAt={a.publishedAt}
            onToast={onToast}
            bodyRef={bodyRef}
            bodyVersion={displayBody}
            bodyMountVersion={bodyMountVersion}
            onMutePhrase={(phrase, pos) =>
              setMutePopover({ phrase, x: pos.x, y: pos.y })
            }
            onProbeHighlightVariant={probeHighlightVariantForArticle}
          />
          {canUseReaderFind && (
            <button
              type="button"
              className={`tb-btn ${findOpen ? "on" : ""}`}
              data-testid="reader-find-btn"
              title={`${getReaderFindCopy(i18n.language).toolbarButton} (${formatShortcutKeys(["Mod", "F"])})`}
              aria-label={getReaderFindCopy(i18n.language).toolbarButton}
              aria-pressed={findOpen}
              onClick={() => {
                if (findOpen) {
                  closeReaderFind();
                } else {
                  openReaderFind();
                }
              }}
            >
              <Icon name="search" size={15} />
            </button>
          )}
          {readerView !== "web" && outlineHeadings.length >= 2 && (
            <button
              ref={outlineBtnRef}
              type="button"
              className={`tb-btn ${outlineVisible ? "on" : ""}`}
              title={
                outlineVisible
                  ? polishCopy.outline.hideOutline
                  : t("reader.tbOutline")
              }
              aria-label={t("reader.tbOutline")}
              aria-expanded={outlineVisible}
              aria-controls={
                outlineVisible ? "reader-outline-sidebar" : undefined
              }
              onClick={toggleOutlineVisibility}
            >
              <Icon name="list" size={15} />
            </button>
          )}
          <button
            ref={typoBtnRef}
            type="button"
            className={`tb-btn tb-aa ${typoOpen || anyDisplayModeActive ? "on" : ""}${anyDisplayModeActive ? " has-mode-badge" : ""}`}
            title={t("reader.tbTypography")}
            aria-label={t("reader.tbTypography")}
            aria-haspopup="dialog"
            aria-expanded={typoOpen}
            data-eink-active={einkEnabled ? "true" : "false"}
            data-lcd-active={lcdEnabled ? "true" : "false"}
            onClick={() => {
              setActiveFootnote(null);
              setTypoOpen((v) => !v);
            }}
          >
            Aa
            {einkEnabled && (
              <span className="tb-eink-badge" data-testid="toolbar-eink-badge">
                {t("eink.badgeShort")}
              </span>
            )}
            {!einkEnabled && lcdEnabled && (
              <span className="tb-eink-badge" data-testid="toolbar-lcd-badge">
                {t("lcd.badgeShort")}
              </span>
            )}
          </button>
          {typoOpen && (
            <Suspense fallback={null}>
              <ReaderTypographyPopover
                anchorRef={typoBtnRef}
                onClose={() => setTypoOpen(false)}
              />
            </Suspense>
          )}

          <button
            ref={moreMenuBtnRef}
            type="button"
            className={`tb-btn ${moreMenuOpen ? "on" : ""}`}
            data-testid="reader-more-menu-btn"
            title={t("reader.tbMoreActions")}
            aria-label={t("reader.tbMoreActions")}
            aria-haspopup="menu"
            aria-expanded={moreMenuOpen}
            onClick={() => {
              setActiveFootnote(null);
              setMoreMenuOpen((v) => !v);
            }}
          >
            <Icon name="more" size={15} />
          </button>

          {moreMenuOpen &&
            createPortal(
              <div
                ref={moreMenuPopRef}
                className="toolbar-menu-pop reader-more-menu"
                data-papr-overlay="menu"
                role="menu"
                aria-label={t("reader.tbMoreActions")}
                style={{ left: moreMenuPos.left, top: moreMenuPos.top }}
                onKeyDown={onMoreMenuKeyDown}
              >
                <div className="toolbar-menu-group">
                  <div className="toolbar-menu-group-label">
                    {t("reader.groupReadingActions")}
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className={`toolbar-menu-item${isTtsForArticle && playerPlaying ? " on" : ""}`}
                    disabled={!hasReadableText}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      startOrToggleReadAloud();
                    }}
                  >
                    <Icon name="volume" size={13} />
                    <span className="toolbar-menu-label">
                      {isTtsForArticle && playerPlaying
                        ? t("reader.tbReadAloudPause")
                        : t("reader.tbReadAloud")}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="toolbar-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      actions.setRead(a.id, !a.isRead);
                    }}
                  >
                    <Icon name={a.isRead ? "eye-off" : "check-all"} size={13} />
                    <span className="toolbar-menu-label">
                      {a.isRead
                        ? t("articleList.menuMarkUnread")
                        : t("articleList.menuMarkRead")}
                    </span>
                  </button>
                  {isSafeWebUrl(a.url) && (
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={readerView === "web"}
                      className={`toolbar-menu-item${readerView === "web" ? " on" : ""}`}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        const next = readerView === "web" ? "reader" : "web";
                        if (next === "web") {
                          setAiChatOpen(false);
                          setOutlineOpen(false);
                        }
                        setReaderView(next);
                      }}
                    >
                      <Icon name="eye" size={13} />
                      <span className="toolbar-menu-label">
                        {t("reader.tbWebView")}
                      </span>
                      <span className="toolbar-menu-meta">
                        {readerView === "web" ? (
                          <Icon name="check" size={12} />
                        ) : null}
                      </span>
                    </button>
                  )}
                  {!isXPost && (
                    <button
                      type="button"
                      role="menuitem"
                      className={`toolbar-menu-item${hasExtracted && showExtracted ? " on" : ""}`}
                      disabled={extract.isPending || (!hasExtracted && !a.url)}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        if (hasExtracted) setShowExtracted((v) => !v);
                        else extract.mutate(a.id);
                      }}
                    >
                      <Icon name="text" size={13} />
                      <span className="toolbar-menu-label">
                        {hasExtracted
                          ? ytId
                            ? t("reader.tbToggleTranscript")
                            : t("reader.tbToggleFullText")
                          : ytId
                            ? t("reader.tbExtractTranscript")
                            : t("reader.tbExtractFullText")}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="toolbar-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      if (readerView === "web") {
                        setReaderView("reader");
                      }
                      setInfoCardOpen(true);
                    }}
                  >
                    <Icon name="image" size={13} />
                    <span className="toolbar-menu-label">
                      {t("reader.tbArticleInfoCard")}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="toolbar-menu-item"
                    data-testid="reader-copy-url-btn"
                    disabled={!isSafeWebUrl(a.url)}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void copyLink();
                    }}
                  >
                    <Icon name="link" size={13} />
                    <span className="toolbar-menu-label">
                      {polishCopy.readerMore.copyArticleUrl}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="toolbar-menu-item"
                    disabled={!a.url}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      share();
                    }}
                  >
                    <Icon name="share" size={13} />
                    <span className="toolbar-menu-label">
                      {t("reader.tbShare")}
                    </span>
                  </button>
                </div>

                <div className="toolbar-menu-group">
                  <div className="toolbar-menu-group-label">
                    {t("reader.groupShareExport")}
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="toolbar-menu-item"
                    disabled={exportingDoc}
                    onClick={handleExportArticlePdf}
                  >
                    <Icon name="printer" size={13} />
                    <span className="toolbar-menu-label">
                      {t("export.exportPdf")}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="toolbar-menu-item"
                    disabled={exportingDoc}
                    onClick={handleExportArticleMarkdown}
                  >
                    <Icon name="download" size={13} />
                    <span className="toolbar-menu-label">
                      {t("export.exportMarkdown")}
                    </span>
                  </button>
                  {isSafeWebUrl(a.url) && (
                    <button
                      type="button"
                      role="menuitem"
                      className="toolbar-menu-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        if (isSafeWebUrl(a.url)) {
                          openUrl(a.url).catch(() => {});
                        }
                      }}
                    >
                      <Icon name="open" size={13} />
                      <span className="toolbar-menu-label">
                        {t("reader.tbOpenInBrowser")}
                      </span>
                    </button>
                  )}
                </div>
              </div>,
              document.body,
            )}

          {tauriDesktop && isYoutubeArticle && (
            <>
              <span className="tb-divider" aria-hidden="true" />
              <button
                type="button"
                className={`tb-btn tb-yt-signin${ytSignedIn && !ytNeedsReauth ? " is-signed-in" : ""}${ytNeedsReauth ? " is-reauth" : ""}`}
                title={
                  ytNeedsReauth
                    ? t("reader.ytReSignInHint")
                    : ytSignedIn
                      ? t("reader.ytAccountHint")
                      : t("reader.ytSignInHint")
                }
                onClick={handleYoutubeSignin}
              >
                {ytNeedsReauth
                  ? t("reader.ytReSignIn")
                  : ytSignedIn
                    ? t("reader.ytSignedIn")
                    : t("reader.ytSignIn")}
              </button>
              <button
                type="button"
                className="tb-btn"
                title={t("reader.ytReloadPlayer")}
                aria-label={t("reader.ytReloadPlayer")}
                onClick={handleYoutubeReload}
              >
                <Icon name="refresh" size={14} />
              </button>
            </>
          )}

          {/* User/enabled integrations: always directly exposed on the toolbar
              behind a 1px vertical divider, never folded into the overflow menu. */}
          {integrations.length > 0 && (
            <>
              <span className="tb-divider" aria-hidden="true" />
              {integrations.map((item) => {
                const label = item.nameKey ? t(item.nameKey) : item.name;
                return (
                  <button
                    type="button"
                    key={item.id}
                    className={`tb-btn ${runningIntegration === item.id ? "spinning" : ""}`}
                    title={t("reader.tbIntegration", { name: label })}
                    aria-label={t("reader.tbIntegration", { name: label })}
                    disabled={!a.url || runningIntegration != null}
                    onClick={() => void runIntegration(item, a.id)}
                  >
                    <IntegrationIcon
                      icon={item.iconOverride}
                      fallback={item.icon}
                      size={15}
                    />
                  </button>
                );
              })}
            </>
          )}

          {!aiChatOpen && (
            <>
              <span className="tb-divider" aria-hidden="true" />
              <button
                type="button"
                className="reader-ai-entry-btn"
                data-testid="reader-ai-entry-btn"
                title={t("reader.tbAiChat")}
                aria-label={t("reader.tbAiChat")}
                onClick={openAiAssistant}
              >
                <Icon name="sparkle" size={13} />
                <span>{t("reader.tbAiAssistant")}</span>
              </button>
            </>
          )}
        </div>

        {readerView !== "web" && (
          <div
            ref={progressBarRef}
            className="reader-progress"
            role="progressbar"
            aria-label={t("reader.scrollProgress")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={0}
          >
            <div
              ref={progressFillRef}
              className="reader-progress-fill"
              style={{ transform: "scaleX(0)" }}
            />
          </div>
        )}
      </div>

      {backBar}

      {readerView === "web" && isSafeWebUrl(a.url) ? (
        <div className="reader-webview">
          <div className="reader-webview-bar">
            <span className="reader-webview-url">{a.url}</span>
            {tauriDesktop && isYoutubeArticle && (
              <>
                <button
                  type="button"
                  className={`reader-yt-bar-util${ytNeedsReauth ? " is-reauth" : ""}`}
                  title={
                    ytNeedsReauth
                      ? t("reader.ytReSignInHint")
                      : ytSignedIn
                        ? t("reader.ytAccountHint")
                        : t("reader.ytSignInHint")
                  }
                  onClick={handleYoutubeSignin}
                >
                  {ytNeedsReauth
                    ? t("reader.ytReSignIn")
                    : ytSignedIn
                      ? t("reader.ytSignedIn")
                      : t("reader.ytSignIn")}
                </button>
                <button
                  type="button"
                  className="reader-yt-bar-util reader-yt-bar-util-icon"
                  title={t("reader.ytReloadPlayer")}
                  aria-label={t("reader.ytReloadPlayer")}
                  onClick={handleYoutubeReload}
                >
                  <Icon name="refresh" size={13} />
                </button>
              </>
            )}
            <button
              type="button"
              className="reader-webview-open"
              onClick={() => {
                if (isSafeWebUrl(a.url)) {
                  openUrl(a.url).catch(() => {});
                }
              }}
            >
              {t("reader.tbOpenInBrowser")}
            </button>
          </div>
          {/* The native child webview (page_view.rs) floats over this host —
              it's not in the DOM, so this div only reserves the space. The
              effect above measures it and positions the webview to match; when
              `openPageView` rejects, we surface a themed recovery panel here. */}
          <div className="reader-webview-host" ref={pageHostRef}>
            {webviewState === "error" && (
              <div className="reader-webview-error" role="alert">
                <div className="reader-webview-error-card">
                  <div className="reader-webview-error-title">
                    {t("reader.webviewErrorTitle")}
                  </div>
                  <div className="reader-webview-error-body">
                    {t("reader.webviewErrorBody")}
                  </div>
                  <div className="reader-webview-error-actions">
                    <button
                      type="button"
                      className="reader-webview-error-btn reader-webview-error-btn--primary"
                      onClick={() => setWebviewRetryTick((n) => n + 1)}
                    >
                      {t("common.retry")}
                    </button>
                    <button
                      type="button"
                      className="reader-webview-error-btn"
                      onClick={() => setReaderView("reader")}
                    >
                      {t("reader.webviewSwitchToReader")}
                    </button>
                    <button
                      type="button"
                      className="reader-webview-error-btn"
                      onClick={() => {
                        if (isSafeWebUrl(a.url)) {
                          openUrl(a.url).catch(() => {});
                        }
                      }}
                    >
                      {t("reader.tbOpenInBrowser")}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div
          className={`reader-body-stage${outlineVisible && !outlineNarrowMode ? " has-docked-outline" : ""}`}
          ref={readerStageRef}
        >
          {outlineVisible && (
            <ReaderOutlineSidebar
              headings={outlineHeadings}
              activeIndex={activeHeadingIdx}
              alwaysVisible={outlineAlwaysVisible}
              narrowMode={outlineNarrowMode}
              returnFocusTo={outlineBtnRef}
              onSelectHeading={(heading) => {
                jumpToHeading(heading);
                if (outlineNarrowMode) {
                  setOutlineOpen(false);
                }
              }}
              onToggleAlwaysVisible={() => {
                const next = !outlineAlwaysVisible;
                setOutlineAlwaysVisible(next);
                if (next) {
                  setOutlineOpen(true);
                } else {
                  // Keep visible on the current article when unpinning so the
                  // panel does not vanish unexpectedly.
                  setOutlineOpen(true);
                }
              }}
              onClose={closeOutline}
            />
          )}
          <div className="reader-scroll-column">
            {/* biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption */}
            <div
              className={`reader-scroll${ytDocked ? " has-yt-docked" : ""}${
                readerView !== "web" && showBackToTop && !ytDocked
                  ? " has-back-to-top"
                  : ""
              }`}
              ref={scrollRef}
              onScroll={onScroll}
              onMouseOver={(e) => {
                const target = e.target as HTMLElement | null;
                if (!target || target.closest(".img-action-bar")) return;
                const img = target.closest("img") as HTMLImageElement | null;
                const validImg =
                  img &&
                  (bodyRef.current?.contains(img) ||
                    img.classList.contains("reader-hero")) &&
                  img.dataset.paprState !== "error" &&
                  img.style.display !== "none"
                    ? img
                    : null;
                if (!validImg) {
                  if (hoveredImage) setHoveredImage(null);
                  return;
                }
                const rawSrc =
                  validImg.dataset.paprSrc ||
                  validImg.currentSrc ||
                  validImg.getAttribute("src") ||
                  "";
                const resolved = resolveArticleImageUrl(rawSrc);
                if (!isActionableImageUrl(resolved)) {
                  if (hoveredImage) setHoveredImage(null);
                  return;
                }
                const scroller = scrollRef.current;
                if (!scroller) return;
                const scRect = scroller.getBoundingClientRect();
                const imgRect = validImg.getBoundingClientRect();
                const hasLayoutSize = imgRect.width > 0 || imgRect.height > 0;
                if (
                  hasLayoutSize &&
                  (imgRect.width < 64 || imgRect.height < 64)
                ) {
                  if (hoveredImage) setHoveredImage(null);
                  return;
                }
                const top = Math.max(
                  0,
                  Math.round(
                    imgRect.top - scRect.top + scroller.scrollTop + 10,
                  ),
                );
                const minLeft = scRect.width > 0 ? 88 : 0;
                const left = Math.max(
                  minLeft,
                  Math.round(
                    imgRect.right - scRect.left + scroller.scrollLeft - 10,
                  ),
                );
                const displaySrc =
                  validImg.currentSrc ||
                  validImg.getAttribute("src") ||
                  undefined;
                const referer =
                  validImg.getAttribute("data-source-url") || undefined;
                const alt = validImg.getAttribute("alt")?.trim() || undefined;
                if (
                  hoveredImage &&
                  hoveredImage.url === resolved &&
                  hoveredImage.top === top &&
                  hoveredImage.left === left
                ) {
                  return;
                }
                setHoveredImage({
                  url: resolved,
                  displaySrc,
                  referer,
                  alt,
                  top,
                  left,
                });
              }}
              onFocus={(e) => {
                const target = e.target as HTMLElement | null;
                if (!target || target.closest(".img-action-bar")) return;
                const img = target.closest("img") as HTMLImageElement | null;
                const validImg =
                  img &&
                  (bodyRef.current?.contains(img) ||
                    img.classList.contains("reader-hero")) &&
                  img.dataset.paprState !== "error" &&
                  img.style.display !== "none"
                    ? img
                    : null;
                if (!validImg) return;
                const rawSrc =
                  validImg.dataset.paprSrc ||
                  validImg.currentSrc ||
                  validImg.getAttribute("src") ||
                  "";
                const resolved = resolveArticleImageUrl(rawSrc);
                if (!isActionableImageUrl(resolved)) return;
                const scroller = scrollRef.current;
                if (!scroller) return;
                const scRect = scroller.getBoundingClientRect();
                const imgRect = validImg.getBoundingClientRect();
                const hasLayoutSize = imgRect.width > 0 || imgRect.height > 0;
                if (
                  hasLayoutSize &&
                  (imgRect.width < 64 || imgRect.height < 64)
                ) {
                  return;
                }
                const minLeft = scRect.width > 0 ? 88 : 0;
                setHoveredImage({
                  url: resolved,
                  displaySrc:
                    validImg.currentSrc ||
                    validImg.getAttribute("src") ||
                    undefined,
                  referer:
                    validImg.getAttribute("data-source-url") || undefined,
                  alt: validImg.getAttribute("alt")?.trim() || undefined,
                  top: Math.max(
                    0,
                    Math.round(
                      imgRect.top - scRect.top + scroller.scrollTop + 10,
                    ),
                  ),
                  left: Math.max(
                    minLeft,
                    Math.round(
                      imgRect.right - scRect.left + scroller.scrollLeft - 10,
                    ),
                  ),
                });
              }}
              onBlur={(e) => {
                const next = e.relatedTarget as HTMLElement | null;
                if (
                  hoveredImage &&
                  (!next ||
                    (!next.closest(".img-action-bar") && !next.closest("img")))
                ) {
                  setHoveredImage(null);
                }
              }}
              onMouseLeave={() => {
                if (hoveredImage) setHoveredImage(null);
              }}
              onMouseDownCapture={(e) => {
                // Snapshot the range before WebKit/WKWebView can collapse or replace it
                // on right-click (or macOS Ctrl+Click). Do not call preventDefault here:
                // in WKWebView that swallows the contextmenu event itself.
                if (e.button === 2 || (e.button === 0 && e.ctrlKey)) {
                  if (ctxSyntheticLinkRef.current) {
                    clearCtxVisualHighlight();
                  }
                  rightClickActiveRef.current = true;
                  const sel = window.getSelection();
                  const liveRange =
                    sel && !sel.isCollapsed && sel.rangeCount > 0
                      ? sel.getRangeAt(0)
                      : null;
                  if (liveRange && rangeInsideScroller(liveRange)) {
                    ctxSavedRangeRef.current = liveRange.cloneRange();
                    ctxSavedTextRef.current = sel!.toString().trim();
                  } else if (
                    isRangeUsable(lastSelectionRangeRef.current) &&
                    lastSelectionTextRef.current &&
                    (lastSelectionCollapsedAtRef.current === 0 ||
                      Date.now() - lastSelectionCollapsedAtRef.current < 300)
                  ) {
                    ctxSavedRangeRef.current =
                      lastSelectionRangeRef.current.cloneRange();
                    ctxSavedTextRef.current = lastSelectionTextRef.current;
                  } else {
                    ctxSavedRangeRef.current = null;
                    ctxSavedTextRef.current = "";
                  }
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                if (ctxSyntheticLinkRef.current) {
                  clearCtxVisualHighlight();
                }
                // Capture what the click landed on so the menu can add image-, link-,
                // and selection-specific actions (the native menu is suppressed
                // app-wide; see main.tsx).
                const target = e.target as HTMLElement;
                const img = target.closest("img") as HTMLImageElement | null;
                const anchor = target.closest(
                  "a[href]",
                ) as HTMLAnchorElement | null;
                let linkUrl: string | undefined;
                if (anchor) {
                  const rawHref = anchor.getAttribute("href")?.trim();
                  if (rawHref && !rawHref.startsWith("#")) {
                    try {
                      const parsed = a.url
                        ? new URL(rawHref, a.url)
                        : new URL(rawHref);
                      if (
                        parsed.protocol === "http:" ||
                        parsed.protocol === "https:" ||
                        parsed.protocol === "mailto:"
                      ) {
                        linkUrl = parsed.href;
                      }
                    } catch {
                      // Ignore malformed or unsupported link URLs.
                    }
                  }
                }
                if (
                  ctxActiveLinkRef.current &&
                  ctxActiveLinkRef.current !== anchor
                ) {
                  ctxActiveLinkRef.current.removeAttribute("data-ctx-active");
                  ctxActiveLinkRef.current = null;
                }
                const sel = window.getSelection();
                const liveRange =
                  sel && !sel.isCollapsed && sel.rangeCount > 0
                    ? sel.getRangeAt(0).cloneRange()
                    : null;
                const savedRange = isRangeUsable(ctxSavedRangeRef.current)
                  ? ctxSavedRangeRef.current.cloneRange()
                  : null;
                const activeRange =
                  rightClickActiveRef.current && savedRange
                    ? savedRange
                    : (liveRange ?? savedRange);
                const selection =
                  rightClickActiveRef.current &&
                  savedRange &&
                  ctxSavedTextRef.current
                    ? ctxSavedTextRef.current
                    : (sel && !sel.isCollapsed ? sel.toString().trim() : "") ||
                      (savedRange ? ctxSavedTextRef.current : "");

                let selectionRects: {
                  left: number;
                  top: number;
                  width: number;
                  height: number;
                }[] = [];
                if (activeRange) {
                  ctxSyntheticLinkRef.current = false;
                  ctxSavedRangeRef.current = activeRange.cloneRange();
                  ctxSavedTextRef.current = selection;
                  selectionRects = measureSelectionRects(activeRange);
                  const useCssHighlight = selectionRects.length === 0;
                  applyCtxVisualHighlight(activeRange, useCssHighlight);
                  if (ctxRafRef.current != null) {
                    window.cancelAnimationFrame(ctxRafRef.current);
                  }
                  ctxRafRef.current = window.requestAnimationFrame(() => {
                    ctxRafRef.current = null;
                    applyCtxVisualHighlight(activeRange, useCssHighlight);
                  });
                } else if (anchor) {
                  anchor.setAttribute("data-ctx-active", "1");
                  ctxActiveLinkRef.current = anchor;
                  ctxSyntheticLinkRef.current = true;
                  try {
                    const linkRange = document.createRange();
                    linkRange.selectNodeContents(anchor);
                    ctxSavedRangeRef.current = linkRange.cloneRange();
                    applyCtxVisualHighlight(linkRange);
                    if (ctxRafRef.current != null) {
                      window.cancelAnimationFrame(ctxRafRef.current);
                    }
                    ctxRafRef.current = window.requestAnimationFrame(() => {
                      ctxRafRef.current = null;
                      applyCtxVisualHighlight(linkRange);
                    });
                  } catch {
                    // Ignore range errors on detached anchors.
                  }
                }

                setCtxMenu({
                  x: e.clientX,
                  y: e.clientY,
                  // data-papr-src holds the real address when the image was
                  // recovered through the backend and src is an inline data: URL.
                  imageUrl:
                    img?.dataset.paprSrc ||
                    img?.currentSrc ||
                    img?.getAttribute("src") ||
                    undefined,
                  imageDisplaySrc:
                    img?.currentSrc || img?.getAttribute("src") || undefined,
                  // Merged-digest images carry the original article URL for the
                  // Referer walk (see saveImage); absent for ordinary articles.
                  imageUrlReferer:
                    img?.getAttribute("data-source-url") || undefined,
                  imageAlt: img?.getAttribute("alt")?.trim() || undefined,
                  linkUrl,
                  selection: selection || undefined,
                  hasActiveRange: Boolean(activeRange),
                  selectionRects:
                    selectionRects.length > 0 ? selectionRects : undefined,
                });
              }}
            >
              {ctxMenu?.selectionRects && ctxMenu.selectionRects.length > 0 && (
                <div className="ctx-sel-overlay" aria-hidden="true">
                  {ctxMenu.selectionRects.map((r, i) => (
                    <span
                      // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
                      key={i}
                      className="ctx-sel-rect"
                      style={{
                        left: r.left,
                        top: r.top,
                        width: r.width,
                        height: r.height,
                      }}
                    />
                  ))}
                </div>
              )}
              {findOpen && canUseReaderFind && (
                <ReaderFindBar
                  query={findQuery}
                  onQueryChange={setFindQuery}
                  caseSensitive={findCaseSensitive}
                  onToggleCaseSensitive={() => setFindCaseSensitive((v) => !v)}
                  focusTrigger={findFocusTrigger}
                  bodyRef={bodyRef}
                  scrollRef={scrollRef}
                  contentRevision={`${a.id}:${translationMode}:${bodyMountVersion}:${displayBody.length}:${a.extractedHtml ? 1 : 0}`}
                  language={i18n.language}
                  onClose={closeReaderFind}
                />
              )}
              <article className="article reader-content" key={a.id}>
                {a.sourceType === "ai_dedup" ? (
                  // The AI-dedup virtual source is hidden from the sidebar —
                  // rendering it as a clickable feed button would jump to an
                  // orphaned query, so it stays a plain label.
                  <span className="article-feed">
                    <Icon name="rss" size={13} />
                    {a.feedTitle}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="article-feed"
                    title={t("reader.viewAllFromFeed")}
                    onClick={() =>
                      useUi
                        .getState()
                        .select({ kind: "feed", value: a.feedId }, a.feedTitle)
                    }
                  >
                    {isXPost ? (
                      <span className="src-badge" aria-hidden="true">
                        {parserGlyph}
                      </span>
                    ) : (
                      <Icon name="rss" size={13} />
                    )}
                    {a.feedTitle}
                  </button>
                )}
                {isXPost ? (
                  <h1
                    className="sr-only"
                    lang={translatedTitle ? normalizedTargetLang : undefined}
                  >
                    {normalizedDisplayTitle}
                  </h1>
                ) : translationMode === "bilingual" &&
                  normalizedTranslatedTitle &&
                  normalizedTranslatedTitle !== normalizedArticleTitle ? (
                  <div className="article-title-bilingual">
                    <h1 className="article-title" lang={normalizedTargetLang}>
                      {normalizedTranslatedTitle}
                    </h1>
                    <p className="article-title-orig">
                      {normalizedArticleTitle}
                    </p>
                  </div>
                ) : (
                  <h1
                    className="article-title"
                    lang={translatedTitle ? normalizedTargetLang : undefined}
                  >
                    {normalizedDisplayTitle}
                  </h1>
                )}
                {/* An X post's date lives in the card head, so the generic meta line
              would print it twice — it only surfaces here while a full-text
              extraction is in flight. */}
                {(!isXPost || extract.isPending) && (
                  <ArticleMetaRow>
                    {!isXPost && a.author && (
                      <span className="author">{a.author}</span>
                    )}
                    {!isXPost && a.publishedAt && (
                      <span className="article-meta-item">
                        {a.author && (
                          <span className="article-meta-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span>{fullDate(a.publishedAt)}</span>
                      </span>
                    )}
                    {showReadingTime && !isXPost && (
                      <span className="article-meta-item">
                        {(a.author || a.publishedAt) && (
                          <span className="article-meta-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span>
                          {t("reader.readMinutes", { count: readMinutes })}
                        </span>
                      </span>
                    )}
                    {extract.isPending && (
                      <span className="article-meta-item">
                        {!isXPost &&
                          (a.author || a.publishedAt || showReadingTime) && (
                            <span
                              className="article-meta-sep"
                              aria-hidden="true"
                            >
                              ·
                            </span>
                          )}
                        <span>{t("reader.extractingFullText")}</span>
                      </span>
                    )}
                    {isSafeWebUrl(a.url) && !isXPost && (
                      <span className="article-meta-item">
                        {(a.author ||
                          a.publishedAt ||
                          showReadingTime ||
                          extract.isPending) && (
                          <span className="article-meta-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <button
                          type="button"
                          className="article-meta-comments-btn"
                          data-testid="reader-meta-original-link"
                          title={t("reader.tbOpenInBrowser")}
                          aria-label={`${t("reader.metaOriginal")} (${t("reader.tbOpenInBrowser")})`}
                          onClick={() => {
                            if (isSafeWebUrl(a.url)) {
                              openUrl(a.url).catch(() => {});
                            }
                          }}
                        >
                          <Icon name="open" size={12} />
                          <span>{t("reader.metaOriginal")}</span>
                        </button>
                      </span>
                    )}
                    {commentsUrl && !isXPost && (
                      <span className="article-meta-item">
                        {(a.author ||
                          a.publishedAt ||
                          showReadingTime ||
                          extract.isPending ||
                          isSafeWebUrl(a.url)) && (
                          <span className="article-meta-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <button
                          type="button"
                          className="article-meta-comments-btn"
                          data-testid="reader-comments-meta-btn"
                          title={commentsCopy.toolbarTooltip(commentsHost)}
                          aria-label={commentsCopy.toolbarAriaLabel(
                            commentsHost,
                          )}
                          onClick={() => {
                            openUrl(commentsUrl).catch(() => {});
                          }}
                        >
                          <Icon name="chat" size={13} />
                          <span>{commentsCopy.metaLabel(commentsHost)}</span>
                        </button>
                      </span>
                    )}
                  </ArticleMetaRow>
                )}

                {a.sourceType === "local_document" && a.url && (
                  <div className="article-meta reader-meta-compact">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        void api.openLocalDocumentFile(a.id).catch(reportError);
                      }}
                    >
                      <Icon name="open" size={13} />
                      <span>{t("localDocs.openOriginalFile")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={reimportingDoc}
                      onClick={() => {
                        setReimportingDoc(true);
                        api
                          .reimportLocalDocument(a.id)
                          .then((res) => {
                            if (res.error) {
                              toast.error(res.error);
                            } else {
                              void qc.invalidateQueries({
                                queryKey: ["article", a.id],
                              });
                              void qc.invalidateQueries({
                                queryKey: ["articles"],
                              });
                              onToast(t("localDocs.reimportedToast"));
                            }
                          })
                          .catch(reportError)
                          .finally(() => setReimportingDoc(false));
                      }}
                    >
                      <Icon name="refresh" size={13} />
                      <span>
                        {reimportingDoc
                          ? t("localDocs.reimporting")
                          : t("localDocs.reimport")}
                      </span>
                    </button>
                  </div>
                )}

                <TriageBadge
                  triage={a.triage}
                  variant="reader"
                  onRescue={rescueFromTriage}
                />

                {articleTopics.data && articleTopics.data.length > 0 && (
                  <div className="article-topics">
                    {articleTopics.data.map((tp) => (
                      <span
                        key={tp.topicId}
                        className="article-topic-chip-wrap"
                      >
                        <button
                          type="button"
                          className="article-topic-chip"
                          style={
                            {
                              "--tag-c": tagColor(tp.color),
                            } as React.CSSProperties
                          }
                          onClick={() =>
                            useUi
                              .getState()
                              .select(
                                { kind: "topic", value: tp.topicId },
                                tp.topicName,
                              )
                          }
                        >
                          <span className="tag-dot" />
                          {tp.topicName}
                        </button>
                        <button
                          type="button"
                          className="article-topic-pin"
                          title={t("topics.pinMilestone")}
                          aria-label={t("topics.pinMilestone")}
                          onClick={() => openPinEditor(tp.topicId)}
                        >
                          📌
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {topicPinId != null && (
                  // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
                  <div
                    className="topic-pin-bar"
                    role="group"
                    aria-label={t("topics.pinMilestone")}
                  >
                    <span>
                      {t("topics.pinMilestone")} ·{" "}
                      {
                        articleTopics.data?.find(
                          (tp) => tp.topicId === topicPinId,
                        )?.topicName
                      }
                    </span>
                    <input
                      // biome-ignore lint/a11y/noAutofocus: intentional focus management for dialog input
                      autoFocus
                      aria-label={t("topics.milestoneNotePlaceholder")}
                      value={topicNote}
                      maxLength={100}
                      placeholder={t("topics.milestoneNotePlaceholder")}
                      onChange={(e) => {
                        noteVersionRef.current += 1;
                        setTopicNote(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          pinTopicMilestone(topicPinId);
                        }
                        if (e.key === "Escape" && !e.nativeEvent.isComposing)
                          setTopicPinId(null);
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => pinTopicMilestone(topicPinId)}
                    >
                      {t("common.save")}
                    </button>
                    <button
                      type="button"
                      onClick={() => unpinTopicMilestone(topicPinId)}
                    >
                      {t("topics.unpinMilestone")}
                    </button>
                  </div>
                )}

                {a.tags.length > 0 && (
                  <div className="article-tags">
                    {a.tags.map((tag) => (
                      <button
                        type="button"
                        key={tag.id}
                        className="article-tag"
                        style={
                          {
                            "--tag-c": tagColor(tag.color),
                          } as React.CSSProperties
                        }
                        onClick={() =>
                          useUi
                            .getState()
                            .select({ kind: "tag", value: tag.id }, tag.name)
                        }
                      >
                        <span className="tag-dot" />
                        {tag.name}
                      </button>
                    ))}
                  </div>
                )}

                {a.articleKind === "ai_merged" && (
                  <div className="reader-merged-banner">
                    <span>
                      <Icon name="layers" size={13} />{" "}
                      {t("dedup.mergedBanner", {
                        count: a.mergedSources.length,
                      })}
                    </span>
                    <div className="reader-merged-actions">
                      <button
                        type="button"
                        className="reader-merged-undo"
                        disabled={undoingMerge || deletingDigest}
                        onClick={handleUndoMerge}
                      >
                        {t("dedup.undoMerge")}
                      </button>
                      <button
                        type="button"
                        className="reader-merged-delete"
                        disabled={undoingMerge || deletingDigest}
                        aria-label={t("dedup.deleteDigest")}
                        onClick={() => setConfirmDeleteDigest(true)}
                      >
                        {t("dedup.deleteDigest")}
                      </button>
                    </div>
                  </div>
                )}

                {/* The AI summary card sits between the article head (title, meta,
              tags) and its content — the same above-the-article placement
              Folo uses. Keyed with the article element, so it remounts and
              re-seeds from the new article's cached summary on switch. */}
                <AISummary article={a} />

                {showInlineExtractPrompt && (
                  <div className="reader-extract-prompt">
                    <span className="reader-extract-prompt-text">
                      <Icon name="text" size={13} />
                      <span>{t("reader.extractPromptHint")}</span>
                    </span>
                    <button
                      type="button"
                      className="reader-extract-prompt-btn"
                      disabled={extract.isPending}
                      onClick={() => extract.mutate(a.id)}
                    >
                      {extract.isPending
                        ? t("reader.extractingFullText")
                        : t("reader.extractPromptBtn")}
                    </button>
                  </div>
                )}

                {ytId ? (
                  <>
                    <div
                      ref={ytSlotRef}
                      className={`reader-yt-slot${ytDocked ? " is-docked" : ""}`}
                    >
                      <div
                        className="reader-yt-player"
                        style={
                          ytDocked && ytMiniPos
                            ? {
                                right: ytMiniPos.right,
                                bottom: ytMiniPos.bottom,
                              }
                            : undefined
                        }
                      >
                        <div className="reader-yt-mini-head" hidden={!ytDocked}>
                          <span className="reader-yt-mini-status">
                            {activeYtSec !== null
                              ? t("reader.ytMiniPlaying", {
                                  time: formatYtTimestamp(activeYtSec),
                                })
                              : t("reader.ytMiniLabel")}
                          </span>
                          <div className="reader-yt-mini-actions">
                            <button
                              type="button"
                              className="reader-yt-mini-btn"
                              title={t("reader.ytMiniReturnTop")}
                              aria-label={t("reader.ytMiniReturnTop")}
                              onClick={handleYtReturnToTop}
                            >
                              <Icon name="arrow-up" size={14} />
                            </button>
                            <button
                              type="button"
                              className="reader-yt-mini-btn"
                              title={t("reader.ytMiniDismiss")}
                              aria-label={t("reader.ytMiniDismiss")}
                              onClick={() => setYtMiniDismissed(true)}
                            >
                              <Icon name="x" size={14} />
                            </button>
                          </div>
                        </div>
                        {useNativeYtView ? (
                          <div
                            ref={ytFrameHostRef}
                            className="reader-yt-frame"
                            data-yt-native="true"
                          />
                        ) : ytPlayerFailed ? (
                          <div
                            className="reader-yt-frame reader-yt-frame-error"
                            role="alert"
                          >
                            <span>{t("reader.ytPlayerFailed")}</span>
                            <button
                              type="button"
                              className="reader-yt-bar-action"
                              onClick={() => {
                                if (tauriDesktop) {
                                  setYtNativeFailed(false);
                                } else {
                                  void ytEmbedOriginQuery.refetch();
                                }
                              }}
                            >
                              {t("reader.ytRetryTranscript")}
                            </button>
                          </div>
                        ) : ytBridgePending || !ytEmbed ? (
                          <div className="reader-yt-frame" aria-busy="true" />
                        ) : (
                          <iframe
                            key="yt-iframe"
                            ref={ytIframeRef}
                            className="reader-yt-frame"
                            // Privacy-enhanced host (routed through the local
                            // loopback HTTP bridge when falling back from the
                            // native child webview). `enablejsapi=1` allows
                            // jump-to-time `seekTo` commands via `postMessage`
                            // without reloading the iframe or reader.
                            src={ytEmbed.src}
                            title={a.title}
                            referrerPolicy="strict-origin-when-cross-origin"
                            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
                            allowFullScreen
                            onLoad={() => {
                              ytIframeRef.current?.contentWindow?.postMessage(
                                JSON.stringify({ event: "listening" }),
                                ytEmbed.targetOrigin,
                              );
                            }}
                          />
                        )}
                      </div>
                    </div>
                    {(() => {
                      const isLoadingTranscript =
                        extract.isPending && extract.variables === a.id;
                      const issueForArticle =
                        ytExtractIssue?.articleId === a.id
                          ? ytExtractIssue.kind
                          : null;
                      const issueMessageForArticle =
                        ytExtractIssue?.articleId === a.id
                          ? ytExtractIssue.message
                          : null;
                      const issueCodeForArticle =
                        ytExtractIssue?.articleId === a.id
                          ? ytExtractIssue.code
                          : null;
                      const isAuthIssue = Boolean(
                        issueCodeForArticle &&
                          YOUTUBE_AUTH_ERROR_CODES.has(issueCodeForArticle),
                      );
                      const needsReauthButton = ytNeedsReauth || isAuthIssue;
                      const barState = isLoadingTranscript
                        ? "loading"
                        : hasExtracted
                          ? showExtracted
                            ? "showing"
                            : "ready"
                          : issueForArticle === "no_captions"
                            ? "empty"
                            : issueForArticle === "error"
                              ? "error"
                              : "idle";
                      const isInitialSignInRequired =
                        needsReauthButton &&
                        issueCodeForArticle === "youtubeSignInRequired" &&
                        !ytSignedIn;
                      return (
                        <div
                          className={`reader-yt-bar reader-yt-bar--${barState}`}
                          data-state={barState}
                        >
                          <span
                            className="reader-yt-bar-status"
                            role={barState === "error" ? "alert" : "status"}
                            aria-live={
                              barState === "error" ? "assertive" : "polite"
                            }
                          >
                            <span
                              className="reader-yt-bar-dot"
                              aria-hidden="true"
                            />
                            <span>
                              {barState === "showing"
                                ? t("reader.ytTranscriptShowing")
                                : barState === "ready"
                                  ? t("reader.ytTranscriptReady")
                                  : barState === "empty"
                                    ? t("reader.ytNoCaptions")
                                    : barState === "error"
                                      ? (issueMessageForArticle ??
                                        t("reader.ytTranscriptFailed"))
                                      : t("reader.ytTranscriptLabel")}
                            </span>
                          </span>
                          <div className="reader-yt-bar-actions">
                            {tauriDesktop && (
                              <>
                                <button
                                  type="button"
                                  className={`reader-yt-bar-util${needsReauthButton ? " is-reauth" : ""}`}
                                  title={
                                    isInitialSignInRequired
                                      ? t("reader.ytSignInHint")
                                      : needsReauthButton
                                        ? t("reader.ytReSignInHint")
                                        : ytSignedIn
                                          ? t("reader.ytAccountHint")
                                          : t("reader.ytSignInHint")
                                  }
                                  onClick={handleYoutubeSignin}
                                >
                                  {isInitialSignInRequired
                                    ? t("reader.ytSignIn")
                                    : needsReauthButton
                                      ? t("reader.ytReSignIn")
                                      : ytSignedIn
                                        ? t("reader.ytSignedIn")
                                        : t("reader.ytSignIn")}
                                </button>
                                <button
                                  type="button"
                                  className="reader-yt-bar-util reader-yt-bar-util-icon"
                                  title={t("reader.ytReloadPlayer")}
                                  aria-label={t("reader.ytReloadPlayer")}
                                  onClick={handleYoutubeReload}
                                >
                                  <Icon name="refresh" size={13} />
                                </button>
                              </>
                            )}
                            {barState !== "empty" && (
                              <button
                                type="button"
                                className="reader-yt-bar-action"
                                disabled={
                                  extract.isPending || (!hasExtracted && !a.url)
                                }
                                aria-busy={isLoadingTranscript || undefined}
                                onClick={() =>
                                  hasExtracted
                                    ? setShowExtracted((v) => !v)
                                    : extract.mutate(a.id)
                                }
                              >
                                {isLoadingTranscript
                                  ? t("reader.ytLoadingTranscript")
                                  : barState === "showing"
                                    ? t("reader.ytShowDescription")
                                    : barState === "ready"
                                      ? t("reader.ytShowTranscript")
                                      : barState === "error"
                                        ? t("reader.ytRetryTranscript")
                                        : t("reader.ytLoadTranscript")}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                  </>
                ) : (
                  a.imageUrl &&
                  // Skip the hero when the body already embeds the same image, so
                  // feeds that repeat their lead image don't show it twice.
                  !body.includes(a.imageUrl) &&
                  // Also skip it when the body opens with its own image/video — the
                  // article already leads with a visual, so a separate thumbnail on
                  // top would just be a redundant (often mismatched) image (#97).
                  !leadsWithMedia && (
                    <div
                      className={`reader-hero-frame${heroStatus === "error" ? " reader-hero-frame--broken" : ""}`}
                      data-papr-state={heroStatus}
                    >
                      {heroStatus === "error" ? (
                        <div
                          className="reader-hero-placeholder"
                          role="img"
                          aria-label={t("reader.imageUnavailable")}
                        >
                          <span>{t("reader.imageUnavailable")}</span>
                        </div>
                      ) : (
                        <img
                          className="reader-hero"
                          src={heroDataUrl ?? a.imageUrl}
                          alt=""
                          // The original URL when src is a recovered data: URL, so the
                          // context-menu copy/save actions see a real address.
                          data-papr-src={heroDataUrl ? a.imageUrl : undefined}
                          // No Referer, for the same hotlink-protection reason feed-body
                          // images are sanitized this way (e.g. *.sinaimg.cn 403s a
                          // request carrying our origin). See `sanitize`.
                          referrerPolicy="no-referrer"
                          onLoad={() => setHeroStatus("loaded")}
                          // Same recovery as body images: hosts that *require* a Referer
                          // (cdnfile.sspai.com) 403 the direct load, so retry through
                          // the backend's Referer-fallback fetch before giving up.
                          onError={() => {
                            // A failing data: URL means the recovered bytes weren't a
                            // renderable image — don't loop, give up.
                            if (heroDataUrl) {
                              setHeroStatus("error");
                              return;
                            }
                            const articleId = a.id;
                            api
                              .fetchImage(a.imageUrl!, a.url)
                              .then((buf) => {
                                if (
                                  useUi.getState().selectedArticleId !==
                                  articleId
                                )
                                  return;
                                setHeroDataUrl(imageDataUrl(a.imageUrl!, buf));
                              })
                              .catch(() => {
                                if (
                                  useUi.getState().selectedArticleId !==
                                  articleId
                                )
                                  return;
                                setHeroStatus("error");
                              });
                          }}
                        />
                      )}
                    </div>
                  )
                )}

                {primaryAudioTrack &&
                  (() => {
                    const isPlaying = playingSrc === primaryAudioTrack.src;
                    const isQueued = playerQueue.some(
                      (q) => q.articleId === a.id,
                    );
                    const durBadge = formatDurationBadge(a.durationSecs);
                    const isThisEpisodePlaying =
                      playerTrack?.kind === "audio" &&
                      playerTrack.articleId === a.id;
                    return (
                      <div className="episode-bar">
                        <div className="episode-bar-main">
                          <button
                            type="button"
                            className={`episode ${isPlaying ? "playing" : ""}`}
                            onClick={() => playTrack(primaryAudioTrack)}
                          >
                            <span className="episode-play">
                              <Icon
                                name={isPlaying ? "pause" : "play"}
                                size={15}
                              />
                            </span>
                            <span className="episode-text">
                              {isPlaying
                                ? t("reader.episodePlaying")
                                : t("reader.episodePlay")}
                            </span>
                            {durBadge && (
                              <span className="episode-duration">
                                {durBadge}
                              </span>
                            )}
                          </button>

                          <div className="episode-bar-actions">
                            <button
                              type="button"
                              className={`episode-action-btn${isQueued ? " active" : ""}`}
                              onClick={() => {
                                enqueueTrack(primaryAudioTrack);
                                onToast(t("reader.podcastQueued"));
                              }}
                              title={t("reader.podcastAddQueue")}
                            >
                              <Icon
                                name={isQueued ? "check" : "plus"}
                                size={12}
                              />
                              <span>
                                {isQueued
                                  ? t("reader.podcastInQueue")
                                  : t("reader.podcastQueue")}
                              </span>
                            </button>

                            {typeof api.downloadPodcastEpisode === "function" &&
                              (() => {
                                const isStartingForThis =
                                  startPodcastDownload.isPending &&
                                  startPodcastDownload.variables === a.id;
                                const isDeletingForThis =
                                  deletePodcastDownloadMut.isPending &&
                                  deletePodcastDownloadMut.variables === a.id;
                                const progressForThis =
                                  downloadProgress?.articleId === a.id
                                    ? downloadProgress
                                    : null;
                                const isDownloading =
                                  isStartingForThis ||
                                  progressForThis?.status === "downloading" ||
                                  podcastDownload?.status === "downloading";
                                const isCached =
                                  !isDownloading &&
                                  podcastDownload?.status === "completed";
                                const pct =
                                  progressForThis?.totalBytes &&
                                  progressForThis.totalBytes > 0
                                    ? Math.min(
                                        100,
                                        Math.round(
                                          (progressForThis.downloadedBytes /
                                            progressForThis.totalBytes) *
                                            100,
                                        ),
                                      )
                                    : null;
                                if (isDownloading) {
                                  return (
                                    <button
                                      type="button"
                                      className="episode-action-btn active"
                                      onClick={() =>
                                        cancelPodcastDownloadMut.mutate(a.id)
                                      }
                                      title={t("reader.podcastCancelDownload")}
                                    >
                                      <Icon name="x" size={12} />
                                      <span>
                                        {pct !== null
                                          ? t("reader.podcastDownloadingPct", {
                                              pct,
                                            })
                                          : t("reader.podcastDownloading")}
                                      </span>
                                    </button>
                                  );
                                }
                                if (isCached) {
                                  return (
                                    <button
                                      type="button"
                                      className="episode-action-btn active"
                                      onClick={() =>
                                        setConfirmDeleteDownload({
                                          articleId: a.id,
                                          sizeBytes:
                                            podcastDownload?.totalBytes ??
                                            podcastDownload?.downloadedBytes ??
                                            0,
                                        })
                                      }
                                      disabled={isDeletingForThis}
                                      title={t("reader.podcastRemoveOffline")}
                                    >
                                      <Icon name="check" size={12} />
                                      <span>
                                        {t("reader.podcastOfflineReady")}
                                      </span>
                                    </button>
                                  );
                                }
                                return (
                                  <button
                                    type="button"
                                    className="episode-action-btn"
                                    onClick={() =>
                                      startPodcastDownload.mutate(a.id)
                                    }
                                    title={t("reader.podcastDownloadOffline")}
                                  >
                                    <Icon name="download" size={12} />
                                    <span>{t("reader.podcastDownload")}</span>
                                  </button>
                                );
                              })()}

                            {podcastChapters.length > 0 && (
                              <div
                                className="podcast-chapters-wrap"
                                ref={chaptersWrapRef}
                              >
                                <button
                                  ref={chaptersBtnRef}
                                  type="button"
                                  className={`episode-action-btn${chaptersOpen ? " active" : ""}`}
                                  onClick={() => setChaptersOpen((v) => !v)}
                                  aria-haspopup="menu"
                                  aria-expanded={chaptersOpen}
                                >
                                  <Icon name="list" size={12} />
                                  <span>
                                    {t("reader.podcastChapters", {
                                      count: podcastChapters.length,
                                    })}
                                  </span>
                                </button>
                                {chaptersOpen && (
                                  <ReaderChaptersPopover
                                    chapters={podcastChapters}
                                    isThisEpisodePlaying={isThisEpisodePlaying}
                                    onSelectChapter={handleSelectChapter}
                                  />
                                )}
                              </div>
                            )}

                            {canLoadPodcastTranscript && (
                              <button
                                type="button"
                                className="episode-action-btn"
                                disabled={
                                  loadingOfficialTranscriptForThis ||
                                  asrRunningForThis
                                }
                                aria-busy={
                                  loadingOfficialTranscriptForThis || undefined
                                }
                                onClick={() =>
                                  loadPodcastTranscript.mutate(a.id)
                                }
                              >
                                <Icon name="text" size={12} />
                                <span>
                                  {loadingOfficialTranscriptForThis
                                    ? t("reader.podcastLoadingTranscript")
                                    : t("reader.podcastLoadTranscript")}
                                </span>
                              </button>
                            )}

                            {!hasPodcastTranscript &&
                              (!canLoadPodcastTranscript ||
                                Boolean(officialTranscriptErrorForThis) ||
                                asrRunningForThis) && (
                                <button
                                  type="button"
                                  className="episode-action-btn"
                                  onClick={() => {
                                    if (asrRunningForThis || asrNeedsConfig) {
                                      setPodcastView("transcript");
                                    } else {
                                      startPodcastAsr(Boolean(a.transcriptUrl));
                                    }
                                  }}
                                >
                                  <Icon name="sparkle" size={12} />
                                  <span>
                                    {asrRunningForThis
                                      ? t("reader.podcastAsrTranscribingShort")
                                      : t("reader.podcastAsrTranscribe")}
                                  </span>
                                </button>
                              )}
                          </div>
                        </div>

                        <div className="episode-bar-nav">
                          <div
                            className="podcast-view-seg"
                            role="tablist"
                            aria-label={t("reader.podcastViewMode")}
                          >
                            <button
                              type="button"
                              role="tab"
                              aria-selected={podcastView === "shownotes"}
                              className={
                                podcastView === "shownotes" ? "on" : ""
                              }
                              onClick={() => {
                                setPodcastView("shownotes");
                                setShowExtracted(false);
                              }}
                            >
                              {t("reader.podcastShowNotes")}
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={podcastView === "transcript"}
                              className={
                                podcastView === "transcript" ? "on" : ""
                              }
                              onClick={() => {
                                setPodcastView("transcript");
                                if (hasPodcastTranscript)
                                  setShowExtracted(true);
                              }}
                            >
                              {t("reader.podcastTranscript")}
                            </button>
                            {podcastStudyTabsEnabled && (
                              <>
                                <button
                                  type="button"
                                  role="tab"
                                  aria-selected={podcastView === "guide"}
                                  className={
                                    podcastView === "guide" ? "on" : ""
                                  }
                                  onClick={() => setPodcastView("guide")}
                                >
                                  {t("reader.podcastGuide")}
                                </button>
                                <button
                                  type="button"
                                  role="tab"
                                  aria-selected={podcastView === "deepread"}
                                  className={
                                    podcastView === "deepread" ? "on" : ""
                                  }
                                  onClick={() => setPodcastView("deepread")}
                                >
                                  {t("reader.podcastDeepRead")}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                {a.enclosures
                  .filter((e) => e.mimeType?.startsWith("video"))
                  .map((e, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
                    <div className="enclosure" key={`v${i}`}>
                      {/* biome-ignore lint/a11y/useMediaCaption: pre-existing accessibility pattern preserved during Biome adoption */}
                      <video controls src={e.url} />
                    </div>
                  ))}

                {showToggle &&
                  !(hasPodcastTranscript && podcastView === "transcript") &&
                  podcastView !== "guide" &&
                  podcastView !== "deepread" && (
                    // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
                    <div
                      className="tr-toggle"
                      role="group"
                      aria-label={t("reader.tbTranslate")}
                    >
                      <div className="tr-seg">
                        <button
                          type="button"
                          className={translationMode === "original" ? "on" : ""}
                          aria-pressed={translationMode === "original"}
                          onClick={() => setTranslationMode("original")}
                        >
                          {t("reader.original")}
                        </button>
                        <button
                          type="button"
                          className={
                            translationMode === "bilingual" ? "on" : ""
                          }
                          aria-pressed={translationMode === "bilingual"}
                          onClick={() => selectTranslationMode("bilingual")}
                        >
                          {t("reader.bilingual")}
                        </button>
                        <button
                          type="button"
                          className={
                            translationMode === "translation" ? "on" : ""
                          }
                          aria-pressed={translationMode === "translation"}
                          onClick={() => selectTranslationMode("translation")}
                        >
                          {t("reader.translation")}
                        </button>
                      </div>
                      {/* Temporary per-article switchers — change engine or language for
                  this translation only, without touching the configured defaults;
                  switching re-translates with the new choice straight away. */}
                      <select
                        className="s-select tr-sel"
                        value={engine}
                        aria-label={t("reader.translateEngine")}
                        onChange={(e) => {
                          setTmpEngine(e.target.value);
                          run(targetLang, e.target.value, true);
                        }}
                      >
                        <option value="llm">
                          {t("reader.translateEngineLlm")}
                        </option>
                        <option value="google">Google</option>
                        <option value="deepl">DeepL</option>
                        <option value="bing">Bing</option>
                      </select>
                      <select
                        className="s-select tr-sel"
                        value={targetLang}
                        aria-label={t("reader.translateTitle")}
                        onChange={(e) => {
                          setTmpLang(e.target.value);
                          run(e.target.value, engine);
                        }}
                      >
                        {LANGUAGES.map((l) => (
                          <option key={l.code} value={l.code}>
                            {l.label}
                          </option>
                        ))}
                      </select>
                      <TranslationStatusBar
                        phase={statusPhase}
                        done={statusDone}
                        total={statusTotal}
                        remaining={statusRemaining}
                        isLegacyCachedOnly={isLegacyCachedOnly}
                        legacyRetranslateLabel={t(
                          "reader.retranslateBilingual",
                        )}
                        language={i18n.language}
                        onCancel={() => cancelTranslate(a.id)}
                        onResume={() => run(targetLang, engine, false)}
                        onRetranslate={() => run(targetLang, engine, true)}
                      />
                    </div>
                  )}

                {primaryAudioTrack &&
                podcastStudyTabsEnabled &&
                (podcastView === "guide" || podcastView === "deepread") ? (
                  <div className="article-body podcast-study-body-wrap">
                    <Suspense fallback={null}>
                      <PodcastStudyPanel
                        key={`${a.id}-${podcastView}`}
                        kind={podcastView}
                        article={a}
                        audioTrack={primaryAudioTrack}
                        showInlineTimestamps={podcastShowInlineTimestamps}
                      />
                    </Suspense>
                  </div>
                ) : (hasPodcastTranscript || Boolean(primaryAudioTrack)) &&
                  podcastView === "transcript" ? (
                  <div className="article-body podcast-transcript-body">
                    <Suspense fallback={null}>
                      <PodcastTranscriptView
                        articleId={a.id}
                        articleTitle={a.title}
                        cues={podcastCues}
                        audioTrack={primaryAudioTrack}
                        translationMode={translationMode}
                        translatedBlocks={translatedBlocks}
                        translatedLang={normalizedTargetLang}
                        translating={translating}
                        translationProgress={
                          jobForTarget
                            ? {
                                done: jobForTarget.done,
                                total: jobForTarget.total,
                              }
                            : null
                        }
                        onSelectTranslationMode={selectPodcastSubtitleMode}
                        autoFollowDefault={podcastAutoFollow}
                        scrollContainerRef={scrollRef}
                        hasOfficialTranscript={Boolean(a.transcriptUrl)}
                        onLoadOfficialTranscript={() =>
                          loadPodcastTranscript.mutate(a.id)
                        }
                        loadingOfficialTranscript={
                          loadingOfficialTranscriptForThis
                        }
                        officialTranscriptError={officialTranscriptErrorForThis}
                        asrEngineLabel={asrEngineLabel}
                        asrLocalEngine={effectiveAsrLocalEngine}
                        asrNeedsConfig={asrNeedsConfig}
                        asrMissingConfigMessage={asrMissingConfigMessage}
                        asrRunning={asrRunningForThis}
                        asrProgress={asrJob?.progress ?? null}
                        asrError={asrJob?.error ?? null}
                        onStartAsr={() =>
                          startPodcastAsr(Boolean(a.transcriptUrl))
                        }
                        onCancelAsr={cancelPodcastAsrRun}
                      />
                    </Suspense>
                  </div>
                ) : (
                  /* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */
                  /* biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption */
                  <div
                    className="article-body"
                    lang={
                      translationMode === "translation" && hasTranslation
                        ? normalizedTargetLang
                        : undefined
                    }
                    ref={setBodyRef}
                    onClick={handleBodyClick}
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized HTML content rendered intentionally
                    dangerouslySetInnerHTML={bodyHtml}
                  />
                )}
              </article>
              {hoveredImage && (
                <div
                  className="img-action-bar"
                  role="toolbar"
                  aria-label={t("reader.imageActionsLabel")}
                  style={{ top: hoveredImage.top, left: hoveredImage.left }}
                >
                  <button
                    type="button"
                    className={`img-action-btn${copyingImageUrl === hoveredImage.url ? " is-busy" : ""}`}
                    aria-label={t("reader.copyImage")}
                    title={
                      copyingImageUrl === hoveredImage.url
                        ? t("reader.copyingImage")
                        : t("reader.copyImage")
                    }
                    aria-busy={copyingImageUrl === hoveredImage.url}
                    disabled={copyingImageUrl === hoveredImage.url}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      void copyImage(
                        hoveredImage.url,
                        hoveredImage.referer,
                        hoveredImage.displaySrc,
                      );
                    }}
                  >
                    <Icon
                      name={
                        copyingImageUrl === hoveredImage.url
                          ? "refresh"
                          : "copy"
                      }
                      size={14}
                      className={
                        copyingImageUrl === hoveredImage.url
                          ? "spinning"
                          : undefined
                      }
                    />
                  </button>
                  <button
                    type="button"
                    className={`img-action-btn${savingImageUrl === hoveredImage.url ? " is-busy" : ""}`}
                    aria-label={t("reader.saveImageToLocal")}
                    title={
                      savingImageUrl === hoveredImage.url
                        ? t("reader.savingImage")
                        : t("reader.saveImageToLocal")
                    }
                    aria-busy={savingImageUrl === hoveredImage.url}
                    disabled={savingImageUrl === hoveredImage.url}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      void saveImage(
                        hoveredImage.url,
                        hoveredImage.referer,
                        hoveredImage.alt,
                        hoveredImage.displaySrc,
                      );
                    }}
                  >
                    <Icon
                      name={
                        savingImageUrl === hoveredImage.url
                          ? "refresh"
                          : "download"
                      }
                      size={14}
                      className={
                        savingImageUrl === hoveredImage.url
                          ? "spinning"
                          : undefined
                      }
                    />
                  </button>
                  {eagleEnabled && isHttpImageUrl(hoveredImage.url) && (
                    <button
                      type="button"
                      className={`img-action-btn eagle-img-btn${savingEagleUrl === hoveredImage.url ? " is-saving" : ""}`}
                      aria-label={t("reader.saveToEagle")}
                      title={t("reader.saveToEagle")}
                      aria-busy={savingEagleUrl === hoveredImage.url}
                      disabled={savingEagleUrl === hoveredImage.url}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void saveImageToEagle(
                          hoveredImage.url,
                          hoveredImage.referer,
                          hoveredImage.alt,
                        );
                      }}
                    >
                      <Icon
                        name={
                          savingEagleUrl === hoveredImage.url
                            ? "refresh"
                            : "eagle"
                        }
                        size={14}
                        className={
                          savingEagleUrl === hoveredImage.url
                            ? "spinning"
                            : undefined
                        }
                      />
                      <span>
                        {savingEagleUrl === hoveredImage.url
                          ? t("reader.savingToEagle")
                          : t("reader.saveToEagle")}
                      </span>
                    </button>
                  )}
                </div>
              )}
              {ttsOverlayRects.length > 0 && (
                <div className="tts-hl-overlay" aria-hidden="true">
                  {ttsOverlayRects.map((rect, i) => (
                    <div
                      // biome-ignore lint/suspicious/noArrayIndexKey: transient line-box geometry for active sentence
                      key={i}
                      className="tts-hl-rect"
                      style={{
                        top: rect.top,
                        left: rect.left,
                        width: rect.width,
                        height: rect.height,
                      }}
                    />
                  ))}
                </div>
              )}
              {a && (
                <RelatedArticles
                  articleId={a.id}
                  onSelectArticle={(item) => {
                    // Push the current position onto the reader back stack so ←
                    // returns here; don't touch the list filters/selection.
                    useUi.getState().jumpToCitedArticle(item.id, {
                      articleId: a.id,
                      title: a.title,
                      scrollTop: scrollRef.current?.scrollTop ?? 0,
                      isMergedDigest: a.articleKind === "ai_merged",
                    });
                  }}
                />
              )}
              {(prevArticle || nextArticle) && (
                <nav
                  className="reader-article-end"
                  aria-label={`${t("reader.articleEndPrev")} / ${t("reader.articleEndNext")}`}
                >
                  {prevArticle ? (
                    <button
                      type="button"
                      className="reader-end-btn is-prev"
                      onClick={() =>
                        useUi.getState().openArticle(prevArticle.id)
                      }
                    >
                      <span className="reader-end-dir">
                        <Icon name="chevron-left" size={13} />
                        <span>{t("reader.articleEndPrev")}</span>
                      </span>
                      <span className="reader-end-title">
                        {normalizedPrevTitle}
                      </span>
                    </button>
                  ) : (
                    <div className="reader-end-spacer" />
                  )}
                  {nextArticle ? (
                    <button
                      type="button"
                      className="reader-end-btn is-next"
                      onClick={() =>
                        useUi.getState().openArticle(nextArticle.id)
                      }
                    >
                      <span className="reader-end-dir">
                        <span>{t("reader.articleEndNext")}</span>
                        <Icon name="chevron-right" size={13} />
                      </span>
                      <span className="reader-end-title">
                        {normalizedNextTitle}
                      </span>
                    </button>
                  ) : (
                    <div className="reader-end-spacer" />
                  )}
                </nav>
              )}
            </div>

            {readerView !== "web" && showBackToTop && !ytDocked && (
              <button
                type="button"
                className="reader-back-to-top"
                title={t("reader.backToTop")}
                aria-label={t("reader.backToTop")}
                onClick={scrollToTop}
              >
                <Icon name="arrow-up" size={14} />
                <span>{t("reader.backToTop")}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {readerView !== "web" && activeFootnote && (
        <ReaderFootnotePopover
          footnote={activeFootnote}
          language={i18n.language}
          onClose={() => setActiveFootnote(null)}
          onJumpToEnd={handleJumpToFootnoteEnd}
        />
      )}

      {readerView !== "web" && footnoteReturnTop !== null && !ytDocked && (
        <ReaderFootnoteReturnBar
          language={i18n.language}
          hasBackToTop={showBackToTop}
          onReturn={handleReturnFromFootnote}
          onDismiss={() => {
            setFootnoteReturnTop(null);
            footnoteJumpIgnoreUntilRef.current = 0;
            footnoteJumpLandedTopRef.current = null;
          }}
        />
      )}

      {confirmDeleteDownload && (
        <ConfirmDialog
          title={t("reader.podcastRemoveOfflineConfirmTitle")}
          message={t("reader.podcastRemoveOfflineConfirmMessage", {
            size: formatBytes(confirmDeleteDownload.sizeBytes, {
              zeroLabel: "0 KB",
            }),
          })}
          confirmLabel={t("reader.podcastRemoveOfflineConfirmAction")}
          onConfirm={() => {
            deletePodcastDownloadMut.mutate(confirmDeleteDownload.articleId);
          }}
          onClose={() => setConfirmDeleteDownload(null)}
        />
      )}

      {confirmDeleteDigest && (
        <ConfirmDialog
          title={t("dedup.deleteConfirmTitle")}
          message={t("dedup.deleteConfirmMessage")}
          confirmLabel={t("dedup.deleteDigest")}
          onConfirm={() => {
            void handleDeleteDigest();
          }}
          onClose={() => setConfirmDeleteDigest(false)}
        />
      )}

      {lightbox && (
        <Suspense fallback={null}>
          <Lightbox
            items={lightbox.items.map((item, idx) => ({
              src: lightbox.srcs[idx] ?? item.displaySrc ?? item.url,
              originalSrc: item.originalUrl,
              alt: item.alt ?? "",
            }))}
            index={lightbox.index}
            onClose={() => setLightbox(null)}
            onCopyImage={(idx) => {
              const target = lightbox.items[idx];
              if (target?.url) {
                void copyImage(target.url, target.referer, target.displaySrc);
              }
            }}
            copyingImage={copyingImageUrl != null}
            onSaveImage={(idx) => {
              const target = lightbox.items[idx];
              if (target?.url) {
                void saveImage(
                  target.url,
                  target.referer,
                  target.alt,
                  target.displaySrc,
                );
              }
            }}
            savingImage={savingImageUrl != null}
            onSaveToEagle={
              eagleEnabled
                ? (idx) => {
                    const target = lightbox.items[idx];
                    if (target?.url) {
                      void saveImageToEagle(
                        target.url,
                        target.referer,
                        target.alt,
                      );
                    }
                  }
                : undefined
            }
            savingEagle={savingEagleUrl != null}
          />
        </Suspense>
      )}

      {tagPick && (
        <TagPicker
          articleId={a.id}
          attached={a.tags.map((tg) => tg.id)}
          x={tagPick.x}
          y={tagPick.y}
          onClose={() => setTagPick(null)}
        />
      )}

      {ctxMenu &&
        (() => {
          const selectionMatchesLink = Boolean(
            ctxMenu.linkUrl &&
              ctxMenu.selection &&
              urlsMatchIgnoringTrailingSlash(
                ctxMenu.selection,
                ctxMenu.linkUrl,
              ),
          );
          const linkMatchesArticle = Boolean(
            ctxMenu.linkUrl &&
              a.url &&
              urlsMatchIgnoringTrailingSlash(ctxMenu.linkUrl, a.url),
          );
          const showCopyArticleLink = Boolean(a.url && !linkMatchesArticle);
          return (
            <ContextMenu
              x={ctxMenu.x}
              y={ctxMenu.y}
              preserveSelection={
                ctxMenu.hasActiveRange ||
                Boolean(ctxMenu.selection) ||
                undefined
              }
              items={
                [
                  ...(ctxMenu.selection
                    ? [
                        ...(!selectionMatchesLink
                          ? [
                              {
                                icon: "copy" as const,
                                label: t("reader.ctxCopy"),
                                onClick: () =>
                                  copyText(
                                    ctxMenu.selection!,
                                    "reader.textCopied",
                                  ),
                              },
                            ]
                          : []),
                        {
                          icon: "sparkle" as const,
                          label: t("reader.ctxAskAi"),
                          onClick: () =>
                            useUi
                              .getState()
                              .askAiAboutSelection(
                                a.id,
                                a.title,
                                ctxMenu.selection!,
                              ),
                        },
                        {
                          icon: "mute" as const,
                          label: t("reader.ctxMutePhrase"),
                          onClick: () =>
                            setMutePopover({
                              phrase: ctxMenu.selection!,
                              x: ctxMenu.x,
                              y: ctxMenu.y,
                            }),
                        },
                      ]
                    : []),
                  ...(ctxMenu.linkUrl
                    ? [
                        ...(isSafeExternalUrl(ctxMenu.linkUrl)
                          ? [
                              {
                                icon: "open" as const,
                                label: t("reader.ctxOpenLink"),
                                onClick: () => {
                                  if (isSafeExternalUrl(ctxMenu.linkUrl)) {
                                    openUrl(ctxMenu.linkUrl).catch(() => {});
                                  }
                                },
                              },
                            ]
                          : []),
                        {
                          icon: "copy" as const,
                          label: t("reader.ctxCopyLink"),
                          onClick: () =>
                            copyText(ctxMenu.linkUrl!, "reader.linkCopied"),
                        },
                      ]
                    : []),
                  ...(ctxMenu.imageUrl
                    ? [
                        {
                          icon: "copy" as const,
                          label: t("reader.ctxCopyImage"),
                          onClick: () =>
                            void copyImage(
                              ctxMenu.imageUrl!,
                              ctxMenu.imageUrlReferer,
                              ctxMenu.imageDisplaySrc,
                            ),
                        },
                        {
                          icon: "download" as const,
                          label: t("reader.ctxSaveImage"),
                          onClick: () =>
                            void saveImage(
                              ctxMenu.imageUrl!,
                              ctxMenu.imageUrlReferer,
                              ctxMenu.imageAlt,
                              ctxMenu.imageDisplaySrc,
                            ),
                        },
                        ...(eagleEnabled &&
                        isHttpImageUrl(resolveArticleImageUrl(ctxMenu.imageUrl))
                          ? [
                              {
                                icon: "eagle" as const,
                                label: t("reader.ctxSaveToEagle"),
                                onClick: () =>
                                  void saveImageToEagle(
                                    ctxMenu.imageUrl!,
                                    ctxMenu.imageUrlReferer,
                                    ctxMenu.imageAlt,
                                  ),
                              },
                            ]
                          : []),
                        {
                          icon: "link" as const,
                          label: t("reader.ctxCopyImageAddress"),
                          onClick: () =>
                            copyText(
                              ctxMenu.imageUrl!,
                              "reader.imageAddressCopied",
                            ),
                        },
                      ]
                    : []),
                  ...(ctxMenu.selection || ctxMenu.linkUrl || ctxMenu.imageUrl
                    ? [{ separator: true as const }]
                    : []),
                  {
                    icon: aiOpen ? "sparkle-fill" : "sparkle",
                    label: t("reader.tbAiSummary"),
                    onClick: () => setAiOpen(!aiOpen),
                  },
                  {
                    icon: "chat",
                    label: t("reader.tbAiChat"),
                    onClick: () => setAiChatOpen(!aiChatOpen),
                  },
                  ...(canTranslate
                    ? [
                        {
                          icon: "globe",
                          label: isTranslatedView
                            ? t("reader.tbShowOriginal")
                            : t("reader.tbTranslate"),
                          onClick: () =>
                            isTranslatedView
                              ? setTranslationMode("original")
                              : cachedValid
                                ? setTranslationMode(preferredTranslationMode)
                                : run(targetLang, engine),
                        },
                      ]
                    : []),
                  ...(showCopyArticleLink
                    ? [
                        { separator: true as const },
                        {
                          icon: "copy" as const,
                          label: t("reader.ctxCopyArticleLink"),
                          onClick: copyLink,
                        },
                      ]
                    : []),
                  { separator: true },
                  {
                    icon: focusMode ? "eye-off" : "focus",
                    label: t("reader.tbFocusMode"),
                    onClick: () => setFocusMode(!focusMode),
                  },
                ] as MenuEntry[]
              }
              onClose={() => setCtxMenu(null)}
            />
          );
        })()}
      {infoCardOpen && (
        <Suspense fallback={null}>
          <ArticleInfoCardModal
            articleId={a.id}
            articleTitle={a.title}
            sourceUrl={a.url}
            onClose={() => setInfoCardOpen(false)}
          />
        </Suspense>
      )}
      {mutePopover && (
        <Suspense fallback={null}>
          <MutePhrasePopover
            phrase={mutePopover.phrase}
            x={mutePopover.x}
            y={mutePopover.y}
            feedId={a.feedId}
            feedTitle={a.feedTitle}
            onClose={() => setMutePopover(null)}
            onMuted={({ phrase, ruleId, affectedArticleIds }) => {
              actions.refreshAfterBulk();
              const text =
                affectedArticleIds.length > 0
                  ? t("reader.mutedPhraseHiddenToast", {
                      phrase,
                      count: affectedArticleIds.length,
                    })
                  : t("reader.mutedPhraseToast", { phrase });
              const showUndoToast = () => {
                let undone = false;
                useToasts.getState().push({
                  text,
                  tone: "default",
                  priority: "undo",
                  duration: UNDO_MS,
                  action: {
                    label: t("common.undo"),
                    run: () => {
                      if (undone) return;
                      undone = true;
                      void (async () => {
                        try {
                          // Restore articles before deleting the rule: if the
                          // restore fails, the rule is still there and the
                          // undo can be retried without leaving read articles
                          // behind a deleted mute rule.
                          if (affectedArticleIds.length > 0) {
                            await api.markArticlesRead(
                              affectedArticleIds,
                              false,
                            );
                          }
                          await api.deleteRule(ruleId);
                          qc.invalidateQueries({ queryKey: ["rules"] });
                          qc.invalidateQueries({ queryKey: ["ruleActions"] });
                          actions.refreshAfterBulk();
                        } catch (e) {
                          reportError(e);
                          showUndoToast();
                        }
                      })();
                    },
                  },
                  secondaryAction: {
                    label: t("reader.manageFilters"),
                    run: () => dispatchOpenSettings("filters"),
                  },
                });
              };
              showUndoToast();
            }}
          />
        </Suspense>
      )}
    </main>
  );
}

/** The inline AI summary card rendered between the article head and its body
 *  (Folo's above-the-article placement): a header with the sparkle icon, the
 *  "AI summary" label and copy / regenerate / close actions, with the markdown
 *  summary below. Generation starts when the card is shown and the article
 *  has no cached summary — triggered by the toolbar or context-menu button,
 *  or automatically by the auto-summarize preference. */
function AISummary({ article }: { article: ArticleDetail }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const open = useUi((s) => s.aiOpen);
  // Initialised from the article's stored summary (if any). The parent keys
  // the article element by article id, so a switch remounts this component
  // and re-runs this initialiser — no separate "reset on article change"
  // effect is needed.
  const [text, setText] = useState<string | null>(article.aiSummary);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  // Identifies the latest summarize run. Closing the card mid-stream cancels
  // an effect run but the component stays mounted (hidden), so the underlying
  // request keeps streaming and its promise settles later. Only the run whose
  // generation still matches may touch `busy` on settle — otherwise a stale
  // run's `finally` would either wedge the card on the loading state or
  // clobber a newer run's `busy` flag.
  const runRef = useRef(0);

  // Generate a summary the first time the card shows for an article without
  // one, and again whenever the user hits Retry / Regenerate. `failed` is in
  // the guard so a failed run isn't silently re-attempted just because the
  // card was reopened. `busy` is a dep so the guard re-arms when an abandoned
  // run settles: reopening the card mid-stream (before the old promise
  // resolves) would otherwise find `busy` still true, skip starting a run,
  // and never retry once `busy` cleared — wedging the card on an empty body.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (!open || busy || text || failed) return;
    const run = ++runRef.current;
    let cancelled = false;
    // Whether the stream settled (resolved or rejected) on its own. If the
    // cleanup runs while this is still false, the card was closed mid-stream
    // — the accumulated `text` is then a truncated fragment.
    let settled = false;
    // An error raised inside the stream surfaces twice: once as an `error`
    // channel event (carrying the precise provider message) and again as the
    // command's rejected promise. Toast only the first so the user does not
    // see the same failure reported twice; the `.catch` still toasts for
    // failures that abort before streaming starts (no key, bad config) and so
    // never emit an `error` event.
    let sawErrorEvent = false;
    setBusy(true);
    setText("");
    api
      .aiSummarize(
        article.id,
        (ev) => {
          if (cancelled) return;
          if (ev.type === "delta") setText((s) => (s ?? "") + ev.data);
          else if (ev.type === "error") {
            sawErrorEvent = true;
            setFailed(true);
            toast.error(persistedErrorText(ev.data));
          }
        },
        // A "Allow Once" from the budget banner bypasses the cap for this run.
        useUi.getState().takeBudgetBypass(),
      )
      .then(() => {
        // The backend keeps streaming to completion and persists the summary
        // even after the frontend stopped listening (card closed, article
        // switched, original-page view opened) — always refresh the cache, so
        // a remount sees the persisted text instead of spending a second
        // generation on it.
        qc.invalidateQueries({ queryKey: ["article", article.id] });
      })
      .catch((e) => {
        if (!cancelled && !sawErrorEvent) {
          setFailed(true);
          reportError(e);
        }
      })
      .finally(() => {
        settled = true;
        // Clear `busy` for the current run even if it was cancelled — the
        // component is still mounted, and leaving `busy` true would wedge the
        // card on the loading state. Skip if a newer run has superseded us.
        if (runRef.current === run) setBusy(false);
      });
    return () => {
      cancelled = true;
      // Closed mid-stream: the backend discards an interrupted generation
      // (it is never persisted), so drop the partial fragment held here too.
      // Reopening then re-generates from scratch instead of showing — and
      // permanently freezing on — a truncated half-summary.
      if (!settled) setText(article.aiSummary);
    };
  }, [open, article.id, retry, busy]);

  // Copy the raw markdown text — the summary's structured shape (TL;DR +
  // bullets) is what's useful elsewhere.
  const onCopy = () => {
    if (!text) return;
    navigator.clipboard.writeText(text).then(
      () => toast.show(t("reader.aiCopied")),
      () => {},
    );
  };
  const onRegenerate = () => {
    setText("");
    setFailed(false);
    setRetry((n) => n + 1);
  };
  // Parse + sanitize the summary only when the text changes, not on every
  // AISummary re-render (e.g. each open/close toggle).
  const html = useMemo(() => (text ? renderMarkdown(text) : ""), [text]);

  if (!open) return null;

  return (
    // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
    <div
      className={`ai-card${collapsed ? " is-collapsed" : ""}`}
      role="region"
      aria-label={t("reader.aiSummaryTitle")}
    >
      <div className="ai-card-head">
        <button
          type="button"
          className="ai-card-toggle"
          aria-expanded={!collapsed}
          title={
            collapsed
              ? t("reader.aiSummaryExpand")
              : t("reader.aiSummaryCollapse")
          }
          onClick={() => setCollapsed((v) => !v)}
        >
          <span className="accent-ico">
            <Icon name="sparkle-fill" size={14} />
          </span>
          <span className="ai-card-title">{t("reader.aiSummaryTitle")}</span>
          <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
        </button>
        <span className="ai-card-actions">
          <button
            type="button"
            className="tb-btn"
            onClick={onCopy}
            disabled={!text || busy}
            title={t("reader.aiCopy")}
            aria-label={t("reader.aiCopy")}
          >
            <Icon name="copy" size={13} />
          </button>
          <button
            type="button"
            className="tb-btn"
            onClick={onRegenerate}
            disabled={busy}
            title={t("reader.aiRegenerate")}
            aria-label={t("reader.aiRegenerate")}
          >
            <Icon name="refresh" size={13} />
          </button>
          <button
            type="button"
            className="tb-btn"
            onClick={() => useUi.getState().setAiOpen(false)}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <Icon name="x" size={13} />
          </button>
        </span>
      </div>
      {!collapsed && (
        <div className="ai-card-body" aria-live="polite" aria-busy={busy}>
          {busy && !text && (
            <div className="ai-loading">
              <span className="ai-dot" />
              <span className="ai-dot" />
              <span className="ai-dot" />
              <span className="u-ml-2">{t("reader.aiReadingFullText")}</span>
            </div>
          )}
          {failed && !busy && (
            <div className="ai-error">
              <Icon name="alert" size={18} />
              <span>{t("reader.aiError")}</span>
              <button
                type="button"
                className="empty-retry"
                onClick={onRegenerate}
              >
                <Icon name="refresh" size={12} />
                {t("common.retry")}
              </button>
            </div>
          )}
          {text && !failed && (
            <>
              {/* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */}
              {/* biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption */}
              <div
                className="ai-prose"
                onClick={makeLinkClickHandler(article.url)}
                // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized HTML content rendered intentionally
                dangerouslySetInnerHTML={{ __html: html }}
              />
              <div className="ai-card-foot">{t("reader.aiDisclaimer")}</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default memo(Reader);

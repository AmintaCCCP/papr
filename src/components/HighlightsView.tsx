// Global Highlights library view — Editorial Quiet hub for reviewing,
// filtering, editing, and exporting reading highlights & notes.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useDismiss } from "../hooks/useDismiss";
import { useMenuKeyboard } from "../hooks/useMenuKeyboard";
import {
  buildClozeSegments,
  formatClozeHint,
  stripClozeMarkers,
} from "../lib/highlightCloze";
import { getHighlightClozeCopy } from "../lib/highlightClozeI18n";
import { HIGHLIGHT_COLORS } from "../lib/highlightColors";
import {
  defaultHighlightsFilename,
  exportHighlightsToNotion,
  exportHighlightsToSiYuan,
  filterHighlights,
  formatHighlightsMarkdown,
  groupHighlightsByArticle,
  isNotionExportReady,
  isSiyuanExportReady,
} from "../lib/highlightExport";
import { isComposingKey } from "../lib/ime";
import { parseIntegrations } from "../lib/integrations";
import { hasActiveOverlay } from "../lib/overlay";
import { isMac } from "../lib/platform";
import type { QuotePosterInput } from "../lib/quotePosterCanvas";
import { saveTextFile } from "../lib/save";
import { useUi } from "../store";
import { reportError, useToasts, withUndo } from "../toast";
import type { HighlightWithArticle, ReviewRating } from "../types";
import Icon from "./Icon";
import QuotePosterModal from "./QuotePosterModal";
import { ListSkeleton, StateView } from "./StateView";
import WikiCompileDialog from "./WikiCompileDialog";
import "./HighlightCloze.css";

const CLOZE_STORAGE_KEY = "papr-highlight-cloze";

function readStoredClozeEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(CLOZE_STORAGE_KEY);
    if (raw === "0" || raw === "false") return false;
    return true;
  } catch {
    return true;
  }
}

type GroupMode = "recent" | "article" | "review";

const EMPTY_HIGHLIGHTS: HighlightWithArticle[] = [];

type VirtualRow =
  | {
      kind: "group-head";
      key: string;
      articleId: number;
      articleTitle: string;
      feedTitle: string;
      count: number;
      firstHighlight: HighlightWithArticle;
    }
  | {
      kind: "item";
      key: string;
      highlight: HighlightWithArticle;
      hideArticleMeta: boolean;
    };

const REVIEW_RATINGS: {
  rating: ReviewRating;
  key: string;
  labelKey: string;
}[] = [
  { rating: "again", key: "1", labelKey: "highlights.reviewAgain" },
  { rating: "hard", key: "2", labelKey: "highlights.reviewHard" },
  { rating: "good", key: "3", labelKey: "highlights.reviewGood" },
  { rating: "easy", key: "4", labelKey: "highlights.reviewEasy" },
];

function isHighlightDue(hl: HighlightWithArticle, nowMs: number): boolean {
  if (hl.reviewSuspended) return false;
  if (!hl.dueAt) return true;
  const dueMs = Date.parse(hl.dueAt);
  if (Number.isNaN(dueMs)) return true;
  return dueMs <= nowMs;
}

function formatReviewInterval(
  minutes: number,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return t("highlights.intervalMinutes", { count: 1 });
  }
  if (minutes < 60) {
    return t("highlights.intervalMinutes", {
      count: Math.max(1, Math.round(minutes)),
    });
  }
  if (minutes < 1440) {
    return t("highlights.intervalHours", {
      count: Math.max(1, Math.round(minutes / 60)),
    });
  }
  if (minutes < 43200) {
    return t("highlights.intervalDays", {
      count: Math.max(1, Math.round(minutes / 1440)),
    });
  }
  if (minutes < 525600) {
    return t("highlights.intervalMonths", {
      count: Math.max(1, Math.round(minutes / 43200)),
    });
  }
  return t("highlights.intervalYears", {
    count: Number((minutes / 525600).toFixed(1)),
  });
}

interface Props {
  onToast: (msg: string) => void;
}

function formatDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
}

interface HighlightCardRowProps {
  hl: HighlightWithArticle;
  hideArticleMeta: boolean;
  isActive: boolean;
  isSelected: boolean;
  isEditing: boolean;
  isSaving: boolean;
  draftNote: string;
  t: (key: string, opts?: Record<string, unknown>) => string;
  onToggleSelect: (id: number) => void;
  onOpen: (hl: HighlightWithArticle) => void;
  onStartEditNote: (hl: HighlightWithArticle) => void;
  onUpdateDraftNote: (value: string) => void;
  onCancelEditNote: () => void;
  onCommitNote: (hl: HighlightWithArticle) => void;
  onColorChange: (hl: HighlightWithArticle, color: string) => void;
  onOpenPoster: (hl: HighlightWithArticle) => void;
  onToggleSuspend: (hl: HighlightWithArticle, suspended: boolean) => void;
  onDelete: (hl: HighlightWithArticle) => void;
}

const HighlightCardRow = memo(function HighlightCardRow({
  hl,
  hideArticleMeta,
  isActive,
  isSelected,
  isEditing,
  isSaving,
  draftNote,
  t,
  onToggleSelect,
  onOpen,
  onStartEditNote,
  onUpdateDraftNote,
  onCancelEditNote,
  onCommitNote,
  onColorChange,
  onOpenPoster,
  onToggleSuspend,
  onDelete,
}: HighlightCardRowProps) {
  const swatch = (
    HIGHLIGHT_COLORS.find((c) => c.key === hl.color) ?? HIGHLIGHT_COLORS[0]
  ).swatch;

  return (
    <article
      className={`hl-lib-item${isActive ? " active" : ""}${isSelected ? " selected" : ""}`}
      data-hl-id={hl.id}
    >
      <div className="hl-lib-item-top">
        <label
          className="hl-lib-check-wrap"
          title={t("highlights.selectForExport")}
        >
          <input
            type="checkbox"
            className="hl-lib-check"
            checked={isSelected}
            onChange={() => onToggleSelect(hl.id)}
            aria-label={t("highlights.selectForExport")}
          />
        </label>
        <button
          type="button"
          className="hl-lib-open-btn"
          onClick={() => onOpen(hl)}
        >
          <blockquote
            className="hl-lib-quote"
            style={
              {
                borderLeftColor: swatch,
                "--hl-swatch": swatch,
              } as React.CSSProperties
            }
          >
            {hl.quote}
          </blockquote>
        </button>
      </div>

      {isEditing ? (
        <div className="hl-lib-note-editor">
          <textarea
            className="hl-note-input"
            aria-label={t("highlights.notePlaceholder")}
            placeholder={t("highlights.notePlaceholder")}
            value={draftNote}
            // biome-ignore lint/a11y/noAutofocus: focus note field when user clicks edit
            autoFocus
            readOnly={isSaving}
            aria-busy={isSaving || undefined}
            onChange={(e) => onUpdateDraftNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !isComposingKey(e.nativeEvent)) {
                e.stopPropagation();
                onCancelEditNote();
              } else if (
                e.key === "Enter" &&
                (e.metaKey || e.ctrlKey) &&
                !isComposingKey(e.nativeEvent)
              ) {
                e.preventDefault();
                onCommitNote(hl);
              }
            }}
            onBlur={() => onCommitNote(hl)}
          />
          <div className="hl-lib-note-editor-hint">
            <span>
              {isSaving
                ? t("highlights.noteSaving")
                : t("highlights.noteSaveHint")}
            </span>
          </div>
        </div>
      ) : hl.note.trim() ? (
        <button
          type="button"
          className="hl-lib-note"
          onClick={() => onStartEditNote(hl)}
          title={t("highlights.editNote")}
        >
          {hl.note}
        </button>
      ) : null}

      <div className="hl-lib-meta-row">
        {!hideArticleMeta && (
          <button
            type="button"
            className="hl-lib-source"
            onClick={() => onOpen(hl)}
            title={hl.articleTitle}
          >
            <span className="hl-lib-article-title">
              {hl.articleTitle || t("highlights.untitledArticle")}
            </span>
            <span className="hl-lib-meta-mono">
              {hl.feedTitle && <span>{hl.feedTitle}</span>}
              {hl.feedTitle && hl.createdAt && (
                <span aria-hidden="true">·</span>
              )}
              {hl.createdAt && <span>{formatDate(hl.createdAt)}</span>}
              {hl.reviewSuspended && (
                <span className="hl-lib-suspended-badge">
                  {t("highlights.reviewSuspendedBadge")}
                </span>
              )}
            </span>
          </button>
        )}
        {hideArticleMeta && (
          <span className="hl-lib-meta-mono">
            <span>{formatDate(hl.createdAt)}</span>
            {hl.reviewSuspended && (
              <span className="hl-lib-suspended-badge">
                {t("highlights.reviewSuspendedBadge")}
              </span>
            )}
          </span>
        )}

        <div className="hl-lib-actions">
          <fieldset
            className="hl-lib-swatches"
            aria-label={t("highlights.toolbarLabel")}
          >
            {HIGHLIGHT_COLORS.map((c) => (
              <button
                key={c.key}
                type="button"
                className={`hl-lib-swatch${hl.color === c.key ? " active" : ""}`}
                style={{ background: c.swatch }}
                title={t(`highlights.color.${c.key}`)}
                aria-label={t(`highlights.color.${c.key}`)}
                aria-pressed={hl.color === c.key}
                onClick={() => onColorChange(hl, c.key)}
              />
            ))}
          </fieldset>
          <button
            type="button"
            className="hl-lib-icon-btn"
            onClick={() => onOpenPoster(hl)}
            title={t("quotePoster.openAction")}
            aria-label={t("quotePoster.openAction")}
          >
            <Icon name="image" size={12} />
          </button>
          <button
            type="button"
            className="hl-lib-icon-btn"
            onClick={() => onStartEditNote(hl)}
            title={
              hl.note.trim()
                ? t("highlights.editNote")
                : t("highlights.addNote")
            }
            aria-label={
              hl.note.trim()
                ? t("highlights.editNote")
                : t("highlights.addNote")
            }
          >
            <Icon name="doc" size={12} />
          </button>
          <button
            type="button"
            className={`hl-lib-icon-btn${hl.reviewSuspended ? " active" : ""}`}
            onClick={() => onToggleSuspend(hl, !hl.reviewSuspended)}
            title={
              hl.reviewSuspended
                ? t("highlights.resumeReview")
                : t("highlights.suspendReview")
            }
            aria-label={
              hl.reviewSuspended
                ? t("highlights.resumeReview")
                : t("highlights.suspendReview")
            }
          >
            <Icon name={hl.reviewSuspended ? "play" : "pause"} size={12} />
          </button>
          <button
            type="button"
            className="hl-lib-icon-btn danger"
            onClick={() => onDelete(hl)}
            title={t("common.delete")}
            aria-label={t("common.delete")}
          >
            <Icon name="trash" size={12} />
          </button>
        </div>
      </div>
    </article>
  );
});

export default function HighlightsView({ onToast }: Props) {
  const { t, i18n } = useTranslation();
  const clozeCopy = getHighlightClozeCopy(i18n.language);
  const qc = useQueryClient();
  const openHighlight = useUi((s) => s.openHighlight);
  const bumpHighlights = useUi((s) => s.bumpHighlights);
  const highlightsRevision = useUi((s) => s.highlightsRevision);
  const selectedArticleId = useUi((s) => s.selectedArticleId);
  const pendingDeletedIds = useUi((s) => s.pendingDeletedHighlightIds);
  const setHighlightPendingDelete = useUi((s) => s.setHighlightPendingDelete);
  const characterShortcutsMode = useUi((s) => s.prefs.characterShortcutsMode);

  const [groupMode, setGroupMode] = useState<GroupMode>("recent");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [colorFilter, setColorFilter] = useState<string | null>(null);
  const [feedFilter, setFeedFilter] = useState<number | null>(null);
  const [notesOnly, setNotesOnly] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [activeHighlightId, setActiveHighlightId] = useState<number | null>(
    null,
  );
  const [editingId, setEditingId] = useState<number | null>(null);
  const editingIdRef = useRef<number | null>(null);
  editingIdRef.current = editingId;
  const [draftNote, setDraftNote] = useState("");
  const [savingNoteIds, setSavingNoteIds] = useState<Set<number>>(
    () => new Set(),
  );
  const draftNoteRef = useRef("");
  const noteEditSessionRef = useRef(0);
  const savingNoteIdsRef = useRef<Set<number>>(new Set());
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [wikiCompileOpen, setWikiCompileOpen] = useState(false);
  const [posterInput, setPosterInput] = useState<QuotePosterInput | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [clozeEnabled, setClozeEnabled] = useState<boolean>(
    readStoredClozeEnabled,
  );
  const [peekedBlanks, setPeekedBlanks] = useState<Set<number>>(
    () => new Set(),
  );
  const [hintedBlanks, setHintedBlanks] = useState<Set<number>>(
    () => new Set(),
  );
  const [reviewBusy, setReviewBusy] = useState(false);
  const [sessionReviewed, setSessionReviewed] = useState(0);
  const [reviewClockMs, setReviewClockMs] = useState(() => Date.now());
  const [reviewPreview, setReviewPreview] =
    useState<api.HighlightReviewPreview | null>(null);
  const [walkHighlightId, setWalkHighlightId] = useState<number | null>(null);
  const [walkHistory, setWalkHistory] = useState<number[]>([]);
  const paneRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const exportWrapRef = useRef<HTMLDivElement>(null);

  const highlightsQ = useQuery({
    queryKey: ["all-highlights"],
    queryFn: api.listAllHighlights,
  });

  const integrationsQ = useQuery({
    queryKey: ["setting", "integrations"],
    queryFn: () => api.getSetting("integrations"),
  });

  const parsedIntegrations = useMemo(
    () => parseIntegrations(integrationsQ.data ?? null),
    [integrationsQ.data],
  );
  const obsidianVaultPath =
    parsedIntegrations.builtins.obsidian.vaultPath?.trim() ?? "";
  const notionCfg = parsedIntegrations.builtins.notion;
  const siyuanCfg = parsedIntegrations.builtins.siyuan;
  const notionReady = isNotionExportReady(notionCfg);
  const siyuanReady = isSiyuanExportReady(siyuanCfg);
  const ankiConfig = parsedIntegrations.builtins.ankiconnect;

  // Refetch when highlights are mutated from Reader's HighlightLayer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional revision trigger
  useEffect(() => {
    if (highlightsRevision === 0) return;
    void qc.invalidateQueries({ queryKey: ["all-highlights"] });
    void qc.invalidateQueries({ queryKey: ["counts"] });
  }, [highlightsRevision, qc]);

  const exportMenuRef = useRef<HTMLDivElement>(null);
  const exportHeadId = useId();
  const onExportMenuKeyDown = useMenuKeyboard(exportMenuRef, exportOpen);

  // Dismiss export dropdown on outside click or Escape.
  useDismiss(exportWrapRef, () => setExportOpen(false), {
    enabled: exportOpen,
    defer: false,
  });

  const allItems = useMemo(() => {
    const raw = highlightsQ.data ?? [];
    if (pendingDeletedIds.length === 0) return raw;
    const hidden = new Set(pendingDeletedIds);
    return raw.filter((h) => !hidden.has(h.id));
  }, [highlightsQ.data, pendingDeletedIds]);

  const feedOptions = useMemo(() => {
    const map = new Map<number, { id: number; title: string; count: number }>();
    for (const h of allItems) {
      const existing = map.get(h.feedId);
      if (existing) existing.count += 1;
      else
        map.set(h.feedId, {
          id: h.feedId,
          title: h.feedTitle || t("highlights.unknownFeed"),
          count: 1,
        });
    }
    return Array.from(map.values()).sort((a, b) =>
      a.title.localeCompare(b.title),
    );
  }, [allItems, t]);

  const filtered = useMemo(
    () =>
      filterHighlights(allItems, {
        query: deferredQuery,
        color: colorFilter,
        feedId: feedFilter,
        notesOnly,
      }),
    [allItems, deferredQuery, colorFilter, feedFilter, notesOnly],
  );

  const grouped = useMemo(
    () => (groupMode === "article" ? groupHighlightsByArticle(filtered) : []),
    [groupMode, filtered],
  );

  const virtualRows = useMemo<VirtualRow[]>(() => {
    if (groupMode === "review") return [];
    if (groupMode === "article") {
      const rows: VirtualRow[] = [];
      for (const group of grouped) {
        rows.push({
          kind: "group-head",
          key: `g-${group.articleId}`,
          articleId: group.articleId,
          articleTitle: group.articleTitle,
          feedTitle: group.feedTitle,
          count: group.highlights.length,
          firstHighlight: group.highlights[0],
        });
        for (const hl of group.highlights) {
          rows.push({
            kind: "item",
            key: `a-${hl.id}`,
            highlight: hl,
            hideArticleMeta: true,
          });
        }
      }
      return rows;
    }
    return filtered.map((hl) => ({
      kind: "item",
      key: `r-${hl.id}`,
      highlight: hl,
      hideArticleMeta: false,
    }));
  }, [groupMode, grouped, filtered]);

  const virtualizer = useVirtualizer({
    count: virtualRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      virtualRows[index]?.kind === "group-head" ? 48 : 148,
    overscan: 6,
    initialRect: { width: 420, height: 640 },
    measureElement: (el, _entry, instance) => {
      const h = el.getBoundingClientRect().height;
      return h > 0
        ? h
        : instance.options.estimateSize(
            Number(el.getAttribute("data-index") ?? 0),
          );
    },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) return;
      const notify = () => {
        const rect = el.getBoundingClientRect();
        if (rect.height > 0 || rect.width > 0) {
          cb({ width: rect.width, height: rect.height });
        }
      };
      notify();
      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(notify);
      ro.observe(el);
      return () => ro.disconnect();
    },
    getItemKey: (index) => virtualRows[index]?.key ?? index,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when switching list layout mode
  useEffect(() => {
    virtualizer.measure();
  }, [groupMode, virtualizer]);

  const dueCount = useMemo(() => {
    let count = 0;
    for (const h of allItems) {
      if (isHighlightDue(h, reviewClockMs)) count += 1;
    }
    return count;
  }, [allItems, reviewClockMs]);

  const dueHighlights = useMemo(() => {
    if (groupMode !== "review") return EMPTY_HIGHLIGHTS;
    const nowMs = reviewClockMs;
    const dueWithTs: {
      hl: HighlightWithArticle;
      hasDue: boolean;
      dueMs: number;
    }[] = [];
    for (const h of allItems) {
      if (h.reviewSuspended) continue;
      if (!h.dueAt) {
        dueWithTs.push({ hl: h, hasDue: false, dueMs: Number.NaN });
        continue;
      }
      const dueMs = Date.parse(h.dueAt);
      if (Number.isNaN(dueMs) || dueMs <= nowMs) {
        dueWithTs.push({ hl: h, hasDue: true, dueMs });
      }
    }
    dueWithTs.sort((a, b) => {
      if (a.hasDue !== b.hasDue) return a.hasDue ? -1 : 1;
      if (a.hasDue && b.hasDue) {
        const diff = a.dueMs - b.dueMs;
        if (!Number.isNaN(diff) && diff !== 0) return diff;
      }
      return a.hl.createdAt.localeCompare(b.hl.createdAt) || a.hl.id - b.hl.id;
    });
    return dueWithTs.map((entry) => entry.hl);
  }, [groupMode, allItems, reviewClockMs]);

  // Auto-advance the review clock when the earliest future due card (e.g. a
  // 10-minute "Again" card) becomes due while the user stays in the view.
  useEffect(() => {
    let earliestFutureMs = Number.POSITIVE_INFINITY;
    for (const h of allItems) {
      if (h.reviewSuspended || !h.dueAt) continue;
      const dueMs = Date.parse(h.dueAt);
      if (!Number.isNaN(dueMs) && dueMs > reviewClockMs) {
        if (dueMs < earliestFutureMs) earliestFutureMs = dueMs;
      }
    }
    if (!Number.isFinite(earliestFutureMs)) return;
    const delayMs = Math.max(
      250,
      Math.min(earliestFutureMs - reviewClockMs + 150, 3_600_000),
    );
    const timer = window.setTimeout(() => {
      setReviewClockMs(Date.now());
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [allItems, reviewClockMs]);

  const currentReviewCard = dueHighlights[0] ?? null;
  const currentReviewCardId = currentReviewCard?.id ?? null;

  // Fetch FSRS interval previews for the currently revealed review card.
  useEffect(() => {
    if (groupMode !== "review" || currentReviewCardId === null || !revealed) {
      setReviewPreview(null);
      return;
    }
    let previewFn:
      | ((id: number) => Promise<api.HighlightReviewPreview>)
      | undefined;
    try {
      if (typeof api.previewHighlightReview === "function") {
        previewFn = api.previewHighlightReview;
      }
    } catch {
      // Partial test mocks may omit previewHighlightReview.
    }
    if (!previewFn) {
      setReviewPreview(null);
      return;
    }
    let cancelled = false;
    void Promise.resolve(previewFn(currentReviewCardId))
      .then((res) => {
        if (!cancelled) setReviewPreview(res);
      })
      .catch(() => {
        if (!cancelled) setReviewPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [groupMode, currentReviewCardId, revealed]);

  const walkPool = useMemo(
    () => allItems.filter((h) => !h.reviewSuspended),
    [allItems],
  );

  // Pick a non-first highlight initially when there are multiple highlights so
  // Random Walk does not duplicate the top card of the Recent list.
  useEffect(() => {
    if (walkPool.length <= 1) return;
    if (
      walkHighlightId !== null &&
      walkPool.some((h) => h.id === walkHighlightId)
    ) {
      return;
    }
    const idx = 1 + Math.floor(Math.random() * (walkPool.length - 1));
    setWalkHighlightId(walkPool[idx]?.id ?? walkPool[0].id);
  }, [walkPool, walkHighlightId]);

  const walkCard = useMemo(() => {
    if (walkPool.length === 0) return null;
    if (walkHighlightId !== null) {
      const found = walkPool.find((h) => h.id === walkHighlightId);
      if (found) return found;
    }
    return walkPool.length > 1 ? walkPool[1] : walkPool[0];
  }, [walkPool, walkHighlightId]);

  const shuffleWalk = () => {
    if (walkPool.length <= 1) return;
    const currentId = walkCard?.id ?? null;
    const candidates = walkPool.filter((h) => h.id !== currentId);
    const next = candidates[Math.floor(Math.random() * candidates.length)];
    if (next) {
      if (currentId !== null) {
        setWalkHistory((prev) => [...prev.slice(-19), currentId]);
      }
      setWalkHighlightId(next.id);
    }
  };

  const stepWalkBack = () => {
    const poolIds = new Set(walkPool.map((h) => h.id));
    setWalkHistory((prev) => {
      const next = [...prev];
      while (next.length > 0) {
        const prevId = next.pop();
        if (prevId !== undefined && poolIds.has(prevId)) {
          setWalkHighlightId(prevId);
          return next;
        }
      }
      return next;
    });
  };

  // Reset reveal state whenever the active review card changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional card change trigger
  useEffect(() => {
    setRevealed(false);
  }, [currentReviewCard?.id, groupMode]);

  const hasFilters = Boolean(
    query.trim() || colorFilter !== null || feedFilter !== null || notesOnly,
  );

  // Items targeted by Export: in review mode export the due queue; otherwise
  // export the explicitly selected subset (intersected with visible items) or
  // all currently filtered items when none selected.
  const exportTargets = useMemo(() => {
    if (groupMode === "review") return dueHighlights;
    if (selectedIds.size === 0) return filtered;
    const picked = filtered.filter((h) => selectedIds.has(h.id));
    return picked.length > 0 ? picked : filtered;
  }, [groupMode, dueHighlights, filtered, selectedIds]);

  const selectedVisibleCount = useMemo(
    () =>
      groupMode === "review"
        ? 0
        : filtered.filter((h) => selectedIds.has(h.id)).length,
    [groupMode, filtered, selectedIds],
  );

  const toggleSelect = useCallback((id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const clearFilters = useCallback(() => {
    setQuery("");
    setColorFilter(null);
    setFeedFilter(null);
    setNotesOnly(false);
  }, []);

  const handleOpen = useCallback(
    (hl: HighlightWithArticle) => {
      setActiveHighlightId(hl.id);
      openHighlight(hl.articleId, hl.id);
    },
    [openHighlight],
  );

  const startEditNote = useCallback((hl: HighlightWithArticle) => {
    // Reopening while a save is in flight would seed the draft with the stale
    // cached note and could overwrite the value being persisted.
    if (savingNoteIdsRef.current.has(hl.id)) return;
    noteEditSessionRef.current += 1;
    draftNoteRef.current = hl.note;
    setEditingId(hl.id);
    setDraftNote(hl.note);
  }, []);

  const updateDraftNote = useCallback((value: string) => {
    draftNoteRef.current = value;
    setDraftNote(value);
  }, []);

  const cancelEditNote = useCallback(() => {
    setEditingId(null);
  }, []);

  const setNoteSaving = useCallback((id: number, saving: boolean) => {
    const next = new Set(savingNoteIdsRef.current);
    if (saving) next.add(id);
    else next.delete(id);
    savingNoteIdsRef.current = next;
    setSavingNoteIds(next);
  }, []);

  const commitNote = useCallback(
    async (hl: HighlightWithArticle) => {
      if (savingNoteIdsRef.current.has(hl.id) || editingIdRef.current !== hl.id)
        return;
      const nextNote = draftNoteRef.current;
      if (nextNote === hl.note) {
        setEditingId(null);
        return;
      }
      const session = noteEditSessionRef.current;
      setNoteSaving(hl.id, true);
      try {
        await api.updateHighlightNote(hl.id, nextNote);
        qc.setQueryData<HighlightWithArticle[]>(["all-highlights"], (prev) =>
          prev?.map((item) =>
            item.id === hl.id ? { ...item, note: nextNote } : item,
          ),
        );
        bumpHighlights();
        // Only close the editor that submitted this save and whose draft is
        // still exactly what was saved; otherwise keep the newer text visible.
        if (
          noteEditSessionRef.current === session &&
          draftNoteRef.current === nextNote
        ) {
          setEditingId(null);
        }
      } catch (e) {
        reportError(e);
      } finally {
        setNoteSaving(hl.id, false);
      }
    },
    [qc, bumpHighlights, setNoteSaving],
  );

  const handleColorChange = useCallback(
    async (hl: HighlightWithArticle, color: string) => {
      if (hl.color === color) return;
      try {
        await api.setHighlightColor(hl.id, color);
        qc.setQueryData<HighlightWithArticle[]>(["all-highlights"], (prev) =>
          prev?.map((item) => (item.id === hl.id ? { ...item, color } : item)),
        );
        bumpHighlights();
      } catch (e) {
        reportError(e);
      }
    },
    [qc, bumpHighlights],
  );

  const handleOpenPoster = useCallback((hl: HighlightWithArticle) => {
    setPosterInput({
      quote: hl.quote,
      note: hl.note,
      articleTitle: hl.articleTitle,
      feedTitle: hl.feedTitle,
      publishedAt: hl.publishedAt ?? hl.createdAt,
    });
  }, []);

  const handleDelete = useCallback(
    (hl: HighlightWithArticle) => {
      if (editingIdRef.current === hl.id) setEditingId(null);
      withUndo({
        text: t("highlights.deleted"),
        apply: () => {
          setHighlightPendingDelete(hl.id, true);
          setSelectedIds((prev) => {
            if (!prev.has(hl.id)) return prev;
            const next = new Set(prev);
            next.delete(hl.id);
            return next;
          });
        },
        commit: () => {
          api
            .deleteHighlight(hl.id)
            .then(() => {
              setHighlightPendingDelete(hl.id, false);
              bumpHighlights();
              void qc.invalidateQueries({ queryKey: ["all-highlights"] });
              void qc.invalidateQueries({ queryKey: ["counts"] });
            })
            .catch((e) => {
              setHighlightPendingDelete(hl.id, false);
              reportError(e);
            });
        },
        revert: () => {
          setHighlightPendingDelete(hl.id, false);
        },
      });
    },
    [t, setHighlightPendingDelete, bumpHighlights, qc],
  );

  const handleCopyMarkdown = async () => {
    if (exportTargets.length === 0) return;
    setExportOpen(false);
    try {
      const md = formatHighlightsMarkdown(exportTargets);
      await navigator.clipboard.writeText(md);
      onToast(t("highlights.exportCopied", { count: exportTargets.length }));
    } catch (e) {
      reportError(e);
    }
  };

  const handleSaveMarkdown = async () => {
    if (exportTargets.length === 0) return;
    setExportOpen(false);
    setExporting(true);
    try {
      const md = formatHighlightsMarkdown(exportTargets);
      const saved = await saveTextFile(
        md,
        defaultHighlightsFilename(),
        "Markdown",
        ["md"],
      );
      if (saved) {
        onToast(t("highlights.exportSaved", { count: exportTargets.length }));
      }
    } catch (e) {
      reportError(e);
    } finally {
      setExporting(false);
    }
  };

  const handleExportObsidian = async () => {
    if (exportTargets.length === 0) return;
    setExportOpen(false);
    if (!obsidianVaultPath) {
      onToast(t("highlights.obsidianNoVault"));
      return;
    }
    setExporting(true);
    try {
      const md = formatHighlightsMarkdown(exportTargets);
      const writtenName = await api.exportHighlightsObsidian(
        obsidianVaultPath,
        defaultHighlightsFilename(),
        md,
      );
      onToast(
        t("highlights.exportObsidianDone", {
          count: exportTargets.length,
          file: writtenName,
        }),
      );
    } catch (e) {
      reportError(e);
    } finally {
      setExporting(false);
    }
  };

  const handleExportNotion = async () => {
    if (exportTargets.length === 0) return;
    setExportOpen(false);
    setExporting(true);
    try {
      await exportHighlightsToNotion({
        config: notionCfg,
        title: defaultHighlightsFilename().replace(/\.md$/i, ""),
        content: formatHighlightsMarkdown(exportTargets),
        count: exportTargets.length,
        t,
        onToast,
        onError: reportError,
      });
    } finally {
      setExporting(false);
    }
  };

  const handleExportSiyuan = async () => {
    if (exportTargets.length === 0) return;
    setExportOpen(false);
    setExporting(true);
    try {
      await exportHighlightsToSiYuan({
        config: siyuanCfg,
        title: defaultHighlightsFilename().replace(/\.md$/i, ""),
        content: formatHighlightsMarkdown(exportTargets),
        count: exportTargets.length,
        t,
        onToast,
        onError: reportError,
      });
    } finally {
      setExporting(false);
    }
  };

  const handleExportAnki = async () => {
    if (exportTargets.length === 0) return;
    setExportOpen(false);
    if (!ankiConfig.enabled) {
      onToast(t("highlights.ankiNotEnabled"));
      return;
    }
    setExporting(true);
    try {
      const result = await api.exportHighlightsAnkiConnect({
        endpoint: ankiConfig.endpoint,
        deckName: ankiConfig.deckName,
        noteType: ankiConfig.noteType,
        highlights: exportTargets.map((hl) => ({
          id: hl.id,
          quote: hl.quote,
          note: hl.note,
          articleTitle: hl.articleTitle,
          articleUrl: hl.articleUrl,
          feedTitle: hl.feedTitle,
        })),
      });
      onToast(
        result.duplicates === 1
          ? t("highlights.exportAnkiDoneWithDuplicates", {
              added: result.added,
              duplicates: result.duplicates,
            })
          : result.duplicates > 1
            ? t("highlights.exportAnkiDoneWithDuplicatesPlural", {
                added: result.added,
                duplicates: result.duplicates,
              })
            : t("highlights.exportAnkiDone", { added: result.added }),
      );
    } catch (e) {
      reportError(e);
    } finally {
      setExporting(false);
    }
  };

  const handleRateReview = async (
    hl: HighlightWithArticle,
    rating: ReviewRating,
  ) => {
    if (reviewBusy) return;
    setReviewBusy(true);
    const snapshot: api.HighlightReviewSnapshot = {
      stability: hl.stability ?? null,
      difficulty: hl.difficulty ?? null,
      reps: hl.reps ?? null,
      lapses: hl.lapses ?? null,
      state: hl.state ?? null,
      lastReviewedAt: hl.lastReviewedAt ?? null,
      dueAt: hl.dueAt ?? null,
    };
    const ratingMeta = REVIEW_RATINGS.find((r) => r.rating === rating);
    try {
      const updated = await api.reviewHighlight(hl.id, rating);
      qc.setQueryData<HighlightWithArticle[]>(["all-highlights"], (prev) =>
        prev?.map((item) =>
          item.id === hl.id ? { ...item, ...updated } : item,
        ),
      );
      setReviewClockMs(Date.now());
      setSessionReviewed((c) => c + 1);
      setRevealed(false);
      if (typeof api.restoreHighlightReview === "function") {
        useToasts.getState().push({
          text: t("highlights.reviewRatedUndo", {
            rating: ratingMeta ? t(ratingMeta.labelKey) : rating,
          }),
          tone: "default",
          priority: "undo",
          duration: 6000,
          action: {
            label: t("common.undo"),
            run: () => {
              void api
                .restoreHighlightReview(hl.id, snapshot)
                .then((restored) => {
                  qc.setQueryData<HighlightWithArticle[]>(
                    ["all-highlights"],
                    (prev) =>
                      prev?.map((item) =>
                        item.id === hl.id ? { ...item, ...restored } : item,
                      ),
                  );
                  setReviewClockMs(Date.now());
                  setSessionReviewed((c) => Math.max(0, c - 1));
                  onToast(t("highlights.reviewRestored"));
                })
                .catch(reportError);
            },
          },
        });
      }
    } catch (e) {
      reportError(e);
    } finally {
      setReviewBusy(false);
    }
  };

  const handleToggleSuspend = useCallback(
    async (hl: HighlightWithArticle, suspended: boolean) => {
      try {
        await api.setHighlightReviewSuspended(hl.id, suspended);
        qc.setQueryData<HighlightWithArticle[]>(["all-highlights"], (prev) =>
          prev?.map((item) =>
            item.id === hl.id ? { ...item, reviewSuspended: suspended } : item,
          ),
        );
        onToast(
          suspended
            ? t("highlights.reviewSuspendedToast")
            : t("highlights.reviewResumedToast"),
        );
      } catch (e) {
        reportError(e);
      }
    },
    [qc, onToast, t],
  );

  const reviewCloze = useMemo(
    () =>
      currentReviewCard
        ? buildClozeSegments(currentReviewCard.quote)
        : { segments: [], blankCount: 0, hasExplicitMarkers: false },
    [currentReviewCard],
  );
  const hasActiveCloze =
    clozeEnabled && !revealed && reviewCloze.blankCount > 0;

  // Reset per-card peek and hint state whenever card, reveal state, or cloze mode changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset local cloze state on card/mode transitions
  useEffect(() => {
    setPeekedBlanks(new Set());
    setHintedBlanks(new Set());
  }, [currentReviewCardId, revealed, clozeEnabled]);

  const toggleClozeEnabled = useCallback(() => {
    setClozeEnabled((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(CLOZE_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage quota / privacy mode failures.
      }
      return next;
    });
  }, []);

  const nextHintableBlank = useMemo(() => {
    if (!hasActiveCloze) return null;
    for (let i = 0; i < reviewCloze.blankCount; i++) {
      if (!peekedBlanks.has(i) && !hintedBlanks.has(i)) return i;
    }
    return null;
  }, [hasActiveCloze, reviewCloze.blankCount, peekedBlanks, hintedBlanks]);

  const revealNextClozeHint = useCallback(() => {
    if (nextHintableBlank === null) return;
    setHintedBlanks((prev) => {
      const next = new Set(prev);
      next.add(nextHintableBlank);
      return next;
    });
  }, [nextHintableBlank]);

  const togglePeekBlank = useCallback((blankIdx: number) => {
    setPeekedBlanks((prev) => {
      const next = new Set(prev);
      if (next.has(blankIdx)) next.delete(blankIdx);
      else next.add(blankIdx);
      return next;
    });
  }, []);

  // Keyboard shortcuts in Review mode: H to hint next cloze blank, Space to reveal, 1-4 to rate.
  // biome-ignore lint/correctness/useExhaustiveDependencies: handlers are stable per render state
  useEffect(() => {
    if (
      groupMode !== "review" ||
      !currentReviewCard ||
      exportOpen ||
      posterInput !== null
    )
      return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        editingId !== null ||
        isComposingKey(e) ||
        hasActiveOverlay()
      ) {
        return;
      }
      const activeEl = document.activeElement;
      if (
        !paneRef.current ||
        !activeEl ||
        !paneRef.current.contains(activeEl)
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        !revealed &&
        hasActiveCloze &&
        characterShortcutsMode === "single" &&
        (e.key === "h" || e.key === "H")
      ) {
        e.preventDefault();
        revealNextClozeHint();
        return;
      }
      if ((e.key === " " || e.code === "Space") && !revealed) {
        e.preventDefault();
        setRevealed(true);
        return;
      }
      if (revealed && !reviewBusy && characterShortcutsMode === "single") {
        const match = REVIEW_RATINGS.find((r) => r.key === e.key);
        if (match) {
          e.preventDefault();
          void handleRateReview(currentReviewCard, match.rating);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    groupMode,
    currentReviewCard,
    revealed,
    hasActiveCloze,
    revealNextClozeHint,
    reviewBusy,
    editingId,
    exportOpen,
    posterInput,
    characterShortcutsMode,
  ]);

  return (
    <section
      ref={paneRef}
      className="list-pane highlights-pane"
      aria-label={t("smart.highlights")}
      tabIndex={-1}
    >
      <div className={`list-head highlights-head${isMac ? " is-mac" : ""}`}>
        <div className="list-head-row">
          <h2 className="list-title">
            <span className="list-title-text">{t("smart.highlights")}</span>
          </h2>
          <span className="hl-lib-count">
            {groupMode === "review" ? (
              dueHighlights.length
            ) : (
              <>
                {filtered.length}
                {hasFilters ? ` / ${allItems.length}` : ""}
              </>
            )}
          </span>
          <button
            type="button"
            className="hl-wiki-compile-btn"
            disabled={exportTargets.length === 0}
            aria-label={t("wikiCompile.entryAriaLabel")}
            title={
              obsidianVaultPath
                ? t("wikiCompile.entryTitleWithVault", {
                    vault: obsidianVaultPath,
                  })
                : t("wikiCompile.entryAriaLabel")
            }
            onClick={() => {
              setExportOpen(false);
              setWikiCompileOpen(true);
            }}
          >
            <Icon name="sparkle" size={13} />
            <span>{t("wikiCompile.entryButton")}</span>
          </button>
          <div className="hl-export-wrap" ref={exportWrapRef}>
            <button
              type="button"
              className="hl-lib-export-btn"
              disabled={exportTargets.length === 0 || exporting}
              aria-expanded={exportOpen}
              aria-haspopup="menu"
              onClick={() => setExportOpen((o) => !o)}
            >
              <Icon name="download" size={13} />
              <span>
                {exporting
                  ? t("highlights.exporting")
                  : selectedVisibleCount > 0
                    ? t("highlights.exportSelected", {
                        count: selectedVisibleCount,
                      })
                    : t("highlights.exportCount", {
                        count: exportTargets.length,
                      })}
              </span>
            </button>
            {exportOpen && (
              <div className="ctx-menu hl-export-menu" data-papr-overlay="menu">
                <div id={exportHeadId} className="hl-export-head">
                  {t("highlights.exportCount", { count: exportTargets.length })}
                </div>
                <div
                  ref={exportMenuRef}
                  role="menu"
                  aria-labelledby={exportHeadId}
                  onKeyDown={onExportMenuKeyDown}
                >
                  <button
                    type="button"
                    className="ctx-item"
                    role="menuitem"
                    onClick={() => void handleCopyMarkdown()}
                  >
                    <Icon name="copy" size={13} />
                    <span>{t("highlights.exportCopy")}</span>
                  </button>
                  <button
                    type="button"
                    className="ctx-item"
                    role="menuitem"
                    onClick={() => void handleSaveMarkdown()}
                  >
                    <Icon name="download" size={13} />
                    <span>{t("highlights.exportSave")}</span>
                  </button>
                  <button
                    type="button"
                    className="ctx-item"
                    role="menuitem"
                    disabled={!obsidianVaultPath}
                    title={
                      obsidianVaultPath
                        ? obsidianVaultPath
                        : t("highlights.obsidianNoVault")
                    }
                    onClick={() => void handleExportObsidian()}
                  >
                    <Icon name="obsidian" size={13} />
                    <span>{t("highlights.exportObsidian")}</span>
                  </button>
                  <button
                    type="button"
                    className="ctx-item"
                    role="menuitem"
                    disabled={!notionReady}
                    title={
                      notionReady
                        ? t("highlights.exportNotion")
                        : t("highlights.notionNotConfigured")
                    }
                    onClick={() => void handleExportNotion()}
                  >
                    <Icon name="notion" size={13} />
                    <span>{t("highlights.exportNotion")}</span>
                  </button>
                  <button
                    type="button"
                    className="ctx-item"
                    role="menuitem"
                    disabled={!siyuanReady}
                    title={
                      siyuanReady
                        ? t("highlights.exportSiyuan")
                        : t("highlights.siyuanNotConfigured")
                    }
                    onClick={() => void handleExportSiyuan()}
                  >
                    <Icon name="siyuan" size={13} />
                    <span>{t("highlights.exportSiyuan")}</span>
                  </button>
                  <button
                    type="button"
                    className="ctx-item"
                    role="menuitem"
                    disabled={!ankiConfig.enabled}
                    title={
                      ankiConfig.enabled
                        ? `${ankiConfig.deckName || "Papr"} · ${ankiConfig.endpoint || "http://127.0.0.1:8765"}`
                        : t("highlights.ankiNotEnabled")
                    }
                    onClick={() => void handleExportAnki()}
                  >
                    <Icon name="ankiconnect" size={13} />
                    <span>{t("highlights.exportAnki")}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="hl-lib-search-row">
          {groupMode !== "review" && (
            <div className="hl-lib-search">
              <Icon name="search" size={13} />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("highlights.searchPlaceholder")}
                aria-label={t("highlights.searchPlaceholder")}
              />
              {query && (
                <button
                  type="button"
                  className="hl-lib-clear-x"
                  aria-label={t("highlights.clearFilters")}
                  onClick={() => setQuery("")}
                >
                  <Icon name="x" size={11} />
                </button>
              )}
            </div>
          )}
          <fieldset
            className="hl-lib-group-toggle"
            aria-label={t("highlights.groupLabel")}
          >
            <button
              type="button"
              className={groupMode === "recent" ? "active" : ""}
              aria-pressed={groupMode === "recent"}
              onClick={() => setGroupMode("recent")}
            >
              {t("highlights.groupRecent")}
            </button>
            <button
              type="button"
              className={groupMode === "article" ? "active" : ""}
              aria-pressed={groupMode === "article"}
              onClick={() => setGroupMode("article")}
            >
              {t("highlights.groupByArticle")}
            </button>
            <button
              type="button"
              className={groupMode === "review" ? "active" : ""}
              aria-pressed={groupMode === "review"}
              onClick={() => {
                setExportOpen(false);
                setReviewClockMs(Date.now());
                setGroupMode("review");
                paneRef.current?.focus();
              }}
            >
              <span>{t("highlights.groupReview")}</span>
              {dueCount > 0 && (
                <span className="hl-review-badge">{dueCount}</span>
              )}
            </button>
          </fieldset>
        </div>

        {groupMode !== "review" && (
          <div className="hl-lib-filters">
            <fieldset
              className="hl-lib-color-filters"
              aria-label={t("highlights.filterByColor")}
            >
              <button
                type="button"
                className={`hl-lib-pill${colorFilter === null ? " active" : ""}`}
                aria-pressed={colorFilter === null}
                onClick={() => setColorFilter(null)}
              >
                {t("highlights.allColors")}
              </button>
              {HIGHLIGHT_COLORS.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  className={`hl-lib-color-dot${colorFilter === c.key ? " active" : ""}`}
                  style={{ background: c.swatch }}
                  title={t(`highlights.color.${c.key}`)}
                  aria-label={t(`highlights.color.${c.key}`)}
                  aria-pressed={colorFilter === c.key}
                  onClick={() =>
                    setColorFilter((prev) => (prev === c.key ? null : c.key))
                  }
                />
              ))}
            </fieldset>

            <button
              type="button"
              className={`hl-lib-pill${notesOnly ? " active" : ""}`}
              aria-pressed={notesOnly}
              onClick={() => setNotesOnly((v) => !v)}
            >
              {t("highlights.notesOnly")}
            </button>

            {feedOptions.length > 1 && (
              <select
                className="hl-lib-feed-select"
                aria-label={t("highlights.filterByFeed")}
                value={feedFilter ?? ""}
                onChange={(e) =>
                  setFeedFilter(e.target.value ? Number(e.target.value) : null)
                }
              >
                <option value="">{t("highlights.allFeeds")}</option>
                {feedOptions.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.title} ({f.count})
                  </option>
                ))}
              </select>
            )}

            {hasFilters && (
              <button
                type="button"
                className="hl-lib-reset-btn"
                onClick={clearFilters}
              >
                {t("highlights.clearFilters")}
              </button>
            )}
          </div>
        )}

        {groupMode !== "review" && selectedVisibleCount > 0 && (
          <div className="hl-lib-selection-bar">
            <span>
              {t("highlights.selectedSummary", {
                count: selectedVisibleCount,
              })}
            </span>
            <div className="hl-lib-selection-actions">
              <button
                type="button"
                onClick={() =>
                  setSelectedIds(new Set(filtered.map((h) => h.id)))
                }
              >
                {t("highlights.selectAll")}
              </button>
              <button type="button" onClick={() => setSelectedIds(new Set())}>
                {t("highlights.clearSelection")}
              </button>
            </div>
          </div>
        )}
      </div>

      <div ref={scrollRef} className="list-scroll highlights-scroll">
        {highlightsQ.isLoading ? (
          <ListSkeleton rows={6} />
        ) : highlightsQ.isError ? (
          <StateView
            variant="error"
            title={t("highlights.loadError")}
            action={{
              label: t("common.retry"),
              onClick: () => void highlightsQ.refetch(),
            }}
          />
        ) : allItems.length === 0 ? (
          <StateView
            variant="empty"
            icon="highlighter"
            title={t("highlights.emptyTitle")}
            description={t("highlights.emptyHint")}
          />
        ) : groupMode === "review" ? (
          currentReviewCard ? (
            <div className="hl-review-stage">
              <div className="hl-review-header">
                <span className="hl-review-progress">
                  {t("highlights.reviewDueCount", {
                    count: dueHighlights.length,
                  })}
                  {sessionReviewed > 0
                    ? ` · ${t("highlights.reviewDoneCount", { count: sessionReviewed })}`
                    : ""}
                </span>
                <div className="hl-review-header-actions">
                  <button
                    type="button"
                    className={`hl-cloze-toggle${clozeEnabled ? " on" : ""}`}
                    aria-pressed={clozeEnabled}
                    title={clozeCopy.toggleTitle}
                    onClick={() => {
                      toggleClozeEnabled();
                      paneRef.current?.focus();
                    }}
                  >
                    <span className="hl-cloze-toggle-dot" aria-hidden="true" />
                    <span>{clozeCopy.toggleLabel}</span>
                  </button>
                  <button
                    type="button"
                    className="hl-review-suspend-btn"
                    onClick={() => {
                      void handleToggleSuspend(currentReviewCard, true);
                      paneRef.current?.focus();
                    }}
                  >
                    <Icon name="pause" size={12} />
                    <span>{t("highlights.suspendReview")}</span>
                  </button>
                </div>
              </div>

              <article className="hl-review-card">
                {(() => {
                  const reviewSwatch = (
                    HIGHLIGHT_COLORS.find(
                      (c) => c.key === currentReviewCard.color,
                    ) ?? HIGHLIGHT_COLORS[0]
                  ).swatch;
                  return (
                    <blockquote
                      className="hl-lib-quote hl-review-quote"
                      style={
                        {
                          borderLeftColor: reviewSwatch,
                          "--hl-swatch": reviewSwatch,
                        } as React.CSSProperties
                      }
                    >
                      {hasActiveCloze
                        ? reviewCloze.segments.map((seg) => {
                            if (seg.kind === "text" || seg.blankIndex == null) {
                              return <span key={seg.key}>{seg.text}</span>;
                            }
                            const blankIdx = seg.blankIndex;
                            const isPeeked = peekedBlanks.has(blankIdx);
                            const isHinted =
                              !isPeeked && hintedBlanks.has(blankIdx);
                            const hintText = isHinted
                              ? formatClozeHint(seg.text)
                              : "";
                            const displayText = isPeeked
                              ? seg.text
                              : isHinted
                                ? hintText
                                : "••••";
                            const ariaLabel = isPeeked
                              ? clozeCopy.blankAriaPeeked(
                                  blankIdx + 1,
                                  reviewCloze.blankCount,
                                  seg.text,
                                )
                              : isHinted
                                ? clozeCopy.blankAriaHinted(
                                    blankIdx + 1,
                                    reviewCloze.blankCount,
                                    hintText,
                                  )
                                : clozeCopy.blankAriaHidden(
                                    blankIdx + 1,
                                    reviewCloze.blankCount,
                                  );
                            return (
                              <button
                                key={`c-${blankIdx}`}
                                type="button"
                                className={`hl-cloze-pill${
                                  isPeeked
                                    ? " is-peeked"
                                    : isHinted
                                      ? " is-hinted"
                                      : " is-hidden"
                                }`}
                                aria-expanded={isPeeked}
                                aria-label={ariaLabel}
                                onClick={() => togglePeekBlank(blankIdx)}
                              >
                                {displayText}
                              </button>
                            );
                          })
                        : stripClozeMarkers(currentReviewCard.quote)}
                    </blockquote>
                  );
                })()}

                <button
                  type="button"
                  className="hl-lib-source hl-review-source"
                  onClick={() => handleOpen(currentReviewCard)}
                >
                  <span className="hl-lib-article-title">
                    {currentReviewCard.articleTitle ||
                      t("highlights.untitledArticle")}
                  </span>
                  <span className="hl-lib-meta-mono">
                    {currentReviewCard.feedTitle && (
                      <span>{currentReviewCard.feedTitle}</span>
                    )}
                    {currentReviewCard.feedTitle &&
                      currentReviewCard.createdAt && (
                        <span aria-hidden="true">·</span>
                      )}
                    {currentReviewCard.createdAt && (
                      <span>{formatDate(currentReviewCard.createdAt)}</span>
                    )}
                  </span>
                </button>

                {!revealed ? (
                  <div className="hl-review-prompt">
                    <p className="hl-review-prompt-text">
                      {hasActiveCloze
                        ? clozeCopy.clozePrompt
                        : currentReviewCard.note.trim()
                          ? t("highlights.reviewPromptWithNote")
                          : t("highlights.reviewPromptNoNote")}
                    </p>
                    <div className="hl-cloze-prompt-actions">
                      {hasActiveCloze && (
                        <button
                          type="button"
                          className="hl-cloze-hint-btn"
                          disabled={nextHintableBlank === null}
                          onClick={() => {
                            revealNextClozeHint();
                            paneRef.current?.focus();
                          }}
                        >
                          <span>
                            {nextHintableBlank === null
                              ? clozeCopy.hintAllShown
                              : clozeCopy.hintBtn}
                          </span>
                          {characterShortcutsMode === "single" && (
                            <kbd className="hl-cloze-kbd">H</kbd>
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        className="hl-review-reveal-btn"
                        onClick={() => {
                          setRevealed(true);
                          paneRef.current?.focus();
                        }}
                      >
                        <span>{t("highlights.reviewReveal")}</span>
                        <kbd className="hl-review-kbd">Space</kbd>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="hl-review-answer">
                    <div className="hl-review-note-box">
                      {editingId === currentReviewCard.id ? (
                        <div className="hl-lib-note-editor">
                          <textarea
                            className="hl-note-input"
                            aria-label={t("highlights.notePlaceholder")}
                            placeholder={t("highlights.notePlaceholder")}
                            value={draftNote}
                            // biome-ignore lint/a11y/noAutofocus: focus note field when user edits in review
                            autoFocus
                            readOnly={savingNoteIds.has(currentReviewCard.id)}
                            aria-busy={
                              savingNoteIds.has(currentReviewCard.id) ||
                              undefined
                            }
                            onChange={(e) => updateDraftNote(e.target.value)}
                            onKeyDown={(e) => {
                              if (
                                e.key === "Escape" &&
                                !isComposingKey(e.nativeEvent)
                              ) {
                                e.stopPropagation();
                                setEditingId(null);
                              } else if (
                                e.key === "Enter" &&
                                (e.metaKey || e.ctrlKey) &&
                                !isComposingKey(e.nativeEvent)
                              ) {
                                e.preventDefault();
                                void commitNote(currentReviewCard);
                              }
                            }}
                            onBlur={() => void commitNote(currentReviewCard)}
                          />
                          <div className="hl-lib-note-editor-hint">
                            <span>
                              {savingNoteIds.has(currentReviewCard.id)
                                ? t("highlights.noteSaving")
                                : t("highlights.noteSaveHint")}
                            </span>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="hl-review-note-btn"
                          onClick={() => startEditNote(currentReviewCard)}
                          title={
                            currentReviewCard.note.trim()
                              ? t("highlights.editNote")
                              : t("highlights.addNote")
                          }
                        >
                          {currentReviewCard.note.trim() ? (
                            <p className="hl-review-note-text">
                              {stripClozeMarkers(currentReviewCard.note)}
                            </p>
                          ) : (
                            <p className="hl-review-note-empty">
                              {t("highlights.reviewNoNoteSaved")}
                            </p>
                          )}
                        </button>
                      )}
                    </div>
                    <fieldset
                      className="hl-review-ratings"
                      aria-label={t("highlights.reviewRateLabel")}
                    >
                      {REVIEW_RATINGS.map((r) => {
                        const intervalDays = reviewPreview
                          ? r.rating === "again"
                            ? reviewPreview.againDays
                            : r.rating === "hard"
                              ? reviewPreview.hardDays
                              : r.rating === "good"
                                ? reviewPreview.goodDays
                                : reviewPreview.easyDays
                          : null;
                        const intervalMin =
                          intervalDays !== null ? intervalDays * 1440 : null;
                        return (
                          <button
                            key={r.rating}
                            type="button"
                            className={`hl-review-rate-btn rate-${r.rating}`}
                            disabled={reviewBusy}
                            onClick={() => {
                              void handleRateReview(
                                currentReviewCard,
                                r.rating,
                              );
                              paneRef.current?.focus();
                            }}
                          >
                            {characterShortcutsMode === "single" && (
                              <kbd className="hl-review-kbd">{r.key}</kbd>
                            )}
                            <span>{t(r.labelKey)}</span>
                            {intervalMin !== null && (
                              <span className="hl-review-interval">
                                {formatReviewInterval(intervalMin, t)}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </fieldset>
                  </div>
                )}
              </article>
            </div>
          ) : (
            <StateView
              variant="empty"
              icon="check"
              title={t("highlights.reviewCaughtUpTitle")}
              description={t("highlights.reviewCaughtUpHint")}
              action={{
                label: t("highlights.groupRecent"),
                onClick: () => setGroupMode("recent"),
              }}
            />
          )
        ) : filtered.length === 0 ? (
          <StateView
            variant="empty"
            icon="search"
            title={t("highlights.noMatchesTitle")}
            description={t("highlights.noMatchesHint")}
            action={{
              label: t("highlights.clearFilters"),
              onClick: clearFilters,
            }}
          />
        ) : (
          <>
            {!hasFilters && walkCard && (
              <section
                className="hl-walk-card"
                aria-label={t("highlights.randomWalkTitle")}
              >
                <div className="hl-walk-head">
                  <span className="hl-walk-label">
                    <Icon name="sparkle" size={12} />
                    <span>{t("highlights.randomWalkTitle")}</span>
                  </span>
                  <div className="hl-walk-actions">
                    {walkHistory.length > 0 && (
                      <button
                        type="button"
                        className="hl-walk-shuffle-btn"
                        onClick={stepWalkBack}
                        title={t("highlights.randomWalkBack")}
                        aria-label={t("highlights.randomWalkBack")}
                      >
                        <Icon name="arrow-left" size={11} />
                        <span>{t("highlights.randomWalkBack")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="hl-walk-shuffle-btn"
                      onClick={shuffleWalk}
                      disabled={walkPool.length <= 1}
                    >
                      <Icon name="refresh" size={11} />
                      <span>{t("highlights.randomWalkShuffle")}</span>
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  className="hl-walk-body"
                  onClick={() => handleOpen(walkCard)}
                >
                  {(() => {
                    const walkSwatch = (
                      HIGHLIGHT_COLORS.find((c) => c.key === walkCard.color) ??
                      HIGHLIGHT_COLORS[0]
                    ).swatch;
                    return (
                      <blockquote
                        className="hl-lib-quote hl-walk-quote"
                        style={
                          {
                            borderLeftColor: walkSwatch,
                            "--hl-swatch": walkSwatch,
                          } as React.CSSProperties
                        }
                      >
                        {`\u201c${walkCard.quote}\u201d`}
                      </blockquote>
                    );
                  })()}
                  <span className="hl-lib-meta-mono">
                    <span>
                      {walkCard.articleTitle || t("highlights.untitledArticle")}
                    </span>
                    {walkCard.createdAt && <span aria-hidden="true">·</span>}
                    {walkCard.createdAt && (
                      <span>{formatDate(walkCard.createdAt)}</span>
                    )}
                  </span>
                </button>
              </section>
            )}
            <div
              className={
                groupMode === "article" ? "hl-lib-groups" : "hl-lib-list"
              }
              style={{
                height: virtualizer.getTotalSize(),
                position: "relative",
              }}
            >
              {virtualizer.getVirtualItems().map((vi) => {
                const row = virtualRows[vi.index];
                if (!row) return null;
                return (
                  <div
                    key={vi.key}
                    data-index={vi.index}
                    ref={virtualizer.measureElement}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vi.start}px)`,
                    }}
                  >
                    {row.kind === "group-head" ? (
                      <button
                        type="button"
                        className="hl-lib-group-head"
                        onClick={() => handleOpen(row.firstHighlight)}
                      >
                        <span className="hl-lib-group-title">
                          {row.articleTitle || t("highlights.untitledArticle")}
                        </span>
                        <span className="hl-lib-meta-mono">
                          {row.feedTitle && <span>{row.feedTitle}</span>}
                          {row.feedTitle && <span aria-hidden="true">·</span>}
                          <span>{row.count}</span>
                        </span>
                      </button>
                    ) : (
                      <HighlightCardRow
                        hl={row.highlight}
                        hideArticleMeta={row.hideArticleMeta}
                        isActive={
                          activeHighlightId === row.highlight.id ||
                          (activeHighlightId === null &&
                            selectedArticleId === row.highlight.articleId)
                        }
                        isSelected={selectedIds.has(row.highlight.id)}
                        isEditing={editingId === row.highlight.id}
                        isSaving={savingNoteIds.has(row.highlight.id)}
                        draftNote={
                          editingId === row.highlight.id ? draftNote : ""
                        }
                        t={t}
                        onToggleSelect={toggleSelect}
                        onOpen={handleOpen}
                        onStartEditNote={startEditNote}
                        onUpdateDraftNote={updateDraftNote}
                        onCancelEditNote={cancelEditNote}
                        onCommitNote={commitNote}
                        onColorChange={handleColorChange}
                        onOpenPoster={handleOpenPoster}
                        onToggleSuspend={handleToggleSuspend}
                        onDelete={handleDelete}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
      {posterInput && (
        <QuotePosterModal
          input={posterInput}
          onClose={() => setPosterInput(null)}
        />
      )}
      {wikiCompileOpen && (
        <WikiCompileDialog
          highlights={exportTargets}
          initialVaultPath={obsidianVaultPath}
          onClose={() => setWikiCompileOpen(false)}
          onToast={onToast}
        />
      )}
    </section>
  );
}

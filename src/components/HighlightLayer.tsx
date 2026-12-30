// Highlight & annotation layer for the Reader (feature F7).
//
// Owns three pieces of UI laid over the article body:
//   1. a floating colour toolbar shown when text is selected,
//   2. a popover for editing / deleting an existing highlight,
//   3. an export menu (Markdown copy/save, Obsidian, Notion, SiYuan).
//
// The pure re-anchoring lives in `lib/anchor.ts`; the DOM wrapping in
// `lib/highlightDom.ts`. This component is the glue that calls them and the
// `create_highlight` / export Tauri commands.

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useDismiss } from "../hooks/useDismiss";
import { useOverlaySurface } from "../hooks/useOverlaySurface";
import { useTextSelectionTrigger } from "../hooks/useTextSelectionTrigger";
import { captureContext } from "../lib/anchor";
import { HIGHLIGHT_COLORS } from "../lib/highlightColors";
import {
  applyHighlights,
  clearHighlights,
  plainText,
  selectionAnchor,
} from "../lib/highlightDom";
import {
  defaultHighlightsFilename,
  exportHighlightsToNotion,
  exportHighlightsToSiYuan,
  formatHighlightsMarkdown,
  isNotionExportReady,
  isSiyuanExportReady,
} from "../lib/highlightExport";
import { isComposingKey } from "../lib/ime";
import { type BuiltinConfig, parseIntegrations } from "../lib/integrations";
import { registerOverlayEscape } from "../lib/overlay";
import type { QuotePosterInput } from "../lib/quotePosterCanvas";
import { saveTextFile } from "../lib/save";
import {
  clearLookupCacheForArticle,
  formatLookupNote,
  type LookupMode,
} from "../lib/selectionLookup";
import { getSelectionLookupCopy } from "../lib/selectionLookupI18n";
import { clampAxis } from "../lib/viewport";
import { useUi } from "../store";
import { reportError, withUndo } from "../toast";
import type { Highlight, HighlightWithArticle } from "../types";
import Icon from "./Icon";
import SelectionLookupPopover from "./SelectionLookupPopover";

const QuotePosterModal = lazy(() => import("./QuotePosterModal"));

interface Props {
  /** The article whose body is highlighted. */
  articleId: number;
  /** The article's title, attached when the user clicks "Ask AI" on a selection
   *  or exports the article's highlights. */
  articleTitle?: string;
  /** Optional metadata for per-article Markdown / Obsidian highlight export. */
  articleUrl?: string | null;
  feedTitle?: string;
  publishedAt?: string | null;
  onToast?: (msg: string) => void;
  /** Ref to the rendered article-body div the highlights are applied into. */
  bodyRef: React.RefObject<HTMLDivElement | null>;
  /** The rendered body HTML — changes whenever the Reader swaps the body
   *  (extract toggle, extraction finishing) so highlights are re-applied to
   *  the fresh DOM. Compared by value, so a no-op render does not re-apply. */
  bodyVersion: string;
  /** Increments whenever the host mounts or unmounts the prose `bodyRef`
   *  container (e.g. switching between podcast tabs and Show Notes) so DOM
   *  listeners and observers rebind cleanly. */
  bodyMountVersion?: number | string;
  /** Optional handler to open the timed mute popover for the selected phrase. */
  onMutePhrase?: (phrase: string, pos: { x: number; y: number }) => void;
  /** Called when a pending highlight jump cannot find its `<mark>` in the
   *  currently rendered body. Return `true` if the host switched to another
   *  available body variant so this layer should wait for the updated DOM;
   *  return `false` if no variant contains the highlight. */
  onProbeHighlightVariant?: (highlight: Highlight) => boolean;
}

/** The floating colour toolbar's anchor point (viewport coordinates). */
interface ToolbarPos {
  x: number;
  y: number;
}

/** The currently-selected text pending a highlight. */
interface PendingSelection {
  quote: string;
  textOffset: number;
}

export default function HighlightLayer({
  articleId,
  articleTitle = "",
  articleUrl = null,
  feedTitle = "",
  publishedAt = null,
  onToast,
  bodyRef,
  bodyVersion,
  bodyMountVersion = 0,
  onMutePhrase,
  onProbeHighlightVariant,
}: Props) {
  const { t, i18n } = useTranslation();
  const lookupCopy = useMemo(
    () => getSelectionLookupCopy(i18n.language),
    [i18n.language],
  );
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [toolbar, setToolbar] = useState<ToolbarPos | null>(null);
  const [lookupState, setLookupState] = useState<{
    quote: string;
    rawQuote: string;
    textOffset: number;
    pos: ToolbarPos;
    initialMode: LookupMode;
  } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [posterInput, setPosterInput] = useState<QuotePosterInput | null>(null);
  const [obsidianVaultPath, setObsidianVaultPath] = useState("");
  const [notionCfg, setNotionCfg] = useState<BuiltinConfig | null>(null);
  const [siyuanCfg, setSiyuanCfg] = useState<BuiltinConfig | null>(null);
  const [exporting, setExporting] = useState(false);
  const exportingRef = useRef(false);
  const exportWrapRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef<PendingSelection | null>(null);
  const highlightsRevision = useUi((s) => s.highlightsRevision);
  const bumpHighlights = useUi((s) => s.bumpHighlights);
  const pendingHighlightScroll = useUi((s) => s.pendingHighlightScroll);
  const consumePendingHighlightScroll = useUi(
    (s) => s.consumePendingHighlightScroll,
  );
  const pendingDeletedIds = useUi((s) => s.pendingDeletedHighlightIds);

  const visibleHighlights = useMemo(() => {
    if (pendingDeletedIds.length === 0) return highlights;
    const hidden = new Set(pendingDeletedIds);
    return highlights.filter((h) => !hidden.has(h.id));
  }, [highlights, pendingDeletedIds]);
  // The highlight whose edit popover is open (plus any same-range peers on a
  // merged mark), and where to anchor it. Stores ids (not snapshots) so the
  // popover always reflects live highlight data.
  const [editing, setEditing] = useState<{
    hlId: number;
    groupIds: number[];
    x: number;
    y: number;
  } | null>(null);

  // The live highlight(s) backing the open edit popover, looked up fresh from
  // the current set — so a recolour (which reloads `highlights`) is reflected
  // in the popover's active swatch. `null` once the group is deleted, which
  // also tears the popover down.
  const editingGroup = editing
    ? editing.groupIds
        .map((id) => visibleHighlights.find((h) => h.id === id))
        .filter((h): h is Highlight => Boolean(h))
    : [];
  const editingHl = editing
    ? (editingGroup.find((h) => h.id === editing.hlId) ??
      editingGroup[0] ??
      null)
    : null;

  const activeArticleIdRef = useRef(articleId);
  activeArticleIdRef.current = articleId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const loadSeqRef = useRef(0);
  const [loadedArticleId, setLoadedArticleId] = useState<number | null>(null);
  const probedJumpRef = useRef<{ nonce: number; bodyVersion: string } | null>(
    null,
  );

  // Load the article's stored highlights, discarding stale responses from
  // earlier articles or superseded requests.
  const reload = (targetArticleId = activeArticleIdRef.current) => {
    const seq = ++loadSeqRef.current;
    api
      .listHighlights(targetArticleId)
      .then((rows) => {
        if (
          !mountedRef.current ||
          loadSeqRef.current !== seq ||
          activeArticleIdRef.current !== targetArticleId
        ) {
          return;
        }
        setHighlights(rows);
        setLoadedArticleId(targetArticleId);
      })
      .catch((e) => {
        if (
          !mountedRef.current ||
          loadSeqRef.current !== seq ||
          activeArticleIdRef.current !== targetArticleId
        ) {
          return;
        }
        reportError(e);
        const pending = useUi.getState().pendingHighlightScroll;
        if (pending && pending.articleId === targetArticleId) {
          useUi.getState().consumePendingHighlightScroll();
        }
      });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when article changes
  useEffect(() => {
    setHighlights([]);
    setLoadedArticleId(null);
    probedJumpRef.current = null;
    reload(articleId);
    setEditing(null);
    setLookupState(null);
    setExportOpen(false);
    return () => {
      clearLookupCacheForArticle(articleId);
    };
  }, [articleId]);

  // Stay in sync when HighlightsView edits, recolours, or deletes a highlight.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional revision sync
  useEffect(() => {
    if (highlightsRevision === 0) return;
    reload(articleId);
  }, [highlightsRevision]);

  // Dismiss per-article export menu on outside click or Escape.
  useDismiss(exportWrapRef, () => setExportOpen(false), {
    enabled: exportOpen,
    defer: false,
  });

  // Lazily read Obsidian / Notion / SiYuan target settings when opened.
  useEffect(() => {
    if (!exportOpen) return;
    api
      .getSetting("integrations")
      .then((raw) => {
        const parsed = parseIntegrations(raw);
        setObsidianVaultPath(parsed.builtins.obsidian.vaultPath?.trim() ?? "");
        setNotionCfg(parsed.builtins.notion);
        setSiyuanCfg(parsed.builtins.siyuan);
      })
      .catch(() => {
        setObsidianVaultPath("");
        setNotionCfg(null);
        setSiyuanCfg(null);
      });
  }, [exportOpen]);

  // Re-apply highlights to the body whenever the highlight set or the body
  // HTML changes. `bodyVersion` flips when the Reader swaps the body markup.
  //
  // The <mark> overlay is injected into DOM that React owns via
  // `dangerouslySetInnerHTML`, so anything that re-populates the body —
  // React resetting its innerHTML, or the body element only filling in
  // *after* this effect first runs (the reopen race that left highlights
  // blank until the next edit) — silently drops every mark. A
  // MutationObserver re-applies them whenever the body's child list changes;
  // `bodyVersion` alone misses a body rebuilt with identical markup and the
  // initial mount ordering.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    void bodyMountVersion;
    const el = bodyRef.current;
    if (!el) return;

    let obs: MutationObserver | null = null;
    const apply = () => {
      // Suspend observation while we mutate so our own <mark> edits do not
      // re-trigger the callback (which would loop).
      obs?.disconnect();
      if (visibleHighlights.length === 0) clearHighlights(el);
      else
        applyHighlights(el, visibleHighlights, (primary) =>
          t("highlights.markAriaLabel", {
            quote: primary.quote.slice(0, 60),
          }),
        );
      obs?.observe(el, { childList: true, subtree: true });
    };

    obs = new MutationObserver(apply);
    apply();
    return () => obs?.disconnect();
  }, [visibleHighlights, bodyVersion, bodyMountVersion]);

  // Scroll to and pulse a highlight mark when opened from the Highlights view.
  // If the target mark is absent from the initial body DOM, probe alternate
  // available body variants before reporting that the passage is missing.
  useEffect(() => {
    void bodyMountVersion;
    if (
      !pendingHighlightScroll ||
      pendingHighlightScroll.articleId !== articleId
    ) {
      return;
    }
    if (loadedArticleId !== articleId) return;
    const el = bodyRef.current;
    if (!el) return;
    const targetId = String(pendingHighlightScroll.highlightId);
    const marks = Array.from(el.querySelectorAll<HTMLElement>("mark[data-hl]"));
    const match = marks.find((m) => {
      if (m.dataset.hl === targetId) return true;
      if (m.dataset.hlIds) {
        return m.dataset.hlIds.split(",").includes(targetId);
      }
      return false;
    });
    if (match) {
      probedJumpRef.current = null;
      consumePendingHighlightScroll();
      match.scrollIntoView?.({ behavior: "smooth", block: "center" });
      match.classList.remove("hl-mark-pulse");
      // Force reflow so re-clicking the same highlight re-triggers the pulse.
      void match.offsetWidth;
      match.classList.add("hl-mark-pulse");
      const tm = window.setTimeout(
        () => match.classList.remove("hl-mark-pulse"),
        1400,
      );
      return () => window.clearTimeout(tm);
    }

    const probed = probedJumpRef.current;
    if (probed && probed.nonce === pendingHighlightScroll.nonce) {
      if (probed.bodyVersion === bodyVersion) return;
      probedJumpRef.current = null;
      consumePendingHighlightScroll();
      onToast?.(t("highlights.jumpNotFound"));
      return;
    }

    const targetHl = visibleHighlights.find(
      (h) => h.id === pendingHighlightScroll.highlightId,
    );
    if (targetHl && onProbeHighlightVariant?.(targetHl)) {
      probedJumpRef.current = {
        nonce: pendingHighlightScroll.nonce,
        bodyVersion,
      };
      return;
    }

    probedJumpRef.current = null;
    consumePendingHighlightScroll();
    onToast?.(t("highlights.jumpNotFound"));
  }, [
    articleId,
    bodyRef,
    bodyVersion,
    bodyMountVersion,
    loadedArticleId,
    visibleHighlights,
    pendingHighlightScroll,
    consumePendingHighlightScroll,
    onProbeHighlightVariant,
    onToast,
    t,
  ]);

  // Show the colour toolbar when the user finishes a pointer or keyboard selection in the body.
  const inspectBodySelection = useCallback(() => {
    const el = bodyRef.current;
    if (!el) {
      pendingRef.current = null;
      setToolbar(null);
      return;
    }
    const sel = selectionAnchor(el);
    if (!sel) {
      pendingRef.current = null;
      setToolbar(null);
      return;
    }
    pendingRef.current = sel;
    const range = window.getSelection()?.getRangeAt(0);
    const rect = range?.getBoundingClientRect();
    if (rect) {
      setToolbar({ x: rect.left + rect.width / 2, y: rect.top });
    }
  }, [bodyRef]);

  const clearBodySelection = useCallback(() => {
    pendingRef.current = null;
    setToolbar(null);
  }, []);

  useTextSelectionTrigger({
    containerRef: bodyRef,
    onSelect: inspectBodySelection,
    onClear: clearBodySelection,
    mountKey: bodyMountVersion,
    enabled: bodyMountVersion !== undefined,
  });

  useEffect(() => {
    void bodyMountVersion;
    if (!bodyRef.current) {
      pendingRef.current = null;
      setToolbar(null);
      setLookupState(null);
    }
  }, [bodyRef, bodyMountVersion]);

  // Clicking or activating (Enter/Space) an existing highlight <mark> opens its edit popover.
  useEffect(() => {
    void bodyMountVersion;
    const el = bodyRef.current;
    if (!el) {
      setEditing(null);
      return;
    }
    const openMarkPopover = (mark: Element) => {
      const elMark = mark as HTMLElement;
      const rawIds = elMark.dataset.hlIds
        ? elMark.dataset.hlIds.split(",").map(Number)
        : [Number(elMark.dataset.hl)];
      const groupIds: number[] = [];
      for (const id of rawIds) {
        if (
          Number.isFinite(id) &&
          !groupIds.includes(id) &&
          visibleHighlights.some((h) => h.id === id)
        ) {
          groupIds.push(id);
        }
      }
      if (groupIds.length === 0) return;
      // When a merged mark carries a note badge from a non-primary member,
      // open the first noted member by default while still exposing all peers.
      const initialId =
        groupIds.find((id) =>
          visibleHighlights.find((h) => h.id === id)?.note.trim(),
        ) ?? groupIds[0];
      const r = mark.getBoundingClientRect();
      setEditing({ hlId: initialId, groupIds, x: r.left, y: r.bottom + 6 });
    };
    const onClick = (e: MouseEvent) => {
      const mark = (e.target as HTMLElement).closest("mark[data-hl]");
      if (!mark) return;
      e.preventDefault();
      e.stopPropagation();
      openMarkPopover(mark);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (e.key !== "Enter" && e.key !== " ") return;
      const target = e.target as HTMLElement | null;
      const mark = target?.closest("mark[data-hl]");
      if (!mark) return;
      e.preventDefault();
      e.stopPropagation();
      openMarkPopover(mark);
    };
    el.addEventListener("click", onClick, true);
    el.addEventListener("keydown", onKeyDown, true);
    return () => {
      el.removeEventListener("click", onClick, true);
      el.removeEventListener("keydown", onKeyDown, true);
    };
  }, [bodyRef, visibleHighlights, bodyMountVersion]);

  const createHighlight = async (color: string) => {
    const el = bodyRef.current;
    const pending = pendingRef.current;
    if (!el || !pending) return;
    const ctx = captureContext(
      plainText(el),
      pending.textOffset,
      pending.textOffset + pending.quote.length,
    );
    try {
      await api.createHighlight({
        articleId,
        quote: pending.quote,
        prefix: ctx.prefix,
        suffix: ctx.suffix,
        textOffset: pending.textOffset,
        color,
        note: "",
      });
      window.getSelection()?.removeAllRanges();
      setToolbar(null);
      pendingRef.current = null;
      reload();
      bumpHighlights();
    } catch (e) {
      reportError(e);
    }
  };

  // Deleting a highlight runs behind an Undo window: it leaves the overlay at
  // once, but is only removed from the database ~6s later unless the user
  // takes it back. A snapshot is kept so Undo can restore it in reading order.
  const deleteHighlight = (hl: Highlight) => {
    withUndo({
      text: t("highlights.deleted"),
      apply: () => setHighlights((prev) => prev.filter((h) => h.id !== hl.id)),
      commit: () => {
        api
          .deleteHighlight(hl.id)
          .then(() => bumpHighlights())
          .catch(reportError);
      },
      revert: () => {
        if (
          !mountedRef.current ||
          activeArticleIdRef.current !== hl.articleId
        ) {
          return;
        }
        setHighlights((prev) => {
          if (prev.some((h) => h.id === hl.id)) return prev;
          return [...prev, hl].sort((a, b) => a.textOffset - b.textOffset);
        });
      },
    });
  };

  const buildArticleMarkdown = () => {
    const items: HighlightWithArticle[] = visibleHighlights.map((h) => ({
      ...h,
      articleTitle,
      articleUrl,
      feedId: 0,
      feedTitle,
      publishedAt,
    }));
    return formatHighlightsMarkdown(items, {
      title: articleTitle || undefined,
      singleArticle: true,
    });
  };

  const runExport = async (fn: () => Promise<void>) => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    try {
      await fn();
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  };

  const handleCopyArticleHighlights = async () => {
    setExportOpen(false);
    await runExport(async () => {
      try {
        await navigator.clipboard.writeText(buildArticleMarkdown());
        onToast?.(
          t("highlights.exportCopied", { count: visibleHighlights.length }),
        );
      } catch (e) {
        reportError(e);
      }
    });
  };

  const handleSaveArticleHighlights = async () => {
    setExportOpen(false);
    await runExport(async () => {
      try {
        const saved = await saveTextFile(
          buildArticleMarkdown(),
          defaultHighlightsFilename({ articleTitle }),
          "Markdown",
          ["md"],
        );
        if (saved) {
          onToast?.(
            t("highlights.exportSaved", { count: visibleHighlights.length }),
          );
        }
      } catch (e) {
        reportError(e);
      }
    });
  };

  const handleObsidianArticleHighlights = async () => {
    setExportOpen(false);
    if (!obsidianVaultPath) {
      onToast?.(t("highlights.obsidianNoVault"));
      return;
    }
    await runExport(async () => {
      try {
        const file = await api.exportHighlightsObsidian(
          obsidianVaultPath,
          defaultHighlightsFilename({ articleTitle }),
          buildArticleMarkdown(),
        );
        onToast?.(
          t("highlights.exportObsidianDone", {
            count: visibleHighlights.length,
            file,
          }),
        );
      } catch (e) {
        reportError(e);
      }
    });
  };

  const notionReady = isNotionExportReady(notionCfg);
  const siyuanReady = isSiyuanExportReady(siyuanCfg);

  const exportNoteTitle = articleTitle
    ? t("highlights.exportNoteTitle", { title: articleTitle })
    : t("highlights.exportFallbackTitle");

  const handleNotionArticleHighlights = async () => {
    setExportOpen(false);
    await runExport(async () => {
      await exportHighlightsToNotion({
        config: notionCfg,
        title: exportNoteTitle,
        content: buildArticleMarkdown(),
        count: visibleHighlights.length,
        url: articleUrl,
        t,
        onToast,
        onError: reportError,
      });
    });
  };

  const handleSiyuanArticleHighlights = async () => {
    setExportOpen(false);
    await runExport(async () => {
      await exportHighlightsToSiYuan({
        config: siyuanCfg,
        title: exportNoteTitle,
        content: buildArticleMarkdown(),
        count: visibleHighlights.length,
        t,
        onToast,
        onError: reportError,
      });
    });
  };

  const askAiSelection = () => {
    const pending = pendingRef.current;
    if (!pending?.quote.trim()) return;
    useUi
      .getState()
      .askAiAboutSelection(articleId, articleTitle, pending.quote.trim());
    window.getSelection()?.removeAllRanges();
    setToolbar(null);
    pendingRef.current = null;
  };

  const openSelectionLookup = (mode: LookupMode) => {
    const pending = pendingRef.current;
    if (!pending?.quote.trim()) return;
    const pos = toolbar ?? { x: window.innerWidth / 2, y: 120 };
    setLookupState({
      quote: pending.quote.trim(),
      rawQuote: pending.quote,
      textOffset: pending.textOffset,
      pos,
      initialMode: mode,
    });
    window.getSelection()?.removeAllRanges();
    setToolbar(null);
    pendingRef.current = null;
  };

  const saveLookupAsNote = async (mode: LookupMode, result: string) => {
    if (!lookupState || !result.trim()) return;
    const formatted = formatLookupNote(mode, result, i18n.language);
    const existing = visibleHighlights.find(
      (h) =>
        h.textOffset === lookupState.textOffset &&
        h.quote === lookupState.rawQuote,
    );
    try {
      if (existing) {
        const merged = existing.note.trim()
          ? `${existing.note.trim()}\n\n${formatted}`
          : formatted;
        await api.updateHighlightNote(existing.id, merged);
      } else {
        const el = bodyRef.current;
        const ctx = el
          ? captureContext(
              plainText(el),
              lookupState.textOffset,
              lookupState.textOffset + lookupState.rawQuote.length,
            )
          : { prefix: "", suffix: "" };
        await api.createHighlight({
          articleId,
          quote: lookupState.rawQuote,
          prefix: ctx.prefix,
          suffix: ctx.suffix,
          textOffset: lookupState.textOffset,
          color: "yellow",
          note: formatted,
        });
      }
      reload();
      bumpHighlights();
      onToast?.(lookupCopy.savedAsNote);
    } catch (e) {
      reportError(e);
      throw e;
    }
  };

  const continueLookupInChat = () => {
    if (!lookupState?.quote.trim()) return;
    useUi
      .getState()
      .askAiAboutSelection(articleId, articleTitle, lookupState.quote);
    setLookupState(null);
  };

  const muteSelection = () => {
    const pending = pendingRef.current;
    if (!pending?.quote.trim() || !onMutePhrase) return;
    const pos = toolbar ?? { x: window.innerWidth / 2, y: 120 };
    onMutePhrase(pending.quote.trim(), pos);
    window.getSelection()?.removeAllRanges();
    setToolbar(null);
    pendingRef.current = null;
  };

  const openSelectionPoster = () => {
    const pending = pendingRef.current;
    if (!pending?.quote.trim()) return;
    setPosterInput({
      quote: pending.quote.trim(),
      articleTitle,
      feedTitle,
      publishedAt,
    });
    window.getSelection()?.removeAllRanges();
    setToolbar(null);
    pendingRef.current = null;
  };

  return (
    <>
      {visibleHighlights.length > 0 && (
        <div className="hl-export-wrap" ref={exportWrapRef}>
          <button
            type="button"
            className={`tb-btn${exportOpen ? " on" : ""}`}
            title={t("highlights.exportArticleTitle", {
              count: visibleHighlights.length,
            })}
            aria-label={t("highlights.exportArticleTitle", {
              count: visibleHighlights.length,
            })}
            aria-expanded={exportOpen}
            aria-haspopup="menu"
            disabled={exporting}
            onClick={() => setExportOpen((o) => !o)}
          >
            <Icon name="highlighter" size={16} />
          </button>
          {exportOpen && (
            <div
              className="ctx-menu hl-export-menu"
              data-papr-overlay="menu"
              role="menu"
              aria-label={t("highlights.exportMenuLabel")}
            >
              <div className="hl-export-head">
                {t("highlights.exportCount", {
                  count: visibleHighlights.length,
                })}
              </div>
              <button
                type="button"
                className="ctx-item"
                role="menuitem"
                onClick={() => void handleCopyArticleHighlights()}
              >
                <Icon name="copy" size={13} />
                <span>{t("highlights.exportCopy")}</span>
              </button>
              <button
                type="button"
                className="ctx-item"
                role="menuitem"
                onClick={() => void handleSaveArticleHighlights()}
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
                onClick={() => void handleObsidianArticleHighlights()}
              >
                <Icon name="gem" size={13} />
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
                onClick={() => void handleNotionArticleHighlights()}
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
                onClick={() => void handleSiyuanArticleHighlights()}
              >
                <Icon name="siyuan" size={13} />
                <span>{t("highlights.exportSiyuan")}</span>
              </button>
            </div>
          )}
        </div>
      )}
      {toolbar && (
        <SelectionToolbar
          pos={toolbar}
          onPick={createHighlight}
          onTranslate={() => openSelectionLookup("translate")}
          onExplain={() => openSelectionLookup("explain")}
          onAskAi={askAiSelection}
          onQuotePoster={openSelectionPoster}
          onMute={onMutePhrase ? muteSelection : undefined}
          onDismiss={() => setToolbar(null)}
        />
      )}
      {lookupState && (
        <SelectionLookupPopover
          key={`${articleId}:${lookupState.textOffset}:${lookupState.quote}`}
          articleId={articleId}
          articleTitle={articleTitle}
          quote={lookupState.quote}
          anchorPos={lookupState.pos}
          initialMode={lookupState.initialMode}
          onClose={() => setLookupState(null)}
          onSaveAsNote={saveLookupAsNote}
          onContinueInChat={continueLookupInChat}
        />
      )}
      {editingHl && editing && (
        <HighlightPopover
          key={editingHl.id}
          hl={editingHl}
          group={editingGroup}
          x={editing.x}
          y={editing.y}
          onSelect={(id) =>
            setEditing((prev) => (prev ? { ...prev, hlId: id } : null))
          }
          onClose={() => setEditing(null)}
          onChanged={() => {
            reload();
            bumpHighlights();
          }}
          onDelete={deleteHighlight}
          onQuotePoster={(quote, note) => {
            setEditing(null);
            setPosterInput({
              quote,
              note,
              articleTitle,
              feedTitle,
              publishedAt,
            });
          }}
        />
      )}
      {posterInput && (
        <Suspense fallback={null}>
          <QuotePosterModal
            input={posterInput}
            onClose={() => setPosterInput(null)}
          />
        </Suspense>
      )}
    </>
  );
}

/* ── floating colour toolbar ─────────────────────────────────── */
function SelectionToolbar({
  pos,
  onPick,
  onTranslate,
  onExplain,
  onAskAi,
  onQuotePoster,
  onMute,
  onDismiss,
}: {
  pos: ToolbarPos;
  onPick: (color: string) => void;
  onTranslate: () => void;
  onExplain: () => void;
  onAskAi: () => void;
  onQuotePoster: () => void;
  onMute?: () => void;
  onDismiss: () => void;
}) {
  const { t, i18n } = useTranslation();
  const lookupCopy = useMemo(
    () => getSelectionLookupCopy(i18n.language),
    [i18n.language],
  );
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: pos.x, top: pos.y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // X is a plain two-sided viewport clamp; Y keeps its custom flip-below
    // behaviour (the toolbar prefers to sit above the selection).
    const left = clampAxis(pos.x - r.width / 2, r.width, window.innerWidth, 8);
    let top = pos.y - r.height - 8;
    if (top < 8) top = pos.y + 22; // flip below the selection if clipped
    setPlace({ left, top });
  }, [pos]);

  // A scroll or an outside click ends the selection toolbar.
  useEffect(() => {
    const unregisterEscape = registerOverlayEscape(onDismiss);
    const onScroll = () => onDismiss();
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      unregisterEscape();
    };
  }, [onDismiss]);

  return (
    <div
      ref={ref}
      className="hl-toolbar"
      data-papr-overlay="popover"
      role="toolbar"
      aria-label={t("highlights.toolbarLabel")}
      style={{ left: place.left, top: place.top }}
      // Keep the text selection alive while the toolbar is clicked.
      onMouseDown={(e) => e.preventDefault()}
    >
      {HIGHLIGHT_COLORS.map((c) => (
        <button
          type="button"
          key={c.key}
          className="hl-swatch"
          style={{ background: c.swatch }}
          title={t(`highlights.color.${c.key}`)}
          aria-label={t(`highlights.color.${c.key}`)}
          onClick={() => onPick(c.key)}
        />
      ))}
      <span className="hl-toolbar-sep" aria-hidden="true" />
      <button
        type="button"
        className="hl-ask-btn"
        title={lookupCopy.toolbarTranslate}
        aria-label={lookupCopy.toolbarTranslate}
        onClick={onTranslate}
      >
        <Icon name="globe" size={12} />
        <span>{lookupCopy.toolbarTranslate}</span>
      </button>
      <button
        type="button"
        className="hl-ask-btn"
        title={lookupCopy.toolbarExplain}
        aria-label={lookupCopy.toolbarExplain}
        onClick={onExplain}
      >
        <Icon name="book-open" size={12} />
        <span>{lookupCopy.toolbarExplain}</span>
      </button>
      <button
        type="button"
        className="hl-ask-btn"
        title={t("reader.ctxAskAi")}
        aria-label={t("reader.ctxAskAi")}
        onClick={onAskAi}
      >
        <Icon name="sparkle" size={12} />
        <span>{t("reader.ctxAskAi")}</span>
      </button>
      <button
        type="button"
        className="hl-ask-btn"
        title={t("quotePoster.openAction")}
        aria-label={t("quotePoster.openAction")}
        onClick={onQuotePoster}
      >
        <Icon name="image" size={12} />
        <span>{t("quotePoster.openAction")}</span>
      </button>
      {onMute && (
        <button
          type="button"
          className="hl-ask-btn"
          title={t("reader.ctxMutePhrase")}
          aria-label={t("reader.ctxMutePhrase")}
          onClick={onMute}
        >
          <Icon name="mute" size={12} />
          <span>{t("reader.ctxMutePhrase")}</span>
        </button>
      )}
    </div>
  );
}

/* ── existing-highlight edit popover ─────────────────────────── */
function HighlightPopover({
  hl,
  group,
  x,
  y,
  onSelect,
  onClose,
  onChanged,
  onDelete,
  onQuotePoster,
}: {
  hl: Highlight;
  group: Highlight[];
  x: number;
  y: number;
  onSelect: (id: number) => void;
  onClose: () => void;
  onChanged: () => void;
  onDelete: (hl: Highlight) => void;
  onQuotePoster: (quote: string, note: string) => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState(hl.note);
  // Latest note, read by the once-bound outside-click handler so the listener
  // need not re-subscribe on every keystroke.
  const noteRef = useRef(note);
  noteRef.current = note;
  const [place, setPlace] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // X is a plain two-sided viewport clamp; Y keeps its custom flip-above
    // behaviour (when the popover would overflow the bottom it jumps above
    // the anchor instead of merely being pulled back).
    const left = clampAxis(x, r.width, window.innerWidth, 8);
    let top = y;
    if (top + r.height > window.innerHeight - 8) top = y - r.height - 28;
    setPlace({ left, top: Math.max(8, top) });
  }, [x, y]);

  const saveNoteOnly = async (): Promise<boolean> => {
    const current = noteRef.current;
    if (current !== hl.note) {
      try {
        await api.updateHighlightNote(hl.id, current);
        onChanged();
      } catch (e) {
        reportError(e);
        return false;
      }
    }
    return true;
  };

  const save = async () => {
    await saveNoteOnly();
    onClose();
  };

  useOverlaySurface({
    ref,
    onClose,
    onOutsideClick: () => void save(),
    dismissOnOutsideClick: true,
  });

  const switchMember = async (id: number) => {
    if (id === hl.id) return;
    if (!(await saveNoteOnly())) return;
    onSelect(id);
  };

  const recolor = async (color: string) => {
    try {
      await api.setHighlightColor(hl.id, color);
      onChanged();
    } catch (e) {
      reportError(e);
    }
  };

  // The delete itself — including its Undo window — is owned by the parent;
  // here we just hand off the highlight and dismiss the popover.
  const remove = () => {
    onDelete(hl);
    onClose();
  };

  return (
    <div
      ref={ref}
      className="hl-popover"
      data-papr-overlay="popover"
      role="dialog"
      aria-label={t("highlights.editTitle")}
      style={{ left: place.left, top: place.top }}
    >
      {group.length > 1 && (
        <div
          className="hl-group-tabs"
          role="tablist"
          aria-label={t("highlights.editTitle")}
        >
          {group.map((item) => {
            const swatch = (
              HIGHLIGHT_COLORS.find((c) => c.key === item.color) ??
              HIGHLIGHT_COLORS[0]
            ).swatch;
            const hasNote = item.note.trim().length > 0;
            const label =
              item.quote.length > 18
                ? `${item.quote.slice(0, 18)}…`
                : item.quote;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={item.id === hl.id}
                data-has-note={hasNote ? "1" : undefined}
                className={`hl-group-tab${item.id === hl.id ? " active" : ""}`}
                title={item.quote}
                onClick={() => void switchMember(item.id)}
              >
                <span
                  className="hl-group-tab-dot"
                  style={{ background: swatch }}
                  aria-hidden="true"
                />
                <span className="hl-group-tab-label">{label}</span>
                {hasNote && (
                  <span className="hl-group-tab-note" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>
      )}
      <blockquote className="hl-quote">{hl.quote}</blockquote>
      <div className="hl-swatch-row">
        {HIGHLIGHT_COLORS.map((c) => (
          <button
            type="button"
            key={c.key}
            className={`hl-swatch ${hl.color === c.key ? "active" : ""}`}
            style={{ background: c.swatch }}
            title={t(`highlights.color.${c.key}`)}
            aria-label={t(`highlights.color.${c.key}`)}
            onClick={() => recolor(c.key)}
          />
        ))}
      </div>
      <textarea
        className="hl-note-input"
        aria-label={t("highlights.notePlaceholder")}
        placeholder={t("highlights.notePlaceholder")}
        value={note}
        // biome-ignore lint/a11y/noAutofocus: intentional focus management for dialog input
        autoFocus
        onChange={(e) => setNote(e.target.value)}
      />
      <div className="hl-popover-actions">
        <button type="button" className="s-btn danger" onClick={remove}>
          <Icon name="trash" size={12} /> {t("common.delete")}
        </button>
        <button
          type="button"
          className="s-btn"
          title={t("quotePoster.openAction")}
          aria-label={t("quotePoster.openAction")}
          onClick={() => {
            void saveNoteOnly().then((ok) => {
              if (ok) onQuotePoster(hl.quote, noteRef.current);
            });
          }}
        >
          <Icon name="image" size={12} /> {t("quotePoster.openAction")}
        </button>
        <button type="button" className="s-btn primary" onClick={save}>
          {t("common.done")}
        </button>
      </div>
    </div>
  );
}

// Global Highlights library view — Editorial Quiet hub for reviewing,
// filtering, editing, and exporting reading highlights & notes.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { HIGHLIGHT_COLORS } from "../lib/highlightColors";
import {
  defaultHighlightsFilename,
  filterHighlights,
  formatHighlightsMarkdown,
  groupHighlightsByArticle,
} from "../lib/highlightExport";
import { isComposingKey } from "../lib/ime";
import { parseIntegrations } from "../lib/integrations";
import { registerOverlayEscape } from "../lib/overlay";
import { isMac } from "../lib/platform";
import { saveTextFile } from "../lib/save";
import { useUi } from "../store";
import { reportError, withUndo } from "../toast";
import type { HighlightWithArticle } from "../types";
import Icon from "./Icon";
import { ListSkeleton, StateView } from "./StateView";

type GroupMode = "recent" | "article";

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

export default function HighlightsView({ onToast }: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const openHighlight = useUi((s) => s.openHighlight);
  const bumpHighlights = useUi((s) => s.bumpHighlights);
  const highlightsRevision = useUi((s) => s.highlightsRevision);
  const selectedArticleId = useUi((s) => s.selectedArticleId);
  const pendingDeletedIds = useUi((s) => s.pendingDeletedHighlightIds);
  const setHighlightPendingDelete = useUi((s) => s.setHighlightPendingDelete);

  const [groupMode, setGroupMode] = useState<GroupMode>("recent");
  const [query, setQuery] = useState("");
  const [colorFilter, setColorFilter] = useState<string | null>(null);
  const [feedFilter, setFeedFilter] = useState<number | null>(null);
  const [notesOnly, setNotesOnly] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [activeHighlightId, setActiveHighlightId] = useState<number | null>(
    null,
  );
  const [editingId, setEditingId] = useState<number | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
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
  const notionReady = Boolean(
    notionCfg.token?.trim() && notionCfg.databaseId?.trim(),
  );
  const siyuanReady = Boolean(
    siyuanCfg.token?.trim() && siyuanCfg.notebookId?.trim(),
  );

  // Refetch when highlights are mutated from Reader's HighlightLayer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional revision trigger
  useEffect(() => {
    if (highlightsRevision === 0) return;
    void qc.invalidateQueries({ queryKey: ["all-highlights"] });
    void qc.invalidateQueries({ queryKey: ["counts"] });
  }, [highlightsRevision, qc]);

  // Dismiss export dropdown on outside click or Escape.
  useEffect(() => {
    if (!exportOpen) return;
    const unregisterEscape = registerOverlayEscape(() => setExportOpen(false));
    const onDown = (e: MouseEvent) => {
      if (!exportWrapRef.current?.contains(e.target as Node)) {
        setExportOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
      unregisterEscape();
    };
  }, [exportOpen]);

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
        query,
        color: colorFilter,
        feedId: feedFilter,
        notesOnly,
      }),
    [allItems, query, colorFilter, feedFilter, notesOnly],
  );

  const grouped = useMemo(
    () => (groupMode === "article" ? groupHighlightsByArticle(filtered) : []),
    [groupMode, filtered],
  );

  const hasFilters = Boolean(
    query.trim() || colorFilter !== null || feedFilter !== null || notesOnly,
  );

  // Items targeted by Export: explicitly selected subset (intersected with
  // currently visible items), or all currently filtered items when none selected.
  const exportTargets = useMemo(() => {
    if (selectedIds.size === 0) return filtered;
    const picked = filtered.filter((h) => selectedIds.has(h.id));
    return picked.length > 0 ? picked : filtered;
  }, [filtered, selectedIds]);

  const selectedVisibleCount = useMemo(
    () => filtered.filter((h) => selectedIds.has(h.id)).length,
    [filtered, selectedIds],
  );

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const clearFilters = () => {
    setQuery("");
    setColorFilter(null);
    setFeedFilter(null);
    setNotesOnly(false);
  };

  const handleOpen = (hl: HighlightWithArticle) => {
    setActiveHighlightId(hl.id);
    openHighlight(hl.articleId, hl.id);
  };

  const startEditNote = (hl: HighlightWithArticle) => {
    setEditingId(hl.id);
    setDraftNote(hl.note);
  };

  const commitNote = async (hl: HighlightWithArticle) => {
    const nextNote = draftNote;
    setEditingId(null);
    if (nextNote === hl.note) return;
    try {
      await api.updateHighlightNote(hl.id, nextNote);
      qc.setQueryData<HighlightWithArticle[]>(["all-highlights"], (prev) =>
        prev?.map((item) =>
          item.id === hl.id ? { ...item, note: nextNote } : item,
        ),
      );
      bumpHighlights();
    } catch (e) {
      reportError(e);
    }
  };

  const handleColorChange = async (hl: HighlightWithArticle, color: string) => {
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
  };

  const handleDelete = (hl: HighlightWithArticle) => {
    if (editingId === hl.id) setEditingId(null);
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
  };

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
    if (!notionReady || !notionCfg.token || !notionCfg.databaseId) {
      onToast(t("highlights.notionNotConfigured"));
      return;
    }
    setExporting(true);
    try {
      const md = formatHighlightsMarkdown(exportTargets);
      const outcome = await api.exportHighlightsNotion({
        token: notionCfg.token,
        databaseId: notionCfg.databaseId,
        title: defaultHighlightsFilename().replace(/\.md$/i, ""),
        content: md,
        fieldMapping: notionCfg.fieldMapping as
          | Record<string, string | undefined>
          | undefined,
      });
      onToast(
        outcome.url
          ? t("highlights.exportNotionDoneWithLink", {
              count: exportTargets.length,
              url: outcome.url,
            })
          : t("highlights.exportNotionDone", { count: exportTargets.length }),
      );
    } catch (e) {
      reportError(e);
    } finally {
      setExporting(false);
    }
  };

  const handleExportSiyuan = async () => {
    if (exportTargets.length === 0) return;
    setExportOpen(false);
    if (!siyuanReady || !siyuanCfg.token || !siyuanCfg.notebookId) {
      onToast(t("highlights.siyuanNotConfigured"));
      return;
    }
    setExporting(true);
    try {
      const md = formatHighlightsMarkdown(exportTargets);
      const docPath = await api.exportHighlightsSiyuan({
        endpoint: siyuanCfg.endpoint ?? null,
        token: siyuanCfg.token,
        notebookId: siyuanCfg.notebookId,
        folderPath: siyuanCfg.folderPath ?? null,
        title: defaultHighlightsFilename().replace(/\.md$/i, ""),
        content: md,
      });
      onToast(
        t("highlights.exportSiyuanDone", {
          count: exportTargets.length,
          path: docPath,
        }),
      );
    } catch (e) {
      reportError(e);
    } finally {
      setExporting(false);
    }
  };

  const renderItem = (hl: HighlightWithArticle, hideArticleMeta: boolean) => {
    const isActive =
      activeHighlightId === hl.id ||
      (activeHighlightId === null && selectedArticleId === hl.articleId);
    const isSelected = selectedIds.has(hl.id);
    const isEditing = editingId === hl.id;
    const swatch = (
      HIGHLIGHT_COLORS.find((c) => c.key === hl.color) ?? HIGHLIGHT_COLORS[0]
    ).swatch;

    return (
      <article
        key={hl.id}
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
              onChange={() => toggleSelect(hl.id)}
              aria-label={t("highlights.selectForExport")}
            />
          </label>
          <button
            type="button"
            className="hl-lib-open-btn"
            onClick={() => handleOpen(hl)}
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
              placeholder={t("highlights.notePlaceholder")}
              value={draftNote}
              // biome-ignore lint/a11y/noAutofocus: focus note field when user clicks edit
              autoFocus
              onChange={(e) => setDraftNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !isComposingKey(e.nativeEvent)) {
                  e.stopPropagation();
                  setEditingId(null);
                } else if (
                  e.key === "Enter" &&
                  (e.metaKey || e.ctrlKey) &&
                  !isComposingKey(e.nativeEvent)
                ) {
                  e.preventDefault();
                  void commitNote(hl);
                }
              }}
              onBlur={() => void commitNote(hl)}
            />
            <div className="hl-lib-note-editor-hint">
              <span>{t("highlights.noteSaveHint")}</span>
            </div>
          </div>
        ) : hl.note.trim() ? (
          <button
            type="button"
            className="hl-lib-note"
            onClick={() => startEditNote(hl)}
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
              onClick={() => handleOpen(hl)}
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
              </span>
            </button>
          )}
          {hideArticleMeta && (
            <span className="hl-lib-meta-mono">{formatDate(hl.createdAt)}</span>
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
                  onClick={() => void handleColorChange(hl, c.key)}
                />
              ))}
            </fieldset>
            <button
              type="button"
              className="hl-lib-icon-btn"
              onClick={() => startEditNote(hl)}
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
              className="hl-lib-icon-btn danger"
              onClick={() => handleDelete(hl)}
              title={t("common.delete")}
              aria-label={t("common.delete")}
            >
              <Icon name="trash" size={12} />
            </button>
          </div>
        </div>
      </article>
    );
  };

  return (
    <section
      className="list-pane highlights-pane"
      aria-label={t("smart.highlights")}
    >
      <div className={`list-head highlights-head${isMac ? " is-mac" : ""}`}>
        <div className="list-head-row">
          <h2 className="list-title">
            <span className="list-title-text">{t("smart.highlights")}</span>
          </h2>
          <span className="hl-lib-count">
            {filtered.length}
            {hasFilters ? ` / ${allItems.length}` : ""}
          </span>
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
                {selectedVisibleCount > 0
                  ? t("highlights.exportSelected", {
                      count: selectedVisibleCount,
                    })
                  : t("highlights.exportCount", {
                      count: exportTargets.length,
                    })}
              </span>
            </button>
            {exportOpen && (
              <div
                className="ctx-menu hl-export-menu"
                data-papr-overlay="menu"
                role="menu"
                aria-label={t("highlights.exportMenuLabel")}
              >
                <div className="hl-export-head">
                  {t("highlights.exportCount", { count: exportTargets.length })}
                </div>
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
              </div>
            )}
          </div>
        </div>

        <div className="hl-lib-search-row">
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
          </fieldset>
        </div>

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

        {selectedVisibleCount > 0 && (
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

      <div className="list-scroll highlights-scroll">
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
        ) : groupMode === "article" ? (
          <div className="hl-lib-groups">
            {grouped.map((group) => (
              <div key={group.articleId} className="hl-lib-group">
                <button
                  type="button"
                  className="hl-lib-group-head"
                  onClick={() => handleOpen(group.highlights[0])}
                >
                  <span className="hl-lib-group-title">
                    {group.articleTitle || t("highlights.untitledArticle")}
                  </span>
                  <span className="hl-lib-meta-mono">
                    {group.feedTitle && <span>{group.feedTitle}</span>}
                    {group.feedTitle && <span aria-hidden="true">·</span>}
                    <span>{group.highlights.length}</span>
                  </span>
                </button>
                <div className="hl-lib-group-items">
                  {group.highlights.map((hl) => renderItem(hl, true))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="hl-lib-list">
            {filtered.map((hl) => renderItem(hl, false))}
          </div>
        )}
      </div>
    </section>
  );
}

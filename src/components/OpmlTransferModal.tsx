import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { isExportableFeed } from "../lib/opml";
import { registerOverlayEscape } from "../lib/overlay";
import type { Feed, Folder, OpmlImportSelection, OpmlPreview } from "../types";
import Icon from "./Icon";
import "./OpmlTransferModal.css";

export interface OpmlTransferModalProps {
  mode: "import" | "export";
  /** Optional OPML filename displayed in the import modal subtitle. */
  fileName?: string;
  /** Parsed OPML preview data for `mode="import"`. */
  preview?: OpmlPreview;
  /** Local feeds for `mode="export"`. */
  feeds?: Feed[];
  /** Local folders for `mode="export"`. */
  folders?: Folder[];
  /** Disables submit/cancel actions while an import or export is in flight. */
  busy?: boolean;
  onClose: () => void;
  onConfirmImport?: (items: OpmlImportSelection[]) => void | Promise<void>;
  onConfirmExport?: (feedIds: number[]) => void | Promise<void>;
}

interface TreeItem {
  key: string;
  title: string;
  url: string;
  displayUrl: string;
  disabled: boolean;
  importPayload?: OpmlImportSelection;
  exportFeedId?: number;
}

interface TreeGroup {
  key: string;
  label: string;
  isUngrouped: boolean;
  items: TreeItem[];
}

function compactDisplayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.replace(/^www\./i, "");
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${host}${path}${parsed.search}`;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "");
  }
}

function monogramFor(title: string): string {
  const ch = title.trim().charAt(0);
  return ch ? ch.toUpperCase() : "R";
}

function buildFolderPathLabel(
  folderId: number | null,
  folderById: Map<number, Folder>,
): string | null {
  if (folderId == null) return null;
  const parts: string[] = [];
  const visited = new Set<number>();
  let curr: number | null | undefined = folderId;
  while (curr != null && !visited.has(curr)) {
    visited.add(curr);
    const folder = folderById.get(curr);
    if (!folder) break;
    const name = folder.name.trim();
    if (name) parts.push(name);
    curr = folder.parentId ?? null;
  }
  parts.reverse();
  return parts.length > 0 ? parts.join(" / ") : null;
}

function getCopy(lang: string) {
  const lower = lang.toLowerCase();
  if (lower.startsWith("zh")) {
    return {
      importTitle: "导入 OPML 预览",
      exportTitle: "选择导出 OPML",
      importSummary: (groups: number, total: number, existing: number) =>
        `共发现 ${groups} 个分组、${total} 个订阅源（其中 ${existing} 个已订阅）`,
      exportSummary: (groups: number, total: number) =>
        `共 ${groups} 个分组、${total} 个订阅源，勾选需要导出的分组或订阅源`,
      closeLabel: "关闭",
      searchPlaceholder: "筛选分组或订阅源...",
      searchAriaLabel: "筛选分组或订阅源",
      selectAllNew: "全选新增",
      selectAll: "全选",
      deselectAll: "取消全选",
      selectMatching: "全选筛选结果",
      deselectMatching: "取消筛选结果",
      ungrouped: "未分组",
      subscribedBadge: "已订阅",
      folderNewCount: (selected: number, total: number) =>
        `(${selected}/${total} 新增)`,
      folderExportCount: (selected: number, total: number) =>
        `(${selected}/${total})`,
      emptySearch: "未找到匹配的分组或订阅源",
      emptyFeeds: "没有可选择的订阅源",
      selectedImportCount: (n: number) => `已选择 ${n} 个新订阅源`,
      selectedExportCount: (n: number) => `已选择 ${n} 个订阅源`,
      cancel: "取消",
      confirmImport: (n: number, busy: boolean) =>
        busy ? "正在导入..." : `导入所选 (${n})`,
      confirmExport: (n: number, busy: boolean) =>
        busy ? "正在导出..." : `导出所选 (${n})`,
      toggleFolder: (name: string) => `展开或折叠分组 ${name}`,
      selectFolder: (name: string) => `选择分组 ${name}`,
    };
  }
  if (lower.startsWith("ja")) {
    return {
      importTitle: "OPML インポートプレビュー",
      exportTitle: "OPML エクスポート",
      importSummary: (groups: number, total: number, existing: number) =>
        `${groups} 件のフォルダ、${total} 件のフィードが見つかりました（${existing} 件は購読済み）`,
      exportSummary: (groups: number, total: number) =>
        `${groups} 件のフォルダ、${total} 件のフィード — エクスポートする項目を選択してください`,
      closeLabel: "閉じる",
      searchPlaceholder: "フォルダまたはフィードを絞り込み...",
      searchAriaLabel: "フォルダまたはフィードを絞り込み",
      selectAllNew: "新規をすべて選択",
      selectAll: "すべて選択",
      deselectAll: "選択をすべて解除",
      selectMatching: "一致する項目を全選択",
      deselectMatching: "一致する項目を全解除",
      ungrouped: "未分類",
      subscribedBadge: "購読済み",
      folderNewCount: (selected: number, total: number) =>
        `(${selected}/${total} 新規)`,
      folderExportCount: (selected: number, total: number) =>
        `(${selected}/${total})`,
      emptySearch: "一致するフォルダまたはフィードがありません",
      emptyFeeds: "選択可能なフィードがありません",
      selectedImportCount: (n: number) => `${n} 件の新規フィードを選択中`,
      selectedExportCount: (n: number) => `${n} 件のフィードを選択中`,
      cancel: "キャンセル",
      confirmImport: (n: number, busy: boolean) =>
        busy ? "インポート中..." : `選択をインポート (${n})`,
      confirmExport: (n: number, busy: boolean) =>
        busy ? "エクスポート中..." : `選択をエクスポート (${n})`,
      toggleFolder: (name: string) => `フォルダ ${name} を展開または折りたたむ`,
      selectFolder: (name: string) => `フォルダ ${name} を選択`,
    };
  }
  return {
    importTitle: "Import OPML Preview",
    exportTitle: "Export OPML",
    importSummary: (groups: number, total: number, existing: number) =>
      `Found ${groups} folders, ${total} feeds (${existing} already subscribed)`,
    exportSummary: (groups: number, total: number) =>
      `${groups} folders, ${total} feeds — choose what to include in your OPML export`,
    closeLabel: "Close",
    searchPlaceholder: "Filter folders or feeds...",
    searchAriaLabel: "Filter folders or feeds",
    selectAllNew: "Select all new",
    selectAll: "Select all",
    deselectAll: "Deselect all",
    selectMatching: "Select matching",
    deselectMatching: "Deselect matching",
    ungrouped: "Ungrouped",
    subscribedBadge: "Subscribed",
    folderNewCount: (selected: number, total: number) =>
      `(${selected}/${total} new)`,
    folderExportCount: (selected: number, total: number) =>
      `(${selected}/${total})`,
    emptySearch: "No matching folders or feeds",
    emptyFeeds: "No feeds available",
    selectedImportCount: (n: number) => `${n} new feeds selected`,
    selectedExportCount: (n: number) => `${n} feeds selected`,
    cancel: "Cancel",
    confirmImport: (n: number, busy: boolean) =>
      busy ? "Importing..." : `Import Selected (${n})`,
    confirmExport: (n: number, busy: boolean) =>
      busy ? "Exporting..." : `Export Selected (${n})`,
    toggleFolder: (name: string) => `Toggle folder ${name}`,
    selectFolder: (name: string) => `Select folder ${name}`,
  };
}

export default function OpmlTransferModal({
  mode,
  fileName,
  preview,
  feeds = [],
  folders = [],
  busy = false,
  onClose,
  onConfirmImport,
  onConfirmExport,
}: OpmlTransferModalProps) {
  const { i18n } = useTranslation();
  const copy = useMemo(() => getCopy(i18n.language || "en"), [i18n.language]);
  const titleId = useId();
  const windowRef = useRef<HTMLDivElement>(null);

  useFocusTrap(windowRef);
  const backdropProps = useBackdropClose(() => {
    if (!busy) onClose();
  });

  useEffect(() => {
    return registerOverlayEscape(() => {
      if (!busy) onClose();
    });
  }, [busy, onClose]);

  const groups: TreeGroup[] = useMemo(() => {
    if (mode === "import") {
      const sourceGroups = preview?.groups ?? [];
      return sourceGroups.map((g, idx) => ({
        key: g.name == null ? "__ungrouped__" : `g:${idx}:${g.name}`,
        label: g.name ?? copy.ungrouped,
        isUngrouped: g.name == null,
        items: g.items.map((item) => ({
          key: item.normalizedUrl || item.xmlUrl,
          title: item.title,
          url: item.xmlUrl,
          displayUrl: compactDisplayUrl(item.xmlUrl),
          disabled: item.alreadySubscribed,
          importPayload: {
            xmlUrl: item.xmlUrl,
            title: item.title,
            htmlUrl: item.htmlUrl,
            folderPath: item.folderPath,
          },
        })),
      }));
    }

    const folderById = new Map(folders.map((f) => [f.id, f]));
    const sortedFolders = [...folders].sort(
      (a, b) => a.position - b.position || a.name.localeCompare(b.name),
    );
    const groupOrder: Array<string | null> = [];
    const grouped = new Map<string | null, TreeItem[]>();

    for (const folder of sortedFolders) {
      const label = buildFolderPathLabel(folder.id, folderById);
      if (label && !grouped.has(label)) {
        groupOrder.push(label);
        grouped.set(label, []);
      }
    }

    const exportableFeeds = feeds.filter((f) => isExportableFeed(f));
    for (const feed of exportableFeeds) {
      const label = buildFolderPathLabel(feed.folderId, folderById);
      if (!grouped.has(label)) {
        groupOrder.push(label);
        grouped.set(label, []);
      }
      grouped.get(label)?.push({
        key: `feed:${feed.id}`,
        title: feed.title || feed.feedUrl,
        url: feed.feedUrl,
        displayUrl: compactDisplayUrl(feed.feedUrl),
        disabled: false,
        exportFeedId: feed.id,
      });
    }

    const result: TreeGroup[] = [];
    let ungroupedItems: TreeItem[] | null = null;
    let idx = 0;
    for (const label of groupOrder) {
      const items = grouped.get(label) ?? [];
      if (items.length === 0) continue;
      if (label === null) {
        ungroupedItems = items;
      } else {
        result.push({
          key: `eg:${idx++}:${label}`,
          label,
          isUngrouped: false,
          items,
        });
      }
    }
    if (ungroupedItems && ungroupedItems.length > 0) {
      result.push({
        key: "__ungrouped__",
        label: copy.ungrouped,
        isUngrouped: true,
        items: ungroupedItems,
      });
    }
    return result;
  }, [mode, preview, feeds, folders, copy.ungrouped]);

  const allItems = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  // Default selection: all selectable (non-disabled) items checked.
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const item of allItems) {
      if (!item.disabled) initial.add(item.key);
    }
    return initial;
  });

  // Expand the first group by default (matches mockup); search auto-expands matches.
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    if (groups.length > 0) initial.add(groups[0].key);
    return initial;
  });

  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();

  const visibleGroups = useMemo(() => {
    if (!normalizedQuery) return groups;
    const filtered: TreeGroup[] = [];
    for (const group of groups) {
      const folderMatches = group.label.toLowerCase().includes(normalizedQuery);
      if (folderMatches) {
        filtered.push(group);
      } else {
        const matchingItems = group.items.filter(
          (item) =>
            item.title.toLowerCase().includes(normalizedQuery) ||
            item.url.toLowerCase().includes(normalizedQuery) ||
            item.displayUrl.toLowerCase().includes(normalizedQuery),
        );
        if (matchingItems.length > 0) {
          filtered.push({ ...group, items: matchingItems });
        }
      }
    }
    return filtered;
  }, [groups, normalizedQuery]);

  const totalFeedsCount =
    mode === "import"
      ? (preview?.totalFeeds ?? allItems.length)
      : allItems.length;
  const alreadySubscribedCount =
    mode === "import"
      ? (preview?.alreadySubscribedCount ??
        allItems.filter((item) => item.disabled).length)
      : 0;
  const groupCount = groups.length;

  const selectedCount = useMemo(() => {
    let count = 0;
    for (const item of allItems) {
      if (!item.disabled && selectedKeys.has(item.key)) count += 1;
    }
    return count;
  }, [allItems, selectedKeys]);

  const toggleGroupExpand = (groupKey: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  const toggleGroupSelection = (group: TreeGroup) => {
    const selectable = group.items.filter((item) => !item.disabled);
    if (selectable.length === 0) return;
    const allChecked = selectable.every((item) => selectedKeys.has(item.key));
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      for (const item of selectable) {
        if (allChecked) next.delete(item.key);
        else next.add(item.key);
      }
      return next;
    });
  };

  const toggleItemSelection = (item: TreeItem) => {
    if (item.disabled) return;
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(item.key)) next.delete(item.key);
      else next.add(item.key);
      return next;
    });
  };

  const selectAllSelectable = () => {
    const targetItems = normalizedQuery
      ? visibleGroups.flatMap((g) => g.items)
      : allItems;
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      for (const item of targetItems) {
        if (!item.disabled) next.add(item.key);
      }
      return next;
    });
  };

  const deselectAllSelectable = () => {
    const targetItems = normalizedQuery
      ? visibleGroups.flatMap((g) => g.items)
      : allItems;
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      for (const item of targetItems) {
        if (!item.disabled) next.delete(item.key);
      }
      return next;
    });
  };

  const handleConfirm = () => {
    if (busy || selectedCount === 0) return;
    if (mode === "import") {
      const chosen: OpmlImportSelection[] = [];
      for (const item of allItems) {
        if (
          !item.disabled &&
          selectedKeys.has(item.key) &&
          item.importPayload
        ) {
          chosen.push(item.importPayload);
        }
      }
      onConfirmImport?.(chosen);
    } else {
      const chosenIds: number[] = [];
      for (const item of allItems) {
        if (
          !item.disabled &&
          selectedKeys.has(item.key) &&
          item.exportFeedId !== undefined
        ) {
          chosenIds.push(item.exportFeedId);
        }
      }
      onConfirmExport?.(chosenIds);
    }
  };

  const subtitleText =
    mode === "import"
      ? `${fileName ? `${fileName} · ` : ""}${copy.importSummary(groupCount, totalFeedsCount, alreadySubscribedCount)}`
      : copy.exportSummary(groupCount, totalFeedsCount);

  const modal = (
    <div
      className="opml-transfer-backdrop"
      data-papr-overlay="modal"
      data-papr-overlay-id="opml-transfer"
      {...backdropProps}
    >
      <div
        ref={windowRef}
        className="settings-window opml-transfer-window"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="opml-transfer-header">
          <div className="opml-transfer-heading">
            <h2 className="opml-transfer-title" id={titleId}>
              {mode === "import" ? copy.importTitle : copy.exportTitle}
            </h2>
            <p className="opml-transfer-subtitle">{subtitleText}</p>
          </div>
          <button
            type="button"
            className="opml-transfer-close"
            onClick={onClose}
            disabled={busy}
            aria-label={copy.closeLabel}
            title={copy.closeLabel}
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <div className="opml-transfer-toolbar">
          <div className="opml-transfer-search">
            <span className="opml-transfer-search-icon" aria-hidden="true">
              <Icon name="search" size={14} />
            </span>
            <input
              type="text"
              className="opml-transfer-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={copy.searchPlaceholder}
              aria-label={copy.searchAriaLabel}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
            />
          </div>
          <div className="opml-transfer-quick-actions">
            <button
              type="button"
              className="opml-transfer-ghost-btn"
              onClick={selectAllSelectable}
              disabled={busy}
            >
              {normalizedQuery
                ? copy.selectMatching
                : mode === "import"
                  ? copy.selectAllNew
                  : copy.selectAll}
            </button>
            <button
              type="button"
              className="opml-transfer-ghost-btn"
              onClick={deselectAllSelectable}
              disabled={busy}
            >
              {normalizedQuery ? copy.deselectMatching : copy.deselectAll}
            </button>
          </div>
        </div>

        <div className="opml-transfer-body">
          {visibleGroups.length === 0 ? (
            <div
              className="opml-transfer-empty"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {normalizedQuery ? copy.emptySearch : copy.emptyFeeds}
            </div>
          ) : (
            visibleGroups.map((group, groupIdx) => {
              const selectable = group.items.filter((i) => !i.disabled);
              const checkedInGroup = selectable.filter((i) =>
                selectedKeys.has(i.key),
              ).length;
              const allChecked =
                selectable.length > 0 && checkedInGroup === selectable.length;
              const isIndeterminate =
                checkedInGroup > 0 && checkedInGroup < selectable.length;
              const isExpanded =
                normalizedQuery.length > 0 || expandedGroups.has(group.key);
              const childrenId = `${titleId}-folder-${groupIdx}`;
              const countText =
                mode === "import"
                  ? copy.folderNewCount(checkedInGroup, selectable.length)
                  : copy.folderExportCount(checkedInGroup, selectable.length);

              return (
                <div key={group.key} className="opml-folder-group">
                  <div className="opml-folder-header">
                    <button
                      type="button"
                      className="opml-folder-toggle"
                      aria-expanded={isExpanded}
                      aria-controls={isExpanded ? childrenId : undefined}
                      aria-label={copy.toggleFolder(group.label)}
                      onClick={() => toggleGroupExpand(group.key)}
                    >
                      <Icon
                        name={isExpanded ? "chevron-down" : "chevron-right"}
                        size={14}
                      />
                    </button>
                    <input
                      type="checkbox"
                      className="opml-checkbox"
                      aria-label={copy.selectFolder(group.label)}
                      checked={allChecked}
                      disabled={busy || selectable.length === 0}
                      ref={(el) => {
                        if (el) el.indeterminate = isIndeterminate;
                      }}
                      onChange={() => toggleGroupSelection(group)}
                    />
                    <button
                      type="button"
                      className="opml-folder-title-btn"
                      aria-expanded={isExpanded}
                      aria-controls={isExpanded ? childrenId : undefined}
                      onClick={() => toggleGroupExpand(group.key)}
                    >
                      <span className="opml-folder-name">{group.label}</span>
                      <span className="opml-folder-count">{countText}</span>
                    </button>
                  </div>

                  {isExpanded && (
                    <div id={childrenId} className="opml-folder-children">
                      {group.items.map((item) => {
                        const checked = item.disabled
                          ? true
                          : selectedKeys.has(item.key);
                        if (item.disabled) {
                          return (
                            <div
                              key={item.key}
                              className="opml-feed-row opml-feed-row--disabled"
                            >
                              <div className="opml-feed-main">
                                <input
                                  type="checkbox"
                                  className="opml-checkbox"
                                  checked
                                  disabled
                                  aria-label={`${item.title} (${copy.subscribedBadge})`}
                                />
                                <span
                                  className="opml-feed-monogram"
                                  aria-hidden="true"
                                >
                                  {monogramFor(item.title)}
                                </span>
                                <div className="opml-feed-text">
                                  <span className="opml-feed-title">
                                    {item.title}
                                  </span>
                                  <span className="opml-feed-url">
                                    {item.displayUrl}
                                  </span>
                                </div>
                              </div>
                              <span className="opml-subscribed-badge">
                                {copy.subscribedBadge}
                              </span>
                            </div>
                          );
                        }

                        return (
                          <label key={item.key} className="opml-feed-row">
                            <div className="opml-feed-main">
                              <input
                                type="checkbox"
                                className="opml-checkbox"
                                checked={checked}
                                disabled={busy}
                                onChange={() => toggleItemSelection(item)}
                              />
                              <span
                                className="opml-feed-monogram"
                                aria-hidden="true"
                              >
                                {monogramFor(item.title)}
                              </span>
                              <div className="opml-feed-text">
                                <span className="opml-feed-title">
                                  {item.title}
                                </span>
                                <span className="opml-feed-url">
                                  {item.displayUrl}
                                </span>
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="opml-transfer-footer">
          <span
            className="opml-transfer-summary"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {mode === "import"
              ? copy.selectedImportCount(selectedCount)
              : copy.selectedExportCount(selectedCount)}
          </span>
          <div className="opml-transfer-footer-actions">
            <button
              type="button"
              className="opml-btn opml-btn--secondary"
              onClick={onClose}
              disabled={busy}
            >
              {copy.cancel}
            </button>
            <button
              type="button"
              className="opml-btn opml-btn--primary"
              onClick={handleConfirm}
              disabled={busy || selectedCount === 0}
            >
              {mode === "import"
                ? copy.confirmImport(selectedCount, busy)
                : copy.confirmExport(selectedCount, busy)}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}

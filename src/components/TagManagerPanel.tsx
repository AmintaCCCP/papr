import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { AutoTagCopy } from "../lib/autoTagI18n";
import {
  checkTagConflicts,
  createManagedTag,
  deleteManagedTag,
  listManagedTags,
  type ManagedTagItem,
  mergeManagedTags,
  parseAliasesInput,
  TAG_COLOR_KEYS,
  type TagConflict,
  type TagDuplicateCluster,
  updateManagedTag,
} from "../lib/autoTagTypes";
import { errorText } from "../lib/errors";
import { tagColor } from "../lib/tagColors";

interface TagManagerPanelProps {
  copy: AutoTagCopy;
  onToast: (message: string) => void;
}

type TagFilterMode = "all" | "duplicates" | "aliased" | "unused";
type TagSortMode = "default" | "articles_desc" | "name_asc" | "articles_asc";

interface IndexedTag {
  tag: ManagedTagItem;
  nameLower: string;
  aliasesLower: string[];
}

const PAGE_SIZE = 50;
const MAX_PICKER_RESULTS = 50;
const INITIAL_DUP_CLUSTERS = 2;

interface TagTargetPickerProps {
  indexedTags: IndexedTag[];
  excludeIds?: ReadonlySet<number>;
  value: number | null;
  onChange: (tagId: number) => void;
  copy: AutoTagCopy;
  inputId: string;
  autoFocus?: boolean;
  disabled?: boolean;
}

/** Searchable target canonical tag picker (replaces native <select> for
 *  500-1000+ tag scales). Filters by canonical name and aliases, caps rendered
 *  options at MAX_PICKER_RESULTS, and supports keyboard navigation. */
function TagTargetPicker({
  indexedTags,
  excludeIds,
  value,
  onChange,
  copy,
  inputId,
  autoFocus = false,
  disabled = false,
}: TagTargetPickerProps) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const deferredQuery = useDeferredValue(query);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listboxId = `${inputId}-listbox`;

  useEffect(() => {
    if (autoFocus) {
      inputRef.current?.focus();
    }
  }, [autoFocus]);

  const selectedTag = useMemo(
    () => indexedTags.find((item) => item.tag.id === value)?.tag ?? null,
    [indexedTags, value],
  );

  const { visibleMatches, totalMatches } = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    const matched: Array<{ tag: ManagedTagItem; rank: number }> = [];

    for (const item of indexedTags) {
      if (excludeIds?.has(item.tag.id)) continue;
      if (!q) {
        matched.push({ tag: item.tag, rank: 2 });
        continue;
      }
      if (item.nameLower === q) {
        matched.push({ tag: item.tag, rank: 0 });
      } else if (item.nameLower.startsWith(q)) {
        matched.push({ tag: item.tag, rank: 1 });
      } else if (item.nameLower.includes(q)) {
        matched.push({ tag: item.tag, rank: 2 });
      } else if (item.aliasesLower.some((a) => a.includes(q))) {
        matched.push({ tag: item.tag, rank: 3 });
      }
    }

    matched.sort(
      (a, b) =>
        a.rank - b.rank ||
        b.tag.articleCount - a.tag.articleCount ||
        a.tag.name.localeCompare(b.tag.name),
    );

    return {
      totalMatches: matched.length,
      visibleMatches: matched
        .slice(0, MAX_PICKER_RESULTS)
        .map((entry) => entry.tag),
    };
  }, [indexedTags, excludeIds, deferredQuery]);

  const clampedActiveIndex =
    visibleMatches.length === 0
      ? -1
      : Math.min(activeIndex, visibleMatches.length - 1);

  const selectTag = (tagId: number) => {
    onChange(tagId);
    setQuery("");
    setOpen(false);
    setActiveIndex(0);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(0);
        return;
      }
      if (visibleMatches.length > 0) {
        setActiveIndex((prev) => (prev + 1) % visibleMatches.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(Math.max(0, visibleMatches.length - 1));
        return;
      }
      if (visibleMatches.length > 0) {
        setActiveIndex(
          (prev) => (prev - 1 + visibleMatches.length) % visibleMatches.length,
        );
      }
    } else if (e.key === "Enter") {
      if (
        open &&
        clampedActiveIndex >= 0 &&
        visibleMatches[clampedActiveIndex]
      ) {
        e.preventDefault();
        selectTag(visibleMatches[clampedActiveIndex].id);
      }
    } else if (e.key === "Escape") {
      if (open) {
        e.preventDefault();
        setOpen(false);
      }
    }
  };

  const handleInputBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    const nextFocus = e.relatedTarget as Node | null;
    if (nextFocus && containerRef.current?.contains(nextFocus)) return;
    setOpen(false);
  };

  return (
    <div className="tag-target-picker" ref={containerRef}>
      {selectedTag && (
        <div className="tag-target-selected-pill">
          <span
            className="tag-dot"
            style={{ backgroundColor: tagColor(selectedTag.color) }}
            aria-hidden="true"
          />
          <span className="tag-target-selected-name">{selectedTag.name}</span>
          <span className="tag-target-selected-meta">
            {copy.articleCountText(selectedTag.articleCount)}
          </span>
          <span className="tag-target-selected-badge">
            {copy.targetPickerSelectedBadge}
          </span>
        </div>
      )}

      <div className="tag-target-input-wrap">
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          role="combobox"
          className="s-input tag-manager-input tag-target-input"
          value={query}
          disabled={disabled}
          placeholder={copy.targetPickerPlaceholder}
          aria-label={copy.targetPickerAria}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={
            open &&
            clampedActiveIndex >= 0 &&
            visibleMatches[clampedActiveIndex]
              ? `${listboxId}-opt-${visibleMatches[clampedActiveIndex].id}`
              : undefined
          }
          onFocus={() => {
            setOpen(true);
            setActiveIndex(0);
          }}
          onBlur={handleInputBlur}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setActiveIndex(0);
          }}
          onKeyDown={handleKeyDown}
        />
        {query && (
          <button
            type="button"
            className="tag-search-clear-btn"
            aria-label={copy.clearSearchAria}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setQuery("");
              setActiveIndex(0);
              inputRef.current?.focus();
            }}
          >
            ×
          </button>
        )}
      </div>

      {open && (
        <div className="tag-target-dropdown" id={listboxId} role="listbox">
          {visibleMatches.length === 0 ? (
            <div className="tag-target-empty">{copy.targetPickerEmpty}</div>
          ) : (
            <>
              {visibleMatches.map((tag, idx) => {
                const isSelected = tag.id === value;
                const isHighlighted = idx === clampedActiveIndex;
                return (
                  <button
                    key={tag.id}
                    id={`${listboxId}-opt-${tag.id}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`tag-target-option${isHighlighted ? " is-active" : ""}${isSelected ? " is-selected" : ""}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => selectTag(tag.id)}
                  >
                    <span
                      className="tag-dot"
                      style={{ backgroundColor: tagColor(tag.color) }}
                      aria-hidden="true"
                    />
                    <span className="tag-target-option-main">
                      <span className="tag-target-option-name">{tag.name}</span>
                      {tag.aliases.length > 0 && (
                        <span className="tag-target-option-aliases">
                          {tag.aliases.slice(0, 3).join(", ")}
                        </span>
                      )}
                    </span>
                    <span className="tag-target-option-count">
                      {copy.articleCountText(tag.articleCount)}
                    </span>
                  </button>
                );
              })}
              {totalMatches > MAX_PICKER_RESULTS && (
                <div className="tag-target-truncated">
                  {copy.targetPickerTruncatedHint(
                    MAX_PICKER_RESULTS,
                    totalMatches,
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Controlled canonical tag manager mounted inside AutoTagSettingsSection.
 *  Designed to scale smoothly to 500-1000+ tags with instant search/filter/sort,
 *  collapsible duplicate clusters, a searchable merge target picker, sticky
 *  multi-tag merge bar, single-row quick "Merge into…", and paginated rendering. */
export default function TagManagerPanel({
  copy,
  onToast,
}: TagManagerPanelProps) {
  const qc = useQueryClient();
  const idPrefix = useId();

  const tagsQuery = useQuery({
    queryKey: ["managed-tags"],
    queryFn: listManagedTags,
  });

  const tags = tagsQuery.data?.tags ?? [];
  const duplicateClusters = tagsQuery.data?.duplicateClusters ?? [];

  // Search, filter, sort, pagination state
  const [searchQuery, setSearchQuery] = useState("");
  const deferredSearch = useDeferredValue(searchQuery);
  const [filterMode, setFilterMode] = useState<TagFilterMode>("all");
  const [sortMode, setSortMode] = useState<TagSortMode>("default");
  const [currentPage, setCurrentPage] = useState(1);

  // Duplicate cluster disclosure state
  const [dupCollapsed, setDupCollapsed] = useState(false);
  const [dupVisibleCount, setDupVisibleCount] = useState(INITIAL_DUP_CLUSTERS);

  // Add / Edit form state
  const [formMode, setFormMode] = useState<"closed" | "add" | "edit">("closed");
  const [editingTagId, setEditingTagId] = useState<number | null>(null);
  const [formName, setFormName] = useState("");
  const [formColor, setFormColor] = useState<string>("clay");
  const [formAliasesRaw, setFormAliasesRaw] = useState("");
  const [conflicts, setConflicts] = useState<TagConflict[]>([]);
  const [submitting, setSubmitting] = useState(false);

  // Delete confirmation state
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  // Single-row quick "Merge into…" state
  const [quickMergeSourceId, setQuickMergeSourceId] = useState<number | null>(
    null,
  );
  const [quickMergeTargetId, setQuickMergeTargetId] = useState<number | null>(
    null,
  );

  // Manual bulk merge mode state
  const [mergeMode, setMergeMode] = useState(false);
  const [selectedMergeIds, setSelectedMergeIds] = useState<number[]>([]);
  const [mergeTargetId, setMergeTargetId] = useState<number | null>(null);
  const [showSelectedDrawer, setShowSelectedDrawer] = useState(false);
  const [merging, setMerging] = useState(false);

  const parsedFormAliases = parseAliasesInput(formAliasesRaw);

  // Pre-index lowercase tag names & aliases once per dataset change.
  const indexedTags = useMemo<IndexedTag[]>(
    () =>
      tags.map((tag) => ({
        tag,
        nameLower: tag.name.toLowerCase(),
        aliasesLower: tag.aliases.map((a) => a.toLowerCase()),
      })),
    [tags],
  );

  const tagById = useMemo(() => {
    const map = new Map<number, ManagedTagItem>();
    for (const t of tags) map.set(t.id, t);
    return map;
  }, [tags]);

  const duplicateTagIds = useMemo(() => {
    const set = new Set<number>();
    for (const cluster of duplicateClusters) {
      for (const id of cluster.memberTagIds) set.add(id);
    }
    return set;
  }, [duplicateClusters]);

  const filterCounts = useMemo(() => {
    let aliased = 0;
    let unused = 0;
    for (const t of tags) {
      if (t.aliases.length > 0) aliased += 1;
      if (t.articleCount === 0) unused += 1;
    }
    return {
      all: tags.length,
      duplicates: duplicateTagIds.size,
      aliased,
      unused,
    };
  }, [tags, duplicateTagIds]);

  const filteredTags = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    const matched: ManagedTagItem[] = [];

    for (const item of indexedTags) {
      const { tag } = item;
      if (filterMode === "duplicates" && !duplicateTagIds.has(tag.id)) continue;
      if (filterMode === "aliased" && tag.aliases.length === 0) continue;
      if (filterMode === "unused" && tag.articleCount !== 0) continue;

      if (q) {
        const hitName = item.nameLower.includes(q);
        const hitAlias =
          !hitName && item.aliasesLower.some((a) => a.includes(q));
        if (!hitName && !hitAlias) continue;
      }
      matched.push(tag);
    }

    if (sortMode === "articles_desc") {
      matched.sort(
        (a, b) =>
          b.articleCount - a.articleCount || a.name.localeCompare(b.name),
      );
    } else if (sortMode === "name_asc") {
      matched.sort((a, b) => a.name.localeCompare(b.name));
    } else if (sortMode === "articles_asc") {
      matched.sort(
        (a, b) =>
          a.articleCount - b.articleCount || a.name.localeCompare(b.name),
      );
    }

    return matched;
  }, [indexedTags, deferredSearch, filterMode, sortMode, duplicateTagIds]);

  const totalPages = Math.max(1, Math.ceil(filteredTags.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const pageStart = (safePage - 1) * PAGE_SIZE;
  const pageTags = useMemo(
    () => filteredTags.slice(pageStart, pageStart + PAGE_SIZE),
    [filteredTags, pageStart],
  );

  // Live synonym / duplicate detection while typing in the Add or Edit form
  useEffect(() => {
    if (formMode === "closed") {
      setConflicts([]);
      return;
    }
    const trimmed = formName.trim();
    const aliases = parseAliasesInput(formAliasesRaw);
    if (!trimmed && aliases.length === 0) {
      setConflicts([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void checkTagConflicts(
        trimmed,
        aliases,
        formMode === "edit" ? editingTagId : null,
      )
        .then((res) => {
          if (!cancelled) setConflicts(res);
        })
        .catch(() => {
          if (!cancelled) setConflicts([]);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [formMode, formName, formAliasesRaw, editingTagId]);

  const invalidateAllTagQueries = async () => {
    await qc.invalidateQueries({ queryKey: ["managed-tags"] });
    await qc.invalidateQueries({ queryKey: ["tags"] });
    await qc.invalidateQueries({ queryKey: ["articles"] });
    await qc.invalidateQueries({ queryKey: ["auto-tag-settings"] });
  };

  const openAddForm = () => {
    setMergeMode(false);
    setConfirmDeleteId(null);
    setQuickMergeSourceId(null);
    setQuickMergeTargetId(null);
    setFormMode("add");
    setEditingTagId(null);
    setFormName("");
    setFormColor(TAG_COLOR_KEYS[tags.length % TAG_COLOR_KEYS.length]);
    setFormAliasesRaw("");
    setConflicts([]);
  };

  const openEditForm = (tag: ManagedTagItem) => {
    setMergeMode(false);
    setConfirmDeleteId(null);
    setQuickMergeSourceId(null);
    setQuickMergeTargetId(null);
    setFormMode("edit");
    setEditingTagId(tag.id);
    setFormName(tag.name);
    setFormColor(tag.color);
    setFormAliasesRaw(tag.aliases.join(", "));
    setConflicts([]);
  };

  const closeForm = () => {
    setFormMode("closed");
    setEditingTagId(null);
    setFormName("");
    setFormAliasesRaw("");
    setConflicts([]);
  };

  const openQuickMerge = (tag: ManagedTagItem) => {
    closeForm();
    setConfirmDeleteId(null);
    if (quickMergeSourceId === tag.id) {
      setQuickMergeSourceId(null);
      setQuickMergeTargetId(null);
      return;
    }
    setQuickMergeSourceId(tag.id);
    setQuickMergeTargetId(null);
  };

  const hasExactNameConflict = conflicts.some((c) => c.kind === "exact_name");

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = formName.trim();
    if (!trimmed || submitting || hasExactNameConflict) return;
    setSubmitting(true);
    try {
      if (formMode === "add") {
        const created = await createManagedTag(
          trimmed,
          formColor,
          parsedFormAliases,
        );
        onToast(copy.tagCreatedToast(created.name));
      } else if (formMode === "edit" && editingTagId != null) {
        const updated = await updateManagedTag(
          editingTagId,
          trimmed,
          formColor,
          parsedFormAliases,
        );
        onToast(copy.tagUpdatedToast(updated.name));
      }
      closeForm();
      await invalidateAllTagQueries();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async (tag: ManagedTagItem) => {
    if (deletingId != null) return;
    setDeletingId(tag.id);
    try {
      await deleteManagedTag(tag.id);
      setConfirmDeleteId(null);
      if (editingTagId === tag.id) closeForm();
      if (quickMergeSourceId === tag.id) {
        setQuickMergeSourceId(null);
        setQuickMergeTargetId(null);
      }
      onToast(copy.tagDeletedToast(tag.name));
      await invalidateAllTagQueries();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setDeletingId(null);
    }
  };

  const handleConfirmQuickMerge = async (sourceTag: ManagedTagItem) => {
    if (
      merging ||
      quickMergeTargetId == null ||
      quickMergeTargetId === sourceTag.id
    ) {
      return;
    }
    setMerging(true);
    try {
      const res = await mergeManagedTags(quickMergeTargetId, [sourceTag.id]);
      setQuickMergeSourceId(null);
      setQuickMergeTargetId(null);
      onToast(
        copy.mergeSuccessToast({
          mergedCount: res.mergedCount,
          targetName: res.target.name,
          migratedArticles: res.migratedArticles,
          addedAliases: res.addedAliases,
        }),
      );
      await invalidateAllTagQueries();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setMerging(false);
    }
  };

  const handleOneClickClusterMerge = async (cluster: TagDuplicateCluster) => {
    if (merging) return;
    const sourceIds = cluster.memberTagIds.filter(
      (id) => id !== cluster.suggestedTargetId,
    );
    if (sourceIds.length === 0) return;
    setMerging(true);
    try {
      const res = await mergeManagedTags(cluster.suggestedTargetId, sourceIds);
      onToast(
        copy.mergeSuccessToast({
          mergedCount: res.mergedCount,
          targetName: res.target.name,
          migratedArticles: res.migratedArticles,
          addedAliases: res.addedAliases,
        }),
      );
      await invalidateAllTagQueries();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setMerging(false);
    }
  };

  const toggleMergeMode = () => {
    if (mergeMode) {
      setMergeMode(false);
      setSelectedMergeIds([]);
      setMergeTargetId(null);
      setShowSelectedDrawer(false);
      return;
    }
    closeForm();
    setConfirmDeleteId(null);
    setQuickMergeSourceId(null);
    setQuickMergeTargetId(null);
    setMergeMode(true);
    setSelectedMergeIds([]);
    setMergeTargetId(null);
    setShowSelectedDrawer(false);
  };

  const pickBestTargetId = (ids: number[]): number | null => {
    let best: ManagedTagItem | null = null;
    for (const id of ids) {
      const t = tagById.get(id);
      if (!t) continue;
      if (!best || t.articleCount > best.articleCount) {
        best = t;
      }
    }
    return best ? best.id : (ids[0] ?? null);
  };

  const toggleMergeSelection = (tagId: number) => {
    setSelectedMergeIds((prev) => {
      const next = prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId];
      if (next.length === 0) {
        setMergeTargetId(null);
        setShowSelectedDrawer(false);
      } else if (mergeTargetId == null) {
        setMergeTargetId(pickBestTargetId(next));
      } else if (
        prev.includes(mergeTargetId) &&
        !next.includes(mergeTargetId)
      ) {
        // Target was previously one of the selected items and just got unchecked
        setMergeTargetId(pickBestTargetId(next));
      }
      return next;
    });
  };

  const handleSelectAllFiltered = () => {
    if (filteredTags.length === 0) return;
    setSelectedMergeIds((prev) => {
      const merged = new Set(prev);
      for (const t of filteredTags) merged.add(t.id);
      const next = Array.from(merged);
      if (mergeTargetId == null) {
        setMergeTargetId(pickBestTargetId(next));
      }
      return next;
    });
  };

  const handleClearMergeSelection = () => {
    setSelectedMergeIds([]);
    setMergeTargetId(null);
    setShowSelectedDrawer(false);
  };

  const handleConfirmManualMerge = async () => {
    if (merging || mergeTargetId == null) return;
    const sourceIds = selectedMergeIds.filter((id) => id !== mergeTargetId);
    if (sourceIds.length === 0) return;
    setMerging(true);
    try {
      const res = await mergeManagedTags(mergeTargetId, sourceIds);
      setMergeMode(false);
      setSelectedMergeIds([]);
      setMergeTargetId(null);
      setShowSelectedDrawer(false);
      onToast(
        copy.mergeSuccessToast({
          mergedCount: res.mergedCount,
          targetName: res.target.name,
          migratedArticles: res.migratedArticles,
          addedAliases: res.addedAliases,
        }),
      );
      await invalidateAllTagQueries();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setMerging(false);
    }
  };

  const selectedMergeIdSet = useMemo(
    () => new Set(selectedMergeIds),
    [selectedMergeIds],
  );

  const selectedMergeTags = useMemo(
    () =>
      selectedMergeIds
        .map((id) => tagById.get(id))
        .filter((t): t is ManagedTagItem => t != null),
    [selectedMergeIds, tagById],
  );

  const mergeTargetTag =
    mergeTargetId != null ? (tagById.get(mergeTargetId) ?? null) : null;

  const mergeSourceTags = useMemo(
    () => selectedMergeTags.filter((t) => t.id !== mergeTargetId),
    [selectedMergeTags, mergeTargetId],
  );

  const estimatedMigrated = useMemo(
    () => mergeSourceTags.reduce((sum, t) => sum + t.articleCount, 0),
    [mergeSourceTags],
  );

  const previewSourceNames = useMemo(() => {
    if (mergeSourceTags.length <= 4) {
      return mergeSourceTags.map((t) => t.name);
    }
    return [
      ...mergeSourceTags.slice(0, 3).map((t) => t.name),
      `+${mergeSourceTags.length - 3}`,
    ];
  }, [mergeSourceTags]);

  const quickMergeExcludeSet = useMemo(
    () =>
      quickMergeSourceId != null
        ? new Set<number>([quickMergeSourceId])
        : undefined,
    [quickMergeSourceId],
  );

  const visibleDuplicateClusters = duplicateClusters.slice(0, dupVisibleCount);
  const remainingDuplicateClusters = Math.max(
    0,
    duplicateClusters.length - visibleDuplicateClusters.length,
  );

  const hasActiveFilterOrSearch =
    searchQuery.trim().length > 0 || filterMode !== "all";

  const toggleSort = (next: Exclude<TagSortMode, "default">) => {
    setCurrentPage(1);
    setSortMode((prev) => (prev === next ? "default" : next));
  };

  return (
    <section
      className="tag-manager-panel"
      aria-labelledby={`${idPrefix}-tm-title`}
    >
      <div className="tag-manager-header">
        <div>
          <h4 className="tag-manager-title" id={`${idPrefix}-tm-title`}>
            {copy.tagManagerTitle}
          </h4>
          <p className="tag-manager-desc">{copy.tagManagerDesc}</p>
        </div>
        <div className="tag-manager-toolbar">
          <span className="tag-manager-count-pill">
            {copy.tagCountBadge(tags.length)}
          </span>
          <button
            type="button"
            className="s-btn"
            onClick={openAddForm}
            disabled={submitting || merging}
          >
            + {copy.addTagButton}
          </button>
          {tags.length >= 2 && (
            <button
              type="button"
              className={`s-btn${mergeMode ? " is-active" : ""}`}
              onClick={toggleMergeMode}
              disabled={submitting || merging}
            >
              {mergeMode ? copy.exitMergeModeButton : copy.mergeModeButton}
            </button>
          )}
        </div>
      </div>

      {/* Collapsible / incrementally expandable duplicate cluster suggestions */}
      {duplicateClusters.length > 0 && !mergeMode && (
        <div className="tag-manager-dup-section">
          <div className="tag-manager-dup-header">
            <span className="tag-manager-dup-summary">
              {copy.duplicateSectionSummary(duplicateClusters.length)}
            </span>
            <div className="tag-manager-dup-header-actions">
              {duplicateClusters.length > 1 && (
                <button
                  type="button"
                  className="s-btn tag-manager-action-btn"
                  onClick={() => {
                    setFilterMode("duplicates");
                    setDupCollapsed(true);
                  }}
                >
                  {copy.duplicateFilterShortcut}
                </button>
              )}
              <button
                type="button"
                className="s-btn tag-manager-action-btn"
                aria-expanded={!dupCollapsed}
                onClick={() => setDupCollapsed((prev) => !prev)}
              >
                {dupCollapsed
                  ? copy.duplicateToggleExpand
                  : copy.duplicateToggleCollapse}
              </button>
            </div>
          </div>

          {!dupCollapsed && (
            <div className="tag-manager-dup-list">
              {visibleDuplicateClusters.map((cluster) => (
                <div
                  key={cluster.memberTagIds.join("-")}
                  className="tag-manager-dup-banner"
                  role="status"
                >
                  <div className="tag-manager-dup-copy">
                    <div className="tag-manager-dup-title">
                      {copy.duplicateBannerTitle(cluster.memberTagNames)}
                    </div>
                    <div className="tag-manager-dup-desc">
                      {copy.duplicateBannerDesc(cluster.suggestedTargetName)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="s-btn tag-manager-primary-btn"
                    disabled={merging}
                    onClick={() => void handleOneClickClusterMerge(cluster)}
                  >
                    {copy.oneClickMergeButton}
                  </button>
                </div>
              ))}

              {(remainingDuplicateClusters > 0 ||
                dupVisibleCount > INITIAL_DUP_CLUSTERS) && (
                <div className="tag-manager-dup-footer">
                  {remainingDuplicateClusters > 0 && (
                    <button
                      type="button"
                      className="s-btn tag-manager-action-btn"
                      onClick={() =>
                        setDupVisibleCount((prev) =>
                          Math.min(duplicateClusters.length, prev + 6),
                        )
                      }
                    >
                      {copy.duplicateShowMore(remainingDuplicateClusters)}
                    </button>
                  )}
                  {dupVisibleCount > INITIAL_DUP_CLUSTERS && (
                    <button
                      type="button"
                      className="s-btn tag-manager-action-btn"
                      onClick={() => setDupVisibleCount(INITIAL_DUP_CLUSTERS)}
                    >
                      {copy.duplicateShowLess}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Add / Edit inline form */}
      {formMode !== "closed" && (
        <form className="tag-manager-form" onSubmit={handleSubmitForm}>
          <div className="tag-manager-form-grid">
            <div className="tag-manager-field">
              <label
                className="tag-manager-label"
                htmlFor={`${idPrefix}-tag-name`}
              >
                {copy.tagNameLabel}
              </label>
              <input
                id={`${idPrefix}-tag-name`}
                type="text"
                className="s-input tag-manager-input"
                value={formName}
                placeholder={copy.tagNamePlaceholder}
                onChange={(e) => setFormName(e.target.value)}
                required
              />
            </div>

            <div className="tag-manager-field">
              <label
                className="tag-manager-label"
                htmlFor={`${idPrefix}-tag-aliases`}
              >
                {copy.tagAliasesLabel}
              </label>
              <input
                id={`${idPrefix}-tag-aliases`}
                type="text"
                className="s-input tag-manager-input"
                value={formAliasesRaw}
                placeholder={copy.tagAliasesPlaceholder}
                onChange={(e) => setFormAliasesRaw(e.target.value)}
              />
              <span className="tag-manager-field-hint">
                {copy.tagAliasesHint}
              </span>
            </div>
          </div>

          <div className="tag-manager-color-row">
            <span className="tag-manager-label">{copy.tagColorLabel}</span>
            <div
              className="tag-manager-swatches"
              role="radiogroup"
              aria-label={copy.tagColorLabel}
            >
              {TAG_COLOR_KEYS.map((colorKey) => (
                <button
                  key={colorKey}
                  type="button"
                  className={`tag-manager-swatch${formColor === colorKey ? " is-selected" : ""}`}
                  style={{ backgroundColor: tagColor(colorKey) }}
                  aria-label={copy.tagColorAria(colorKey)}
                  aria-pressed={formColor === colorKey}
                  onClick={() => setFormColor(colorKey)}
                />
              ))}
            </div>
          </div>

          {conflicts.length > 0 && (
            <div className="tag-manager-conflicts" role="alert">
              {conflicts.map((conflict) => (
                <div
                  key={`${conflict.kind}-${conflict.conflictingTagId}`}
                  className={`tag-manager-conflict-item${conflict.kind === "exact_name" ? " is-blocking" : ""}`}
                >
                  {copy.conflictWarning(
                    conflict.kind,
                    conflict.conflictingTagName,
                    conflict.matchedTerm,
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="tag-manager-form-actions">
            <button
              type="button"
              className="s-btn"
              onClick={closeForm}
              disabled={submitting}
            >
              {copy.cancelButton}
            </button>
            <button
              type="submit"
              className="s-btn tag-manager-primary-btn"
              disabled={submitting || !formName.trim() || hasExactNameConflict}
            >
              {formMode === "add" ? copy.createTagButton : copy.saveTagButton}
            </button>
          </div>
        </form>
      )}

      {/* Search, Quick Filters & Sort controls */}
      {tags.length > 0 && (
        <div className="tag-manager-controls">
          <div className="tag-manager-search-row">
            <div className="tag-manager-search-wrap">
              <input
                type="text"
                className="s-input tag-manager-search-input"
                value={searchQuery}
                placeholder={copy.searchPlaceholder}
                aria-label={copy.searchAriaLabel}
                onChange={(e) => {
                  setCurrentPage(1);
                  setSearchQuery(e.target.value);
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="tag-search-clear-btn"
                  aria-label={copy.clearSearchAria}
                  onClick={() => {
                    setCurrentPage(1);
                    setSearchQuery("");
                  }}
                >
                  ×
                </button>
              )}
            </div>
            <span className="tag-manager-match-pill" aria-live="polite">
              {copy.matchedCountText(filteredTags.length, tags.length)}
            </span>
          </div>

          <div className="tag-manager-filter-sort-row">
            <fieldset className="tag-manager-filter-pills">
              {(
                [
                  ["all", copy.filterAll, filterCounts.all],
                  [
                    "duplicates",
                    copy.filterDuplicates,
                    filterCounts.duplicates,
                  ],
                  ["aliased", copy.filterAliased, filterCounts.aliased],
                  ["unused", copy.filterUnused, filterCounts.unused],
                ] as const
              ).map(([mode, label, count]) => (
                <button
                  key={mode}
                  type="button"
                  className={`tag-filter-pill${filterMode === mode ? " is-active" : ""}`}
                  aria-pressed={filterMode === mode}
                  onClick={() => {
                    setCurrentPage(1);
                    setFilterMode(mode);
                  }}
                >
                  <span>{label}</span>
                  <span className="tag-filter-pill-count">{count}</span>
                </button>
              ))}
            </fieldset>

            <fieldset
              className="tag-manager-sort-pills"
              aria-label={copy.sortGroupAria}
            >
              {(
                [
                  ["articles_desc", copy.sortArticlesDesc],
                  ["name_asc", copy.sortNameAsc],
                  ["articles_asc", copy.sortArticlesAsc],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={`tag-sort-pill${sortMode === mode ? " is-active" : ""}`}
                  aria-pressed={sortMode === mode}
                  onClick={() => toggleSort(mode)}
                >
                  {label}
                </button>
              ))}
            </fieldset>
          </div>
        </div>
      )}

      {/* Sticky Bulk Merge Bar */}
      {mergeMode && (
        <div className="tag-manager-merge-bar is-sticky">
          <div className="tag-manager-merge-top">
            <div className="tag-manager-merge-heading">
              <span className="tag-manager-merge-title">
                {copy.mergePanelTitle}
              </span>
              <span className="tag-manager-count-pill">
                {copy.selectedSourcesSummary(selectedMergeIds.length)}
              </span>
            </div>
            <div className="tag-manager-merge-quick-actions">
              {filteredTags.length > 0 && (
                <button
                  type="button"
                  className="s-btn tag-manager-action-btn"
                  disabled={merging}
                  onClick={handleSelectAllFiltered}
                >
                  {copy.selectAllFilteredButton(filteredTags.length)}
                </button>
              )}
              {selectedMergeIds.length > 0 && (
                <>
                  <button
                    type="button"
                    className="s-btn tag-manager-action-btn"
                    aria-expanded={showSelectedDrawer}
                    onClick={() => setShowSelectedDrawer((prev) => !prev)}
                  >
                    {showSelectedDrawer
                      ? copy.hideSelectedSources
                      : copy.showSelectedSources}
                  </button>
                  <button
                    type="button"
                    className="s-btn tag-manager-action-btn"
                    disabled={merging}
                    onClick={handleClearMergeSelection}
                  >
                    {copy.clearSelectionButton}
                  </button>
                </>
              )}
            </div>
          </div>

          {showSelectedDrawer && selectedMergeTags.length > 0 && (
            <div className="tag-manager-selected-drawer">
              {selectedMergeTags.map((t) => (
                <span key={t.id} className="tag-selected-chip">
                  <span
                    className="tag-dot"
                    style={{ backgroundColor: tagColor(t.color) }}
                    aria-hidden="true"
                  />
                  <span>{t.name}</span>
                  <button
                    type="button"
                    className="tag-selected-chip-remove"
                    aria-label={copy.removeSelectedTagAria(t.name)}
                    onClick={() => toggleMergeSelection(t.id)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          {selectedMergeIds.length === 0 ? (
            <p className="tag-manager-merge-hint">
              {copy.mergeSelectHint(selectedMergeIds.length)}
            </p>
          ) : (
            <>
              <div className="tag-manager-merge-target-row">
                <label
                  className="tag-manager-label"
                  htmlFor={`${idPrefix}-merge-target`}
                >
                  {copy.mergeTargetLabel}
                </label>
                <div className="tag-manager-merge-picker-slot">
                  <TagTargetPicker
                    indexedTags={indexedTags}
                    value={mergeTargetId}
                    onChange={setMergeTargetId}
                    copy={copy}
                    inputId={`${idPrefix}-merge-target`}
                    disabled={merging}
                  />
                </div>
              </div>

              {mergeTargetTag && mergeSourceTags.length > 0 ? (
                <p className="tag-manager-merge-preview">
                  {copy.mergePreviewText(
                    previewSourceNames,
                    mergeTargetTag.name,
                    estimatedMigrated,
                  )}
                </p>
              ) : (
                <p className="tag-manager-merge-hint">
                  {copy.mergeSelectHint(selectedMergeIds.length)}
                </p>
              )}

              <div className="tag-manager-merge-footer">
                <span className="tag-manager-field-hint">
                  {copy.mergeAliasRetentionNote}
                </span>
                <div className="tag-manager-form-actions tag-manager-merge-actions">
                  <button
                    type="button"
                    className="s-btn"
                    onClick={toggleMergeMode}
                    disabled={merging}
                  >
                    {copy.cancelButton}
                  </button>
                  <button
                    type="button"
                    className="s-btn tag-manager-primary-btn"
                    disabled={
                      merging ||
                      mergeTargetTag == null ||
                      mergeSourceTags.length === 0
                    }
                    onClick={() => void handleConfirmManualMerge()}
                  >
                    {copy.confirmMergeButton}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* Paginated Canonical Tag List */}
      {tags.length === 0 ? (
        <p className="auto-tag-note">{copy.emptyTagsHint}</p>
      ) : filteredTags.length === 0 ? (
        <div className="tag-manager-empty-filter">
          <p className="auto-tag-note">{copy.noMatchingTagsHint}</p>
          {hasActiveFilterOrSearch && (
            <button
              type="button"
              className="s-btn tag-manager-action-btn"
              onClick={() => {
                setSearchQuery("");
                setFilterMode("all");
              }}
            >
              {copy.resetFiltersButton}
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="tag-manager-list-scroll">
            <ul className="tag-manager-list">
              {pageTags.map((tag) => {
                const isSelectedForMerge = selectedMergeIdSet.has(tag.id);
                const isConfirmingDelete = confirmDeleteId === tag.id;
                const isQuickMerging = quickMergeSourceId === tag.id;
                const quickTargetTag =
                  isQuickMerging && quickMergeTargetId != null
                    ? (tagById.get(quickMergeTargetId) ?? null)
                    : null;

                return (
                  <li
                    key={tag.id}
                    className={`tag-manager-row${isSelectedForMerge ? " is-selected" : ""}`}
                  >
                    <div className="tag-manager-row-main">
                      {mergeMode && (
                        <input
                          type="checkbox"
                          className="tag-manager-checkbox"
                          checked={isSelectedForMerge}
                          aria-label={copy.selectTagForMergeAria(tag.name)}
                          onChange={() => toggleMergeSelection(tag.id)}
                        />
                      )}
                      <span
                        className="tag-dot"
                        style={{ backgroundColor: tagColor(tag.color) }}
                        aria-hidden="true"
                      />
                      <div className="tag-manager-row-info">
                        <div className="tag-manager-row-top">
                          <span className="tag-manager-name">{tag.name}</span>
                          <span className="tag-manager-article-count">
                            {copy.articleCountText(tag.articleCount)}
                          </span>
                        </div>
                        {tag.aliases.length > 0 && (
                          <div className="tag-manager-aliases">
                            {tag.aliases.map((alias) => (
                              <span
                                key={alias}
                                className="tag-manager-alias-chip"
                              >
                                {alias}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      {!mergeMode && (
                        <div className="tag-manager-row-actions">
                          {tags.length >= 2 && (
                            <button
                              type="button"
                              className={`s-btn tag-manager-action-btn${isQuickMerging ? " is-active" : ""}`}
                              onClick={() => openQuickMerge(tag)}
                              disabled={deletingId === tag.id || merging}
                            >
                              {copy.mergeIntoButton}
                            </button>
                          )}
                          <button
                            type="button"
                            className="s-btn tag-manager-action-btn"
                            onClick={() => openEditForm(tag)}
                            disabled={deletingId === tag.id}
                          >
                            {copy.editButton}
                          </button>
                          <button
                            type="button"
                            className="s-btn tag-manager-action-btn tag-manager-danger-btn"
                            onClick={() => {
                              setQuickMergeSourceId(null);
                              setQuickMergeTargetId(null);
                              setConfirmDeleteId(
                                isConfirmingDelete ? null : tag.id,
                              );
                            }}
                            disabled={deletingId === tag.id}
                          >
                            {copy.deleteButton}
                          </button>
                        </div>
                      )}
                    </div>

                    {isQuickMerging && !mergeMode && (
                      <div className="tag-manager-quick-merge">
                        <div className="tag-manager-quick-merge-title">
                          {copy.quickMergeTitle(tag.name)}
                        </div>
                        <TagTargetPicker
                          indexedTags={indexedTags}
                          excludeIds={quickMergeExcludeSet}
                          value={quickMergeTargetId}
                          onChange={setQuickMergeTargetId}
                          copy={copy}
                          inputId={`${idPrefix}-quick-merge-${tag.id}`}
                          autoFocus
                          disabled={merging}
                        />
                        {quickTargetTag && (
                          <p className="tag-manager-merge-preview">
                            {copy.mergePreviewText(
                              [tag.name],
                              quickTargetTag.name,
                              tag.articleCount,
                            )}
                          </p>
                        )}
                        <div className="tag-manager-form-actions tag-manager-quick-merge-actions">
                          <button
                            type="button"
                            className="s-btn tag-manager-action-btn"
                            onClick={() => {
                              setQuickMergeSourceId(null);
                              setQuickMergeTargetId(null);
                            }}
                            disabled={merging}
                          >
                            {copy.cancelButton}
                          </button>
                          <button
                            type="button"
                            className="s-btn tag-manager-action-btn tag-manager-primary-btn"
                            disabled={merging || quickTargetTag == null}
                            onClick={() => void handleConfirmQuickMerge(tag)}
                          >
                            {copy.confirmMergeButton}
                          </button>
                        </div>
                      </div>
                    )}

                    {isConfirmingDelete && (
                      <div className="tag-manager-delete-confirm" role="alert">
                        <span>
                          {copy.deleteConfirmText(tag.name, tag.articleCount)}
                        </span>
                        <div className="tag-manager-delete-actions">
                          <button
                            type="button"
                            className="s-btn tag-manager-action-btn"
                            onClick={() => setConfirmDeleteId(null)}
                            disabled={deletingId === tag.id}
                          >
                            {copy.cancelButton}
                          </button>
                          <button
                            type="button"
                            className="s-btn tag-manager-action-btn tag-manager-danger-confirm"
                            onClick={() => void handleConfirmDelete(tag)}
                            disabled={deletingId === tag.id}
                          >
                            {copy.confirmDeleteButton}
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>

          {totalPages > 1 && (
            <div className="tag-manager-pagination">
              <span className="tag-manager-pagination-status">
                {copy.paginationStatus(
                  pageStart + 1,
                  Math.min(pageStart + PAGE_SIZE, filteredTags.length),
                  filteredTags.length,
                  safePage,
                  totalPages,
                )}
              </span>
              <div className="tag-manager-pagination-controls">
                <button
                  type="button"
                  className="s-btn tag-manager-action-btn"
                  disabled={safePage <= 1}
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                >
                  {copy.paginationPrev}
                </button>
                <input
                  type="number"
                  className="s-input tag-manager-page-input"
                  min={1}
                  max={totalPages}
                  value={safePage}
                  aria-label={copy.paginationJumpAria}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed)) {
                      setCurrentPage(Math.min(totalPages, Math.max(1, parsed)));
                    }
                  }}
                />
                <span className="tag-manager-pagination-slash">
                  / {totalPages}
                </span>
                <button
                  type="button"
                  className="s-btn tag-manager-action-btn"
                  disabled={safePage >= totalPages}
                  onClick={() =>
                    setCurrentPage((p) => Math.min(totalPages, p + 1))
                  }
                >
                  {copy.paginationNext}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

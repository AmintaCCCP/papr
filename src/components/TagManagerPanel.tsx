import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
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

/** Controlled canonical tag manager mounted inside AutoTagSettingsSection.
 *  Supports add, edit/rename (name, color, aliases), delete with linked
 *  article count confirmation, live synonym conflict warnings, and one-click
 *  or multi-select tag merging. */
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

  // Manual merge mode state
  const [mergeMode, setMergeMode] = useState(false);
  const [selectedMergeIds, setSelectedMergeIds] = useState<number[]>([]);
  const [mergeTargetId, setMergeTargetId] = useState<number | null>(null);
  const [merging, setMerging] = useState(false);

  const parsedFormAliases = parseAliasesInput(formAliasesRaw);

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
      onToast(copy.tagDeletedToast(tag.name));
      await invalidateAllTagQueries();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setDeletingId(null);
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
      return;
    }
    closeForm();
    setConfirmDeleteId(null);
    setMergeMode(true);
    setSelectedMergeIds([]);
    setMergeTargetId(null);
  };

  const toggleMergeSelection = (tagId: number) => {
    setSelectedMergeIds((prev) => {
      const next = prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId];
      if (next.length === 0) {
        setMergeTargetId(null);
      } else if (mergeTargetId == null || !next.includes(mergeTargetId)) {
        // Default target to the selected tag with the highest article count
        const best = tags
          .filter((t) => next.includes(t.id))
          .sort((a, b) => b.articleCount - a.articleCount)[0];
        setMergeTargetId(best ? best.id : next[0]);
      }
      return next;
    });
  };

  const handleConfirmManualMerge = async () => {
    if (merging || mergeTargetId == null || selectedMergeIds.length < 2) return;
    const sourceIds = selectedMergeIds.filter((id) => id !== mergeTargetId);
    if (sourceIds.length === 0) return;
    setMerging(true);
    try {
      const res = await mergeManagedTags(mergeTargetId, sourceIds);
      setMergeMode(false);
      setSelectedMergeIds([]);
      setMergeTargetId(null);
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

  const selectedMergeTags = tags.filter((t) => selectedMergeIds.includes(t.id));
  const mergeTargetTag =
    selectedMergeTags.find((t) => t.id === mergeTargetId) ?? null;
  const mergeSourceTags = selectedMergeTags.filter(
    (t) => t.id !== mergeTargetId,
  );
  const estimatedMigrated = mergeSourceTags.reduce(
    (sum, t) => sum + t.articleCount,
    0,
  );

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

      {/* Automatic duplicate / synonym cluster suggestions */}
      {duplicateClusters.length > 0 && !mergeMode && (
        <div className="tag-manager-dup-list">
          {duplicateClusters.map((cluster) => (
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

      {/* Multi-tag Merge toolbar */}
      {mergeMode && (
        <div className="tag-manager-merge-bar">
          <div className="tag-manager-merge-title">{copy.mergePanelTitle}</div>
          <p className="tag-manager-merge-hint">
            {copy.mergeSelectHint(selectedMergeIds.length)}
          </p>
          {selectedMergeTags.length >= 2 && (
            <>
              <div className="tag-manager-merge-target-row">
                <label
                  className="tag-manager-label"
                  htmlFor={`${idPrefix}-merge-target`}
                >
                  {copy.mergeTargetLabel}
                </label>
                <select
                  id={`${idPrefix}-merge-target`}
                  className="s-select"
                  value={mergeTargetId ?? ""}
                  onChange={(e) => setMergeTargetId(Number(e.target.value))}
                >
                  {selectedMergeTags.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({copy.articleCountText(t.articleCount)})
                    </option>
                  ))}
                </select>
              </div>
              {mergeTargetTag && mergeSourceTags.length > 0 && (
                <p className="tag-manager-merge-preview">
                  {copy.mergePreviewText(
                    mergeSourceTags.map((t) => t.name),
                    mergeTargetTag.name,
                    estimatedMigrated,
                  )}
                </p>
              )}
              <div className="tag-manager-form-actions">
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
            </>
          )}
        </div>
      )}

      {/* Canonical tag list */}
      {tags.length === 0 ? (
        <p className="auto-tag-note">{copy.emptyTagsHint}</p>
      ) : (
        <ul className="tag-manager-list">
          {tags.map((tag) => {
            const isSelectedForMerge = selectedMergeIds.includes(tag.id);
            const isConfirmingDelete = confirmDeleteId === tag.id;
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
                          <span key={alias} className="tag-manager-alias-chip">
                            {alias}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  {!mergeMode && (
                    <div className="tag-manager-row-actions">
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
                        onClick={() =>
                          setConfirmDeleteId(isConfirmingDelete ? null : tag.id)
                        }
                        disabled={deletingId === tag.id}
                      >
                        {copy.deleteButton}
                      </button>
                    </div>
                  )}
                </div>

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
      )}
    </section>
  );
}

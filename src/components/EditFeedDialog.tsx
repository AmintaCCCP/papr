import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { errorText } from "../lib/errors";
import { isComposingKey } from "../lib/ime";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { registerOverlayEscape } from "../lib/overlay";
import type { Feed, HtmlPreviewResponse, HtmlSelectorRecipe } from "../types";

interface Props {
  feed: Feed;
  onToast: (msg: string) => void;
  onClose: () => void;
}

/** The per-feed "open articles" options — identical to the per-feed rows in
 *  Settings → Subscriptions, reusing their labels (`default` = follow global). */
const OPEN_MODE_OPTIONS = [
  { value: "default", key: "settings.subscriptions.openDefault" },
  { value: "reader", key: "settings.subscriptions.openReader" },
  { value: "extracted", key: "settings.subscriptions.openExtracted" },
  { value: "web", key: "settings.subscriptions.openWeb" },
] as const;
type OpenModeChoice = (typeof OPEN_MODE_OPTIONS)[number]["value"];

function recipesEqual(a: HtmlSelectorRecipe, b: HtmlSelectorRecipe): boolean {
  return (
    a.targetUrl === b.targetUrl &&
    a.itemSelector === b.itemSelector &&
    a.titleSelector === b.titleSelector &&
    (a.linkSelector ?? null) === (b.linkSelector ?? null) &&
    (a.summarySelector ?? null) === (b.summarySelector ?? null) &&
    (a.dateSelector ?? null) === (b.dateSelector ?? null) &&
    (a.imageSelector ?? null) === (b.imageSelector ?? null) &&
    (a.linkAttr ?? null) === (b.linkAttr ?? null)
  );
}

/**
 * Edit one subscription: view/change its feed URL, plus the per-feed
 * auto-translate and open-mode settings that otherwise live only in Settings →
 * Subscriptions. For `html_selector` feeds, also lets the user repair or tune
 * the saved CSS selector recipe with an inline preview.
 */
export default function EditFeedDialog({ feed, onToast, onClose }: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);

  const isHtmlSelector = feed.sourceType === "html_selector";

  const [url, setUrl] = useState(feed.feedUrl);
  const [autoTranslate, setAutoTranslate] = useState(feed.autoTranslate);
  const [openMode, setOpenMode] = useState<OpenModeChoice>(
    (feed.openMode as OpenModeChoice | null) ?? "default",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // ── HTML selector recipe state ──
  const recipeQuery = useQuery({
    queryKey: ["html-selector-recipe", feed.id],
    queryFn: () => api.getHtmlSelectorRecipe(feed.id),
    enabled: isHtmlSelector,
  });
  const [itemSel, setItemSel] = useState("");
  const [titleSel, setTitleSel] = useState("");
  const [linkSel, setLinkSel] = useState("");
  const [linkAttr, setLinkAttr] = useState("");
  const [summarySel, setSummarySel] = useState("");
  const [dateSel, setDateSel] = useState("");
  const [imageSel, setImageSel] = useState("");
  const [recipeHydrated, setRecipeHydrated] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<HtmlPreviewResponse | null>(null);

  useEffect(() => {
    const r = recipeQuery.data;
    if (!r || recipeHydrated) return;
    setUrl(r.targetUrl);
    setItemSel(r.itemSelector);
    setTitleSel(r.titleSelector);
    setLinkSel(r.linkSelector ?? "");
    setLinkAttr(r.linkAttr ?? "");
    setSummarySel(r.summarySelector ?? "");
    setDateSel(r.dateSelector ?? "");
    setImageSel(r.imageSelector ?? "");
    setRecipeHydrated(true);
  }, [recipeQuery.data, recipeHydrated]);

  const currentRecipe: HtmlSelectorRecipe = {
    targetUrl: url.trim(),
    itemSelector: itemSel.trim(),
    titleSelector: titleSel.trim(),
    linkSelector: linkSel.trim() || null,
    summarySelector: summarySel.trim() || null,
    dateSelector: dateSel.trim() || null,
    imageSelector: imageSel.trim() || null,
    linkAttr: linkAttr.trim() || null,
  };

  // Invalidate a pending save when this dialog instance unmounts.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const first = dialogRef.current?.querySelector<HTMLElement>(
      "input, select, button",
    );
    (first ?? dialogRef.current)?.focus();
    return () => {
      opener?.focus();
    };
  }, []);

  useEffect(() => {
    const unregisterEscape = registerOverlayEscape(onClose);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e) || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      unregisterEscape();
    };
  }, [onClose]);

  const urlEditable = feed.sourceType === "rss" || isHtmlSelector;
  const urlChanged = feed.sourceType === "rss" && url.trim() !== feed.feedUrl;
  const recipeChanged =
    isHtmlSelector &&
    recipeQuery.data != null &&
    !recipesEqual(currentRecipe, recipeQuery.data);
  const autoTranslateChanged = autoTranslate !== feed.autoTranslate;
  const openModeChanged = (feed.openMode ?? "default") !== openMode;
  const canSave = isHtmlSelector
    ? recipeHydrated &&
      url.trim() !== "" &&
      itemSel.trim() !== "" &&
      titleSel.trim() !== ""
    : urlEditable
      ? url.trim() !== ""
      : true;

  const runPreview = async () => {
    if (previewing || !url.trim() || !itemSel.trim() || !titleSel.trim()) {
      return;
    }
    setPreviewing(true);
    setError(null);
    try {
      const res = await api.previewHtmlSelectorFeed(url.trim(), currentRecipe);
      if (aliveRef.current) {
        setPreview(res);
      }
    } catch (e) {
      if (aliveRef.current) {
        setPreview(null);
        setError(e);
      }
    } finally {
      if (aliveRef.current) setPreviewing(false);
    }
  };

  const save = async () => {
    if (saving || !canSave) return;
    setSaving(true);
    setError(null);
    let applied: "none" | "some" = "none";
    const refreshCaches = () => {
      actions.refreshAfterBulk();
      qc.invalidateQueries({ queryKey: ["feeds"] });
      if (isHtmlSelector) {
        qc.invalidateQueries({ queryKey: ["html-selector-recipe", feed.id] });
      }
    };
    try {
      if (urlChanged) {
        await api.editFeedUrl(feed.id, url.trim());
        applied = "some";
      }
      if (recipeChanged) {
        await api.updateHtmlSelectorRecipe(feed.id, currentRecipe);
        applied = "some";
      }
      if (autoTranslateChanged) {
        await api.setFeedAutoTranslate(feed.id, autoTranslate);
        applied = "some";
      }
      if (openModeChanged) {
        await api.setFeedOpenMode(
          feed.id,
          openMode === "default" ? null : openMode,
        );
        applied = "some";
      }
      if (applied === "some") {
        refreshCaches();
        if (aliveRef.current) onToast(t("editFeed.toastSaved"));
      }
      if (aliveRef.current) onClose();
    } catch (e) {
      if (applied === "some") refreshCaches();
      setError(e);
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      data-papr-overlay="modal"
      {...useBackdropClose(onClose)}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */}
      <div
        className={`modal${isHtmlSelector ? " modal-edit-html" : ""}`}
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="editfeed-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="editfeed-dialog-title">{t("editFeed.title")}</h2>

        <p className="modal-hint" style={{ marginBottom: 6 }}>
          {isHtmlSelector
            ? t("editFeed.htmlRecipeHint")
            : urlEditable
              ? t("editFeed.urlHint")
              : t("editFeed.urlHintLocked")}
        </p>
        <input
          className="modal-input"
          type="text"
          readOnly={saving || !urlEditable}
          value={url}
          placeholder={
            isHtmlSelector
              ? t("addFeed.htmlUrlPlaceholder")
              : t("editFeed.urlLabel")
          }
          aria-label={
            isHtmlSelector ? t("addFeed.htmlUrlLabel") : t("editFeed.urlLabel")
          }
          {...NO_AUTOCORRECT}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) save();
          }}
          style={urlEditable ? undefined : { opacity: 0.6 }}
        />

        {isHtmlSelector && (
          <div className="edit-html-section">
            <div className="edit-html-section-head">
              <span className="html-field-label">
                {t("editFeed.htmlRecipeHeading")}
              </span>
              <button
                type="button"
                className="s-btn"
                disabled={
                  previewing ||
                  saving ||
                  !url.trim() ||
                  !itemSel.trim() ||
                  !titleSel.trim()
                }
                onClick={runPreview}
              >
                {previewing
                  ? t("addFeed.htmlLoading")
                  : t("editFeed.htmlPreviewButton")}
              </button>
            </div>

            {recipeQuery.isLoading ? (
              <p className="modal-hint">{t("editFeed.htmlRecipeLoading")}</p>
            ) : (
              <div className="html-selector-grid">
                <div className="html-field">
                  <label className="html-field-label" htmlFor="edit-item-sel">
                    {t("addFeed.htmlItemSelectorLabel")}
                  </label>
                  <input
                    id="edit-item-sel"
                    className="modal-input html-mono-input"
                    type="text"
                    disabled={saving}
                    placeholder={t("addFeed.htmlItemSelectorPlaceholder")}
                    {...NO_AUTOCORRECT}
                    value={itemSel}
                    onChange={(e) => setItemSel(e.target.value)}
                  />
                </div>
                <div className="html-field">
                  <label className="html-field-label" htmlFor="edit-title-sel">
                    {t("addFeed.htmlTitleSelectorLabel")}
                  </label>
                  <input
                    id="edit-title-sel"
                    className="modal-input html-mono-input"
                    type="text"
                    disabled={saving}
                    placeholder={t("addFeed.htmlTitleSelectorPlaceholder")}
                    {...NO_AUTOCORRECT}
                    value={titleSel}
                    onChange={(e) => setTitleSel(e.target.value)}
                  />
                </div>
                <div className="html-field">
                  <label className="html-field-label" htmlFor="edit-link-sel">
                    {t("addFeed.htmlLinkSelectorLabel")}
                  </label>
                  <input
                    id="edit-link-sel"
                    className="modal-input html-mono-input"
                    type="text"
                    disabled={saving}
                    placeholder={t("addFeed.htmlLinkSelectorPlaceholder")}
                    {...NO_AUTOCORRECT}
                    value={linkSel}
                    onChange={(e) => setLinkSel(e.target.value)}
                  />
                </div>
                <div className="html-field">
                  <label className="html-field-label" htmlFor="edit-link-attr">
                    {t("addFeed.htmlLinkAttrLabel")}
                  </label>
                  <input
                    id="edit-link-attr"
                    className="modal-input html-mono-input"
                    type="text"
                    disabled={saving}
                    placeholder={t("addFeed.htmlLinkAttrPlaceholder")}
                    {...NO_AUTOCORRECT}
                    value={linkAttr}
                    onChange={(e) => setLinkAttr(e.target.value)}
                  />
                </div>
                <div className="html-field">
                  <label
                    className="html-field-label"
                    htmlFor="edit-summary-sel"
                  >
                    {t("addFeed.htmlSummarySelectorLabel")}
                  </label>
                  <input
                    id="edit-summary-sel"
                    className="modal-input html-mono-input"
                    type="text"
                    disabled={saving}
                    placeholder={t("addFeed.htmlSummarySelectorPlaceholder")}
                    {...NO_AUTOCORRECT}
                    value={summarySel}
                    onChange={(e) => setSummarySel(e.target.value)}
                  />
                </div>
                <div className="html-field">
                  <label className="html-field-label" htmlFor="edit-date-sel">
                    {t("addFeed.htmlDateSelectorLabel")}
                  </label>
                  <input
                    id="edit-date-sel"
                    className="modal-input html-mono-input"
                    type="text"
                    disabled={saving}
                    placeholder={t("addFeed.htmlDateSelectorPlaceholder")}
                    {...NO_AUTOCORRECT}
                    value={dateSel}
                    onChange={(e) => setDateSel(e.target.value)}
                  />
                </div>
                <div className="html-field html-field-wide">
                  <label className="html-field-label" htmlFor="edit-image-sel">
                    {t("addFeed.htmlImageSelectorLabel")}
                  </label>
                  <input
                    id="edit-image-sel"
                    className="modal-input html-mono-input"
                    type="text"
                    disabled={saving}
                    placeholder={t("addFeed.htmlImageSelectorPlaceholder")}
                    {...NO_AUTOCORRECT}
                    value={imageSel}
                    onChange={(e) => setImageSel(e.target.value)}
                  />
                </div>
              </div>
            )}

            {preview && (
              <div className="html-preview-pane edit-html-preview">
                <div className="html-preview-head">
                  <span className="html-preview-heading">
                    {t("addFeed.htmlPreviewHeading")}
                  </span>
                  {preview.totalItems > 0 && (
                    <span className="html-preview-count">
                      {t("addFeed.htmlPreviewCount", {
                        shown: preview.samples.length,
                        total: preview.totalItems,
                      })}
                    </span>
                  )}
                </div>
                {preview.totalItems === 0 ? (
                  <div className="modal-error">
                    {t("addFeed.htmlPreviewZero")}
                  </div>
                ) : (
                  <div className="html-preview-list">
                    {preview.samples.slice(0, 5).map((item, idx) => (
                      <div
                        // biome-ignore lint/suspicious/noArrayIndexKey: static preview sample list capped at 5 items
                        key={`${idx}-${item.title}`}
                        className="html-preview-item"
                      >
                        <div className="html-preview-title">{item.title}</div>
                        {item.url && (
                          <div className="html-preview-meta">
                            <span className="html-preview-url">{item.url}</span>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Per-feed auto-translate — same setting the Subscriptions panel's
            toggle drives, surfaced here so one dialog covers a feed's setup. */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            marginTop: 10,
          }}
        >
          <label htmlFor="editfeed-autotranslate">
            {t("editFeed.autoTranslate")}
          </label>
          <input
            id="editfeed-autotranslate"
            type="checkbox"
            className="s-toggle"
            checked={autoTranslate}
            disabled={saving}
            onChange={(e) => setAutoTranslate(e.target.checked)}
          />
        </div>
        <p className="modal-hint" style={{ marginTop: 2 }}>
          {t("settings.subscriptions.autoTranslateDesc")}
        </p>

        {/* Per-feed open mode: how this feed's articles open in the reader. */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            marginTop: 10,
          }}
        >
          <label htmlFor="editfeed-openmode">{t("editFeed.openMode")}</label>
          <select
            id="editfeed-openmode"
            className="s-select"
            value={openMode}
            disabled={saving}
            onChange={(e) => setOpenMode(e.target.value as OpenModeChoice)}
          >
            {OPEN_MODE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {t(o.key)}
              </option>
            ))}
          </select>
        </div>

        {(error != null || recipeQuery.isError) && (
          <div className="modal-error">
            {errorText(error ?? recipeQuery.error)}
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="s-btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="s-btn primary"
            onClick={save}
            disabled={saving || !canSave}
          >
            {saving ? t("editFeed.saving") : t("common.save")}
          </button>
        </div>
      </div>
    </div>
  );
}

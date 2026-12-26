import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { errorText } from "../lib/errors";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { registerOverlayEscape } from "../lib/overlay";
import { useUi } from "../store";
import type { SavedView, SavedViewPreview } from "../types";
import Icon, { type IconName } from "./Icon";
import { Toggle } from "./SettingsControls";

interface Props {
  view?: SavedView | null;
  initialQuery?: string;
  initialName?: string;
  onSaved: (view: SavedView) => void;
  onClose: () => void;
}

const SAVED_VIEW_ICONS = [
  "sparkle",
  "layers",
  "book-open",
  "flask",
  "bookmark",
  "star",
  "tag",
  "search",
] as const satisfies readonly IconName[];

type SavedViewIcon = (typeof SAVED_VIEW_ICONS)[number];

const SAVED_VIEW_ICON_FALLBACK_LABELS: Record<
  "en" | "zh",
  Record<SavedViewIcon, string>
> = {
  en: {
    sparkle: "Sparkle",
    layers: "Layers",
    "book-open": "Open book",
    flask: "Flask",
    bookmark: "Bookmark",
    star: "Star",
    tag: "Tag",
    search: "Search",
  },
  zh: {
    sparkle: "星光",
    layers: "图层",
    "book-open": "打开的书",
    flask: "烧瓶",
    bookmark: "书签",
    star: "星标",
    tag: "标签",
    search: "搜索",
  },
};

const OPERATOR_CHIPS: readonly string[] = [
  "state:unread",
  "tag:",
  "-tag:",
  "feed:",
  "folder:",
  "has:highlights",
  "has:notes",
  "saved:7d..",
];

const PREVIEW_DEBOUNCE_MS = 220;

export function isSavedViewIcon(name: string): name is IconName {
  return (SAVED_VIEW_ICONS as readonly string[]).includes(name);
}

export default function SavedViewDialog({
  view,
  initialQuery = "",
  initialName = "",
  onSaved,
  onClose,
}: Props) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const nameId = useId();
  const queryId = useId();
  const queryStatusId = useId();
  const pinLabelId = useId();
  const pushTopicModal = useUi((s) => s.pushTopicModal);
  const popTopicModal = useUi((s) => s.popTopicModal);
  const dialogRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const queryInputRef = useRef<HTMLInputElement>(null);
  const iconBtnRef = useRef<HTMLButtonElement>(null);
  const iconMenuRef = useRef<HTMLDivElement>(null);
  const wasIconMenuOpenRef = useRef(false);

  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  const [name, setName] = useState(view?.name ?? initialName);
  const [icon, setIcon] = useState<IconName>(
    view?.icon && isSavedViewIcon(view.icon) ? view.icon : "sparkle",
  );
  const [iconMenuOpen, setIconMenuOpen] = useState(false);
  const [queryText, setQueryText] = useState(view?.queryText ?? initialQuery);
  const [pinned, setPinned] = useState(view?.pinned ?? true);
  const [previewState, setPreviewState] = useState<{
    query: string;
    data: SavedViewPreview;
  } | null>(null);
  const [previewError, setPreviewError] = useState<{
    query: string;
    message: string;
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    pushTopicModal();
    return () => popTopicModal();
  }, [pushTopicModal, popTopicModal]);

  const handleEscape = useCallback(() => {
    if (iconMenuOpen) {
      setIconMenuOpen(false);
      return;
    }
    onClose();
  }, [iconMenuOpen, onClose]);

  useEffect(() => registerOverlayEscape(handleEscape), [handleEscape]);

  // Manage focus entry into the icon menu on open and focus restoration to the
  // trigger button on close (Escape, selection, toggle, or outside click).
  useEffect(() => {
    if (iconMenuOpen) {
      wasIconMenuOpenRef.current = true;
      const menu = iconMenuRef.current;
      if (!menu) return;
      const checked = menu.querySelector<HTMLElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      );
      const first = menu.querySelector<HTMLElement>('[role="menuitemradio"]');
      (checked ?? first)?.focus();
      return;
    }
    if (wasIconMenuOpenRef.current) {
      wasIconMenuOpenRef.current = false;
      iconBtnRef.current?.focus();
    }
  }, [iconMenuOpen]);

  const handleIconMenuKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const items = Array.from(
        iconMenuRef.current?.querySelectorAll<HTMLElement>(
          '[role="menuitemradio"]',
        ) ?? [],
      );
      if (items.length === 0) return;
      const idx = items.indexOf(document.activeElement as HTMLElement);
      const focusAt = (targetIndex: number) => {
        e.preventDefault();
        items[(targetIndex + items.length) % items.length]?.focus();
      };
      switch (e.key) {
        case "ArrowDown":
        case "ArrowRight":
          focusAt(idx < 0 ? 0 : idx + 1);
          break;
        case "ArrowUp":
        case "ArrowLeft":
          focusAt(idx <= 0 ? items.length - 1 : idx - 1);
          break;
        case "Home":
          focusAt(0);
          break;
        case "End":
          focusAt(items.length - 1);
          break;
      }
    },
    [],
  );

  const getIconLabel = (choice: SavedViewIcon): string => {
    const lang = (i18n.language ?? "en").toLowerCase().startsWith("zh")
      ? "zh"
      : "en";
    return t(`savedViews.icons.${choice}`, {
      defaultValue: SAVED_VIEW_ICON_FALLBACK_LABELS[lang][choice],
    });
  };

  useEffect(() => {
    const id = setTimeout(() => {
      nameInputRef.current?.focus();
    }, 20);
    return () => clearTimeout(id);
  }, []);

  // Debounced live validation & match count preview
  useEffect(() => {
    const trimmed = queryText.trim();
    if (!trimmed) {
      setPreviewState(null);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreviewError(null);
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      void api
        .previewSavedView(trimmed)
        .then((res) => {
          if (!cancelled) {
            setPreviewState({ query: trimmed, data: res });
            setPreviewError(null);
            setPreviewLoading(false);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setPreviewState(null);
            setPreviewError({ query: trimmed, message: errorText(err) });
            setPreviewLoading(false);
          }
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [queryText]);

  const appendOperator = (op: string) => {
    setQueryText((prev) => {
      const trimmed = prev.trim();
      return trimmed ? `${trimmed} ${op}` : op;
    });
    queryInputRef.current?.focus();
  };

  const trimmedName = name.trim();
  const trimmedQuery = queryText.trim();
  const preview =
    previewState?.query === trimmedQuery ? previewState.data : null;
  const activePreviewError =
    previewError?.query === trimmedQuery ? previewError.message : null;
  const validation = preview?.validation ?? null;
  const queryInvalid =
    activePreviewError !== null || (validation !== null && !validation.valid);
  const queryValidated =
    preview !== null &&
    preview.validation.valid &&
    activePreviewError === null &&
    !previewLoading;
  const canSave =
    trimmedName.length > 0 &&
    trimmedQuery.length > 0 &&
    queryValidated &&
    !saving;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setSubmitError(null);
    try {
      const input = {
        name: trimmedName,
        icon,
        queryText: trimmedQuery,
        searchMode: "dsl",
        pinned,
      };
      const saved = view
        ? await api.updateSavedView(view.id, input)
        : await api.createSavedView(input);
      onSaved(saved);
      onClose();
    } catch (err) {
      setSubmitError(errorText(err));
      setSaving(false);
    }
  };

  const title = view ? t("savedViews.editTitle") : t("savedViews.newTitle");

  return (
    <div
      className="settings-backdrop"
      data-papr-overlay="modal"
      data-papr-overlay-id="saved-view-dialog"
      {...backdropProps}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: modal container stops backdrop click propagation */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: modal container stops backdrop click propagation */}
      <div
        className="settings-window saved-view-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(e) => {
          e.stopPropagation();
          if (iconMenuOpen) setIconMenuOpen(false);
        }}
      >
        <div className="sv-header">
          <h2 id={titleId} className="sv-title">
            {title}
          </h2>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("common.close")}
            title={t("common.close")}
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <form className="settings-content sv-form" onSubmit={handleSubmit}>
          <div className="sv-field">
            <label className="sv-label" htmlFor={nameId}>
              {t("savedViews.nameLabel")}
            </label>
            <div className="sv-name-row">
              <div className="sv-icon-picker">
                <button
                  ref={iconBtnRef}
                  type="button"
                  className="sv-icon-btn"
                  aria-label={t("savedViews.chooseIcon")}
                  aria-expanded={iconMenuOpen}
                  aria-haspopup="menu"
                  title={t("savedViews.chooseIcon")}
                  onClick={(e) => {
                    e.stopPropagation();
                    setIconMenuOpen((v) => !v);
                  }}
                >
                  <Icon name={icon} size={16} />
                  <Icon name="chevron-down" size={12} />
                </button>
                {iconMenuOpen && (
                  <div
                    ref={iconMenuRef}
                    className="sv-icon-menu"
                    role="menu"
                    aria-label={t("savedViews.chooseIcon")}
                    onKeyDown={handleIconMenuKeyDown}
                  >
                    {SAVED_VIEW_ICONS.map((choice) => {
                      const label = getIconLabel(choice);
                      return (
                        <button
                          key={choice}
                          type="button"
                          role="menuitemradio"
                          aria-checked={choice === icon}
                          aria-label={label}
                          title={label}
                          className={`sv-icon-choice ${choice === icon ? "active" : ""}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setIcon(choice);
                            setIconMenuOpen(false);
                          }}
                        >
                          <Icon name={choice} size={16} />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
              <input
                ref={nameInputRef}
                id={nameId}
                type="text"
                className="sv-input"
                value={name}
                maxLength={80}
                placeholder={t("savedViews.namePlaceholder")}
                onChange={(e) => setName(e.target.value)}
                {...NO_AUTOCORRECT}
              />
            </div>
          </div>

          <div className="sv-field">
            <label className="sv-label" htmlFor={queryId}>
              {t("savedViews.queryLabel")}
            </label>
            <input
              ref={queryInputRef}
              id={queryId}
              type="text"
              className={`sv-input sv-input-mono ${queryInvalid ? "is-invalid" : ""}`}
              value={queryText}
              placeholder={t("savedViews.queryPlaceholder")}
              aria-invalid={queryInvalid || undefined}
              aria-describedby={queryStatusId}
              onChange={(e) => {
                setQueryText(e.target.value);
                if (submitError) setSubmitError(null);
              }}
              {...NO_AUTOCORRECT}
            />

            <div
              id={queryStatusId}
              className="sv-status-row"
              role="status"
              aria-live="polite"
            >
              {!trimmedQuery ? (
                <span className="sv-status-muted">
                  {t("savedViews.queryHint")}
                </span>
              ) : previewLoading ? (
                <span className="sv-status-muted">{t("common.loading")}</span>
              ) : activePreviewError ? (
                <span className="sv-status-error">
                  <Icon name="alert" size={14} />
                  <span>{activePreviewError}</span>
                </span>
              ) : queryInvalid ? (
                <span className="sv-status-error">
                  <Icon name="alert" size={14} />
                  <span>
                    {validation?.error ?? t("savedViews.invalidQuery")}
                    {validation?.suggestion
                      ? ` — ${validation.suggestion}`
                      : ""}
                  </span>
                </span>
              ) : preview ? (
                <span className="sv-status-ok">
                  <Icon name="check" size={14} />
                  <span>
                    {t("savedViews.matchingCount", {
                      count: preview.totalCount,
                    })}
                  </span>
                </span>
              ) : null}
            </div>

            <fieldset
              className="sv-chips"
              aria-label={t("savedViews.operatorsLabel")}
            >
              {OPERATOR_CHIPS.map((op) => (
                <button
                  key={op}
                  type="button"
                  className="sv-chip"
                  onClick={() => appendOperator(op)}
                >
                  {op}
                </button>
              ))}
            </fieldset>
          </div>

          <div className="sv-toggle-row">
            <div className="sv-toggle-copy">
              <span id={pinLabelId} className="sv-label">
                {t("savedViews.pinToSidebar")}
              </span>
              <span className="sv-toggle-desc">
                {t("savedViews.pinToSidebarDesc")}
              </span>
            </div>
            <Toggle
              checked={pinned}
              onChange={setPinned}
              aria-labelledby={pinLabelId}
            />
          </div>

          {submitError && (
            <div className="sv-submit-error" role="alert">
              <Icon name="alert" size={14} />
              <span>{submitError}</span>
            </div>
          )}

          <div className="sv-footer">
            <button
              type="button"
              className="s-btn"
              onClick={onClose}
              disabled={saving}
            >
              {t("common.cancel")}
            </button>
            <button type="submit" className="s-btn primary" disabled={!canSave}>
              {saving
                ? t("savedViews.saving")
                : view
                  ? t("savedViews.saveChanges")
                  : t("savedViews.saveButton")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

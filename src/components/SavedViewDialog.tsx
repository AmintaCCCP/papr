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
import {
  isSavedViewIcon,
  SAVED_VIEW_ICONS,
  type SavedViewIcon,
} from "../lib/savedViewIcons";
import { useUi } from "../store";
import type { SavedView, SavedViewPreview } from "../types";
import Icon, { type IconName } from "./Icon";
import { Toggle } from "./SettingsControls";
import "./SavedViewDialogEnhancements.css";

interface Props {
  view?: SavedView | null;
  initialQuery?: string;
  initialName?: string;
  onSaved: (view: SavedView) => void;
  onClose: () => void;
}

type SavedViewLocale = "en" | "zh" | "ja";

const SAVED_VIEW_ICON_FALLBACK_LABELS: Record<
  SavedViewLocale,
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
  ja: {
    sparkle: "スパークル",
    layers: "レイヤー",
    "book-open": "開いた本",
    flask: "フラスコ",
    bookmark: "ブックマーク",
    star: "スター",
    tag: "タグ",
    search: "検索",
  },
};

interface SavedViewTemplate {
  id: string;
  label: Record<SavedViewLocale, string>;
  query: string;
}

const SAVED_VIEW_TEMPLATES: readonly SavedViewTemplate[] = [
  {
    id: "ai-must-read",
    label: {
      zh: "今日 AI 必读",
      ja: "今日の AI 必読",
      en: "Today's AI Must-Reads",
    },
    query: "state:unread triage:must_read score:>=80 saved:7d..",
  },
  {
    id: "top-podcasts",
    label: { zh: "高分播客", ja: "高評価ポッドキャスト", en: "Top Podcasts" },
    query: "type:podcast score:>=85 state:unread",
  },
  {
    id: "quick-reads",
    label: {
      zh: "5 分钟速读",
      ja: "5分速読",
      en: "5-Min Quick Reads",
    },
    query: "state:unread minutes:<=5 saved:7d..",
  },
  {
    id: "translated-longreads",
    label: {
      zh: "已翻译长文",
      ja: "翻訳済み長文",
      en: "Translated Longreads",
    },
    query: "has:translated has:fulltext minutes:>=15 saved:30d..",
  },
];

interface OperatorChipGroup {
  id: string;
  label: Record<SavedViewLocale, string>;
  chips: readonly string[];
}

const OPERATOR_CHIP_GROUPS: readonly OperatorChipGroup[] = [
  {
    id: "basics",
    label: { zh: "基础状态", ja: "基本条件", en: "Basics" },
    chips: ["state:unread", "saved:7d..", "tag:", "feed:", "folder:"],
  },
  {
    id: "triage",
    label: { zh: "AI 分诊", ja: "AI トリアージ", en: "AI Triage" },
    chips: ["triage:must_read", "score:>=80", "has:summary"],
  },
  {
    id: "format",
    label: { zh: "内容形态", ja: "形式", en: "Format" },
    chips: [
      "type:podcast",
      "type:newsletter",
      "type:youtube",
      "has:audio",
      "has:fulltext",
      "has:translated",
    ],
  },
  {
    id: "reading-time",
    label: { zh: "阅读时长", ja: "読了時間", en: "Reading Time" },
    chips: ["minutes:<=5", "minutes:5..15", "minutes:>=15"],
  },
  {
    id: "author-site",
    label: { zh: "作者与站点", ja: "著者とサイト", en: "Author & Site" },
    chips: ["author:", "site:", "has:highlights", "has:notes"],
  },
];

const DIALOG_ENHANCEMENT_COPY: Record<
  SavedViewLocale,
  { readonly templatesLabel: string }
> = {
  zh: {
    templatesLabel: "一键模板",
  },
  ja: {
    templatesLabel: "テンプレート",
  },
  en: {
    templatesLabel: "Templates",
  },
};

const PREVIEW_DEBOUNCE_MS = 220;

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

  const handleClose = useCallback(() => {
    if (saving) return;
    onClose();
  }, [saving, onClose]);

  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(handleClose);

  useEffect(() => {
    pushTopicModal();
    return () => popTopicModal();
  }, [pushTopicModal, popTopicModal]);

  const handleEscape = useCallback(() => {
    if (saving) return;
    if (iconMenuOpen) {
      setIconMenuOpen(false);
      return;
    }
    onClose();
  }, [saving, iconMenuOpen, onClose]);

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

  const normalizedLang = (i18n.language ?? "en").toLowerCase();
  const lang: SavedViewLocale = normalizedLang.startsWith("zh")
    ? "zh"
    : normalizedLang.startsWith("ja")
      ? "ja"
      : "en";

  const getIconLabel = (choice: SavedViewIcon): string => {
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
    if (submitError) setSubmitError(null);
    queryInputRef.current?.focus();
  };

  const applyTemplate = (tpl: SavedViewTemplate) => {
    setQueryText(tpl.query);
    setName((prev) => (prev.trim() ? prev : tpl.label[lang]));
    if (submitError) setSubmitError(null);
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
            onClick={handleClose}
            disabled={saving}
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
              className="sv-templates"
              aria-label={DIALOG_ENHANCEMENT_COPY[lang].templatesLabel}
            >
              <span className="sv-templates-label" aria-hidden="true">
                {DIALOG_ENHANCEMENT_COPY[lang].templatesLabel}
              </span>
              <div className="sv-templates-list">
                {SAVED_VIEW_TEMPLATES.map((tpl) => {
                  const active = trimmedQuery === tpl.query;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      className={`sv-template-pill ${active ? "is-active" : ""}`}
                      aria-pressed={active}
                      onClick={() => applyTemplate(tpl)}
                    >
                      {tpl.label[lang]}
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <fieldset
              className="sv-chip-groups"
              aria-label={t("savedViews.operatorsLabel")}
            >
              {OPERATOR_CHIP_GROUPS.map((group) => (
                <fieldset
                  key={group.id}
                  className="sv-chip-group"
                  aria-label={group.label[lang]}
                >
                  <span className="sv-chip-group-label" aria-hidden="true">
                    {group.label[lang]}
                  </span>
                  <div className="sv-chip-group-items">
                    {group.chips.map((op) => (
                      <button
                        key={op}
                        type="button"
                        className="sv-chip"
                        onClick={() => appendOperator(op)}
                      >
                        {op}
                      </button>
                    ))}
                  </div>
                </fieldset>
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

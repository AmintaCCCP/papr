import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { registerOverlayEscape } from "../lib/overlay";
import { reportError, useToasts } from "../toast";
import ConfirmDialog from "./ConfirmDialog";
import Icon from "./Icon";

export const MAX_READER_PROFILE_CHARS = 2000;
export const MAX_SCOPE_OVERRIDE_CHARS = 800;

export interface TriageRevoteConfig {
  enabled: boolean;
  boundaryMargin: number;
  maxExtraVotes: number;
}

export interface TriageCriteriaConfig {
  version: number;
  baseRulesVersion: string;
  readerProfile: string;
  folderOverrides: Record<string, string>;
  feedOverrides: Record<string, string>;
  revote: TriageRevoteConfig;
}

export interface ResolvedTriagePrompt {
  systemPrompt: string;
  charCount: number;
  activeLayers: string[];
  precedenceNote: string;
}

interface ProfileDraftResult {
  draft: string;
  starredCount: number;
  highlightCount: number;
  feedCount: number;
  mergedWithExisting: boolean;
}

type ScopeTab = "profile" | "revote" | "folders" | "feeds";

const DEFAULT_CONFIG: TriageCriteriaConfig = {
  version: 1,
  baseRulesVersion: "v1",
  readerProfile: "",
  folderOverrides: {},
  feedOverrides: {},
  revote: {
    enabled: true,
    boundaryMargin: 1.0,
    maxExtraVotes: 2,
  },
};

function countNonEmptyEntries(record: Record<string, string>): number {
  return Object.values(record).filter((v) => v.trim().length > 0).length;
}

function truncateChars(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const chars = Array.from(value);
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join("");
}

function countChars(value: string): number {
  return Array.from(value).length;
}

function normalizeCriteriaConfig(
  raw: Partial<TriageCriteriaConfig> | null | undefined,
): TriageCriteriaConfig {
  if (!raw) return DEFAULT_CONFIG;
  return {
    version: raw.version ?? 1,
    baseRulesVersion: raw.baseRulesVersion ?? "v1",
    readerProfile: raw.readerProfile ?? "",
    folderOverrides: { ...(raw.folderOverrides ?? {}) },
    feedOverrides: { ...(raw.feedOverrides ?? {}) },
    revote: {
      enabled: raw.revote?.enabled ?? true,
      boundaryMargin:
        typeof raw.revote?.boundaryMargin === "number" &&
        Number.isFinite(raw.revote.boundaryMargin)
          ? Math.min(
              3,
              Math.max(0, Math.round(raw.revote.boundaryMargin * 10) / 10),
            )
          : 1.0,
      maxExtraVotes:
        typeof raw.revote?.maxExtraVotes === "number"
          ? Math.min(2, Math.max(1, Math.round(raw.revote.maxExtraVotes)))
          : 2,
    },
  };
}

function pickLocaleCopy(
  lang: string,
  copy: { en: string; zh: string; ja: string },
): string {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return copy.zh;
  if (normalized.startsWith("ja")) return copy.ja;
  return copy.en;
}

function formatActiveLayer(layer: string, lang: string): string {
  switch (layer) {
    case "base":
      return pickLocaleCopy(lang, {
        en: "Base rules",
        zh: "底座",
        ja: "ベースルール",
      });
    case "readerProfile":
      return pickLocaleCopy(lang, {
        en: "Reader profile",
        zh: "读者画像",
        ja: "読者プロファイル",
      });
    case "folderOverride":
      return pickLocaleCopy(lang, {
        en: "Folder override",
        zh: "文件夹覆盖",
        ja: "フォルダ上書き",
      });
    case "feedOverride":
      return pickLocaleCopy(lang, {
        en: "Feed override",
        zh: "订阅源覆盖",
        ja: "フィード上書き",
      });
    default:
      return layer;
  }
}

function normalizeOverrideRecord(
  record: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v.trim().length > 0) out[k] = v;
  }
  return out;
}

function recordsEqual(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const na = normalizeOverrideRecord(a);
  const nb = normalizeOverrideRecord(b);
  const keysA = Object.keys(na);
  const keysB = Object.keys(nb);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => na[k] === nb[k]);
}

function criteriaConfigsEqual(
  a: TriageCriteriaConfig,
  b: TriageCriteriaConfig,
): boolean {
  return (
    a.readerProfile === b.readerProfile &&
    a.revote.enabled === b.revote.enabled &&
    a.revote.boundaryMargin === b.revote.boundaryMargin &&
    a.revote.maxExtraVotes === b.revote.maxExtraVotes &&
    recordsEqual(a.folderOverrides, b.folderOverrides) &&
    recordsEqual(a.feedOverrides, b.feedOverrides)
  );
}

const textareaStyle: CSSProperties = {
  width: "100%",
  flex: 1,
  minHeight: "200px",
  resize: "none",
  borderRadius: "8px",
  border: "1px solid var(--control-border)",
  background: "var(--paper)",
  color: "var(--ink)",
  padding: "14px 16px 32px",
  fontFamily: "var(--ui)",
  fontSize: "14px",
  lineHeight: 1.65,
  boxSizing: "border-box",
};

interface ScopeOverrideOption {
  id: number;
  label: string;
}

interface ScopeOverrideTabProps {
  heading: string;
  description: string;
  isLoading: boolean;
  isError: boolean;
  loadingText: string;
  errorText: string;
  retryLabel: string;
  onRetry: () => void;
  isEmpty: boolean;
  emptyText: string;
  searchSlot?: ReactNode;
  selectAriaLabel: string;
  selectDisabled?: boolean;
  selectValue: number | "";
  options: ScopeOverrideOption[];
  onSelectChange: (id: number) => void;
  canEditSelected: boolean;
  showNoMatch?: boolean;
  noMatchText?: string;
  activeRule: string;
  clearOverrideLabel: string;
  onClearOverride: () => void;
  editorAriaLabel: string;
  editorPlaceholder: string;
  onChangeRule: (value: string) => void;
  charCountText: string;
  layersSummaryText: string;
  previewDisabled?: boolean;
  previewBtnLabel: string;
  onPreview: () => void;
  previewPanel: ReactNode;
}

function ScopeOverrideTab({
  heading,
  description,
  isLoading,
  isError,
  loadingText,
  errorText,
  retryLabel,
  onRetry,
  isEmpty,
  emptyText,
  searchSlot,
  selectAriaLabel,
  selectDisabled = false,
  selectValue,
  options,
  onSelectChange,
  canEditSelected,
  showNoMatch = false,
  noMatchText,
  activeRule,
  clearOverrideLabel,
  onClearOverride,
  editorAriaLabel,
  editorPlaceholder,
  onChangeRule,
  charCountText,
  layersSummaryText,
  previewDisabled = false,
  previewBtnLabel,
  onPreview,
  previewPanel,
}: ScopeOverrideTabProps) {
  return (
    <>
      <div>
        <h3
          style={{
            margin: 0,
            fontFamily: "var(--serif)",
            fontSize: "17px",
            fontWeight: 600,
          }}
        >
          {heading}
        </h3>
        <p
          style={{
            margin: "4px 0 0",
            fontSize: "12.5px",
            color: "var(--muted)",
          }}
        >
          {description}
        </p>
      </div>

      {isLoading ? (
        <div
          style={{
            padding: "20px",
            borderRadius: "8px",
            border: "1px solid var(--hair)",
            background: "var(--panel)",
            fontSize: "13px",
            color: "var(--muted)",
          }}
        >
          {loadingText}
        </div>
      ) : isError ? (
        <div
          role="alert"
          style={{
            padding: "20px",
            borderRadius: "8px",
            border: "1px solid var(--hair-strong)",
            background: "var(--panel)",
            fontSize: "13px",
            color: "var(--ink)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <span>{errorText}</span>
          <button type="button" className="s-btn" onClick={onRetry}>
            {retryLabel}
          </button>
        </div>
      ) : isEmpty ? (
        <div
          style={{
            padding: "20px",
            borderRadius: "8px",
            border: "1px solid var(--hair)",
            background: "var(--panel)",
            fontSize: "13px",
            color: "var(--muted)",
          }}
        >
          {emptyText}
        </div>
      ) : (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
            }}
          >
            {searchSlot}
            <select
              className="s-select"
              aria-label={selectAriaLabel}
              disabled={selectDisabled}
              value={selectValue}
              onChange={(e) => onSelectChange(Number(e.target.value))}
              style={{ flex: 1 }}
            >
              {options.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
            {canEditSelected && activeRule && (
              <button
                type="button"
                className="s-btn"
                style={{ flexShrink: 0 }}
                onClick={onClearOverride}
              >
                {clearOverrideLabel}
              </button>
            )}
          </div>

          {showNoMatch ? (
            <div
              style={{
                padding: "20px",
                borderRadius: "8px",
                border: "1px solid var(--hair)",
                background: "var(--panel)",
                fontSize: "13px",
                color: "var(--muted)",
              }}
            >
              {noMatchText}
            </div>
          ) : (
            canEditSelected && (
              <div
                style={{
                  position: "relative",
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  minHeight: "190px",
                }}
              >
                <textarea
                  aria-label={editorAriaLabel}
                  style={textareaStyle}
                  value={activeRule}
                  maxLength={MAX_SCOPE_OVERRIDE_CHARS}
                  placeholder={editorPlaceholder}
                  onChange={(e) => onChangeRule(e.target.value)}
                />
                <div
                  style={{
                    position: "absolute",
                    bottom: "10px",
                    right: "14px",
                    fontSize: "11px",
                    fontFamily: "var(--mono)",
                    color: "var(--muted)",
                    pointerEvents: "none",
                  }}
                >
                  {charCountText}
                </div>
              </div>
            )
          )}

          <div
            style={{
              padding: "10px 14px",
              borderRadius: "8px",
              background: "var(--panel)",
              border: "1px solid var(--hair)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <span style={{ fontSize: "12px", color: "var(--muted)" }}>
              {layersSummaryText}
            </span>
            <button
              type="button"
              disabled={previewDisabled}
              onClick={onPreview}
              style={{
                border: "none",
                background: "transparent",
                color: "var(--accent)",
                fontSize: "12px",
                fontWeight: 500,
                cursor: previewDisabled ? "default" : "pointer",
                opacity: previewDisabled ? 0.45 : 1,
              }}
            >
              {previewBtnLabel}
            </button>
          </div>

          {previewPanel}
        </>
      )}
    </>
  );
}

interface Props {
  onClose: () => void;
}

export default function TriageCriteriaDialog({ onClose }: Props) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const confirmOpen = confirmDiscard || confirmReset;
  useFocusTrap(dialogRef, true, { paused: confirmOpen });

  const mountedRef = useRef(true);
  const previewSeqRef = useRef(0);
  const profileEditSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [tab, setTab] = useState<ScopeTab>("profile");
  const [draft, setDraft] = useState<TriageCriteriaConfig>(DEFAULT_CONFIG);
  const [baseline, setBaseline] =
    useState<TriageCriteriaConfig>(DEFAULT_CONFIG);
  const [hydrated, setHydrated] = useState(false);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [draftNote, setDraftNote] = useState<string | null>(null);

  const isDirty = useMemo(
    () => hydrated && !criteriaConfigsEqual(draft, baseline),
    [hydrated, draft, baseline],
  );

  const requestClose = useCallback(() => {
    if (isDirty) {
      setConfirmDiscard(true);
    } else {
      onClose();
    }
  }, [isDirty, onClose]);

  const backdropProps = useBackdropClose(requestClose);
  useEffect(() => registerOverlayEscape(requestClose), [requestClose]);

  const [selectedFolderId, setSelectedFolderId] = useState<number | null>(null);
  const [selectedFeedId, setSelectedFeedId] = useState<number | null>(null);
  const [feedSearch, setFeedSearch] = useState("");

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewData, setPreviewData] = useState<ResolvedTriagePrompt | null>(
    null,
  );

  const clearPreview = useCallback(() => {
    previewSeqRef.current += 1;
    setPreviewOpen(false);
    setPreviewLoading(false);
    setPreviewData(null);
  }, []);

  const switchTab = useCallback(
    (next: ScopeTab) => {
      setTab(next);
      clearPreview();
    },
    [clearPreview],
  );

  const configQuery = useQuery({
    queryKey: ["triage-criteria-config"],
    queryFn: () => invoke<TriageCriteriaConfig>("triage_criteria_get_config"),
  });

  const foldersQuery = useQuery({
    queryKey: ["folders"],
    queryFn: api.listFolders,
  });

  const feedsQuery = useQuery({
    queryKey: ["feeds"],
    queryFn: api.listFeeds,
  });

  useEffect(() => {
    if (configQuery.data && !hydrated) {
      const normalized = normalizeCriteriaConfig(configQuery.data);
      setDraft(normalized);
      setBaseline(normalized);
      setHydrated(true);
    }
  }, [configQuery.data, hydrated]);

  const folders = foldersQuery.data ?? [];
  const feeds = feedsQuery.data ?? [];

  useEffect(() => {
    if (selectedFolderId === null && folders.length > 0) {
      setSelectedFolderId(folders[0].id);
    }
  }, [folders, selectedFolderId]);

  useEffect(() => {
    if (selectedFeedId === null && feeds.length > 0) {
      setSelectedFeedId(feeds[0].id);
    }
  }, [feeds, selectedFeedId]);

  const filteredFeeds = useMemo(() => {
    const q = feedSearch.trim().toLowerCase();
    if (!q) return feeds;
    return feeds.filter((f) => f.title.toLowerCase().includes(q));
  }, [feeds, feedSearch]);

  useEffect(() => {
    if (
      filteredFeeds.length > 0 &&
      (selectedFeedId === null ||
        !filteredFeeds.some((f) => f.id === selectedFeedId))
    ) {
      const prevFeedId = selectedFeedId;
      setSelectedFeedId(filteredFeeds[0].id);
      if (tab === "feeds" && prevFeedId !== null) {
        clearPreview();
      }
    } else if (tab === "feeds" && filteredFeeds.length === 0 && previewOpen) {
      clearPreview();
    }
  }, [filteredFeeds, selectedFeedId, tab, previewOpen, clearPreview]);

  const folderOverrideCount = useMemo(
    () => countNonEmptyEntries(draft.folderOverrides),
    [draft.folderOverrides],
  );
  const feedOverrideCount = useMemo(
    () => countNonEmptyEntries(draft.feedOverrides),
    [draft.feedOverrides],
  );

  const folderNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const folder of folders) {
      map.set(folder.id, folder.name);
    }
    return map;
  }, [folders]);

  const activeFolderKey =
    selectedFolderId !== null ? String(selectedFolderId) : null;
  const hasVisibleFeed =
    selectedFeedId !== null &&
    filteredFeeds.some((f) => f.id === selectedFeedId);
  const activeFeedKey = hasVisibleFeed ? String(selectedFeedId) : null;

  const activeFolderRule = activeFolderKey
    ? (draft.folderOverrides[activeFolderKey] ?? "")
    : "";
  const activeFeedRule = activeFeedKey
    ? (draft.feedOverrides[activeFeedKey] ?? "")
    : "";

  const loadPreview = useCallback(
    async (scopeFolderId: number | null, scopeFeedId: number | null) => {
      const seq = previewSeqRef.current + 1;
      previewSeqRef.current = seq;
      setPreviewOpen(true);
      setPreviewLoading(true);
      try {
        const res = await invoke<ResolvedTriagePrompt>(
          "triage_criteria_preview_prompt",
          {
            config: draft,
            folderId: scopeFolderId,
            feedId: scopeFeedId,
          },
        );
        if (!mountedRef.current || previewSeqRef.current !== seq) return;
        setPreviewData(res);
      } catch (e) {
        if (!mountedRef.current || previewSeqRef.current !== seq) return;
        reportError(e);
      } finally {
        if (mountedRef.current && previewSeqRef.current === seq) {
          setPreviewLoading(false);
        }
      }
    },
    [draft],
  );

  const handleGenerateDraft = async () => {
    if (generating || !hydrated) return;
    const editSeqAtStart = profileEditSeqRef.current;
    setGenerating(true);
    setDraftNote(null);
    try {
      const result = await invoke<ProfileDraftResult>(
        "triage_criteria_generate_profile_draft",
        {
          existingProfile: draft.readerProfile.trim()
            ? draft.readerProfile
            : null,
          bypassBudgetOnce: null,
        },
      );
      if (!mountedRef.current) return;
      if (result.draft.trim().length === 0) {
        setDraftNote(t("triage.criteria.draftEmptyKept"));
        return;
      }
      if (profileEditSeqRef.current !== editSeqAtStart) {
        setDraftNote(t("triage.criteria.draftConcurrentEditKept"));
        return;
      }
      setDraft((prev) => ({
        ...prev,
        readerProfile: truncateChars(result.draft, MAX_READER_PROFILE_CHARS),
      }));
      clearPreview();
      setDraftNote(
        result.mergedWithExisting
          ? t("triage.criteria.draftMergedNote", {
              feeds: result.feedCount,
              starred: result.starredCount,
              highlights: result.highlightCount,
            })
          : t("triage.criteria.draftGeneratedNote", {
              feeds: result.feedCount,
              starred: result.starredCount,
              highlights: result.highlightCount,
            }),
      );
    } catch (e) {
      if (!mountedRef.current) return;
      reportError(e);
    } finally {
      if (mountedRef.current) {
        setGenerating(false);
      }
    }
  };

  const handleSave = async () => {
    if (saving || !hydrated || configQuery.isLoading || configQuery.isError) {
      return;
    }
    setSaving(true);
    try {
      const saved = await invoke<TriageCriteriaConfig>(
        "triage_criteria_save_config",
        { config: draft },
      );
      const normalized = normalizeCriteriaConfig(saved);
      qc.setQueryData(["triage-criteria-config"], normalized);
      if (!mountedRef.current) return;
      setDraft(normalized);
      setBaseline(normalized);
      useToasts.getState().push({
        text: t("triage.criteria.savedToast"),
        tone: "default",
        duration: 3000,
      });
      onClose();
    } catch (e) {
      if (!mountedRef.current) return;
      reportError(e);
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const handleResetDefaults = () => {
    if (!hydrated) return;
    setConfirmReset(true);
  };

  const confirmResetDefaults = () => {
    if (!hydrated) return;
    profileEditSeqRef.current += 1;
    setDraft(DEFAULT_CONFIG);
    clearPreview();
    setDraftNote(t("triage.criteria.resetDefaultsNote"));
    setConfirmReset(false);
  };

  const setScopeOverride = (
    field: "folderOverrides" | "feedOverrides",
    id: number,
    value: string,
  ) => {
    const key = String(id);
    clearPreview();
    setDraft((prev) => {
      const next = { ...prev[field] };
      if (value.trim().length === 0) {
        delete next[key];
      } else {
        next[key] = truncateChars(value, MAX_SCOPE_OVERRIDE_CHARS);
      }
      return { ...prev, [field]: next };
    });
  };

  const modalShellStyle: CSSProperties = {
    width: "min(920px, 94vw)",
    height: "min(640px, 86vh)",
    background: "var(--panel-2)",
    border: "1px solid var(--hair-strong)",
    borderRadius: "12px",
    boxShadow: "var(--shadow-modal)",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    color: "var(--ink)",
    fontFamily: "var(--ui)",
  };

  const switchTrackStyle = (checked: boolean): CSSProperties => ({
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    width: "36px",
    height: "20px",
    borderRadius: "999px",
    border: "1px solid var(--control-border)",
    background: checked ? "var(--accent)" : "var(--selected)",
    cursor: "pointer",
    flexShrink: 0,
    padding: 0,
    transition: "background 150ms ease",
  });

  const switchThumbStyle = (checked: boolean): CSSProperties => ({
    display: "inline-block",
    width: "14px",
    height: "14px",
    borderRadius: "999px",
    background: checked ? "var(--on-accent)" : "var(--panel-2)",
    transform: checked ? "translateX(18px)" : "translateX(2px)",
    transition: "transform 150ms ease",
  });

  const scrollPaneStyle: CSSProperties = {
    flex: 1,
    overflowY: "auto",
    padding: "24px 32px",
    display: "flex",
    flexDirection: "column",
    gap: "18px",
    scrollbarWidth: "thin",
    scrollbarColor: "var(--scrollbar-thumb) transparent",
  };

  const renderPreviewPanel = () => {
    if (!previewOpen) return null;
    return (
      <div
        style={{
          borderRadius: "8px",
          border: "1px solid var(--hair-strong)",
          background: "var(--paper)",
          padding: "12px 14px",
          display: "flex",
          flexDirection: "column",
          gap: "8px",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: "11.5px",
            color: "var(--muted)",
          }}
        >
          <span>
            {t("triage.criteria.previewHeader")}
            {previewData
              ? ` · ${previewData.activeLayers
                  .map((layer) => formatActiveLayer(layer, i18n.language))
                  .join(
                    " → ",
                  )} · ${t("triage.criteria.previewCharCount", { count: previewData.charCount })}`
              : ""}
          </span>
          <button
            type="button"
            onClick={clearPreview}
            style={{
              border: "none",
              background: "transparent",
              color: "var(--muted)",
              cursor: "pointer",
              fontSize: "11.5px",
            }}
          >
            {t("triage.criteria.previewCollapse")}
          </button>
        </div>
        {previewLoading ? (
          <div style={{ fontSize: "12px", color: "var(--muted)" }}>
            {t("triage.criteria.previewLoading")}
          </div>
        ) : (
          <pre
            style={{
              margin: 0,
              maxHeight: "150px",
              overflowY: "auto",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              fontFamily: "var(--mono)",
              fontSize: "11.5px",
              lineHeight: 1.55,
              color: "var(--ink-2)",
              scrollbarWidth: "thin",
            }}
          >
            {previewData?.systemPrompt ?? ""}
          </pre>
        )}
      </div>
    );
  };

  return createPortal(
    <>
      <div
        className="modal-backdrop"
        data-papr-overlay="modal"
        aria-hidden={confirmOpen || undefined}
        inert={confirmOpen || undefined}
        {...backdropProps}
        style={{ padding: "24px", zIndex: 160 }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="triage-criteria-dialog-title"
          style={modalShellStyle}
        >
          {/* Top Header */}
          <header
            style={{
              padding: "16px 24px",
              borderBottom: "1px solid var(--hair)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexShrink: 0,
              background: "var(--panel-2)",
            }}
          >
            <h2
              id="triage-criteria-dialog-title"
              style={{
                margin: 0,
                fontFamily: "var(--serif)",
                fontSize: "18px",
                fontWeight: 600,
                color: "var(--ink)",
              }}
            >
              {t("triage.criteria.dialogTitle")}
            </h2>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("triage.criteria.close")}
              onClick={requestClose}
            >
              <Icon name="x" size={18} />
            </button>
          </header>

          {/* Two-Column Body */}
          <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
            {/* Left Navigation Sidebar */}
            <aside
              aria-label={t("triage.criteria.scopeAria")}
              style={{
                width: "208px",
                flexShrink: 0,
                background: "var(--panel)",
                borderRight: "1px solid var(--hair)",
                padding: "16px",
                display: "flex",
                flexDirection: "column",
                gap: "4px",
              }}
            >
              <button
                type="button"
                className={`settings-nav-item${tab === "profile" ? " active" : ""}`}
                aria-current={tab === "profile" ? "page" : undefined}
                onClick={() => switchTab("profile")}
              >
                {t("triage.criteria.tabProfile")}
              </button>
              <button
                type="button"
                className={`settings-nav-item${tab === "revote" ? " active" : ""}`}
                aria-current={tab === "revote" ? "page" : undefined}
                onClick={() => switchTab("revote")}
              >
                {t("triage.criteria.tabRevote")}
              </button>
              <button
                type="button"
                className={`settings-nav-item${tab === "folders" ? " active" : ""}`}
                aria-current={tab === "folders" ? "page" : undefined}
                onClick={() => switchTab("folders")}
              >
                {t("triage.criteria.tabFolders", {
                  count: folderOverrideCount,
                })}
              </button>
              <button
                type="button"
                className={`settings-nav-item${tab === "feeds" ? " active" : ""}`}
                aria-current={tab === "feeds" ? "page" : undefined}
                onClick={() => switchTab("feeds")}
              >
                {t("triage.criteria.tabFeeds", { count: feedOverrideCount })}
              </button>
            </aside>

            {/* Right Main Editor Pane */}
            <section
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                minWidth: 0,
                background: "var(--panel-2)",
              }}
            >
              <div style={scrollPaneStyle}>
                {!hydrated && configQuery.isLoading && (
                  <div
                    style={{
                      padding: "24px",
                      borderRadius: "8px",
                      border: "1px solid var(--hair)",
                      background: "var(--panel)",
                      fontSize: "13px",
                      color: "var(--muted)",
                    }}
                  >
                    {t("triage.criteria.loading")}
                  </div>
                )}

                {!hydrated && configQuery.isError && (
                  <div
                    style={{
                      padding: "24px",
                      borderRadius: "8px",
                      border: "1px solid var(--hair-strong)",
                      background: "var(--panel)",
                      fontSize: "13px",
                      color: "var(--ink)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "12px",
                    }}
                  >
                    <span>{t("triage.criteria.loadError")}</span>
                    <button
                      type="button"
                      className="s-btn"
                      onClick={() => void configQuery.refetch()}
                    >
                      {t("triage.criteria.retry")}
                    </button>
                  </div>
                )}

                {hydrated && draftNote && (
                  <div
                    role="status"
                    style={{
                      fontSize: "12px",
                      color: "var(--accent-ink)",
                      background: "var(--accent-soft)",
                      padding: "7px 12px",
                      borderRadius: "6px",
                    }}
                  >
                    {draftNote}
                  </div>
                )}

                {hydrated && tab === "profile" && (
                  <>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: "16px",
                      }}
                    >
                      <div>
                        <h3
                          style={{
                            margin: 0,
                            fontFamily: "var(--serif)",
                            fontSize: "17px",
                            fontWeight: 600,
                            color: "var(--ink)",
                          }}
                        >
                          {t("triage.criteria.profileHeading")}
                        </h3>
                        <p
                          style={{
                            margin: "4px 0 0",
                            fontSize: "12.5px",
                            color: "var(--muted)",
                          }}
                        >
                          {t("triage.criteria.profileDesc")}
                        </p>
                      </div>
                      <button
                        type="button"
                        className="s-btn"
                        style={{ flexShrink: 0 }}
                        disabled={generating}
                        aria-busy={generating}
                        onClick={() => void handleGenerateDraft()}
                      >
                        {generating
                          ? t("triage.criteria.generatingDraft")
                          : t("triage.criteria.generateDraft")}
                      </button>
                    </div>

                    <div
                      style={{
                        position: "relative",
                        flex: 1,
                        display: "flex",
                        flexDirection: "column",
                        minHeight: "200px",
                      }}
                    >
                      <textarea
                        aria-label={t("triage.criteria.profileEditorAria")}
                        style={textareaStyle}
                        value={draft.readerProfile}
                        maxLength={MAX_READER_PROFILE_CHARS}
                        placeholder={t("triage.criteria.profilePlaceholder")}
                        onChange={(e) => {
                          profileEditSeqRef.current += 1;
                          clearPreview();
                          setDraft((prev) => ({
                            ...prev,
                            readerProfile: truncateChars(
                              e.target.value,
                              MAX_READER_PROFILE_CHARS,
                            ),
                          }));
                        }}
                      />
                      <div
                        style={{
                          position: "absolute",
                          bottom: "10px",
                          right: "14px",
                          fontSize: "11px",
                          fontFamily: "var(--mono)",
                          color: "var(--muted)",
                          pointerEvents: "none",
                        }}
                      >
                        {t("triage.criteria.charCount", {
                          count: countChars(draft.readerProfile),
                          max: MAX_READER_PROFILE_CHARS,
                        })}
                      </div>
                    </div>

                    {/* Compact Quiet Preview Strip */}
                    <div
                      style={{
                        padding: "10px 14px",
                        borderRadius: "8px",
                        background: "var(--panel)",
                        border: "1px solid var(--hair)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "12px",
                      }}
                    >
                      <span style={{ fontSize: "12px", color: "var(--muted)" }}>
                        {t("triage.criteria.layersSummaryProfile")}
                      </span>
                      <button
                        type="button"
                        onClick={() => void loadPreview(null, null)}
                        style={{
                          border: "none",
                          background: "transparent",
                          color: "var(--accent)",
                          fontSize: "12px",
                          fontWeight: 500,
                          cursor: "pointer",
                          flexShrink: 0,
                        }}
                      >
                        {t("triage.criteria.previewBtn")}
                      </button>
                    </div>

                    {renderPreviewPanel()}

                    {/* Inline Adaptive Revote Summary Row */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "16px",
                        padding: "2px 0",
                      }}
                    >
                      <span style={{ fontSize: "13px", color: "var(--ink)" }}>
                        {t("triage.criteria.inlineRevoteLabel")}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={draft.revote.enabled}
                        aria-label={t("triage.criteria.inlineRevoteAria")}
                        style={switchTrackStyle(draft.revote.enabled)}
                        onClick={() => {
                          clearPreview();
                          setDraft((prev) => ({
                            ...prev,
                            revote: {
                              ...prev.revote,
                              enabled: !prev.revote.enabled,
                            },
                          }));
                        }}
                      >
                        <span style={switchThumbStyle(draft.revote.enabled)} />
                      </button>
                    </div>
                  </>
                )}

                {hydrated && tab === "revote" && (
                  <>
                    <div>
                      <h3
                        style={{
                          margin: 0,
                          fontFamily: "var(--serif)",
                          fontSize: "17px",
                          fontWeight: 600,
                        }}
                      >
                        {t("triage.criteria.revoteHeading")}
                      </h3>
                      <p
                        style={{
                          margin: "4px 0 0",
                          fontSize: "12.5px",
                          color: "var(--muted)",
                        }}
                      >
                        {t("triage.criteria.revoteDesc")}
                      </p>
                    </div>

                    <div
                      style={{
                        padding: "16px",
                        borderRadius: "8px",
                        border: "1px solid var(--hair)",
                        background: "var(--panel)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "16px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "16px",
                        }}
                      >
                        <div>
                          <div style={{ fontSize: "13.5px", fontWeight: 600 }}>
                            {t("triage.criteria.revoteToggleTitle")}
                          </div>
                          <div
                            style={{
                              fontSize: "12px",
                              color: "var(--muted)",
                              marginTop: "2px",
                            }}
                          >
                            {t("triage.criteria.revoteToggleDesc")}
                          </div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={draft.revote.enabled}
                          aria-label={t("triage.criteria.revoteToggleAria")}
                          style={switchTrackStyle(draft.revote.enabled)}
                          onClick={() => {
                            clearPreview();
                            setDraft((prev) => ({
                              ...prev,
                              revote: {
                                ...prev.revote,
                                enabled: !prev.revote.enabled,
                              },
                            }));
                          }}
                        >
                          <span
                            style={switchThumbStyle(draft.revote.enabled)}
                          />
                        </button>
                      </div>

                      <div
                        style={{
                          borderTop: "1px solid var(--hair)",
                          paddingTop: "14px",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "16px",
                        }}
                      >
                        <div>
                          <label
                            htmlFor="revote-boundary-margin"
                            style={{ fontSize: "13px", fontWeight: 500 }}
                          >
                            {t("triage.criteria.marginLabel")}
                          </label>
                          <div
                            style={{
                              fontSize: "12px",
                              color: "var(--muted)",
                              marginTop: "2px",
                            }}
                          >
                            {t("triage.criteria.marginDesc", {
                              margin: draft.revote.boundaryMargin.toFixed(1),
                            })}
                          </div>
                        </div>
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "10px",
                          }}
                        >
                          <input
                            id="revote-boundary-margin"
                            type="range"
                            min={0}
                            max={3}
                            step={0.1}
                            disabled={!draft.revote.enabled}
                            value={draft.revote.boundaryMargin}
                            onChange={(e) => {
                              clearPreview();
                              setDraft((prev) => ({
                                ...prev,
                                revote: {
                                  ...prev.revote,
                                  boundaryMargin: Number(e.target.value),
                                },
                              }));
                            }}
                          />
                          <span
                            style={{
                              fontFamily: "var(--mono)",
                              fontSize: "12px",
                              minWidth: "34px",
                              textAlign: "right",
                            }}
                          >
                            +{draft.revote.boundaryMargin.toFixed(1)}
                          </span>
                        </div>
                      </div>

                      <div
                        style={{
                          borderTop: "1px solid var(--hair)",
                          paddingTop: "14px",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "16px",
                        }}
                      >
                        <div>
                          <label
                            htmlFor="revote-max-extra"
                            style={{ fontSize: "13px", fontWeight: 500 }}
                          >
                            {t("triage.criteria.maxExtraLabel")}
                          </label>
                          <div
                            style={{
                              fontSize: "12px",
                              color: "var(--muted)",
                              marginTop: "2px",
                            }}
                          >
                            {t("triage.criteria.maxExtraDesc", {
                              total: 1 + draft.revote.maxExtraVotes,
                            })}
                          </div>
                        </div>
                        <select
                          id="revote-max-extra"
                          className="s-select"
                          disabled={!draft.revote.enabled}
                          value={draft.revote.maxExtraVotes}
                          onChange={(e) => {
                            clearPreview();
                            setDraft((prev) => ({
                              ...prev,
                              revote: {
                                ...prev.revote,
                                maxExtraVotes: Number(e.target.value),
                              },
                            }));
                          }}
                        >
                          <option value={1}>
                            {t("triage.criteria.maxExtraOption", {
                              count: 1,
                              total: 2,
                            })}
                          </option>
                          <option value={2}>
                            {t("triage.criteria.maxExtraOption", {
                              count: 2,
                              total: 3,
                            })}
                          </option>
                        </select>
                      </div>
                    </div>
                  </>
                )}

                {hydrated && tab === "folders" && (
                  <ScopeOverrideTab
                    heading={t("triage.criteria.foldersHeading")}
                    description={t("triage.criteria.foldersDesc")}
                    isLoading={foldersQuery.isLoading}
                    isError={foldersQuery.isError}
                    loadingText={t("common.loading")}
                    errorText={t("common.loadFailed")}
                    retryLabel={t("common.retry")}
                    onRetry={() => void foldersQuery.refetch()}
                    isEmpty={folders.length === 0}
                    emptyText={t("triage.criteria.foldersEmpty")}
                    selectAriaLabel={t("triage.criteria.selectFolderAria")}
                    selectValue={selectedFolderId ?? ""}
                    options={folders.map((folder) => {
                      const hasRule = Boolean(
                        draft.folderOverrides[String(folder.id)]?.trim(),
                      );
                      return {
                        id: folder.id,
                        label: `${folder.name}${hasRule ? t("triage.criteria.configuredSuffix") : ""}`,
                      };
                    })}
                    onSelectChange={(id) => {
                      setSelectedFolderId(id);
                      clearPreview();
                    }}
                    canEditSelected={selectedFolderId !== null}
                    activeRule={activeFolderRule}
                    clearOverrideLabel={t("triage.criteria.clearOverride")}
                    onClearOverride={() => {
                      if (selectedFolderId !== null) {
                        setScopeOverride(
                          "folderOverrides",
                          selectedFolderId,
                          "",
                        );
                      }
                    }}
                    editorAriaLabel={t("triage.criteria.folderEditorAria")}
                    editorPlaceholder={t("triage.criteria.folderPlaceholder")}
                    onChangeRule={(value) => {
                      if (selectedFolderId !== null) {
                        setScopeOverride(
                          "folderOverrides",
                          selectedFolderId,
                          value,
                        );
                      }
                    }}
                    charCountText={t("triage.criteria.charCount", {
                      count: countChars(activeFolderRule),
                      max: MAX_SCOPE_OVERRIDE_CHARS,
                    })}
                    layersSummaryText={t("triage.criteria.layersSummaryFolder")}
                    previewBtnLabel={t("triage.criteria.previewBtn")}
                    onPreview={() => void loadPreview(selectedFolderId, null)}
                    previewPanel={renderPreviewPanel()}
                  />
                )}

                {hydrated && tab === "feeds" && (
                  <ScopeOverrideTab
                    heading={t("triage.criteria.feedsHeading")}
                    description={t("triage.criteria.feedsDesc")}
                    isLoading={feedsQuery.isLoading}
                    isError={feedsQuery.isError}
                    loadingText={t("common.loading")}
                    errorText={t("common.loadFailed")}
                    retryLabel={t("common.retry")}
                    onRetry={() => void feedsQuery.refetch()}
                    isEmpty={feeds.length === 0}
                    emptyText={t("triage.criteria.feedsEmpty")}
                    searchSlot={
                      <input
                        type="search"
                        className="s-text-input"
                        aria-label={t("triage.criteria.filterFeedsAria")}
                        placeholder={t(
                          "triage.criteria.filterFeedsPlaceholder",
                        )}
                        value={feedSearch}
                        onChange={(e) => setFeedSearch(e.target.value)}
                        style={{ width: "180px" }}
                      />
                    }
                    selectAriaLabel={t("triage.criteria.selectFeedAria")}
                    selectDisabled={filteredFeeds.length === 0}
                    selectValue={hasVisibleFeed ? (selectedFeedId ?? "") : ""}
                    options={filteredFeeds.map((feed) => {
                      const hasRule = Boolean(
                        draft.feedOverrides[String(feed.id)]?.trim(),
                      );
                      const folderLabel =
                        feed.folderId != null
                          ? folderNameById.get(feed.folderId)
                          : null;
                      return {
                        id: feed.id,
                        label: `${feed.title}${folderLabel ? ` · ${folderLabel}` : ""}${hasRule ? t("triage.criteria.configuredSuffix") : ""}`,
                      };
                    })}
                    onSelectChange={(id) => {
                      setSelectedFeedId(id);
                      clearPreview();
                    }}
                    canEditSelected={hasVisibleFeed}
                    showNoMatch={filteredFeeds.length === 0}
                    noMatchText={t("triage.criteria.feedsNoMatch")}
                    activeRule={activeFeedRule}
                    clearOverrideLabel={t("triage.criteria.clearOverride")}
                    onClearOverride={() => {
                      if (selectedFeedId !== null) {
                        setScopeOverride("feedOverrides", selectedFeedId, "");
                      }
                    }}
                    editorAriaLabel={t("triage.criteria.feedEditorAria")}
                    editorPlaceholder={t("triage.criteria.feedPlaceholder")}
                    onChangeRule={(value) => {
                      if (selectedFeedId !== null) {
                        setScopeOverride(
                          "feedOverrides",
                          selectedFeedId,
                          value,
                        );
                      }
                    }}
                    charCountText={t("triage.criteria.charCount", {
                      count: countChars(activeFeedRule),
                      max: MAX_SCOPE_OVERRIDE_CHARS,
                    })}
                    layersSummaryText={t("triage.criteria.layersSummaryFeed")}
                    previewDisabled={!hasVisibleFeed}
                    previewBtnLabel={t("triage.criteria.previewBtn")}
                    onPreview={() => {
                      if (hasVisibleFeed) {
                        void loadPreview(null, selectedFeedId);
                      }
                    }}
                    previewPanel={hasVisibleFeed ? renderPreviewPanel() : null}
                  />
                )}
              </div>

              {/* Footer Bar */}
              <footer
                style={{
                  padding: "14px 32px",
                  borderTop: "1px solid var(--hair)",
                  background: "var(--panel-2)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexShrink: 0,
                }}
              >
                <button
                  type="button"
                  className="s-btn ghost"
                  disabled={!hydrated}
                  onClick={handleResetDefaults}
                >
                  {t("triage.criteria.resetDefaults")}
                </button>
                <div
                  style={{ display: "flex", alignItems: "center", gap: "10px" }}
                >
                  <button
                    type="button"
                    className="s-btn"
                    onClick={requestClose}
                  >
                    {t("triage.criteria.cancel")}
                  </button>
                  <button
                    type="button"
                    className="s-btn primary"
                    disabled={
                      !hydrated ||
                      saving ||
                      configQuery.isLoading ||
                      configQuery.isError
                    }
                    aria-busy={saving}
                    onClick={() => void handleSave()}
                  >
                    {saving
                      ? t("triage.criteria.saving")
                      : t("triage.criteria.save")}
                  </button>
                </div>
              </footer>
            </section>
          </div>
        </div>
      </div>
      {confirmDiscard && (
        <div style={{ position: "relative", zIndex: 170 }}>
          <ConfirmDialog
            title={pickLocaleCopy(i18n.language, {
              en: "Discard unsaved changes?",
              zh: "放弃未保存的更改？",
              ja: "未保存の変更を破棄しますか？",
            })}
            message={pickLocaleCopy(i18n.language, {
              en: "You have unsaved edits to your triage criteria. Closing now will discard them.",
              zh: "当前分诊标准包含未保存的修改，关闭弹窗后这些改动将丢失。",
              ja: "トリアージ基準に未保存の変更があります。閉じると変更は失われます。",
            })}
            confirmLabel={pickLocaleCopy(i18n.language, {
              en: "Discard changes",
              zh: "放弃修改",
              ja: "変更を破棄",
            })}
            onConfirm={() => {
              setConfirmDiscard(false);
              onClose();
            }}
            onClose={() => setConfirmDiscard(false)}
          />
        </div>
      )}
      {confirmReset && (
        <div style={{ position: "relative", zIndex: 170 }}>
          <ConfirmDialog
            title={t("triage.criteria.resetDefaults")}
            message={pickLocaleCopy(i18n.language, {
              en: "Reset reader profile, adaptive revote settings, and all folder/feed overrides back to defaults?",
              zh: "确定要将读者画像、边界复核策略以及全部文件夹和订阅源覆盖规则恢复为默认配置吗？",
              ja: "読者プロファイル、再投票設定、およびすべてのフォルダ・フィードの上書きルールを初期値に戻しますか？",
            })}
            confirmLabel={t("triage.criteria.resetDefaults")}
            onConfirm={confirmResetDefaults}
            onClose={() => setConfirmReset(false)}
          />
        </div>
      )}
    </>,
    document.body,
  );
}

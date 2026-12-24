import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import * as api from "../api";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { registerOverlayEscape } from "../lib/overlay";
import { reportError, useToasts } from "../toast";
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

interface Props {
  onClose: () => void;
}

export default function TriageCriteriaDialog({ onClose }: Props) {
  const qc = useQueryClient();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);
  useEffect(() => registerOverlayEscape(onClose), [onClose]);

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
  const [hydrated, setHydrated] = useState(false);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [draftNote, setDraftNote] = useState<string | null>(null);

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
      setDraft(normalizeCriteriaConfig(configQuery.data));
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
      setSelectedFeedId(filteredFeeds[0].id);
      clearPreview();
    }
  }, [filteredFeeds, selectedFeedId, clearPreview]);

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
  const activeFeedKey = selectedFeedId !== null ? String(selectedFeedId) : null;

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
        setDraftNote("生成的草稿为空，已保留当前读者画像内容");
        return;
      }
      if (profileEditSeqRef.current !== editSeqAtStart) {
        setDraftNote("生成期间内容已变更，已保留你的当前编辑");
        return;
      }
      setDraft((prev) => ({
        ...prev,
        readerProfile: truncateChars(result.draft, MAX_READER_PROFILE_CHARS),
      }));
      clearPreview();
      setDraftNote(
        result.mergedWithExisting
          ? `已结合 ${result.feedCount} 个订阅源、${result.starredCount} 篇星标与 ${result.highlightCount} 条划线温和融合画像草稿`
          : `已基于 ${result.feedCount} 个订阅源、${result.starredCount} 篇星标与 ${result.highlightCount} 条划线生成草稿`,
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
      useToasts.getState().push({
        text: "分诊标准与读者画像已保存",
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
    profileEditSeqRef.current += 1;
    setDraft(DEFAULT_CONFIG);
    clearPreview();
    setDraftNote("已恢复默认配置，点击「保存配置」生效");
  };

  const setFolderOverride = (folderId: number, value: string) => {
    const key = String(folderId);
    setDraft((prev) => {
      const next = { ...prev.folderOverrides };
      if (value.trim().length === 0) {
        delete next[key];
      } else {
        next[key] = truncateChars(value, MAX_SCOPE_OVERRIDE_CHARS);
      }
      return { ...prev, folderOverrides: next };
    });
  };

  const setFeedOverride = (feedId: number, value: string) => {
    const key = String(feedId);
    setDraft((prev) => {
      const next = { ...prev.feedOverrides };
      if (value.trim().length === 0) {
        delete next[key];
      } else {
        next[key] = truncateChars(value, MAX_SCOPE_OVERRIDE_CHARS);
      }
      return { ...prev, feedOverrides: next };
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

  const navBtnStyle = (active: boolean): CSSProperties => ({
    width: "100%",
    textAlign: "left",
    padding: "10px 12px",
    borderRadius: "8px",
    border: "none",
    borderLeft: active ? "2px solid var(--accent)" : "2px solid transparent",
    background: active ? "var(--panel-2)" : "transparent",
    color: active ? "var(--accent)" : "var(--muted)",
    fontSize: "13px",
    fontWeight: active ? 600 : 400,
    cursor: "pointer",
    transition: "background 150ms ease, color 150ms ease",
  });

  const outlinedBtnStyle: CSSProperties = {
    padding: "7px 14px",
    borderRadius: "8px",
    border: "1px solid var(--control-border)",
    background: "var(--panel-2)",
    color: "var(--ink)",
    fontSize: "12px",
    fontWeight: 500,
    cursor: "pointer",
    flexShrink: 0,
  };

  const primaryBtnStyle: CSSProperties = {
    padding: "7px 18px",
    borderRadius: "8px",
    border: "1px solid var(--accent)",
    background: "var(--accent)",
    color: "var(--on-accent)",
    fontSize: "12px",
    fontWeight: 500,
    cursor: "pointer",
    flexShrink: 0,
  };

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
            生效层级预览
            {previewData
              ? ` · ${previewData.activeLayers.join(" -> ")} · ${previewData.charCount} 字符`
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
            收起
          </button>
        </div>
        {previewLoading ? (
          <div style={{ fontSize: "12px", color: "var(--muted)" }}>
            正在解析生效提示词…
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

  return (
    <div
      className="modal-backdrop"
      {...backdropProps}
      style={{ padding: "24px" }}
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
            AI 分诊标准与读者画像
          </h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            style={{
              border: "none",
              background: "transparent",
              color: "var(--muted)",
              cursor: "pointer",
              padding: "4px",
              borderRadius: "6px",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="x" size={18} />
          </button>
        </header>

        {/* Two-Column Body */}
        <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
          {/* Left Navigation Sidebar */}
          <aside
            aria-label="分诊标准作用域"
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
              aria-current={tab === "profile" ? "page" : undefined}
              style={navBtnStyle(tab === "profile")}
              onClick={() => switchTab("profile")}
            >
              全局读者画像
            </button>
            <button
              type="button"
              aria-current={tab === "revote" ? "page" : undefined}
              style={navBtnStyle(tab === "revote")}
              onClick={() => switchTab("revote")}
            >
              复核策略
            </button>
            <button
              type="button"
              aria-current={tab === "folders" ? "page" : undefined}
              style={navBtnStyle(tab === "folders")}
              onClick={() => switchTab("folders")}
            >
              文件夹覆盖 ({folderOverrideCount})
            </button>
            <button
              type="button"
              aria-current={tab === "feeds" ? "page" : undefined}
              style={navBtnStyle(tab === "feeds")}
              onClick={() => switchTab("feeds")}
            >
              订阅源覆盖 ({feedOverrideCount})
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
                  正在加载分诊标准与读者画像…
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
                  <span>无法加载当前分诊配置，请重试后再编辑保存。</span>
                  <button
                    type="button"
                    style={outlinedBtnStyle}
                    onClick={() => void configQuery.refetch()}
                  >
                    重试
                  </button>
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
                        全局读者画像
                      </h3>
                      <p
                        style={{
                          margin: "4px 0 0",
                          fontSize: "12.5px",
                          color: "var(--muted)",
                        }}
                      >
                        描述你的关注领域与排除方向，与各分类判据解耦
                      </p>
                    </div>
                    <button
                      type="button"
                      style={{
                        ...outlinedBtnStyle,
                        opacity: generating ? 0.65 : 1,
                      }}
                      disabled={generating}
                      aria-busy={generating}
                      onClick={() => void handleGenerateDraft()}
                    >
                      {generating ? "正在生成草稿…" : "从阅读足迹生成草稿"}
                    </button>
                  </div>

                  {draftNote && (
                    <div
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
                      aria-label="全局读者画像 Markdown 编辑器"
                      style={textareaStyle}
                      value={draft.readerProfile}
                      maxLength={MAX_READER_PROFILE_CHARS}
                      placeholder={
                        "## 关注方向\n- 分布式存储、SQLite 与本地优先软件架构\n- AI 工程实践与深度评测\n\n## 降权与不想看\n- 标题党营销号、重复转发的公关通稿"
                      }
                      onChange={(e) => {
                        profileEditSeqRef.current += 1;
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
                      {countChars(draft.readerProfile)} /{" "}
                      {MAX_READER_PROFILE_CHARS} 字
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
                      底座 -&gt; 读者画像 -&gt; 文件夹 -&gt;
                      单源（冲突时单源优先）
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
                      预览生效提示词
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
                      低分边界自动触发单篇复核投票（全票低分才入抽屉，异常自动放行）
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={draft.revote.enabled}
                      aria-label="低分边界自动触发单篇复核投票"
                      style={switchTrackStyle(draft.revote.enabled)}
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          revote: {
                            ...prev.revote,
                            enabled: !prev.revote.enabled,
                          },
                        }))
                      }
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
                      复核策略
                    </h3>
                    <p
                      style={{
                        margin: "4px 0 0",
                        fontSize: "12.5px",
                        color: "var(--muted)",
                      }}
                    >
                      消除批量打分的批内对比漂移，仅在低分及低分边界样本上触发单篇独立复核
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
                          启用低分边界单篇自适应复核
                        </div>
                        <div
                          style={{
                            fontSize: "12px",
                            color: "var(--muted)",
                            marginTop: "2px",
                          }}
                        >
                          出现正常或高分票即提前停票；全票低分且有效票 ≥ 2
                          才入低相关抽屉；报错自动 fail-open 放行
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={draft.revote.enabled}
                        aria-label="启用低分边界单篇自适应复核"
                        style={switchTrackStyle(draft.revote.enabled)}
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            revote: {
                              ...prev.revote,
                              enabled: !prev.revote.enabled,
                            },
                          }))
                        }
                      >
                        <span style={switchThumbStyle(draft.revote.enabled)} />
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
                          低分边界容差窗口（+分值）
                        </label>
                        <div
                          style={{
                            fontSize: "12px",
                            color: "var(--muted)",
                            marginTop: "2px",
                          }}
                        >
                          首轮得分低于「低分阈值 +{" "}
                          {draft.revote.boundaryMargin.toFixed(1)}
                          」的文章将触发单篇独立复核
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
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              revote: {
                                ...prev.revote,
                                boundaryMargin: Number(e.target.value),
                              },
                            }))
                          }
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
                          单篇最大追加复核次数
                        </label>
                        <div
                          style={{
                            fontSize: "12px",
                            color: "var(--muted)",
                            marginTop: "2px",
                          }}
                        >
                          控制额外 Token 消耗，总计最多{" "}
                          {1 + draft.revote.maxExtraVotes} 票
                        </div>
                      </div>
                      <select
                        id="revote-max-extra"
                        disabled={!draft.revote.enabled}
                        value={draft.revote.maxExtraVotes}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            revote: {
                              ...prev.revote,
                              maxExtraVotes: Number(e.target.value),
                            },
                          }))
                        }
                        style={{
                          height: "32px",
                          padding: "0 10px",
                          borderRadius: "8px",
                          border: "1px solid var(--control-border)",
                          background: "var(--panel-2)",
                          color: "var(--ink)",
                          fontSize: "12.5px",
                        }}
                      >
                        <option value={1}>1 次（总计 2 票）</option>
                        <option value={2}>2 次（总计 3 票）</option>
                      </select>
                    </div>
                  </div>
                </>
              )}

              {hydrated && tab === "folders" && (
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
                      文件夹覆盖判据
                    </h3>
                    <p
                      style={{
                        margin: "4px 0 0",
                        fontSize: "12.5px",
                        color: "var(--muted)",
                      }}
                    >
                      为指定订阅分类补充或覆盖初筛标准（优先级高于全局读者画像）
                    </p>
                  </div>

                  {folders.length === 0 ? (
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
                      暂无订阅文件夹。创建文件夹后可在此配置分类级覆盖判据。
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
                        <select
                          aria-label="选择文件夹"
                          value={selectedFolderId ?? ""}
                          onChange={(e) => {
                            setSelectedFolderId(Number(e.target.value));
                            clearPreview();
                          }}
                          style={{
                            flex: 1,
                            height: "34px",
                            padding: "0 10px",
                            borderRadius: "8px",
                            border: "1px solid var(--control-border)",
                            background: "var(--paper)",
                            color: "var(--ink)",
                            fontSize: "13px",
                          }}
                        >
                          {folders.map((folder) => {
                            const hasRule = Boolean(
                              draft.folderOverrides[String(folder.id)]?.trim(),
                            );
                            return (
                              <option key={folder.id} value={folder.id}>
                                {folder.name}
                                {hasRule ? "（已配置）" : ""}
                              </option>
                            );
                          })}
                        </select>
                        {selectedFolderId !== null && activeFolderRule && (
                          <button
                            type="button"
                            style={outlinedBtnStyle}
                            onClick={() =>
                              setFolderOverride(selectedFolderId, "")
                            }
                          >
                            清空此覆盖
                          </button>
                        )}
                      </div>

                      {selectedFolderId !== null && (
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
                            aria-label="文件夹覆盖判据"
                            style={textareaStyle}
                            value={activeFolderRule}
                            maxLength={MAX_SCOPE_OVERRIDE_CHARS}
                            placeholder="例如：该分类为行业快讯，仅保留含一手基准数据、架构复盘或重大版本发布的条目；纯融资通稿与二次转述降权。"
                            onChange={(e) =>
                              setFolderOverride(
                                selectedFolderId,
                                e.target.value,
                              )
                            }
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
                            {countChars(activeFolderRule)} /{" "}
                            {MAX_SCOPE_OVERRIDE_CHARS} 字
                          </div>
                        </div>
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
                        <span
                          style={{ fontSize: "12px", color: "var(--muted)" }}
                        >
                          生效顺序：底座 -&gt; 读者画像 -&gt; 当前文件夹覆盖
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void loadPreview(selectedFolderId, null)
                          }
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "var(--accent)",
                            fontSize: "12px",
                            fontWeight: 500,
                            cursor: "pointer",
                          }}
                        >
                          预览生效提示词
                        </button>
                      </div>

                      {renderPreviewPanel()}
                    </>
                  )}
                </>
              )}

              {hydrated && tab === "feeds" && (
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
                      订阅源覆盖判据
                    </h3>
                    <p
                      style={{
                        margin: "4px 0 0",
                        fontSize: "12.5px",
                        color: "var(--muted)",
                      }}
                    >
                      为单个订阅源设置最高优先级判据，冲突时覆盖文件夹与全局画像
                    </p>
                  </div>

                  {feeds.length === 0 ? (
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
                      暂无订阅源。添加订阅源后可在此配置单源覆盖判据。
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
                        <input
                          type="search"
                          aria-label="筛选订阅源"
                          placeholder="搜索订阅源…"
                          value={feedSearch}
                          onChange={(e) => setFeedSearch(e.target.value)}
                          style={{
                            width: "180px",
                            height: "34px",
                            padding: "0 10px",
                            borderRadius: "8px",
                            border: "1px solid var(--control-border)",
                            background: "var(--paper)",
                            color: "var(--ink)",
                            fontSize: "12.5px",
                          }}
                        />
                        <select
                          aria-label="选择订阅源"
                          disabled={filteredFeeds.length === 0}
                          value={
                            filteredFeeds.some((f) => f.id === selectedFeedId)
                              ? (selectedFeedId ?? "")
                              : ""
                          }
                          onChange={(e) => {
                            setSelectedFeedId(Number(e.target.value));
                            clearPreview();
                          }}
                          style={{
                            flex: 1,
                            height: "34px",
                            padding: "0 10px",
                            borderRadius: "8px",
                            border: "1px solid var(--control-border)",
                            background: "var(--paper)",
                            color: "var(--ink)",
                            fontSize: "13px",
                          }}
                        >
                          {filteredFeeds.map((feed) => {
                            const hasRule = Boolean(
                              draft.feedOverrides[String(feed.id)]?.trim(),
                            );
                            const folderLabel =
                              feed.folderId != null
                                ? folderNameById.get(feed.folderId)
                                : null;
                            return (
                              <option key={feed.id} value={feed.id}>
                                {feed.title}
                                {folderLabel ? ` · ${folderLabel}` : ""}
                                {hasRule ? "（已配置）" : ""}
                              </option>
                            );
                          })}
                        </select>
                        {selectedFeedId !== null && activeFeedRule && (
                          <button
                            type="button"
                            style={outlinedBtnStyle}
                            onClick={() => setFeedOverride(selectedFeedId, "")}
                          >
                            清空此覆盖
                          </button>
                        )}
                      </div>

                      {filteredFeeds.length === 0 ? (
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
                          未找到匹配的订阅源。
                        </div>
                      ) : (
                        selectedFeedId !== null && (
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
                              aria-label="订阅源覆盖判据"
                              style={textareaStyle}
                              value={activeFeedRule}
                              maxLength={MAX_SCOPE_OVERRIDE_CHARS}
                              placeholder="例如：该独立作者的深度长文默认放宽初筛标准，即使篇幅较短的随笔也避免归入低相关抽屉。"
                              onChange={(e) =>
                                setFeedOverride(selectedFeedId, e.target.value)
                              }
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
                              {countChars(activeFeedRule)} /{" "}
                              {MAX_SCOPE_OVERRIDE_CHARS} 字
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
                        <span
                          style={{ fontSize: "12px", color: "var(--muted)" }}
                        >
                          生效顺序：底座 -&gt; 读者画像 -&gt; 所属文件夹 -&gt;
                          当前单源（最高优先级）
                        </span>
                        <button
                          type="button"
                          onClick={() => void loadPreview(null, selectedFeedId)}
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "var(--accent)",
                            fontSize: "12px",
                            fontWeight: 500,
                            cursor: "pointer",
                          }}
                        >
                          预览生效提示词
                        </button>
                      </div>

                      {renderPreviewPanel()}
                    </>
                  )}
                </>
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
                disabled={!hydrated}
                onClick={handleResetDefaults}
                style={{
                  border: "none",
                  background: "transparent",
                  color: "var(--muted)",
                  fontSize: "12px",
                  fontWeight: 500,
                  cursor: hydrated ? "pointer" : "default",
                  opacity: hydrated ? 1 : 0.5,
                  padding: "6px 4px",
                }}
              >
                重置默认
              </button>
              <div
                style={{ display: "flex", alignItems: "center", gap: "10px" }}
              >
                <button
                  type="button"
                  style={outlinedBtnStyle}
                  onClick={onClose}
                >
                  取消
                </button>
                <button
                  type="button"
                  style={{
                    ...primaryBtnStyle,
                    opacity: !hydrated || saving ? 0.65 : 1,
                    cursor: !hydrated || saving ? "default" : "pointer",
                  }}
                  disabled={
                    !hydrated ||
                    saving ||
                    configQuery.isLoading ||
                    configQuery.isError
                  }
                  aria-busy={saving}
                  onClick={() => void handleSave()}
                >
                  {saving ? "保存中…" : "保存配置"}
                </button>
              </div>
            </footer>
          </section>
        </div>
      </div>
    </div>
  );
}

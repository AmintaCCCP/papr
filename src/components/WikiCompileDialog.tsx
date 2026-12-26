// Single-column human-approval modal for compiling cross-article highlights
// into an Obsidian-compatible local Markdown Vault Wiki.

import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { registerOverlayEscape } from "../lib/overlay";
import { reportError } from "../toast";
import type { HighlightWithArticle } from "../types";
import Icon from "./Icon";
import "./WikiCompileDialog.css";

export interface WikiSourceHighlightInput {
  highlightId: number;
  articleId: number;
  articleTitle: string;
  articleUrl: string | null;
  feedTitle: string;
  quote: string;
  note: string;
  createdAt: string;
}

export interface WikiQuoteCitation {
  highlightId: number | null;
  articleId: number;
  articleTitle: string;
  articleUrl: string | null;
  quote: string;
  note: string;
  verified: boolean;
  rejectionReason: string | null;
}

export interface WikiExistingPage {
  relativePath: string;
  title: string;
  domain: string;
  slug: string;
  tags: string[];
  sources: string[];
  updated: string | null;
  excerpt: string;
  lineCount: number;
}

export type WikiMergeMode = "create" | "merge";

export interface WikiDraftPage {
  id: string;
  title: string;
  slug: string;
  domain: string;
  tags: string[];
  summaryParagraphs: string[];
  quotes: WikiQuoteCitation[];
  rejectedQuotes: WikiQuoteCitation[];
  verifiedCount: number;
  totalCandidateQuotes: number;
  mode: WikiMergeMode;
  existingMatch: WikiExistingPage | null;
  keep: boolean;
}

export interface WikiDraftBatch {
  batchId: string;
  vaultPath: string;
  createdAt: string;
  updatedAt: string;
  sourceHighlightCount: number;
  sourceArticleCount: number;
  drafts: WikiDraftPage[];
}

export interface WikiMergePreview {
  relativePath: string;
  targetExists: boolean;
  existingLineCount: number;
  newLineCount: number;
  addedQuoteCount: number;
  summary: string;
  renderedMarkdown: string;
}

export interface WikiWriteResult {
  batchId: string;
  writtenPaths: string[];
  backupPaths: string[];
  indexUpdated: boolean;
  sourcesUpdated: boolean;
}

export interface WikiCompileDialogProps {
  highlights: HighlightWithArticle[];
  initialVaultPath: string;
  onClose: () => void;
  onToast: (msg: string) => void;
}

const DEFAULT_DOMAINS = [
  "systems",
  "design",
  "local-first",
  "ai",
  "engineering",
  "product",
  "research",
  "general",
];

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Mirrors `papr_core::wiki_compile::sanitize_segment` for instant slug updates. */
export function slugifyWikiTitle(raw: string, fallback = "untitled"): string {
  let out = "";
  let charCount = 0;
  let prevDash = false;
  for (const ch of raw.trim()) {
    if (/[a-zA-Z0-9]/.test(ch)) {
      out += ch.toLowerCase();
      charCount += 1;
      prevDash = false;
    } else if (/[\p{L}\p{N}]/u.test(ch)) {
      const lower = ch.toLowerCase();
      out += lower;
      charCount += [...lower].length;
      prevDash = false;
    } else if (/[\s\-_/.]/.test(ch) && !prevDash && charCount > 0) {
      out += "-";
      charCount += 1;
      prevDash = true;
    }
    if (charCount >= 64) break;
  }
  const trimmed = out.replace(/^-+|-+$/g, "");
  if (!trimmed || trimmed === "." || trimmed === "..") return fallback;
  if (WINDOWS_RESERVED_NAMES.test(trimmed)) return `${trimmed}-page`;
  return trimmed;
}

function withUniqueKeys<T>(
  items: T[],
  baseKey: (item: T) => string,
): Array<{ key: string; item: T }> {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const base = baseKey(item);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return { key: seen === 0 ? base : `${base}#${seen}`, item };
  });
}

function toSourceHighlights(
  highlights: HighlightWithArticle[],
): WikiSourceHighlightInput[] {
  return highlights.map((h) => ({
    highlightId: h.id,
    articleId: h.articleId,
    articleTitle: h.articleTitle || "未命名文章",
    articleUrl: h.articleUrl ?? null,
    feedTitle: h.feedTitle || "",
    quote: h.quote,
    note: h.note || "",
    createdAt: h.createdAt || "",
  }));
}

export default function WikiCompileDialog({
  highlights,
  initialVaultPath,
  onClose,
  onToast,
}: WikiCompileDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [vaultPath, setVaultPath] = useState(initialVaultPath.trim());
  const [existingPages, setExistingPages] = useState<WikiExistingPage[]>([]);
  const [savedBatches, setSavedBatches] = useState<WikiDraftBatch[]>([]);
  const [dismissedRecovery, setDismissedRecovery] = useState(false);

  const [batch, setBatch] = useState<WikiDraftBatch | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [mergePreview, setMergePreview] = useState<WikiMergePreview | null>(
    null,
  );
  const [tagDraft, setTagDraft] = useState("");

  const [compiling, setCompiling] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [approving, setApproving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => registerOverlayEscape(onClose), [onClose]);

  // Scan existing vault pages & check `.drafts/` for interruption recovery
  // whenever the target vault directory changes.
  useEffect(() => {
    if (!vaultPath) {
      setExistingPages([]);
      setSavedBatches([]);
      return;
    }
    let cancelled = false;
    setDismissedRecovery(false);
    void Promise.allSettled([
      invoke<WikiExistingPage[]>("wiki_scan_vault", { vaultPath }),
      invoke<WikiDraftBatch[]>("wiki_list_drafts", { vaultPath }),
    ]).then(([pagesRes, draftsRes]) => {
      if (cancelled) return;
      if (pagesRes.status === "fulfilled") {
        setExistingPages(pagesRes.value ?? []);
      } else {
        setExistingPages([]);
      }
      if (draftsRes.status === "fulfilled") {
        setSavedBatches(draftsRes.value ?? []);
      } else {
        setSavedBatches([]);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [vaultPath]);

  const activeDraft = batch?.drafts[activeIndex] ?? null;

  // Fetch live merge/overwrite diff summary for the currently viewed draft.
  useEffect(() => {
    if (!vaultPath || !activeDraft) {
      setMergePreview(null);
      return;
    }
    let cancelled = false;
    void invoke<WikiMergePreview>("wiki_preview_merge", {
      vaultPath,
      draft: activeDraft,
    })
      .then((res) => {
        if (!cancelled) setMergePreview(res);
      })
      .catch(() => {
        if (!cancelled) setMergePreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [vaultPath, activeDraft]);

  const domainOptions = useMemo(() => {
    const set = new Set<string>(DEFAULT_DOMAINS);
    for (const p of existingPages) {
      if (p.domain) set.add(p.domain);
    }
    if (activeDraft?.domain) set.add(activeDraft.domain);
    return Array.from(set);
  }, [existingPages, activeDraft?.domain]);

  const keptCount = useMemo(
    () => (batch ? batch.drafts.filter((d) => d.keep).length : 0),
    [batch],
  );

  const uniqueArticleCount = useMemo(
    () => new Set(highlights.map((h) => h.articleId)).size,
    [highlights],
  );

  const updateActiveDraft = useCallback(
    (updater: (draft: WikiDraftPage) => WikiDraftPage) => {
      setBatch((prev) => {
        if (!prev) return prev;
        const nextDrafts = prev.drafts.map((d, i) =>
          i === activeIndex ? updater(d) : d,
        );
        return { ...prev, drafts: nextDrafts };
      });
    },
    [activeIndex],
  );

  const selectTab = useCallback((idx: number) => {
    setActiveIndex(idx);
    setTagDraft("");
  }, []);

  const handleTabKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    if (!batch || batch.drafts.length <= 1) return;
    const total = batch.drafts.length;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") {
      nextIdx = (idx + 1) % total;
    } else if (e.key === "ArrowLeft") {
      nextIdx = (idx - 1 + total) % total;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = total - 1;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      selectTab(nextIdx);
      tabRefs.current[nextIdx]?.focus();
    }
  };

  const handlePickVaultFolder = async () => {
    setErrorMsg(null);
    try {
      const picked = await invoke<string | null>("wiki_pick_vault_folder");
      if (!mountedRef.current) return;
      const nextPath = picked?.trim();
      if (nextPath && nextPath !== vaultPath) {
        setVaultPath(nextPath);
        setBatch(null);
        setActiveIndex(0);
        setMergePreview(null);
        setTagDraft("");
        setErrorMsg(null);
      }
    } catch (err) {
      if (mountedRef.current) reportError(err);
    }
  };

  const handleStartCompile = async () => {
    if (!vaultPath) {
      setErrorMsg("请先选择本地 Obsidian / Markdown Vault 目录。");
      return;
    }
    if (highlights.length === 0) {
      setErrorMsg("当前没有可编译的高亮或批注。");
      return;
    }
    setCompiling(true);
    setErrorMsg(null);
    try {
      const compiled = await invoke<WikiDraftBatch>("wiki_compile_highlights", {
        vaultPath,
        highlights: toSourceHighlights(highlights),
      });
      if (!mountedRef.current) return;
      setBatch(compiled);
      setActiveIndex(0);
      setTagDraft("");
      setSavedBatches((prev) => [
        compiled,
        ...prev.filter((b) => b.batchId !== compiled.batchId),
      ]);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg =
        err instanceof Error
          ? err.message
          : typeof err === "object" && err !== null && "detail" in err
            ? String((err as { detail?: unknown }).detail ?? "编译失败")
            : String(err);
      setErrorMsg(msg);
      reportError(err);
    } finally {
      if (mountedRef.current) setCompiling(false);
    }
  };

  const handleRestoreBatch = (saved: WikiDraftBatch) => {
    setBatch(saved);
    setActiveIndex(0);
    setTagDraft("");
    setErrorMsg(null);
    onToast(`已恢复草稿批次（共 ${saved.drafts.length} 篇）`);
  };

  const handleTitleChange = (newTitle: string) => {
    updateActiveDraft((draft) => {
      const candidateSlug =
        draft.mode === "merge" && draft.existingMatch
          ? draft.slug
          : slugifyWikiTitle(newTitle, draft.slug || "untitled");
      const matched =
        existingPages.find(
          (p) => p.domain === draft.domain && p.slug === candidateSlug,
        ) ??
        existingPages.find((p) => p.slug === candidateSlug) ??
        null;
      const nextMode: WikiMergeMode =
        draft.mode === "merge" && !matched ? "create" : draft.mode;
      const finalSlug =
        nextMode === "create" && draft.mode === "merge"
          ? slugifyWikiTitle(newTitle, "untitled")
          : candidateSlug;
      return {
        ...draft,
        title: newTitle,
        slug: finalSlug,
        mode: nextMode,
        existingMatch: matched,
      };
    });
  };

  const handleDomainChange = (newDomain: string) => {
    updateActiveDraft((draft) => {
      const matched =
        existingPages.find(
          (p) => p.domain === newDomain && p.slug === draft.slug,
        ) ?? null;
      return {
        ...draft,
        domain: newDomain,
        existingMatch: matched,
        mode: matched ? "merge" : "create",
      };
    });
  };

  const handleModeChange = (nextMode: WikiMergeMode) => {
    updateActiveDraft((draft) => {
      if (nextMode === "merge") {
        const target = draft.existingMatch ?? existingPages[0] ?? null;
        if (target) {
          return {
            ...draft,
            mode: "merge",
            domain: target.domain,
            slug: target.slug,
            existingMatch: target,
          };
        }
      }
      return {
        ...draft,
        mode: nextMode,
        slug:
          nextMode === "create"
            ? slugifyWikiTitle(draft.title, draft.slug || "untitled")
            : draft.slug,
      };
    });
  };

  const handleSelectMergeTarget = (relativePath: string) => {
    const found =
      existingPages.find((p) => p.relativePath === relativePath) ?? null;
    if (!found) return;
    updateActiveDraft((draft) => ({
      ...draft,
      mode: "merge",
      domain: found.domain,
      slug: found.slug,
      existingMatch: found,
    }));
  };

  const handleAddTag = () => {
    const clean = tagDraft.trim().toLowerCase();
    if (!clean) return;
    updateActiveDraft((draft) => {
      if (draft.tags.includes(clean)) return draft;
      return { ...draft, tags: [...draft.tags, clean] };
    });
    setTagDraft("");
  };

  const handleRemoveTag = (tag: string) => {
    updateActiveDraft((draft) => ({
      ...draft,
      tags: draft.tags.filter((t) => t !== tag),
    }));
  };

  const buildBatchWithPendingTag = (
    currentBatch: WikiDraftBatch,
  ): WikiDraftBatch => {
    const clean = tagDraft.trim().toLowerCase();
    if (!clean) return { ...currentBatch, vaultPath };
    const nextDrafts = currentBatch.drafts.map((d, i) => {
      if (i !== activeIndex || d.tags.includes(clean)) return d;
      return { ...d, tags: [...d.tags, clean] };
    });
    return { ...currentBatch, vaultPath, drafts: nextDrafts };
  };

  const handleSaveDraft = async () => {
    if (!vaultPath || !batch || savingDraft) return;
    const payloadBatch = buildBatchWithPendingTag(batch);
    if (tagDraft.trim()) {
      setBatch(payloadBatch);
      setTagDraft("");
    }
    setSavingDraft(true);
    setErrorMsg(null);
    try {
      const saved = await invoke<WikiDraftBatch>("wiki_save_draft", {
        vaultPath,
        batch: payloadBatch,
      });
      if (!mountedRef.current) return;
      setBatch(saved);
      setSavedBatches((prev) => [
        saved,
        ...prev.filter((b) => b.batchId !== saved.batchId),
      ]);
      onToast("草稿已暂存至 .drafts，下次打开可继续审批");
    } catch (err) {
      if (mountedRef.current) reportError(err);
    } finally {
      if (mountedRef.current) setSavingDraft(false);
    }
  };

  const handleApproveAndWrite = async () => {
    if (!vaultPath || !batch || approving || keptCount === 0) return;
    const payloadBatch = buildBatchWithPendingTag(batch);
    if (tagDraft.trim()) {
      setBatch(payloadBatch);
      setTagDraft("");
    }
    setApproving(true);
    setErrorMsg(null);
    try {
      const res = await invoke<WikiWriteResult>("wiki_approve_batch", {
        vaultPath,
        batch: payloadBatch,
      });
      if (!mountedRef.current) return;
      const backupNote =
        res.backupPaths.length > 0
          ? `（已备份 ${res.backupPaths.length} 份原文）`
          : "";
      onToast(
        `已写入 ${res.writtenPaths.length} 篇 Wiki 页面并同步 index.md${backupNote}`,
      );
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg =
        err instanceof Error
          ? err.message
          : typeof err === "object" && err !== null && "detail" in err
            ? String((err as { detail?: unknown }).detail ?? "写入 Vault 失败")
            : String(err);
      setErrorMsg(msg);
      reportError(err);
    } finally {
      if (mountedRef.current) setApproving(false);
    }
  };

  const currentRelPath = activeDraft
    ? `wiki/${slugifyWikiTitle(activeDraft.domain, "general")}/${slugifyWikiTitle(activeDraft.slug, "untitled")}.md`
    : "";

  const latestRecoverable =
    !batch && !dismissedRecovery && savedBatches.length > 0
      ? savedBatches[0]
      : null;

  return (
    <div
      className="wiki-compile-backdrop"
      data-papr-overlay="modal"
      data-papr-overlay-id="wiki-compile"
      {...backdropProps}
    >
      <div
        ref={dialogRef}
        className="wiki-compile-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wiki-compile-dialog-title"
      >
        {/* 1. Modal Header */}
        <header className="wiki-compile-header">
          <div>
            <h2 id="wiki-compile-dialog-title" className="wiki-compile-title">
              编译高亮到知识库
            </h2>
            <div className="wiki-compile-subtitle-row">
              <span className="wiki-compile-meta-mono">
                {batch
                  ? `已选 ${batch.sourceHighlightCount} 条跨文章高亮`
                  : `已选 ${highlights.length} 条高亮（${uniqueArticleCount} 篇文章）`}
                {" · 目标目录 "}
                {vaultPath || "未选择本地 Vault"}
              </span>
              <button
                type="button"
                className="wiki-compile-link-btn"
                onClick={() => void handlePickVaultFolder()}
                disabled={compiling || approving}
              >
                {vaultPath ? "更换目录" : "选择目录"}
              </button>
            </div>
          </div>
          <button
            type="button"
            className="wiki-compile-close-btn"
            aria-label="关闭"
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        </header>

        {/* 2. Horizontal Draft Selector Strip */}
        {batch && batch.drafts.length > 0 && (
          <div
            className="wiki-compile-tabs"
            role="tablist"
            aria-label="已编译草稿列表"
          >
            {batch.drafts.map((draft, idx) => {
              const isActive = idx === activeIndex;
              const modeLabel =
                draft.mode === "merge" ? "合并已有页面" : "新建页面";
              return (
                <button
                  key={draft.id}
                  id={`wiki-draft-tab-${idx}`}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-controls={`wiki-draft-panel-${idx}`}
                  tabIndex={isActive ? 0 : -1}
                  className={`wiki-compile-tab${isActive ? " active" : ""}${draft.keep ? "" : " discarded"}`}
                  onClick={() => selectTab(idx)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                >
                  <span
                    className={`wiki-compile-tab-dot${draft.mode === "create" ? " create" : ""}`}
                    aria-hidden="true"
                  />
                  <span>
                    {draft.title || "未命名主题"} ({modeLabel})
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {errorMsg && (
          <div className="wiki-compile-error-slot">
            <div className="wiki-compile-banner error" role="alert">
              <span>{errorMsg}</span>
            </div>
          </div>
        )}

        {/* 3. Main Scrollable Content Area */}
        <div className="wiki-compile-body">
          {latestRecoverable && (
            <div className="wiki-compile-banner recovery">
              <div className="wiki-compile-banner-text">
                <span>
                  检测到 `.drafts/` 中有 {savedBatches.length}{" "}
                  份未提交的草稿批次（含 {latestRecoverable.drafts.length}{" "}
                  篇主题草稿）
                </span>
                <span className="wiki-compile-banner-sub">
                  最近暂存：{latestRecoverable.batchId}
                </span>
              </div>
              <div className="wiki-compile-banner-actions">
                <button
                  type="button"
                  className="wiki-compile-btn secondary"
                  onClick={() => handleRestoreBatch(latestRecoverable)}
                >
                  恢复上次草稿
                </button>
                <button
                  type="button"
                  className="wiki-compile-btn ghost"
                  onClick={() => setDismissedRecovery(true)}
                >
                  忽略
                </button>
              </div>
            </div>
          )}

          {!batch ? (
            <div className="wiki-compile-stage">
              <h3 className="wiki-compile-stage-title">
                {compiling
                  ? "正在聚类高亮并执行逐字原话核验…"
                  : "从跨文章划线与批注编译结构化专题 Wiki"}
              </h3>
              <p className="wiki-compile-stage-desc">
                {compiling
                  ? "模型仅基于你选中的划线与批注生成原子概念草稿，程序级逐字引文守卫将自动拦截任何非原文幻觉引文。"
                  : "所有草稿会先暂存于 Vault 的 .drafts/ 目录，经你逐份核对、编辑元数据并确认后才写入 wiki/、index.md 与 meta/sources.json。"}
              </p>
              <div className="wiki-compile-stage-actions">
                {!vaultPath && (
                  <button
                    type="button"
                    className="wiki-compile-btn secondary"
                    onClick={() => void handlePickVaultFolder()}
                    disabled={compiling}
                  >
                    <Icon name="folder" size={14} />
                    <span>选择本地 Vault 目录</span>
                  </button>
                )}
                <button
                  type="button"
                  className="wiki-compile-btn primary"
                  onClick={() => void handleStartCompile()}
                  disabled={compiling || !vaultPath || highlights.length === 0}
                >
                  <Icon name="sparkle" size={14} />
                  <span>
                    {compiling
                      ? "编译中…"
                      : `开始编译 (${highlights.length} 条高亮)`}
                  </span>
                </button>
              </div>
            </div>
          ) : (
            activeDraft && (
              <div
                id={`wiki-draft-panel-${activeIndex}`}
                role="tabpanel"
                aria-labelledby={`wiki-draft-tab-${activeIndex}`}
                className="wiki-compile-tabpanel"
              >
                {/* Tidy Metadata Editor Row */}
                <div className="wiki-compile-meta-card">
                  <div className="wiki-compile-meta-grid">
                    <div className="wiki-compile-field">
                      <label
                        htmlFor="wiki-draft-title"
                        className="wiki-compile-field-label"
                      >
                        标题
                      </label>
                      <input
                        id="wiki-draft-title"
                        type="text"
                        className="wiki-compile-input"
                        value={activeDraft.title}
                        onChange={(e) => handleTitleChange(e.target.value)}
                      />
                    </div>
                    <div className="wiki-compile-field">
                      <label
                        htmlFor="wiki-draft-path"
                        className="wiki-compile-field-label"
                      >
                        路径
                      </label>
                      <input
                        id="wiki-draft-path"
                        type="text"
                        className="wiki-compile-input mono"
                        value={currentRelPath}
                        readOnly
                      />
                    </div>
                    <div className="wiki-compile-field">
                      <label
                        htmlFor="wiki-draft-domain"
                        className="wiki-compile-field-label"
                      >
                        领域
                      </label>
                      <select
                        id="wiki-draft-domain"
                        className="wiki-compile-select"
                        value={activeDraft.domain}
                        onChange={(e) => handleDomainChange(e.target.value)}
                      >
                        {domainOptions.map((dom) => (
                          <option key={dom} value={dom}>
                            {dom}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="wiki-compile-meta-row">
                    <div className="wiki-compile-tags-wrap">
                      <span className="wiki-compile-field-label">标签</span>
                      {activeDraft.tags.map((tag) => (
                        <span key={tag} className="wiki-compile-tag-pill">
                          <span>{tag}</span>
                          <button
                            type="button"
                            className="wiki-compile-tag-remove"
                            aria-label={`移除标签 ${tag}`}
                            onClick={() => handleRemoveTag(tag)}
                          >
                            <Icon name="x" size={10} />
                          </button>
                        </span>
                      ))}
                      <input
                        type="text"
                        className="wiki-compile-tag-input"
                        placeholder="+ 标签"
                        aria-label="添加标签"
                        value={tagDraft}
                        onChange={(e) => setTagDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            handleAddTag();
                          }
                        }}
                        onBlur={handleAddTag}
                      />
                    </div>

                    <div className="wiki-compile-mode-row">
                      <fieldset className="wiki-compile-seg">
                        <legend className="wiki-compile-sr-only">
                          页面写入方式
                        </legend>
                        <button
                          type="button"
                          className={`wiki-compile-seg-btn${activeDraft.mode === "create" ? " active" : ""}`}
                          aria-pressed={activeDraft.mode === "create"}
                          onClick={() => handleModeChange("create")}
                        >
                          新建页面
                        </button>
                        <button
                          type="button"
                          className={`wiki-compile-seg-btn${activeDraft.mode === "merge" ? " active" : ""}`}
                          aria-pressed={activeDraft.mode === "merge"}
                          disabled={
                            existingPages.length === 0 &&
                            !activeDraft.existingMatch
                          }
                          onClick={() => handleModeChange("merge")}
                        >
                          并入已有页面
                        </button>
                      </fieldset>
                      {activeDraft.mode === "merge" &&
                        existingPages.length > 0 && (
                          <select
                            className="wiki-compile-select"
                            aria-label="选择要并入的已有页面"
                            value={currentRelPath}
                            onChange={(e) =>
                              handleSelectMergeTarget(e.target.value)
                            }
                            style={{ width: "auto", maxWidth: 220 }}
                          >
                            {existingPages.map((p) => (
                              <option
                                key={p.relativePath}
                                value={p.relativePath}
                              >
                                {p.title} ({p.relativePath})
                              </option>
                            ))}
                          </select>
                        )}
                    </div>
                  </div>
                </div>

                {/* Calm Inline Merge Notice Banner */}
                {(activeDraft.mode === "merge" ||
                  mergePreview?.targetExists) && (
                  <div className="wiki-compile-banner merge" role="status">
                    <span
                      className="wiki-compile-banner-icon"
                      aria-hidden="true"
                    >
                      <Icon name="layers" size={16} />
                    </span>
                    <div className="wiki-compile-banner-text">
                      <span>
                        检测到已有页面{" "}
                        <span className="wiki-compile-meta-mono">
                          {currentRelPath}
                        </span>
                        ，审批写入前将自动备份原文并增量合并新引文
                      </span>
                      {mergePreview?.summary && (
                        <span className="wiki-compile-banner-sub">
                          {mergePreview.summary}
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {/* Verbatim Verification Header */}
                <div className="wiki-compile-section-head">
                  <h3 className="wiki-compile-section-title">逐字原话核验</h3>
                  <span
                    className={`wiki-compile-verify-badge${activeDraft.rejectedQuotes.length > 0 ? " warn" : ""}`}
                  >
                    <Icon
                      name={
                        activeDraft.rejectedQuotes.length > 0
                          ? "alert"
                          : "check"
                      }
                      size={13}
                    />
                    <span>
                      已通过 {activeDraft.verifiedCount}/
                      {activeDraft.totalCandidateQuotes} 条原话逐字核验
                    </span>
                  </span>
                </div>

                {activeDraft.rejectedQuotes.length > 0 && (
                  <div className="wiki-compile-rejected-box" role="status">
                    <div className="wiki-compile-rejected-title">
                      已自动拦截 {activeDraft.rejectedQuotes.length}{" "}
                      条未通过逐字核验的候选引文（不会写入正式稿件）
                    </div>
                    {withUniqueKeys(
                      activeDraft.rejectedQuotes,
                      (rq) =>
                        `${rq.articleId}-${rq.quote}-${rq.rejectionReason ?? ""}`,
                    ).map(({ key, item: rq }) => (
                      <p key={key} className="wiki-compile-rejected-item">
                        • 「{rq.quote || "(空引文)"}」 —{" "}
                        {rq.rejectionReason || "未通过原话匹配"}
                      </p>
                    ))}
                  </div>
                )}

                {/* Editorial Serif Preview */}
                {activeDraft.summaryParagraphs.length > 0 && (
                  <div className="wiki-compile-prose">
                    {withUniqueKeys(
                      activeDraft.summaryParagraphs,
                      (para) => para,
                    ).map(({ key, item: para }) => (
                      <p key={key}>{para}</p>
                    ))}
                  </div>
                )}

                {/* Left-Bordered Verbatim Quote Blocks */}
                <div className="wiki-compile-quotes">
                  {withUniqueKeys(
                    activeDraft.quotes,
                    (q) =>
                      `${q.articleId}-${q.highlightId ?? "none"}-${q.quote}`,
                  ).map(({ key, item: q }) => (
                    <blockquote key={key} className="wiki-compile-quote-block">
                      <p className="wiki-compile-quote-text">
                        {`\u201c${q.quote}\u201d`}
                      </p>
                      <div className="wiki-compile-quote-meta">
                        <span>来源：{q.articleTitle}</span>
                        {q.note.trim() && (
                          <span className="wiki-compile-quote-note">
                            笔记：{q.note}
                          </span>
                        )}
                      </div>
                    </blockquote>
                  ))}
                </div>
              </div>
            )
          )}
        </div>

        {/* 4. Modal Footer */}
        <footer className="wiki-compile-footer">
          <div className="wiki-compile-footer-left">
            {activeDraft ? (
              <label className="wiki-compile-keep-label">
                <input
                  type="checkbox"
                  checked={activeDraft.keep}
                  onChange={(e) =>
                    updateActiveDraft((draft) => ({
                      ...draft,
                      keep: e.target.checked,
                    }))
                  }
                />
                <span>保留此草稿入库</span>
              </label>
            ) : (
              <span className="wiki-compile-footer-hint">
                纯文件系统存储 · 不修改 SQLite
              </span>
            )}
            <span className="wiki-compile-footer-hint">
              同步更新 index.md 与 sources.json
            </span>
          </div>

          <div className="wiki-compile-footer-actions">
            {batch && (
              <>
                <button
                  type="button"
                  className="wiki-compile-btn ghost"
                  disabled={savingDraft || approving}
                  onClick={() => void handleSaveDraft()}
                >
                  {savingDraft ? "暂存中…" : "暂存至 .drafts"}
                </button>
                <button
                  type="button"
                  className="wiki-compile-btn primary"
                  disabled={approving || keptCount === 0}
                  onClick={() => void handleApproveAndWrite()}
                >
                  {approving ? "写入中…" : `审批并写入 Vault (${keptCount} 篇)`}
                </button>
              </>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}

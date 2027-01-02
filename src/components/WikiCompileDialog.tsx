// Single-column human-approval modal for compiling cross-article highlights
// into an Obsidian-compatible local Markdown Vault Wiki.

import { invoke } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useMenuKeyboard } from "../hooks/useMenuKeyboard";
import { errorText } from "../lib/errors";
import { registerOverlayEscape } from "../lib/overlay";
import {
  moveQuoteToDraft,
  moveQuoteToExistingPage,
  removeQuoteFromDraft,
  slugifyWikiTitle,
  splitQuoteToNewDraft,
  type WikiQuoteMoveResult,
} from "../lib/wikiQuoteMove";
import { getWikiQuoteMoveCopy } from "../lib/wikiQuoteMoveI18n";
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

type PendingGuardAction = "close" | "switchVault" | null;

interface QuoteUndoSnapshot {
  batch: WikiDraftBatch;
  activeIndex: number;
  message: string;
  targetDraftIndex: number | null;
}

interface QuoteMenuState {
  quoteIndex: number;
  flipUp: boolean;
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

export { slugifyWikiTitle };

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
  untitledArticleLabel: string,
): WikiSourceHighlightInput[] {
  return highlights.map((h) => ({
    highlightId: h.id,
    articleId: h.articleId,
    articleTitle: h.articleTitle || untitledArticleLabel,
    articleUrl: h.articleUrl ?? null,
    feedTitle: h.feedTitle || "",
    quote: h.quote,
    note: h.note || "",
    createdAt: h.createdAt || "",
  }));
}

function formatSavedTime(raw: string | null | undefined, locale: string) {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return parsed.toLocaleString(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return parsed.toISOString().slice(0, 16).replace("T", " ");
  }
}

export default function WikiCompileDialog({
  highlights,
  initialVaultPath,
  onClose,
  onToast,
}: WikiCompileDialogProps) {
  const { t, i18n } = useTranslation();
  const moveCopy = useMemo(
    () => getWikiQuoteMoveCopy(i18n.language),
    [i18n.language],
  );
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const quoteMenuRef = useRef<HTMLDivElement>(null);
  const quoteMenuListRef = useRef<HTMLDivElement>(null);
  const quoteMenuId = useId();
  const mountedRef = useRef(true);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useFocusTrap(dialogRef);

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
  const [isDirty, setIsDirty] = useState(false);
  const [pendingGuard, setPendingGuard] = useState<PendingGuardAction>(null);
  const [quoteMenu, setQuoteMenu] = useState<QuoteMenuState | null>(null);
  const [existingPageQuery, setExistingPageQuery] = useState("");
  const [undoSnapshot, setUndoSnapshot] = useState<QuoteUndoSnapshot | null>(
    null,
  );

  const [compiling, setCompiling] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [approving, setApproving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [scanNonce, setScanNonce] = useState(0);
  const [previewNonce, setPreviewNonce] = useState(0);

  const isBusy = compiling || savingDraft || approving;
  const hasUnsavedChanges =
    batch !== null && (isDirty || tagDraft.trim().length > 0);

  const handleRequestClose = useCallback(() => {
    if (isBusy) return;
    if (hasUnsavedChanges) {
      setPendingGuard("close");
      return;
    }
    onClose();
  }, [isBusy, hasUnsavedChanges, onClose]);

  const closeQuoteMenu = useCallback(() => {
    setQuoteMenu(null);
    setExistingPageQuery("");
  }, []);

  const onQuoteMenuKeyDown = useMenuKeyboard(
    quoteMenuListRef,
    quoteMenu !== null,
  );

  const handleEscape = useCallback(() => {
    if (isBusy) return;
    if (quoteMenu !== null) {
      closeQuoteMenu();
      return;
    }
    if (pendingGuard !== null) {
      setPendingGuard(null);
      return;
    }
    if (hasUnsavedChanges) {
      setPendingGuard("close");
      return;
    }
    onClose();
  }, [
    isBusy,
    quoteMenu,
    closeQuoteMenu,
    pendingGuard,
    hasUnsavedChanges,
    onClose,
  ]);

  // Close the quote routing menu when clicking outside of it.
  useEffect(() => {
    if (quoteMenu === null) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (quoteMenuRef.current?.contains(target)) return;
      const el = target instanceof Element ? target : target.parentElement;
      if (el?.closest("[data-wiki-quote-menu-trigger]")) return;
      closeQuoteMenu();
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [quoteMenu, closeQuoteMenu]);

  const backdropProps = useBackdropClose(handleRequestClose);
  useEffect(() => registerOverlayEscape(handleEscape), [handleEscape]);

  // Scan existing vault pages & check saved drafts for interruption recovery
  // whenever the target vault directory changes or user retries.
  useEffect(() => {
    void scanNonce;
    if (!vaultPath) {
      setExistingPages([]);
      setSavedBatches([]);
      setScanError(null);
      return;
    }
    let cancelled = false;
    setDismissedRecovery(false);
    setScanError(null);
    void Promise.allSettled([
      invoke<WikiExistingPage[]>("wiki_scan_vault", { vaultPath }),
      invoke<WikiDraftBatch[]>("wiki_list_drafts", { vaultPath }),
    ]).then(([pagesRes, draftsRes]) => {
      if (cancelled) return;
      const errors: string[] = [];
      if (pagesRes.status === "fulfilled") {
        setExistingPages(pagesRes.value ?? []);
      } else {
        setExistingPages([]);
        errors.push(errorText(pagesRes.reason));
      }
      if (draftsRes.status === "fulfilled") {
        setSavedBatches(draftsRes.value ?? []);
      } else {
        setSavedBatches([]);
        errors.push(errorText(draftsRes.reason));
      }
      setScanError(errors.length > 0 ? errors.join(" / ") : null);
    });
    return () => {
      cancelled = true;
    };
  }, [vaultPath, scanNonce]);

  const activeDraft = batch?.drafts[activeIndex] ?? null;

  // Fetch live merge/overwrite diff summary for the currently viewed draft.
  useEffect(() => {
    void previewNonce;
    if (!vaultPath || !activeDraft) {
      setMergePreview(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewError(null);
    void invoke<WikiMergePreview>("wiki_preview_merge", {
      vaultPath,
      draft: activeDraft,
    })
      .then((res) => {
        if (!cancelled) {
          setMergePreview(res);
          setPreviewError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setMergePreview(null);
          setPreviewError(errorText(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [vaultPath, activeDraft, previewNonce]);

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
      setIsDirty(true);
    },
    [activeIndex],
  );

  const selectTab = useCallback(
    (idx: number) => {
      setActiveIndex(idx);
      setTagDraft("");
      closeQuoteMenu();
    },
    [closeQuoteMenu],
  );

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

  const executePickVaultFolder = async () => {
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
        setPreviewError(null);
        setTagDraft("");
        setIsDirty(false);
        setPendingGuard(null);
        setErrorMsg(null);
        setUndoSnapshot(null);
        closeQuoteMenu();
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(errorText(err));
        reportError(err);
      }
    }
  };

  const handleRequestPickVaultFolder = () => {
    if (isBusy) return;
    if (hasUnsavedChanges) {
      setPendingGuard("switchVault");
      return;
    }
    void executePickVaultFolder();
  };

  const handleStartCompile = async () => {
    if (!vaultPath) {
      setErrorMsg(t("wikiCompile.selectVaultFirst"));
      return;
    }
    if (highlights.length === 0) {
      setErrorMsg(t("wikiCompile.noHighlightsError"));
      return;
    }
    setCompiling(true);
    setErrorMsg(null);
    setPendingGuard(null);
    try {
      const compiled = await invoke<WikiDraftBatch>("wiki_compile_highlights", {
        vaultPath,
        highlights: toSourceHighlights(
          highlights,
          t("wikiCompile.untitledArticle"),
        ),
      });
      if (!mountedRef.current) return;
      setBatch(compiled);
      setActiveIndex(0);
      setTagDraft("");
      setIsDirty(false);
      setUndoSnapshot(null);
      closeQuoteMenu();
      setSavedBatches((prev) => [
        compiled,
        ...prev.filter((b) => b.batchId !== compiled.batchId),
      ]);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(errorText(err));
      reportError(err);
    } finally {
      if (mountedRef.current) setCompiling(false);
    }
  };

  const handleRestoreBatch = (saved: WikiDraftBatch) => {
    setBatch(saved);
    setActiveIndex(0);
    setTagDraft("");
    setIsDirty(false);
    setPendingGuard(null);
    setErrorMsg(null);
    setUndoSnapshot(null);
    closeQuoteMenu();
    onToast(t("wikiCompile.restoredToast", { count: saved.drafts.length }));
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
      tags: draft.tags.filter((tItem) => tItem !== tag),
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

  const handleSaveDraft = async (): Promise<boolean> => {
    if (!vaultPath || !batch || savingDraft) return false;
    closeQuoteMenu();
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
      if (!mountedRef.current) return false;
      setBatch(saved);
      setIsDirty(false);
      setSavedBatches((prev) => [
        saved,
        ...prev.filter((b) => b.batchId !== saved.batchId),
      ]);
      onToast(t("wikiCompile.savedDraftToast"));
      return true;
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(errorText(err));
        reportError(err);
      }
      return false;
    } finally {
      if (mountedRef.current) setSavingDraft(false);
    }
  };

  const handleGuardSaveAndContinue = async () => {
    const action = pendingGuard;
    const ok = await handleSaveDraft();
    if (!ok || !mountedRef.current) return;
    setPendingGuard(null);
    if (action === "close") {
      onClose();
    } else if (action === "switchVault") {
      void executePickVaultFolder();
    }
  };

  const handleGuardDiscard = () => {
    const action = pendingGuard;
    setPendingGuard(null);
    if (action === "close") {
      setIsDirty(false);
      setTagDraft("");
      onClose();
    } else if (action === "switchVault") {
      void executePickVaultFolder();
    }
  };

  const handleApproveAndWrite = async () => {
    if (!vaultPath || !batch || approving || keptCount === 0) return;
    closeQuoteMenu();
    const payloadBatch = buildBatchWithPendingTag(batch);
    if (tagDraft.trim()) {
      setBatch(payloadBatch);
      setTagDraft("");
    }
    setApproving(true);
    setErrorMsg(null);
    setPendingGuard(null);
    try {
      const res = await invoke<WikiWriteResult>("wiki_approve_batch", {
        vaultPath,
        batch: payloadBatch,
      });
      if (!mountedRef.current) return;
      setIsDirty(false);
      if (res.backupPaths.length > 0) {
        onToast(
          t("wikiCompile.writtenToastWithBackups", {
            count: res.writtenPaths.length,
            backups: res.backupPaths.length,
          }),
        );
      } else {
        onToast(
          t("wikiCompile.writtenToast", {
            count: res.writtenPaths.length,
          }),
        );
      }
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(errorText(err));
      reportError(err);
    } finally {
      if (mountedRef.current) setApproving(false);
    }
  };

  const applyQuoteMove = (res: WikiQuoteMoveResult, message: string) => {
    if (!batch || !res.movedQuote) return;
    setUndoSnapshot({
      batch,
      activeIndex,
      message,
      targetDraftIndex: res.targetDraftIndex,
    });
    setBatch(res.batch);
    setIsDirty(true);
    closeQuoteMenu();
  };

  const handleToggleQuoteMenu = (
    quoteIndex: number,
    triggerEl: HTMLButtonElement,
  ) => {
    if (quoteMenu?.quoteIndex === quoteIndex) {
      closeQuoteMenu();
      return;
    }
    const triggerRect = triggerEl.getBoundingClientRect();
    const containerRect = bodyScrollRef.current?.getBoundingClientRect();
    const bottomEdge = containerRect
      ? Math.min(containerRect.bottom, window.innerHeight)
      : window.innerHeight;
    const spaceBelow = bottomEdge - triggerRect.bottom;
    const spaceAbove =
      triggerRect.top - (containerRect ? containerRect.top : 0);
    const flipUp = spaceBelow < 260 && spaceAbove > spaceBelow;
    triggerEl.focus();
    setExistingPageQuery("");
    setQuoteMenu({ quoteIndex, flipUp });
  };

  const handleMoveQuoteToDraft = (
    quoteIndex: number,
    targetDraftIndex: number,
  ) => {
    if (!batch) return;
    const targetDraft = batch.drafts[targetDraftIndex];
    if (!targetDraft) return;
    const res = moveQuoteToDraft(
      batch,
      activeIndex,
      quoteIndex,
      targetDraftIndex,
    );
    applyQuoteMove(
      res,
      moveCopy.movedToDraftMessage(
        targetDraft.title || t("wikiCompile.untitledTopic"),
      ),
    );
  };

  const handleMoveQuoteToExistingPage = (
    quoteIndex: number,
    page: WikiExistingPage,
  ) => {
    if (!batch) return;
    const res = moveQuoteToExistingPage(batch, activeIndex, quoteIndex, page);
    applyQuoteMove(res, moveCopy.mergedToExistingMessage(page.title));
  };

  const handleSplitQuoteToNewDraft = (quoteIndex: number) => {
    if (!batch || !activeDraft) return;
    const defaultTitle = moveCopy.newDraftDefaultTitle(activeDraft.title);
    const res = splitQuoteToNewDraft(
      batch,
      activeIndex,
      quoteIndex,
      defaultTitle,
    );
    const created =
      res.targetDraftIndex !== null
        ? res.batch.drafts[res.targetDraftIndex]
        : null;
    applyQuoteMove(
      res,
      moveCopy.splitToNewDraftMessage(created?.title ?? defaultTitle),
    );
  };

  const handleRemoveQuoteFromDraft = (quoteIndex: number) => {
    if (!batch) return;
    const res = removeQuoteFromDraft(batch, activeIndex, quoteIndex);
    applyQuoteMove(res, moveCopy.removedQuoteMessage);
  };

  const handleUndoQuoteMove = () => {
    if (!undoSnapshot) return;
    setBatch(undoSnapshot.batch);
    setActiveIndex(undoSnapshot.activeIndex);
    setUndoSnapshot(null);
    closeQuoteMenu();
    setIsDirty(true);
  };

  const otherDraftTargets = useMemo(() => {
    if (!batch) return [];
    return batch.drafts
      .map((draft, index) => ({ draft, index }))
      .filter(({ index }) => index !== activeIndex);
  }, [batch, activeIndex]);

  const routableExistingPages = useMemo(() => {
    const activeMergePath =
      activeDraft?.mode === "merge"
        ? (activeDraft.existingMatch?.relativePath ?? null)
        : null;
    return existingPages.filter((p) => p.relativePath !== activeMergePath);
  }, [existingPages, activeDraft]);

  const filteredExistingPages = useMemo(() => {
    const needle = existingPageQuery.trim().toLowerCase();
    if (!needle) return routableExistingPages;
    return routableExistingPages.filter(
      (p) =>
        p.title.toLowerCase().includes(needle) ||
        p.relativePath.toLowerCase().includes(needle) ||
        p.domain.toLowerCase().includes(needle),
    );
  }, [routableExistingPages, existingPageQuery]);

  const currentRelPath = activeDraft
    ? `wiki/${slugifyWikiTitle(activeDraft.domain, "general")}/${slugifyWikiTitle(activeDraft.slug, "untitled")}.md`
    : "";

  const latestRecoverable =
    !batch && !dismissedRecovery && savedBatches.length > 0
      ? savedBatches[0]
      : null;

  const latestSavedTime = latestRecoverable
    ? formatSavedTime(
        latestRecoverable.updatedAt || latestRecoverable.createdAt,
        i18n.language,
      )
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
              {t("wikiCompile.dialogTitle")}
            </h2>
            <div className="wiki-compile-subtitle-row">
              <span className="wiki-compile-meta-mono">
                {batch
                  ? t("wikiCompile.subtitleBatch", {
                      count: batch.sourceHighlightCount,
                    })
                  : t("wikiCompile.subtitleSelection", {
                      count: highlights.length,
                      articles: uniqueArticleCount,
                    })}
                {" · "}
                {t("wikiCompile.subtitleTarget")}{" "}
                {vaultPath || t("wikiCompile.noVaultSelected")}
              </span>
              <button
                type="button"
                className="wiki-compile-link-btn"
                onClick={handleRequestPickVaultFolder}
                disabled={isBusy}
              >
                {vaultPath
                  ? t("wikiCompile.changeFolder")
                  : t("wikiCompile.chooseFolder")}
              </button>
            </div>
          </div>
          <button
            type="button"
            className="wiki-compile-close-btn"
            aria-label={t("wikiCompile.closeLabel")}
            disabled={isBusy}
            onClick={handleRequestClose}
          >
            <Icon name="x" size={16} />
          </button>
        </header>

        {/* 2. Horizontal Draft Selector Strip */}
        {batch && batch.drafts.length > 0 && (
          <div
            className="wiki-compile-tabs"
            role="tablist"
            aria-label={t("wikiCompile.draftListLabel")}
          >
            {batch.drafts.map((draft, idx) => {
              const isActive = idx === activeIndex;
              const modeLabel =
                draft.mode === "merge"
                  ? t("wikiCompile.modeMergeShort")
                  : t("wikiCompile.modeCreateShort");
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
                  aria-controls={
                    isActive && activeDraft
                      ? `wiki-draft-panel-${idx}`
                      : undefined
                  }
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
                    {draft.title || t("wikiCompile.untitledTopic")} ({modeLabel}
                    )
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {pendingGuard && (
          <div className="wiki-compile-error-slot">
            <div className="wiki-compile-banner confirm" role="alert">
              <div className="wiki-compile-banner-text">
                <span>
                  {pendingGuard === "close"
                    ? t("wikiCompile.unsavedTitleClose")
                    : t("wikiCompile.unsavedTitleSwitch")}
                </span>
              </div>
              <div className="wiki-compile-banner-actions">
                <button
                  type="button"
                  className="wiki-compile-btn ghost"
                  disabled={isBusy}
                  onClick={() => setPendingGuard(null)}
                >
                  {t("wikiCompile.unsavedCancel")}
                </button>
                <button
                  type="button"
                  className="wiki-compile-btn secondary"
                  disabled={isBusy}
                  onClick={() => void handleGuardSaveAndContinue()}
                >
                  {t("wikiCompile.unsavedSaveAndContinue")}
                </button>
                <button
                  type="button"
                  className="wiki-compile-btn primary"
                  disabled={isBusy}
                  onClick={handleGuardDiscard}
                >
                  {t("wikiCompile.unsavedDiscard")}
                </button>
              </div>
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="wiki-compile-error-slot">
            <div className="wiki-compile-banner error" role="alert">
              <span>{errorMsg}</span>
            </div>
          </div>
        )}

        {scanError && (
          <div className="wiki-compile-error-slot">
            <div className="wiki-compile-banner error" role="alert">
              <span>
                {t("wikiCompile.scanErrorPrefix", { error: scanError })}
              </span>
              <div className="wiki-compile-banner-actions">
                <button
                  type="button"
                  className="wiki-compile-btn secondary"
                  disabled={isBusy}
                  onClick={() => setScanNonce((n) => n + 1)}
                >
                  {t("wikiCompile.retry")}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 3. Main Scrollable Content Area */}
        <div className="wiki-compile-body" ref={bodyScrollRef}>
          {latestRecoverable && (
            <div className="wiki-compile-banner recovery">
              <div className="wiki-compile-banner-text">
                <span>
                  {t("wikiCompile.recoveryTitle", {
                    batches: savedBatches.length,
                    drafts: latestRecoverable.drafts.length,
                  })}
                </span>
                <span className="wiki-compile-banner-sub">
                  {latestSavedTime
                    ? t("wikiCompile.recoverySub", { time: latestSavedTime })
                    : t("wikiCompile.recoverySubUnknown")}
                </span>
              </div>
              <div className="wiki-compile-banner-actions">
                <button
                  type="button"
                  className="wiki-compile-btn secondary"
                  disabled={isBusy}
                  onClick={() => handleRestoreBatch(latestRecoverable)}
                >
                  {t("wikiCompile.restoreLastDraft")}
                </button>
                <button
                  type="button"
                  className="wiki-compile-btn ghost"
                  disabled={isBusy}
                  onClick={() => setDismissedRecovery(true)}
                >
                  {t("wikiCompile.dismissRecovery")}
                </button>
              </div>
            </div>
          )}

          {!batch ? (
            <div className="wiki-compile-stage">
              <h3 className="wiki-compile-stage-title">
                {compiling
                  ? t("wikiCompile.stageTitleCompiling")
                  : t("wikiCompile.stageTitleReady")}
              </h3>
              <p className="wiki-compile-stage-desc">
                {compiling
                  ? t("wikiCompile.stageDescCompiling")
                  : t("wikiCompile.stageDescReady")}
              </p>
              <div className="wiki-compile-stage-actions">
                {!vaultPath && (
                  <button
                    type="button"
                    className="wiki-compile-btn secondary"
                    onClick={handleRequestPickVaultFolder}
                    disabled={isBusy}
                  >
                    <Icon name="folder" size={14} />
                    <span>{t("wikiCompile.chooseVaultButton")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="wiki-compile-btn primary"
                  onClick={() => void handleStartCompile()}
                  disabled={isBusy || !vaultPath || highlights.length === 0}
                >
                  <Icon name="sparkle" size={14} />
                  <span>
                    {compiling
                      ? t("wikiCompile.compilingButton")
                      : t("wikiCompile.startCompileButton", {
                          count: highlights.length,
                        })}
                  </span>
                </button>
              </div>
            </div>
          ) : batch.drafts.length === 0 ? (
            <div className="wiki-compile-stage">
              <h3 className="wiki-compile-stage-title">
                {t("wikiCompile.emptyDraftsTitle")}
              </h3>
              <p className="wiki-compile-stage-desc">
                {t("wikiCompile.emptyDraftsDesc")}
              </p>
              <div className="wiki-compile-stage-actions">
                <button
                  type="button"
                  className="wiki-compile-btn primary"
                  onClick={() => void handleStartCompile()}
                  disabled={isBusy || !vaultPath || highlights.length === 0}
                >
                  <Icon name="sparkle" size={14} />
                  <span>
                    {compiling
                      ? t("wikiCompile.compilingButton")
                      : t("wikiCompile.recompileButton")}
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
                        {t("wikiCompile.fieldTitle")}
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
                        {t("wikiCompile.fieldPath")}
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
                        {t("wikiCompile.fieldDomain")}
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
                      <span className="wiki-compile-field-label">
                        {t("wikiCompile.fieldTags")}
                      </span>
                      {activeDraft.tags.map((tag) => (
                        <span key={tag} className="wiki-compile-tag-pill">
                          <span>{tag}</span>
                          <button
                            type="button"
                            className="wiki-compile-tag-remove"
                            aria-label={t("wikiCompile.removeTagLabel", {
                              tag,
                            })}
                            onClick={() => handleRemoveTag(tag)}
                          >
                            <Icon name="x" size={10} />
                          </button>
                        </span>
                      ))}
                      <input
                        type="text"
                        className="wiki-compile-tag-input"
                        placeholder={t("wikiCompile.addTagPlaceholder")}
                        aria-label={t("wikiCompile.addTagLabel")}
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
                          {t("wikiCompile.writeModeLegend")}
                        </legend>
                        <button
                          type="button"
                          className={`wiki-compile-seg-btn${activeDraft.mode === "create" ? " active" : ""}`}
                          aria-pressed={activeDraft.mode === "create"}
                          onClick={() => handleModeChange("create")}
                        >
                          {t("wikiCompile.modeCreate")}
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
                          {t("wikiCompile.modeMerge")}
                        </button>
                      </fieldset>
                      {activeDraft.mode === "merge" &&
                        existingPages.length > 0 && (
                          <select
                            className="wiki-compile-select wiki-compile-target-select"
                            aria-label={t("wikiCompile.selectMergeTargetLabel")}
                            value={currentRelPath}
                            onChange={(e) =>
                              handleSelectMergeTarget(e.target.value)
                            }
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

                {/* Inline Merge Preview Error Banner */}
                {previewError && (
                  <div className="wiki-compile-banner error" role="alert">
                    <span>
                      {t("wikiCompile.previewErrorPrefix", {
                        error: previewError,
                      })}
                    </span>
                    <div className="wiki-compile-banner-actions">
                      <button
                        type="button"
                        className="wiki-compile-btn secondary"
                        disabled={isBusy}
                        onClick={() => setPreviewNonce((n) => n + 1)}
                      >
                        {t("wikiCompile.retry")}
                      </button>
                    </div>
                  </div>
                )}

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
                        {t("wikiCompile.mergeNotice", {
                          path: currentRelPath,
                        })}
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
                  <h3 className="wiki-compile-section-title">
                    {t("wikiCompile.verbatimHeading")}
                  </h3>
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
                      {t("wikiCompile.verifiedBadge", {
                        verified: activeDraft.verifiedCount,
                        total: activeDraft.totalCandidateQuotes,
                      })}
                    </span>
                  </span>
                </div>

                {activeDraft.rejectedQuotes.length > 0 && (
                  <div className="wiki-compile-rejected-box" role="status">
                    <div className="wiki-compile-rejected-title">
                      {t("wikiCompile.rejectedHeading", {
                        count: activeDraft.rejectedQuotes.length,
                      })}
                    </div>
                    {withUniqueKeys(
                      activeDraft.rejectedQuotes,
                      (rq) =>
                        `${rq.articleId}-${rq.quote}-${rq.rejectionReason ?? ""}`,
                    ).map(({ key, item: rq }) => (
                      <p key={key} className="wiki-compile-rejected-item">
                        •{" "}
                        {`\u201c${rq.quote || t("wikiCompile.emptyQuote")}\u201d`}{" "}
                        —{" "}
                        {rq.rejectionReason ||
                          t("wikiCompile.defaultRejectionReason")}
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

                {/* Inline Single-Step Undo Banner */}
                {undoSnapshot && (
                  <div className="wiki-compile-undo-bar" role="status">
                    <div className="wiki-compile-undo-text">
                      <Icon name="info" size={15} />
                      <span>{undoSnapshot.message}</span>
                    </div>
                    <div className="wiki-compile-undo-actions">
                      {undoSnapshot.targetDraftIndex !== null &&
                        undoSnapshot.targetDraftIndex !== activeIndex &&
                        batch.drafts[undoSnapshot.targetDraftIndex] && (
                          <button
                            type="button"
                            className="wiki-compile-link-btn"
                            onClick={() => {
                              const idx = undoSnapshot.targetDraftIndex;
                              if (idx !== null) selectTab(idx);
                            }}
                          >
                            {moveCopy.viewTargetPage}
                          </button>
                        )}
                      <button
                        type="button"
                        className="wiki-compile-undo-btn"
                        onClick={handleUndoQuoteMove}
                      >
                        {moveCopy.undo}
                      </button>
                    </div>
                  </div>
                )}

                {/* Left-Bordered Verbatim Quote Blocks */}
                <div className="wiki-compile-quotes">
                  {activeDraft.quotes.length === 0 ? (
                    <div className="wiki-compile-empty-quotes" role="status">
                      <span>{moveCopy.emptyDraftNotice}</span>
                      {undoSnapshot && (
                        <button
                          type="button"
                          className="wiki-compile-undo-btn"
                          onClick={handleUndoQuoteMove}
                        >
                          {moveCopy.undo}
                        </button>
                      )}
                    </div>
                  ) : (
                    withUniqueKeys(
                      activeDraft.quotes,
                      (q) =>
                        `${q.articleId}-${q.highlightId ?? "none"}-${q.quote}`,
                    ).map(({ key, item: q }, quoteIdx) => {
                      const isMenuOpen = quoteMenu?.quoteIndex === quoteIdx;
                      const snippet =
                        q.quote.length > 24
                          ? `${q.quote.slice(0, 24)}…`
                          : q.quote;
                      return (
                        <blockquote
                          key={key}
                          className="wiki-compile-quote-block"
                        >
                          <div className="wiki-compile-quote-top">
                            <p className="wiki-compile-quote-text">
                              {`\u201c${q.quote}\u201d`}
                            </p>
                            <div className="wiki-compile-quote-menu-wrap">
                              <button
                                type="button"
                                data-wiki-quote-menu-trigger={quoteIdx}
                                className={`wiki-compile-quote-menu-btn${isMenuOpen ? " active" : ""}`}
                                aria-haspopup="menu"
                                aria-expanded={isMenuOpen}
                                aria-label={moveCopy.menuButtonAria(snippet)}
                                disabled={isBusy}
                                onClick={(e) =>
                                  handleToggleQuoteMenu(
                                    quoteIdx,
                                    e.currentTarget,
                                  )
                                }
                              >
                                <Icon name="more" size={15} />
                              </button>
                              {isMenuOpen && (
                                <div
                                  ref={quoteMenuRef}
                                  className={`wiki-compile-quote-menu${quoteMenu.flipUp ? " flip-up" : ""}`}
                                  role="dialog"
                                  aria-label={moveCopy.menuAriaLabel}
                                  data-papr-overlay="menu"
                                >
                                  {routableExistingPages.length > 6 && (
                                    <div className="wiki-compile-quote-menu-search">
                                      <input
                                        type="text"
                                        className="wiki-compile-quote-menu-search-input"
                                        placeholder={
                                          moveCopy.searchExistingPlaceholder
                                        }
                                        aria-label={moveCopy.searchExistingAria}
                                        value={existingPageQuery}
                                        onChange={(e) =>
                                          setExistingPageQuery(e.target.value)
                                        }
                                      />
                                    </div>
                                  )}
                                  <div
                                    ref={quoteMenuListRef}
                                    role="menu"
                                    aria-label={moveCopy.menuAriaLabel}
                                    onKeyDown={onQuoteMenuKeyDown}
                                  >
                                    {otherDraftTargets.length > 0 && (
                                      // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA menu item group inside role="menu"
                                      <div
                                        className="wiki-compile-quote-menu-group"
                                        role="group"
                                        aria-labelledby={`${quoteMenuId}-drafts`}
                                      >
                                        <div
                                          id={`${quoteMenuId}-drafts`}
                                          className="wiki-compile-quote-menu-label"
                                        >
                                          {moveCopy.groupMoveToDraft}
                                        </div>
                                        {otherDraftTargets.map(
                                          ({
                                            draft: target,
                                            index: targetIdx,
                                          }) => {
                                            const modeLabel =
                                              target.mode === "merge"
                                                ? t(
                                                    "wikiCompile.modeMergeShort",
                                                  )
                                                : t(
                                                    "wikiCompile.modeCreateShort",
                                                  );
                                            return (
                                              <button
                                                key={target.id}
                                                type="button"
                                                role="menuitem"
                                                className="wiki-compile-quote-menu-item"
                                                onClick={() =>
                                                  handleMoveQuoteToDraft(
                                                    quoteIdx,
                                                    targetIdx,
                                                  )
                                                }
                                              >
                                                {target.title ||
                                                  t(
                                                    "wikiCompile.untitledTopic",
                                                  )}{" "}
                                                ({modeLabel})
                                              </button>
                                            );
                                          },
                                        )}
                                      </div>
                                    )}

                                    {routableExistingPages.length > 0 && (
                                      <>
                                        {otherDraftTargets.length > 0 && (
                                          // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA menu separator inside role="menu"
                                          <div
                                            className="wiki-compile-quote-menu-sep"
                                            role="separator"
                                          />
                                        )}
                                        {/* biome-ignore lint/a11y/useSemanticElements: WAI-ARIA menu item group inside role="menu" */}
                                        <div
                                          className="wiki-compile-quote-menu-group"
                                          role="group"
                                          aria-labelledby={`${quoteMenuId}-existing`}
                                        >
                                          <div
                                            id={`${quoteMenuId}-existing`}
                                            className="wiki-compile-quote-menu-label"
                                          >
                                            {moveCopy.groupMergeExisting}
                                          </div>
                                          <div
                                            className="wiki-compile-quote-menu-list"
                                            role="none"
                                          >
                                            {filteredExistingPages.length ===
                                            0 ? (
                                              <div
                                                className="wiki-compile-quote-menu-empty"
                                                role="status"
                                              >
                                                {moveCopy.noMatchingPages}
                                              </div>
                                            ) : (
                                              filteredExistingPages.map(
                                                (page) => (
                                                  <button
                                                    key={page.relativePath}
                                                    type="button"
                                                    role="menuitem"
                                                    className="wiki-compile-quote-menu-item"
                                                    onClick={() =>
                                                      handleMoveQuoteToExistingPage(
                                                        quoteIdx,
                                                        page,
                                                      )
                                                    }
                                                  >
                                                    <span className="wiki-compile-quote-menu-item-title">
                                                      {page.title}
                                                    </span>
                                                    <span className="wiki-compile-quote-menu-item-path">
                                                      {page.relativePath}
                                                    </span>
                                                  </button>
                                                ),
                                              )
                                            )}
                                          </div>
                                        </div>
                                      </>
                                    )}

                                    {(otherDraftTargets.length > 0 ||
                                      routableExistingPages.length > 0) && (
                                      // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA menu separator inside role="menu"
                                      <div
                                        className="wiki-compile-quote-menu-sep"
                                        role="separator"
                                      />
                                    )}

                                    {/* biome-ignore lint/a11y/useSemanticElements: WAI-ARIA menu item group inside role="menu" */}
                                    <div
                                      className="wiki-compile-quote-menu-group"
                                      role="group"
                                    >
                                      <button
                                        type="button"
                                        role="menuitem"
                                        className="wiki-compile-quote-menu-item"
                                        onClick={() =>
                                          handleSplitQuoteToNewDraft(quoteIdx)
                                        }
                                      >
                                        {moveCopy.splitToNewDraft}
                                      </button>
                                      <button
                                        type="button"
                                        role="menuitem"
                                        className="wiki-compile-quote-menu-item danger"
                                        onClick={() =>
                                          handleRemoveQuoteFromDraft(quoteIdx)
                                        }
                                      >
                                        {moveCopy.removeFromPage}
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="wiki-compile-quote-meta">
                            <span>
                              {t("wikiCompile.quoteSource", {
                                title: q.articleTitle,
                              })}
                            </span>
                            {q.note.trim() && (
                              <span className="wiki-compile-quote-note">
                                {t("wikiCompile.quoteNote", { note: q.note })}
                              </span>
                            )}
                          </div>
                        </blockquote>
                      );
                    })
                  )}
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
                <span>{t("wikiCompile.keepDraftLabel")}</span>
              </label>
            ) : (
              <span className="wiki-compile-footer-hint">
                {t("wikiCompile.footerHintLocal")}
              </span>
            )}
            <span className="wiki-compile-footer-hint">
              {t("wikiCompile.footerHintIndex")}
            </span>
          </div>

          <div className="wiki-compile-footer-actions">
            {batch && batch.drafts.length > 0 && (
              <>
                <button
                  type="button"
                  className="wiki-compile-btn ghost"
                  disabled={isBusy}
                  onClick={() => void handleSaveDraft()}
                >
                  {savingDraft
                    ? t("wikiCompile.savingDraftButton")
                    : t("wikiCompile.saveDraftButton")}
                </button>
                <button
                  type="button"
                  className="wiki-compile-btn primary"
                  disabled={isBusy || keptCount === 0}
                  onClick={() => void handleApproveAndWrite()}
                >
                  {approving
                    ? t("wikiCompile.approvingButton")
                    : t("wikiCompile.approveButton", { count: keptCount })}
                </button>
              </>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { ChatTurn } from "../api";
import * as api from "../api";
import { useStreamDeltaBatcher } from "../hooks/useStreamDeltaBatcher";
import {
  findArticleContext,
  formatMergedQaNote,
  formatObsidianQaMarkdown,
  formatQaForHighlight,
  pickLocaleCopy,
  type QaPair,
  resolveTargetArticleId,
  stripThinkBlocks,
} from "../lib/aiChatActions";
import {
  type AiQuickPrompt,
  addAiQuickPrompt,
  filterSlashPrompts,
  getAiQuickPromptCopy,
  loadAiQuickPrompts,
  MAX_QUICK_PROMPT_LABEL_LENGTH,
  MAX_QUICK_PROMPT_LENGTH,
  MAX_QUICK_PROMPTS,
  removeAiQuickPrompt,
  type SlashPromptOption,
  saveAiQuickPrompts,
} from "../lib/aiQuickPrompts";
import { persistedErrorText } from "../lib/errors";
import {
  buildAiChatPrintDocument,
  exportDocumentAsPdf,
  formatAiChatMarkdown,
  safeFileStem,
} from "../lib/exportDocument";
import { isComposingKey } from "../lib/ime";
import { parseIntegrations } from "../lib/integrations";
import { renderMarkdown } from "../lib/markdown";
import { registerOverlayEscape } from "../lib/overlay";
import { isSafeExternalUrl } from "../lib/safeUrl";
import { saveTextFile } from "../lib/save";
import { PANEL_BOUNDS, timelineContextRef, useUi } from "../store";
import { reportError, toast, withUndo } from "../toast";
import type { AiChatSession, AiContextRef, AiToolTrace } from "../types";
import "./AIChatPanel.css";
import Icon from "./Icon";
import ResizeHandle from "./ResizeHandle";

/** One exchange in the sidebar conversation. The assistant's `content`
 *  accumulates stream deltas live and tracks any read-only tool calls. */
interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  contexts?: AiContextRef[];
  tools?: AiToolTrace[];
  aborted?: boolean;
  failed?: boolean;
}

/** Click handler for links inside an assistant reply:
 *  - `papr://article/<id>` navigates directly to that article in the Reader.
 *  - External URLs open in the OS browser. */
function chatLinkClick(e: React.MouseEvent) {
  const link = (e.target as HTMLElement).closest("a");
  if (!link) return;
  const href = link.getAttribute("href");
  if (!href) return;
  e.preventDefault();
  const m = /^papr:\/\/article\/(\d+)$/i.exec(href);
  if (m) {
    useUi.getState().openArticle(Number(m[1]));
    return;
  }
  if (isSafeExternalUrl(link.href)) {
    openUrl(link.href).catch(() => {});
  }
}

const AssistantMarkdown = memo(function AssistantMarkdown({
  content,
  thinkLabel,
  thinkingLabel,
}: {
  content: string;
  thinkLabel: string;
  thinkingLabel: string;
}) {
  const html = useMemo(
    () =>
      renderMarkdown(content, {
        foldThink: true,
        thinkLabel,
        thinkingLabel,
      }),
    [content, thinkLabel, thinkingLabel],
  );
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption
    // biome-ignore lint/a11y/noStaticElementInteractions: pre-existing accessibility pattern preserved during Biome adoption
    <div
      className="ai-prose"
      onClick={chatLinkClick}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized HTML content rendered intentionally
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

function safeParseJson<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function contextLabel(ctx: AiContextRef, t: (k: string) => string): string {
  switch (ctx.kind) {
    case "article":
      return ctx.title;
    case "selection":
      return `“${ctx.quote.slice(0, 32)}${ctx.quote.length > 32 ? "…" : ""}”`;
    case "feed":
      return ctx.title;
    case "folder":
      return ctx.name;
    case "tag":
      return `#${ctx.name}`;
    case "view":
      return ctx.label || t("smart.all");
    case "topic":
      return ctx.name;
    case "briefing":
      return ctx.title;
  }
}

function toolDisplayName(name: string, t: (k: string) => string): string {
  const key = `ai.tool.${name}`;
  const label = t(key);
  return label && label !== key ? label : name;
}

function newSessionId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `sess-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Global docked AI assistant sidebar (right 4th column).
 *  Supports both single-article Q&A (auto-tracking the currently open article)
 *  and Folo-style cross-feed timeline Q&A via read-only retrieval tools,
 *  explicit `@` context chips, selection quotes, and persisted chat sessions. */
function AIChatPanel({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const qpCopy = getAiQuickPromptCopy(i18n.language);
  const actionCopy = pickLocaleCopy(i18n.language);
  const qc = useQueryClient();

  const selectedArticleId = useUi((s) => s.selectedArticleId);
  const query = useUi((s) => s.query);
  const queryLabel = useUi((s) => s.queryLabel);
  const activeSessionId = useUi((s) => s.aiActiveSessionId);
  const setActiveSessionId = useUi((s) => s.setAiActiveSessionId);
  const pinnedContexts = useUi((s) => s.aiPinnedContexts);
  // Watched so the drain effect below re-runs when a prompt is queued while
  // the panel is already open — the queue is the trigger, not just open/busy.
  const aiPendingPrompt = useUi((s) => s.aiPendingPrompt);
  const addAiContext = useUi((s) => s.addAiContext);
  const removeAiContext = useUi((s) => s.removeAiContext);
  const clearAiContexts = useUi((s) => s.clearAiContexts);

  // Current open article metadata (cached by Reader's React Query).
  const currentArticle = useQuery({
    queryKey: ["article", selectedArticleId],
    queryFn: () => api.getArticle(selectedArticleId!),
    enabled: selectedArticleId != null,
  });

  const feeds = useQuery({
    queryKey: ["feeds"],
    queryFn: api.listFeeds,
    enabled: open,
  });
  const folders = useQuery({
    queryKey: ["folders"],
    queryFn: api.listFolders,
    enabled: open,
  });
  const tags = useQuery({
    queryKey: ["tags"],
    queryFn: api.listTags,
    enabled: open,
  });
  const sessions = useQuery({
    queryKey: ["ai-sessions"],
    queryFn: api.aiChatListSessions,
    enabled: open,
  });

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [failed, setFailed] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [chatFontSize, setChatFontSize] = useState<"sm" | "md" | "lg">(() => {
    try {
      const saved = window.localStorage.getItem("papr.aiChatFontSize");
      if (saved === "sm" || saved === "md" || saved === "lg") return saved;
    } catch {
      // Ignore storage failures in restricted contexts.
    }
    return "md";
  });
  const cycleChatFontSize = () => {
    setChatFontSize((cur) => {
      const next = cur === "sm" ? "md" : cur === "md" ? "lg" : "sm";
      try {
        window.localStorage.setItem("papr.aiChatFontSize", next);
      } catch {
        // Ignore storage failures.
      }
      return next;
    });
  };
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerFilter, setPickerFilter] = useState("");
  const [customPrompts, setCustomPrompts] = useState<AiQuickPrompt[]>(() =>
    loadAiQuickPrompts(),
  );
  const [promptsOpen, setPromptsOpen] = useState(false);
  const [newPromptLabel, setNewPromptLabel] = useState("");
  const [newPromptText, setNewPromptText] = useState("");
  const [promptError, setPromptError] = useState<string | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);
  const [dismissedAutoKey, setDismissedAutoKey] = useState<string | null>(null);
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<string>>(
    () => new Set(),
  );
  const pendingDeleteRef = useRef<Set<string>>(new Set());
  const [streamingIdx, setStreamingIdx] = useState<number | null>(null);
  const streamingIdxRef = useRef<number | null>(null);
  const [multiSelect, setMultiSelect] = useState(false);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(),
  );
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [savingAction, setSavingAction] = useState(false);

  const runRef = useRef(0);
  const sessionLoadRef = useRef(0);
  const activeRunIdRef = useRef<string | null>(null);
  const activeDeltaFlushRef = useRef<(() => void) | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const deltaBatcher = useStreamDeltaBatcher();
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const slashOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const slashListId = useId();
  const promptLabelId = useId();
  const promptTextId = useId();
  const promptErrorId = useId();
  const stickToBottomRef = useRef(true);

  // Auto-context tracks the currently open article, or the active timeline view
  // when no article is open — unless the user explicitly dismissed it.
  const autoContext: AiContextRef | null = useMemo(() => {
    if (selectedArticleId != null && currentArticle.data) {
      return {
        kind: "article",
        articleId: currentArticle.data.id,
        title: currentArticle.data.title,
      };
    }
    return timelineContextRef(query, queryLabel);
  }, [selectedArticleId, currentArticle.data, query, queryLabel]);

  const autoKey = autoContext ? JSON.stringify(autoContext) : null;
  const activeAutoContext =
    autoContext &&
    autoKey !== dismissedAutoKey &&
    !pinnedContexts.some((c) => JSON.stringify(c) === autoKey)
      ? autoContext
      : null;

  // Effective contexts sent with the next user turn.
  const effectiveContexts: AiContextRef[] = useMemo(() => {
    const list: AiContextRef[] = [];
    if (activeAutoContext) list.push(activeAutoContext);
    for (const c of pinnedContexts) list.push(c);
    return list;
  }, [activeAutoContext, pinnedContexts]);

  // Focus the composer when the pane opens or when a selection quote is added.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (open) {
      const id = window.setTimeout(() => inputRef.current?.focus(), 30);
      return () => window.clearTimeout(id);
    }
  }, [open, pinnedContexts.length]);

  // A prompt queued by another surface (the reader's empty-state "summarize
  // this timeline" action) is sent once, when the panel is open and idle.
  // The queue (aiPendingPrompt in the store) survives until then, so a click
  // that lands while a reply is still streaming fires as soon as it finishes.
  // The queued item carries the contexts captured when it was queued — the
  // user may have switched timeline meanwhile — and those are what get sent,
  // not this render's effectiveContexts. `aiPendingPrompt` must be a
  // dependency: when the panel is ALREADY open and idle, neither open/busy/
  // loadingSession changes when a prompt is queued, and without it the queued
  // prompt would sit unsent until some later interaction. Consuming is
  // one-shot, so re-runs on other renders only find an empty queue.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (!open || busy || loadingSession) return;
    const pending = useUi.getState().consumeAiPendingPrompt();
    // Queued auto-send: never touch the composer draft — the user may have
    // typed the next question while the reply was streaming.
    if (pending)
      sendQuestion(pending.text, pending.contexts, { clearDraft: false });
  }, [open, busy, loadingSession, aiPendingPrompt]);

  useEffect(() => {
    return () => {
      runRef.current = 0;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      if (activeRunIdRef.current) {
        api.aiChatAbort(activeRunIdRef.current).catch(() => {});
        activeRunIdRef.current = null;
      }
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, busy, failed]);

  const onThreadScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const clearMultiSelect = useCallback(() => {
    setMultiSelect(false);
    setSelectedIndices(new Set());
  }, []);

  useEffect(() => {
    if (!open || !multiSelect) return;
    return registerOverlayEscape(clearMultiSelect);
  }, [open, multiSelect, clearMultiSelect]);

  useEffect(() => {
    if (!open || !historyOpen) return;
    return registerOverlayEscape(() => setHistoryOpen(false));
  }, [open, historyOpen]);

  useEffect(() => {
    if (!open || !promptsOpen) return;
    return registerOverlayEscape(() => setPromptsOpen(false));
  }, [open, promptsOpen]);

  useEffect(() => {
    if (!open || !pickerOpen) return;
    return registerOverlayEscape(() => setPickerOpen(false));
  }, [open, pickerOpen]);

  const abortActiveRun = () => {
    activeDeltaFlushRef.current = null;
    deltaBatcher.cancel();
    if (activeRunIdRef.current) {
      api.aiChatAbort(activeRunIdRef.current).catch(() => {});
      activeRunIdRef.current = null;
    }
    runRef.current += 1;
    streamingIdxRef.current = null;
    setStreamingIdx(null);
    setBusy(false);
  };

  const loadSession = async (sessionId: string) => {
    abortActiveRun();
    clearMultiSelect();
    const loadId = ++sessionLoadRef.current;
    setLoadingSession(true);
    try {
      const rows = await api.aiChatGetMessages(sessionId);
      if (sessionLoadRef.current !== loadId) return;
      setActiveSessionId(sessionId);
      setMessages(
        rows.map((r) => ({
          role: r.role,
          content: r.content,
          contexts: safeParseJson<AiContextRef[]>(r.contextsJson),
          tools: safeParseJson<AiToolTrace[]>(r.toolsJson),
        })),
      );
      setFailed(false);
      setHistoryOpen(false);
    } catch (e) {
      if (sessionLoadRef.current === loadId) reportError(e);
    } finally {
      if (sessionLoadRef.current === loadId) setLoadingSession(false);
    }
  };

  const startNewChat = () => {
    abortActiveRun();
    clearMultiSelect();
    sessionLoadRef.current += 1;
    setLoadingSession(false);
    setFailed(false);
    setActiveSessionId(null);
    setMessages([]);
    clearAiContexts();
    setDismissedAutoKey(null);
    setHistoryOpen(false);
    inputRef.current?.focus();
  };

  const deleteSession = (id: string) => {
    if (pendingDeleteRef.current.has(id)) return;
    pendingDeleteRef.current.add(id);
    setPendingDeleteIds(new Set(pendingDeleteRef.current));

    const prevSessions = qc.getQueryData<AiChatSession[]>(["ai-sessions"]);
    const wasActive = useUi.getState().aiActiveSessionId === id;
    const prevMessages = wasActive ? messages : null;

    const clearPending = () => {
      pendingDeleteRef.current.delete(id);
      setPendingDeleteIds(new Set(pendingDeleteRef.current));
    };

    withUndo({
      text: t("ai.sessionDeletedToast"),
      apply: () => {
        if (useUi.getState().aiActiveSessionId === id) {
          abortActiveRun();
          sessionLoadRef.current += 1;
          setLoadingSession(false);
          setActiveSessionId(null);
          setMessages([]);
        }
        qc.setQueryData<AiChatSession[]>(["ai-sessions"], (old) =>
          old?.filter((s) => s.id !== id),
        );
      },
      revert: () => {
        if (prevSessions) qc.setQueryData(["ai-sessions"], prevSessions);
        if (wasActive && useUi.getState().aiActiveSessionId === null) {
          setActiveSessionId(id);
          if (prevMessages) setMessages(prevMessages);
        }
        clearPending();
      },
      commit: () => {
        api
          .aiChatDeleteSession(id)
          .then(() => qc.invalidateQueries({ queryKey: ["ai-sessions"] }))
          .catch((e) => {
            if (prevSessions) qc.setQueryData(["ai-sessions"], prevSessions);
            reportError(e);
          })
          .finally(clearPending);
      },
    });
  };

  const run = (
    history: ChatTurn[],
    question: string,
    contexts: AiContextRef[],
    sessionId: string,
    targetAssistantIdx?: number,
  ) => {
    setBusy(true);
    setFailed(false);
    const runId = ++runRef.current;
    const wireRunId = `chat-${Date.now()}-${runId}`;
    activeRunIdRef.current = wireRunId;
    streamingIdxRef.current = targetAssistantIdx ?? null;
    setStreamingIdx(targetAssistantIdx ?? null);
    let sawErrorEvent = false;

    const patchTarget = (patch: (m: ChatMessage) => ChatMessage) =>
      setMessages((m) => {
        if (m.length === 0) return m;
        const idx =
          targetAssistantIdx !== undefined &&
          targetAssistantIdx >= 0 &&
          targetAssistantIdx < m.length
            ? targetAssistantIdx
            : m.length - 1;
        const next = [...m];
        next[idx] = patch(next[idx]);
        return next;
      });

    const deltaRun = deltaBatcher.begin((chunk) =>
      patchTarget((m) => ({ ...m, content: m.content + chunk })),
    );
    activeDeltaFlushRef.current = () => deltaRun.flush();

    api
      .aiGlobalChat(
        wireRunId,
        sessionId,
        contexts,
        history,
        question,
        (ev) => {
          if (runRef.current !== runId) return;
          if (ev.type === "delta") {
            if (!ev.data) return;
            deltaRun.push(ev.data);
          } else if (ev.type === "toolCall") {
            deltaRun.flush();
            patchTarget((m) => ({
              ...m,
              tools: [
                ...(m.tools ?? []),
                { id: ev.data.id, name: ev.data.name, args: ev.data.args },
              ],
            }));
          } else if (ev.type === "toolResult") {
            deltaRun.flush();
            patchTarget((m) => ({
              ...m,
              tools: (m.tools ?? []).map((tr) =>
                tr.id === ev.data.id ? { ...tr, summary: ev.data.summary } : tr,
              ),
            }));
          } else if (ev.type === "done") {
            deltaRun.flush();
          } else if (ev.type === "error") {
            deltaRun.flush();
            sawErrorEvent = true;
            setFailed(true);
            patchTarget((m) => ({ ...m, failed: true }));
            toast.error(persistedErrorText(ev.data));
          }
        },
        // A "Allow Once" from the budget banner bypasses the cap for this run.
        useUi.getState().takeBudgetBypass(),
      )
      .catch((e) => {
        if (runRef.current !== runId) return;
        deltaRun.flush();
        if (sawErrorEvent) return;
        setFailed(true);
        patchTarget((m) => ({ ...m, failed: true }));
        reportError(e);
      })
      .finally(() => {
        if (runRef.current === runId) {
          deltaRun.flush();
          activeDeltaFlushRef.current = null;
          activeRunIdRef.current = null;
          streamingIdxRef.current = null;
          setStreamingIdx(null);
          setBusy(false);
          qc.invalidateQueries({ queryKey: ["ai-sessions"] });
        }
      });
  };

  // `contextOverride` is for queued prompts: they carry the contexts captured
  // when they were queued, which must win over this render's effectiveContexts
  // (the user may have switched timeline between queueing and sending).
  // `clearDraft: false` is for queued prompts too: their text comes from the
  // queue, not the composer, so auto-sending one after a reply must not wipe
  // a question the user is still typing in the editor — only sends of the
  // draft itself clear it.
  const sendQuestion = (
    rawQuestion: string,
    contextOverride?: AiContextRef[],
    { clearDraft = true }: { clearDraft?: boolean } = {},
  ) => {
    const question = rawQuestion.trim();
    if (!question || busy || loadingSession) return;
    sessionLoadRef.current += 1;
    if (clearDraft) {
      setDraft("");
      setSlashDismissed(false);
    }
    setPickerOpen(false);
    setPromptsOpen(false);
    stickToBottomRef.current = true;

    const sid = activeSessionId ?? newSessionId();
    if (!activeSessionId) setActiveSessionId(sid);

    const history: ChatTurn[] = messages
      .filter((m) => m.content.trim().length > 0)
      .map((m) => ({
        role: m.role,
        content: m.content,
      }));
    const ctxSnapshot = contextOverride
      ? [...contextOverride]
      : [...effectiveContexts];
    // Clear one-shot selection quote after sending so follow-up turns stay clean.
    if (pinnedContexts.some((c) => c.kind === "selection")) {
      const idx = pinnedContexts.findIndex((c) => c.kind === "selection");
      if (idx >= 0) removeAiContext(idx);
    }

    const nextAssistantIdx = messages.length + 1;
    setMessages((m) => [
      ...m,
      { role: "user", content: question, contexts: ctxSnapshot },
      { role: "assistant", content: "", tools: [] },
    ]);
    run(history, question, ctxSnapshot, sid, nextAssistantIdx);
  };

  const send = () => sendQuestion(draft);

  const stop = () => {
    activeDeltaFlushRef.current?.();
    activeDeltaFlushRef.current = null;
    if (activeRunIdRef.current) {
      api.aiChatAbort(activeRunIdRef.current).catch(() => {});
      activeRunIdRef.current = null;
    }
    runRef.current += 1;
    const stoppedIdx = streamingIdxRef.current;
    streamingIdxRef.current = null;
    setStreamingIdx(null);
    setBusy(false);
    setMessages((m) => {
      if (m.length === 0) return m;
      const idx =
        stoppedIdx !== null && stoppedIdx >= 0 && stoppedIdx < m.length
          ? stoppedIdx
          : m.length - 1;
      if (m[idx]?.role !== "assistant") return m;
      const next = [...m];
      next[idx] = { ...next[idx], aborted: true };
      return next;
    });
  };

  const findPrecedingUserIndex = (
    list: ChatMessage[],
    assistantIdx: number,
  ): number => {
    for (let j = assistantIdx - 1; j >= 0; j -= 1) {
      if (list[j]?.role === "user") return j;
    }
    return -1;
  };

  const retryAt = (assistantIndex: number) => {
    if (busy || loadingSession) return;
    if (
      assistantIndex < 0 ||
      assistantIndex >= messages.length ||
      messages[assistantIndex]?.role !== "assistant"
    ) {
      return;
    }
    const userIdx = findPrecedingUserIndex(messages, assistantIndex);
    if (userIdx < 0) return;
    sessionLoadRef.current += 1;
    const sid = activeSessionId ?? newSessionId();
    if (!activeSessionId) setActiveSessionId(sid);
    const history: ChatTurn[] = messages
      .slice(0, userIdx)
      .filter((m) => m.content.trim().length > 0)
      .map((m) => ({ role: m.role, content: m.content }));
    const userMsg = messages[userIdx];
    setMessages((m) => {
      if (assistantIndex >= m.length) return m;
      const next = [...m];
      next[assistantIndex] = {
        role: "assistant",
        content: "",
        tools: [],
        aborted: false,
        failed: false,
      };
      return next;
    });
    run(
      history,
      userMsg.content,
      userMsg.contexts ?? effectiveContexts,
      sid,
      assistantIndex,
    );
  };

  const retry = () => {
    const lastAssistantIdx = messages
      .map((m) => m.role)
      .lastIndexOf("assistant");
    if (lastAssistantIdx >= 0) {
      retryAt(lastAssistantIdx);
    }
  };

  const reeditQuestion = (question: string) => {
    setDraft(question);
    setSlashDismissed(true);
    window.setTimeout(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(question.length, question.length);
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
    }, 0);
  };

  const handleCopyMessage = async (idx: number, content: string) => {
    const cleaned = stripThinkBlocks(content);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cleaned);
      } else {
        throw new Error("Clipboard unavailable");
      }
      setCopiedIdx(idx);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedIdx(null);
        copiedTimerRef.current = null;
      }, 1800);
      toast.show(actionCopy.copied);
    } catch {
      toast.error(actionCopy.copyFailedToast);
    }
  };

  const refreshHighlightCaches = () => {
    useUi.getState().bumpHighlights();
    void qc.invalidateQueries({ queryKey: ["all-highlights"] });
    void qc.invalidateQueries({ queryKey: ["counts"] });
  };

  const resolveNoteTarget = (
    turnContexts?: AiContextRef[],
  ): { articleId: number; title: string | null } | null => {
    const turnArticle = findArticleContext(turnContexts);
    if (turnArticle) {
      return { articleId: turnArticle.articleId, title: turnArticle.title };
    }
    const panelArticle = findArticleContext(effectiveContexts);
    if (panelArticle) {
      return { articleId: panelArticle.articleId, title: panelArticle.title };
    }
    const fallbackId = resolveTargetArticleId(selectedArticleId, undefined);
    if (fallbackId != null) {
      return {
        articleId: fallbackId,
        title: currentArticle.data?.title ?? null,
      };
    }
    return null;
  };

  const handleSaveSingleNote = async (assistantIdx: number) => {
    if (savingAction) return;
    const msg = messages[assistantIdx];
    if (!msg || msg.role !== "assistant" || !msg.content.trim()) return;
    const userIdx = findPrecedingUserIndex(messages, assistantIdx);
    const userMsg = userIdx >= 0 ? messages[userIdx] : undefined;
    const target = resolveNoteTarget(userMsg?.contexts);
    if (!target) {
      toast.show(actionCopy.noArticleToast);
      return;
    }
    setSavingAction(true);
    try {
      const { quote, note } = formatQaForHighlight(
        userMsg?.content ?? activeSessionTitle,
        msg.content,
      );
      await api.createHighlight({
        articleId: target.articleId,
        quote,
        prefix: "",
        suffix: "",
        textOffset: 0,
        color: "blue",
        note,
      });
      refreshHighlightCaches();
      toast.show(
        target.articleId !== selectedArticleId && target.title
          ? actionCopy.noteSavedToArticleToast(target.title)
          : actionCopy.noteSavedToast,
      );
    } catch (err) {
      reportError(err);
    } finally {
      setSavingAction(false);
    }
  };

  const toggleSelectMessage = (assistantIdx: number) => {
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(assistantIdx)) {
        next.delete(assistantIdx);
      } else {
        next.add(assistantIdx);
      }
      return next;
    });
  };

  const enterMultiSelect = (assistantIdx: number) => {
    if (multiSelect) {
      toggleSelectMessage(assistantIdx);
      return;
    }
    setMultiSelect(true);
    setSelectedIndices(new Set([assistantIdx]));
  };

  const collectSelectedEntries = (): Array<{
    assistantIdx: number;
    pair: QaPair;
    contexts?: AiContextRef[];
  }> => {
    const sorted = Array.from(selectedIndices).sort((a, b) => a - b);
    const entries: Array<{
      assistantIdx: number;
      pair: QaPair;
      contexts?: AiContextRef[];
    }> = [];
    for (const idx of sorted) {
      const msg = messages[idx];
      if (!msg || msg.role !== "assistant" || !msg.content.trim()) continue;
      const userIdx = findPrecedingUserIndex(messages, idx);
      const userMsg = userIdx >= 0 ? messages[userIdx] : undefined;
      entries.push({
        assistantIdx: idx,
        pair: {
          question: userMsg?.content ?? "",
          answer: msg.content,
        },
        contexts: userMsg?.contexts,
      });
    }
    return entries;
  };

  const handleSaveMergedNotes = async () => {
    if (savingAction) return;
    const entries = collectSelectedEntries();
    if (entries.length === 0) {
      toast.show(actionCopy.selectAtLeastOneToast);
      return;
    }
    const firstTurnArticle =
      entries
        .map((e) => findArticleContext(e.contexts))
        .find((ctx): ctx is NonNullable<typeof ctx> => ctx !== null) ?? null;
    const target = firstTurnArticle
      ? { articleId: firstTurnArticle.articleId, title: firstTurnArticle.title }
      : resolveNoteTarget(undefined);
    if (!target) {
      toast.show(actionCopy.noArticleToast);
      return;
    }
    setSavingAction(true);
    try {
      const resolvedTitle =
        target.title ||
        (target.articleId === selectedArticleId
          ? currentArticle.data?.title
          : null) ||
        activeSessionTitle;
      const noteTitle = `${actionCopy.mergedNoteTitlePrefix}: ${resolvedTitle}`;
      const { quote, note } = formatMergedQaNote(
        entries.map((e) => e.pair),
        noteTitle,
      );
      await api.createHighlight({
        articleId: target.articleId,
        quote,
        prefix: "",
        suffix: "",
        textOffset: 0,
        color: "blue",
        note,
      });
      refreshHighlightCaches();
      clearMultiSelect();
      toast.show(
        target.articleId !== selectedArticleId && target.title
          ? actionCopy.mergedNoteSavedToArticleToast(target.title)
          : actionCopy.mergedNoteSavedToast,
      );
    } catch (err) {
      reportError(err);
    } finally {
      setSavingAction(false);
    }
  };

  const handleSaveEachNote = async () => {
    if (savingAction) return;
    const entries = collectSelectedEntries();
    if (entries.length === 0) {
      toast.show(actionCopy.selectAtLeastOneToast);
      return;
    }
    const targets = entries
      .map((entry) => {
        const target = resolveNoteTarget(entry.contexts);
        return target
          ? { entry, articleId: target.articleId, title: target.title }
          : null;
      })
      .filter(
        (
          item,
        ): item is {
          entry: (typeof entries)[number];
          articleId: number;
          title: string | null;
        } => item !== null,
      );
    if (targets.length === 0) {
      toast.show(actionCopy.noArticleToast);
      return;
    }
    setSavingAction(true);
    try {
      for (const { entry, articleId } of targets) {
        const { quote, note } = formatQaForHighlight(
          entry.pair.question || activeSessionTitle,
          entry.pair.answer,
        );
        await api.createHighlight({
          articleId,
          quote,
          prefix: "",
          suffix: "",
          textOffset: 0,
          color: "blue",
          note,
        });
      }
      refreshHighlightCaches();
      clearMultiSelect();
      const distinctArticleIds = new Set(targets.map((t) => t.articleId));
      if (distinctArticleIds.size > 1) {
        toast.show(
          actionCopy.notesSavedToMultipleArticlesToast(
            targets.length,
            distinctArticleIds.size,
          ),
        );
      } else if (
        targets[0].articleId !== selectedArticleId &&
        targets[0].title
      ) {
        toast.show(
          actionCopy.notesSavedToArticleToast(targets.length, targets[0].title),
        );
      } else {
        toast.show(actionCopy.notesSavedToast(targets.length));
      }
    } catch (err) {
      reportError(err);
    } finally {
      setSavingAction(false);
    }
  };

  const handleExportSelectedObsidian = async () => {
    if (savingAction) return;
    const entries = collectSelectedEntries();
    if (entries.length === 0) {
      toast.show(actionCopy.selectAtLeastOneToast);
      return;
    }
    setSavingAction(true);
    try {
      const title = currentArticle.data?.title || activeSessionTitle;
      const md = formatObsidianQaMarkdown(
        entries.map((e) => e.pair),
        title,
        currentArticle.data?.url ?? null,
      );
      const stem = safeFileStem(title, "ai-reading-notes");
      const rawIntegrations = await api.getSetting("integrations");
      const parsed = parseIntegrations(rawIntegrations);
      const vaultPath = parsed.builtins.obsidian.vaultPath?.trim() ?? "";

      if (vaultPath) {
        await api.exportHighlightsObsidian(vaultPath, `${stem}.md`, md);
        clearMultiSelect();
        toast.show(actionCopy.obsidianSavedToast);
      } else {
        const saved = await saveTextFile(md, `${stem}.md`, "Markdown", ["md"]);
        if (saved) {
          clearMultiSelect();
          toast.show(actionCopy.obsidianMissingVaultFallbackToast);
        } else {
          toast.show(actionCopy.obsidianMissingVaultHintToast);
        }
      }
    } catch (err) {
      reportError(err);
    } finally {
      setSavingAction(false);
    }
  };

  // Starter prompt suggestions (adapt to whether an article is open).
  const starters = useMemo(() => {
    if (selectedArticleId != null && currentArticle.data) {
      return [
        t("ai.starterRecapArticle"),
        t("ai.starterExplainArticle"),
        t("ai.starterDailyBriefing"),
        t("ai.starterReviewHighlights"),
      ];
    }
    return [
      t("ai.starterDailyBriefing"),
      t("ai.starterUnreadSummary"),
      t("ai.starterTopTrends"),
      t("ai.starterReviewHighlights"),
    ];
  }, [selectedArticleId, currentArticle.data, t]);

  const slashOptions = useMemo(
    () => filterSlashPrompts(draft, customPrompts, starters),
    [draft, customPrompts, starters],
  );
  const slashOpen =
    slashOptions !== null && !slashDismissed && !busy && !loadingSession;
  const activeSlashIdx =
    slashOptions && slashOptions.length > 0
      ? Math.min(slashActiveIdx, slashOptions.length - 1)
      : 0;

  useEffect(() => {
    if (!slashOpen || !slashOptions || slashOptions.length === 0) return;
    const el = slashOptionRefs.current[activeSlashIdx];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [slashOpen, slashOptions, activeSlashIdx]);

  const applySlashOption = useCallback((option: SlashPromptOption) => {
    setDraft(option.prompt);
    setSlashDismissed(true);
    setSlashActiveIdx(0);
    setPromptsOpen(false);
    setPickerOpen(false);
    inputRef.current?.focus();
  }, []);

  const handleAddCustomPrompt = (e: React.FormEvent) => {
    e.preventDefault();
    const res = addAiQuickPrompt(customPrompts, {
      label: newPromptLabel,
      prompt: newPromptText,
    });
    if (!res.ok) {
      setPromptError(qpCopy.errors[res.reason]);
      return;
    }
    setCustomPrompts(res.prompts);
    const saved = saveAiQuickPrompts(res.prompts);
    setNewPromptLabel("");
    setNewPromptText("");
    setPromptError(saved ? null : qpCopy.saveFailed);
  };

  const handleDeleteCustomPrompt = (id: string) => {
    const next = removeAiQuickPrompt(customPrompts, id);
    setCustomPrompts(next);
    const saved = saveAiQuickPrompts(next);
    setPromptError(saved ? null : qpCopy.saveFailed);
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || isComposingKey(e.nativeEvent)) {
      return;
    }
    if (slashOpen && slashOptions) {
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
      if (e.key === "ArrowDown" && slashOptions.length > 0) {
        e.preventDefault();
        setSlashActiveIdx((idx) => (idx + 1) % slashOptions.length);
        return;
      }
      if (e.key === "ArrowUp" && slashOptions.length > 0) {
        e.preventDefault();
        setSlashActiveIdx(
          (idx) => (idx - 1 + slashOptions.length) % slashOptions.length,
        );
        return;
      }
      if (
        (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) &&
        slashOptions.length > 0
      ) {
        e.preventDefault();
        applySlashOption(slashOptions[activeSlashIdx]);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  const pickerItems = useMemo(() => {
    const q = pickerFilter.trim().toLowerCase();
    const out: {
      key: string;
      icon: "folder" | "rss" | "tag";
      label: string;
      ctx: AiContextRef;
    }[] = [];
    for (const f of folders.data ?? []) {
      if (!q || f.name.toLowerCase().includes(q)) {
        out.push({
          key: `folder-${f.id}`,
          icon: "folder",
          label: f.name,
          ctx: { kind: "folder", folderId: f.id, name: f.name },
        });
      }
    }
    for (const f of feeds.data ?? []) {
      if (!q || f.title.toLowerCase().includes(q)) {
        out.push({
          key: `feed-${f.id}`,
          icon: "rss",
          label: f.title,
          ctx: { kind: "feed", feedId: f.id, title: f.title },
        });
      }
    }
    for (const tg of tags.data ?? []) {
      if (!q || tg.name.toLowerCase().includes(q)) {
        out.push({
          key: `tag-${tg.id}`,
          icon: "tag",
          label: `#${tg.name}`,
          ctx: { kind: "tag", tagId: tg.id, name: tg.name },
        });
      }
    }
    return out.slice(0, 24);
  }, [pickerFilter, folders.data, feeds.data, tags.data]);

  const getAiChatWidth = useCallback(() => useUi.getState().aiChatWidth, []);
  const commitAiChatWidth = useCallback(
    (w: number) => useUi.getState().setPanel({ aiChatWidth: w }),
    [],
  );

  const empty = messages.length === 0;

  const activeSessionTitle = useMemo(() => {
    if (activeSessionId && sessions.data) {
      const found = sessions.data.find((s) => s.id === activeSessionId);
      if (found?.title?.trim()) return found.title.trim();
    }
    const firstUser = messages.find((m) => m.role === "user");
    if (firstUser?.content.trim()) {
      return firstUser.content.trim().slice(0, 60);
    }
    return t("ai.title");
  }, [activeSessionId, sessions.data, messages, t]);

  const exportingChatRef = useRef(false);

  const handleExportChatMarkdown = () => {
    if (messages.length === 0 || exportingChatRef.current) return;
    exportingChatRef.current = true;
    const md = formatAiChatMarkdown(activeSessionTitle, messages, {
      user: t("export.chatRoleUser"),
      assistant: t("export.chatRoleAssistant"),
    });
    const stem = safeFileStem(activeSessionTitle, "ai-chat");
    void saveTextFile(md, `${stem}.md`, "Markdown", ["md"])
      .then(
        (saved) => {
          if (saved) toast.show(t("export.markdownSaved"));
        },
        (err) => reportError(err),
      )
      .finally(() => {
        exportingChatRef.current = false;
      });
  };

  const handleExportChatPdf = () => {
    if (messages.length === 0 || exportingChatRef.current) return;
    exportingChatRef.current = true;
    const doc = buildAiChatPrintDocument(activeSessionTitle, messages, {
      user: t("export.chatRoleUser"),
      assistant: t("export.chatRoleAssistant"),
      section: t("ai.title"),
    });
    void exportDocumentAsPdf(doc)
      .then(
        (status) => {
          if (status === "saved") toast.show(t("export.pdfSaved"));
        },
        (err) => reportError(err),
      )
      .finally(() => {
        exportingChatRef.current = false;
      });
  };

  if (!open) return null;

  return (
    <aside
      className="ai-chat ai-chat--docked open"
      data-font-size={chatFontSize}
      // biome-ignore lint/a11y/noRedundantRoles: pre-existing accessibility pattern preserved during Biome adoption
      role="complementary"
      aria-label={t("ai.title")}
    >
      <div className="resize-handle-slot resize-handle-slot--inline">
        <ResizeHandle
          cssVar="--col-ai-chat"
          getWidth={getAiChatWidth}
          side="left"
          min={PANEL_BOUNDS.aiChat.min}
          max={PANEL_BOUNDS.aiChat.max}
          onCommit={commitAiChatWidth}
          label={t("reader.resizeAiChat")}
        />
      </div>

      <div className="ai-head">
        <div className="ai-head-tabs" role="tablist" aria-label={t("ai.title")}>
          <button
            type="button"
            role="tab"
            aria-selected={!promptsOpen}
            title={t("ai.tabChat")}
            aria-label={t("ai.tabChat")}
            className={`ai-head-tab${!promptsOpen ? " on" : ""}`}
            onClick={() => setPromptsOpen(false)}
          >
            <Icon name="sparkle" size={13} />
            <span>{t("ai.tabChat")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={promptsOpen}
            title={t("ai.tabPrompts")}
            aria-label={t("ai.tabPrompts")}
            className={`ai-head-tab${promptsOpen ? " on" : ""}`}
            onClick={() => {
              setPromptsOpen(true);
              setHistoryOpen(false);
              setPickerOpen(false);
            }}
          >
            <Icon name="book" size={13} />
            <span>{t("ai.tabPrompts")}</span>
          </button>
        </div>
        <div className="ai-head-actions">
          {!empty && (
            <>
              <button
                type="button"
                className="tb-btn"
                onClick={handleExportChatMarkdown}
                disabled={busy}
                title={t("export.exportMarkdown")}
                aria-label={t("export.exportMarkdown")}
              >
                <Icon name="download" size={14} />
              </button>
              <button
                type="button"
                className="tb-btn"
                onClick={handleExportChatPdf}
                disabled={busy}
                title={t("export.exportPdf")}
                aria-label={t("export.exportPdf")}
              >
                <Icon name="printer" size={14} />
              </button>
            </>
          )}
          <button
            type="button"
            className={`tb-btn ${historyOpen ? "on" : ""}`}
            onClick={() => {
              setHistoryOpen((v) => !v);
              setPromptsOpen(false);
            }}
            title={t("ai.history")}
            aria-label={t("ai.history")}
          >
            <Icon name="clock" size={14} />
          </button>
          <button
            type="button"
            className="tb-btn"
            onClick={startNewChat}
            title={t("ai.newChat")}
            aria-label={t("ai.newChat")}
          >
            <Icon name="plus" size={14} />
          </button>
          <button
            type="button"
            className={`tb-btn tb-aa${chatFontSize !== "md" ? " on" : ""}`}
            data-testid="ai-font-size-btn"
            onClick={cycleChatFontSize}
            title={t("ai.fontSizeToggle")}
            aria-label={t("ai.fontSizeToggle")}
          >
            Aa
          </button>
          <button
            type="button"
            className="tb-btn close"
            onClick={onClose}
            title={t("ai.collapseSidebar")}
            aria-label={t("ai.collapseSidebar")}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      </div>

      {historyOpen && (
        <div className="ai-history-drawer">
          <div className="ai-history-head">
            <span>{t("ai.history")}</span>
            <button
              type="button"
              className="ai-history-new"
              onClick={startNewChat}
            >
              <Icon name="plus" size={11} />
              {t("ai.newChat")}
            </button>
          </div>
          {sessions.isLoading ? (
            <div className="ai-history-empty">{t("common.loading")}</div>
          ) : sessions.isError ? (
            <div className="ai-history-empty">
              <div>{t("common.loadFailed")}</div>
              <button
                type="button"
                className="empty-retry"
                onClick={() => void sessions.refetch()}
              >
                {t("common.retry")}
              </button>
            </div>
          ) : (sessions.data ?? []).length === 0 ? (
            <div className="ai-history-empty">{t("ai.noHistory")}</div>
          ) : (
            <div className="ai-history-list">
              {(sessions.data ?? []).map((s) => (
                <div
                  key={s.id}
                  className={`ai-history-row ${activeSessionId === s.id ? "active" : ""}`}
                >
                  <button
                    type="button"
                    className="ai-history-select"
                    onClick={() => void loadSession(s.id)}
                  >
                    <span className="ai-history-title">
                      {s.title || t("ai.untitledSession")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="ai-history-del icon-btn-sm"
                    title={`${t("common.delete")}: ${s.title || t("ai.untitledSession")}`}
                    aria-label={`${t("common.delete")}: ${s.title || t("ai.untitledSession")}`}
                    disabled={pendingDeleteIds.has(s.id)}
                    onClick={() => deleteSession(s.id)}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div
        className="ai-chat-thread"
        ref={scrollRef}
        onScroll={onThreadScroll}
        aria-live="polite"
        aria-busy={busy || loadingSession}
      >
        {loadingSession ? (
          <div className="ai-loading">
            <span className="ai-dot" />
            <span className="ai-dot" />
            <span className="ai-dot" />
            <span>{t("common.loading")}</span>
          </div>
        ) : empty ? (
          <div className="ai-chat-empty">
            <Icon name="sparkle" size={22} />
            <p>{t("ai.emptyHint")}</p>
            <div className="ai-starters">
              {customPrompts.map((item) => (
                <button
                  key={`custom-${item.id}`}
                  type="button"
                  className="ai-starter-chip ai-starter-chip--custom"
                  title={item.prompt}
                  onClick={() => sendQuestion(item.prompt)}
                >
                  {item.label}
                </button>
              ))}
              {starters.map((prompt) => (
                <button
                  key={`starter-${prompt}`}
                  type="button"
                  className="ai-starter-chip"
                  onClick={() => sendQuestion(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {!loadingSession &&
          messages.map((m, i) => {
            if (m.role === "user") {
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
                <div className="ai-chat-msg user" key={i}>
                  {m.contexts && m.contexts.length > 0 && (
                    <div className="ai-msg-contexts">
                      {m.contexts.map((c, ci) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
                        <span className="ai-msg-ctx-tag" key={ci}>
                          {contextLabel(c, t)}
                        </span>
                      ))}
                    </div>
                  )}
                  <div>{m.content}</div>
                </div>
              );
            }

            const isStreamingThis =
              busy &&
              (streamingIdx !== null
                ? i === streamingIdx
                : i === messages.length - 1);
            const hasContent = m.content.trim().length > 0;
            const isFailedThis =
              Boolean(m.failed) ||
              (failed && !busy && i === messages.length - 1);
            const showActions =
              !isStreamingThis && (hasContent || m.aborted || isFailedThis);
            const userIdx = findPrecedingUserIndex(messages, i);
            const precedingQuestion =
              userIdx >= 0 ? (messages[userIdx]?.content ?? "") : "";
            const isSelected = selectedIndices.has(i);
            const canSelect = multiSelect && !isStreamingThis && hasContent;

            return (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
                key={i}
                className={`ai-chat-msg assistant${isSelected ? " is-selected" : ""}${multiSelect ? " is-selectable" : ""}`}
              >
                <div className="ai-msg-row">
                  {canSelect && (
                    <input
                      type="checkbox"
                      className="ai-msg-checkbox"
                      checked={isSelected}
                      onChange={() => toggleSelectMessage(i)}
                      aria-label={actionCopy.selectMessageAria(i)}
                    />
                  )}
                  <div className="ai-msg-body">
                    {m.tools && m.tools.length > 0 && (
                      <div className="ai-tool-traces">
                        {m.tools.map((tr) => (
                          <div
                            key={tr.id}
                            className={`ai-tool-pill ${tr.summary ? "done" : "running"}`}
                          >
                            <Icon name="search" size={11} />
                            <span className="ai-tool-name">
                              {toolDisplayName(tr.name, t)}
                            </span>
                            {tr.summary ? (
                              <span className="ai-tool-summary">
                                {tr.summary}
                              </span>
                            ) : (
                              <span className="ai-tool-summary">…</span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    {m.content ? (
                      <AssistantMarkdown
                        content={m.content}
                        thinkLabel={actionCopy.thinkSummary}
                        thinkingLabel={actionCopy.thinkingSummary}
                      />
                    ) : (
                      isStreamingThis && (
                        <div className="ai-loading">
                          <span className="ai-dot" />
                          <span className="ai-dot" />
                          <span className="ai-dot" />
                        </div>
                      )
                    )}
                    {m.aborted && !isStreamingThis && (
                      <div className="ai-msg-stopped-badge">
                        <Icon name="alert" size={11} />
                        <span>{actionCopy.stoppedBadge}</span>
                      </div>
                    )}
                    {showActions && (
                      <div className="ai-msg-actions">
                        {hasContent && (
                          <>
                            <button
                              type="button"
                              className="ai-msg-action-btn"
                              disabled={savingAction}
                              onClick={() => void handleSaveSingleNote(i)}
                              title={actionCopy.saveNote}
                              aria-label={actionCopy.saveNote}
                            >
                              <Icon name="bookmark" size={12} />
                              <span>{actionCopy.saveNote}</span>
                            </button>
                            <button
                              type="button"
                              className={`ai-msg-action-btn${multiSelect && isSelected ? " is-active" : ""}`}
                              disabled={savingAction}
                              onClick={() => enterMultiSelect(i)}
                              title={
                                multiSelect
                                  ? isSelected
                                    ? actionCopy.deselectMessageToggle
                                    : actionCopy.selectMessageToggle
                                  : actionCopy.multiSelect
                              }
                              aria-label={
                                multiSelect
                                  ? isSelected
                                    ? actionCopy.deselectMessageToggle
                                    : actionCopy.selectMessageToggle
                                  : actionCopy.multiSelect
                              }
                              aria-pressed={multiSelect && isSelected}
                            >
                              <Icon name="check-square" size={12} />
                              <span>{actionCopy.multiSelect}</span>
                            </button>
                            <button
                              type="button"
                              className="ai-msg-action-btn"
                              onClick={() =>
                                void handleCopyMessage(i, m.content)
                              }
                              title={
                                copiedIdx === i
                                  ? actionCopy.copied
                                  : actionCopy.copy
                              }
                              aria-label={
                                copiedIdx === i
                                  ? actionCopy.copied
                                  : actionCopy.copy
                              }
                            >
                              <Icon
                                name={copiedIdx === i ? "check" : "copy"}
                                size={12}
                              />
                              <span>
                                {copiedIdx === i
                                  ? actionCopy.copied
                                  : actionCopy.copy}
                              </span>
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className={`ai-msg-action-btn${m.aborted || isFailedThis ? " is-accent" : ""}`}
                          disabled={busy || loadingSession}
                          onClick={() => retryAt(i)}
                          title={actionCopy.retry}
                          aria-label={actionCopy.retry}
                        >
                          <Icon name="refresh" size={12} />
                          <span>{actionCopy.retry}</span>
                        </button>
                        {(m.aborted || isFailedThis) && precedingQuestion && (
                          <button
                            type="button"
                            className="ai-msg-action-btn is-accent"
                            disabled={busy || loadingSession}
                            onClick={() => reeditQuestion(precedingQuestion)}
                            title={actionCopy.reedit}
                            aria-label={actionCopy.reedit}
                          >
                            <Icon name="text" size={12} />
                            <span>{actionCopy.reedit}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

        {failed && !busy && (
          <div className="ai-chat-failed">
            <Icon name="alert" size={15} />
            <span>{t("reader.aiChatFailed")}</span>
            <button type="button" className="empty-retry" onClick={retry}>
              <Icon name="refresh" size={12} />
              {t("common.retry")}
            </button>
          </div>
        )}
      </div>

      {multiSelect && (
        <div
          className="ai-multiselect-bar"
          role="toolbar"
          aria-label={actionCopy.multiSelect}
        >
          <span className="ai-multiselect-count">
            {actionCopy.selectedCount(selectedIndices.size)}
          </span>
          <div className="ai-multiselect-actions">
            <button
              type="button"
              className="ai-multiselect-btn primary"
              disabled={savingAction || selectedIndices.size === 0}
              onClick={() => void handleSaveMergedNotes()}
              title={actionCopy.mergeSaveNote}
              aria-label={actionCopy.mergeSaveNote}
            >
              {actionCopy.mergeSaveNote}
            </button>
            <button
              type="button"
              className="ai-multiselect-btn"
              disabled={savingAction || selectedIndices.size === 0}
              onClick={() => void handleSaveEachNote()}
              title={actionCopy.saveEachNote}
              aria-label={actionCopy.saveEachNote}
            >
              {actionCopy.saveEachNote}
            </button>
            <button
              type="button"
              className="ai-multiselect-btn"
              disabled={savingAction || selectedIndices.size === 0}
              onClick={() => void handleExportSelectedObsidian()}
              title={actionCopy.exportObsidian}
              aria-label={actionCopy.exportObsidian}
            >
              {actionCopy.exportObsidian}
            </button>
            <button
              type="button"
              className="ai-multiselect-cancel"
              onClick={clearMultiSelect}
              title={actionCopy.cancel}
              aria-label={actionCopy.cancel}
            >
              {actionCopy.cancel}
            </button>
          </div>
        </div>
      )}

      {/* Context chips bar + `@` context picker */}
      <div className="ai-context-bar">
        {activeAutoContext && (
          <span
            className="ai-ctx-chip ai-ctx-chip--auto"
            title={contextLabel(activeAutoContext, t)}
          >
            <Icon
              name={activeAutoContext.kind === "article" ? "doc" : "rss"}
              size={11}
            />
            <span className="ai-ctx-label">
              {contextLabel(activeAutoContext, t)}
            </span>
            <button
              type="button"
              className="ai-ctx-x"
              onClick={() => setDismissedAutoKey(autoKey)}
              aria-label={`${t("common.close")}: ${contextLabel(activeAutoContext, t)}`}
              title={`${t("common.close")}: ${contextLabel(activeAutoContext, t)}`}
            >
              <Icon name="x" size={10} />
            </button>
          </span>
        )}
        {pinnedContexts.map((ctx, idx) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
            key={idx}
            className={`ai-ctx-chip ${ctx.kind === "selection" ? "ai-ctx-chip--quote" : ""}`}
            title={contextLabel(ctx, t)}
          >
            <Icon
              name={
                ctx.kind === "selection"
                  ? "text"
                  : ctx.kind === "folder"
                    ? "folder"
                    : ctx.kind === "tag" || ctx.kind === "topic"
                      ? "tag"
                      : ctx.kind === "briefing"
                        ? "sparkle"
                        : "rss"
              }
              size={11}
            />
            <span className="ai-ctx-label">{contextLabel(ctx, t)}</span>
            <button
              type="button"
              className="ai-ctx-x"
              onClick={() => removeAiContext(idx)}
              aria-label={`${t("common.close")}: ${contextLabel(ctx, t)}`}
              title={`${t("common.close")}: ${contextLabel(ctx, t)}`}
            >
              <Icon name="x" size={10} />
            </button>
          </span>
        ))}
        <button
          type="button"
          className="ai-ctx-add"
          onClick={() => {
            setPromptsOpen(false);
            setPickerOpen((v) => !v);
            setPickerFilter("");
          }}
          title={t("ai.addContext")}
          aria-label={t("ai.addContext")}
        >
          <Icon name="plus" size={11} />
          <span>{t("ai.contextBtn")}</span>
        </button>
        <button
          type="button"
          className={`ai-ctx-add ai-prompts-btn${promptsOpen ? " active" : ""}`}
          onClick={() => {
            setPickerOpen(false);
            setPromptsOpen((v) => !v);
            setPromptError(null);
          }}
          title={qpCopy.manageButton}
          aria-label={qpCopy.manageButton}
          aria-expanded={promptsOpen}
        >
          <Icon name="sparkle" size={11} />
          <span>{qpCopy.manageButton}</span>
        </button>
      </div>

      {pickerOpen && (
        <div className="ai-ctx-picker">
          <input
            type="text"
            className="ai-ctx-picker-input"
            aria-label={t("ai.searchContextPlaceholder")}
            value={pickerFilter}
            onChange={(e) => setPickerFilter(e.target.value)}
            placeholder={t("ai.searchContextPlaceholder")}
            // biome-ignore lint/a11y/noAutofocus: intentional focus management for dialog input
            autoFocus
          />
          <div className="ai-ctx-picker-list">
            {pickerItems.length === 0 ? (
              <div className="ai-history-empty">
                {t("commandPalette.noResults")}
              </div>
            ) : (
              pickerItems.map((it) => (
                <button
                  key={it.key}
                  type="button"
                  className="ai-ctx-picker-item"
                  onClick={() => {
                    addAiContext(it.ctx);
                    setPickerOpen(false);
                  }}
                >
                  <Icon name={it.icon} size={12} />
                  <span>{it.label}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      {promptsOpen && (
        <div className="ai-prompts-drawer">
          <div className="ai-prompts-head">
            <span className="ai-prompts-head-left">
              <span>{qpCopy.drawerTitle}</span>
              <span className="ai-prompts-count">
                {customPrompts.length}/{MAX_QUICK_PROMPTS}
              </span>
            </span>
            <button
              type="button"
              className="ai-prompts-close"
              onClick={() => setPromptsOpen(false)}
              title={t("common.close")}
              aria-label={t("common.close")}
            >
              <Icon name="x" size={12} />
            </button>
          </div>
          <form className="ai-prompts-form" onSubmit={handleAddCustomPrompt}>
            <label htmlFor={promptLabelId} className="ai-prompts-field-label">
              {qpCopy.labelAria}
            </label>
            <input
              id={promptLabelId}
              type="text"
              className="ai-prompts-input"
              placeholder={qpCopy.labelPlaceholder}
              maxLength={MAX_QUICK_PROMPT_LABEL_LENGTH}
              value={newPromptLabel}
              onChange={(e) => {
                setNewPromptLabel(e.target.value);
                if (promptError) setPromptError(null);
              }}
            />
            <label htmlFor={promptTextId} className="ai-prompts-field-label">
              {qpCopy.promptAria}
            </label>
            <textarea
              id={promptTextId}
              className="ai-prompts-textarea"
              placeholder={qpCopy.promptPlaceholder}
              rows={2}
              aria-invalid={Boolean(promptError)}
              aria-describedby={promptError ? promptErrorId : undefined}
              value={newPromptText}
              onChange={(e) => {
                setNewPromptText(e.target.value);
                if (promptError) setPromptError(null);
              }}
            />
            {promptError && (
              <div id={promptErrorId} className="ai-prompts-error" role="alert">
                {promptError}
              </div>
            )}
            <div className="ai-prompts-form-foot">
              <span
                className={`ai-prompts-meta${newPromptText.trim().length > MAX_QUICK_PROMPT_LENGTH ? " is-over" : ""}`}
              >
                {newPromptText.trim().length}/{MAX_QUICK_PROMPT_LENGTH}
              </span>
              <button
                type="submit"
                className="ai-prompts-add-btn"
                aria-label={qpCopy.addButton}
              >
                <Icon name="plus" size={12} />
                <span>{qpCopy.addButton}</span>
              </button>
            </div>
          </form>
          <div className="ai-prompts-list">
            {customPrompts.length === 0 ? (
              <div className="ai-history-empty">{qpCopy.emptyListHint}</div>
            ) : (
              customPrompts.map((item) => (
                <div key={item.id} className="ai-prompts-row">
                  <button
                    type="button"
                    className="ai-prompts-use"
                    onClick={() => {
                      setDraft(item.prompt);
                      setSlashDismissed(true);
                      setPromptsOpen(false);
                      inputRef.current?.focus();
                    }}
                  >
                    <span className="ai-prompts-row-label">{item.label}</span>
                    <span className="ai-prompts-row-text">{item.prompt}</span>
                  </button>
                  <button
                    type="button"
                    className="ai-prompts-del"
                    aria-label={`${qpCopy.deletePrompt}: ${item.label}`}
                    title={`${qpCopy.deletePrompt}: ${item.label}`}
                    onClick={() => handleDeleteCustomPrompt(item.id)}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {slashOpen && slashOptions && (
        <div className="ai-slash-menu">
          <div className="ai-slash-head">
            <span>{qpCopy.slashMenuLabel}</span>
            <span>{qpCopy.slashMenuHint}</span>
          </div>
          {slashOptions.length === 0 ? (
            <div className="ai-history-empty" role="status" aria-live="polite">
              {qpCopy.slashEmpty}
            </div>
          ) : (
            <div
              id={slashListId}
              className="ai-slash-list"
              role="listbox"
              aria-label={qpCopy.slashMenuLabel}
            >
              {slashOptions.map((opt, idx) => (
                <button
                  key={opt.id}
                  id={`${slashListId}-option-${idx}`}
                  ref={(el) => {
                    slashOptionRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={idx === activeSlashIdx}
                  className={`ai-slash-item${idx === activeSlashIdx ? " active" : ""}`}
                  onMouseEnter={() => setSlashActiveIdx(idx)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applySlashOption(opt)}
                >
                  <span className="ai-slash-item-body">
                    <span className="ai-slash-item-label">{opt.label}</span>
                    {opt.prompt !== opt.label && (
                      <span className="ai-slash-item-preview">
                        {opt.prompt}
                      </span>
                    )}
                  </span>
                  <span className="ai-slash-badge">
                    {opt.isCustom ? qpCopy.customBadge : qpCopy.builtinBadge}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="ai-chat-composer">
        <textarea
          ref={inputRef}
          value={draft}
          placeholder={t("ai.placeholder")}
          aria-label={t("ai.placeholder")}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={slashOpen}
          aria-controls={
            slashOpen && slashOptions && slashOptions.length > 0
              ? slashListId
              : undefined
          }
          aria-activedescendant={
            slashOpen && slashOptions && slashOptions.length > 0
              ? `${slashListId}-option-${activeSlashIdx}`
              : undefined
          }
          rows={2}
          onChange={(e) => {
            setDraft(e.target.value);
            setSlashDismissed(false);
            setSlashActiveIdx(0);
          }}
          onKeyDown={onKey}
        />
        {busy ? (
          <button
            type="button"
            className="tb-btn send stop"
            onClick={stop}
            title={t("ai.stop")}
            aria-label={t("ai.stop")}
          >
            <Icon name="x" size={14} />
          </button>
        ) : (
          <button
            type="button"
            className="tb-btn send"
            onClick={send}
            disabled={loadingSession || draft.trim() === ""}
            title={t("reader.aiChatSend")}
            aria-label={t("reader.aiChatSend")}
          >
            <Icon name="send-fill" size={14} />
          </button>
        )}
      </div>
      <div className="ai-card-foot">{t("ai.disclaimer")}</div>
    </aside>
  );
}

export default memo(AIChatPanel);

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
import { renderMarkdown } from "../lib/markdown";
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
}: {
  content: string;
}) {
  const html = useMemo(() => renderMarkdown(content), [content]);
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

  const runRef = useRef(0);
  const sessionLoadRef = useRef(0);
  const activeRunIdRef = useRef<string | null>(null);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, busy, loadingSession, aiPendingPrompt]);

  useEffect(() => {
    return () => {
      runRef.current = 0;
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

  const abortActiveRun = () => {
    deltaBatcher.cancel();
    if (activeRunIdRef.current) {
      api.aiChatAbort(activeRunIdRef.current).catch(() => {});
      activeRunIdRef.current = null;
    }
    runRef.current += 1;
    setBusy(false);
  };

  const loadSession = async (sessionId: string) => {
    abortActiveRun();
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
  ) => {
    setBusy(true);
    setFailed(false);
    const runId = ++runRef.current;
    const wireRunId = `chat-${Date.now()}-${runId}`;
    activeRunIdRef.current = wireRunId;
    let sawErrorEvent = false;

    const patchLast = (patch: (m: ChatMessage) => ChatMessage) =>
      setMessages((m) => {
        if (m.length === 0) return m;
        const next = [...m];
        next[next.length - 1] = patch(next[next.length - 1]);
        return next;
      });

    const deltaRun = deltaBatcher.begin((chunk) =>
      patchLast((m) => ({ ...m, content: m.content + chunk })),
    );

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
            patchLast((m) => ({
              ...m,
              tools: [
                ...(m.tools ?? []),
                { id: ev.data.id, name: ev.data.name, args: ev.data.args },
              ],
            }));
          } else if (ev.type === "toolResult") {
            deltaRun.flush();
            patchLast((m) => ({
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
        reportError(e);
      })
      .finally(() => {
        if (runRef.current === runId) {
          deltaRun.flush();
          activeRunIdRef.current = null;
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

    setMessages((m) => [
      ...m,
      { role: "user", content: question, contexts: ctxSnapshot },
      { role: "assistant", content: "", tools: [] },
    ]);
    run(history, question, ctxSnapshot, sid);
  };

  const send = () => sendQuestion(draft);

  const stop = () => {
    if (activeRunIdRef.current) {
      api.aiChatAbort(activeRunIdRef.current).catch(() => {});
    }
  };

  const retry = () => {
    if (busy || loadingSession) return;
    sessionLoadRef.current += 1;
    const lastUserIdx = messages.map((m) => m.role).lastIndexOf("user");
    if (lastUserIdx < 0) return;
    const sid = activeSessionId ?? newSessionId();
    if (!activeSessionId) setActiveSessionId(sid);
    const history: ChatTurn[] = messages
      .slice(0, lastUserIdx)
      .filter((m) => m.content.trim().length > 0)
      .map((m) => ({ role: m.role, content: m.content }));
    const lastUser = messages[lastUserIdx];
    setMessages((m) => {
      const next = [...m];
      if (next.length > 0 && next[next.length - 1].role === "assistant") {
        next[next.length - 1] = { role: "assistant", content: "", tools: [] };
      }
      return next;
    });
    run(history, lastUser.content, lastUser.contexts ?? effectiveContexts, sid);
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
        <span className="accent-ico">
          <Icon name="sparkle" size={15} />
        </span>
        <h3>{t("ai.title")}</h3>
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
            onClick={() => setHistoryOpen((v) => !v)}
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
            className="tb-btn close"
            onClick={onClose}
            title={t("common.close")}
            aria-label={t("common.close")}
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
          messages.map((m, i) =>
            m.role === "user" ? (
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
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
              <div className="ai-chat-msg assistant" key={i}>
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
                          <span className="ai-tool-summary">{tr.summary}</span>
                        ) : (
                          <span className="ai-tool-summary">…</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {m.content ? (
                  <AssistantMarkdown content={m.content} />
                ) : (
                  busy &&
                  i === messages.length - 1 && (
                    <div className="ai-loading">
                      <span className="ai-dot" />
                      <span className="ai-dot" />
                      <span className="ai-dot" />
                    </div>
                  )
                )}
              </div>
            ),
          )}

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
          rows={1}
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

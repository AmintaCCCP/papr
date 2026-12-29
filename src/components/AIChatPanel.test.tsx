// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import * as markdown from "../lib/markdown";
import { useUi } from "../store";
import { mockAnimationFrames } from "../test/rafMock";
import { useToasts } from "../toast";
import type { AiChatMessageRow, AiChatSession, AiContextRef } from "../types";
import AIChatPanel from "./AIChatPanel";

const h = vi.hoisted(() => {
  return {
    article: {
      id: 7,
      feedId: 1,
      feedTitle: "Example Feed",
      sourceType: "rss" as const,
      title: "An Article",
      author: null,
      url: "https://example.com/a1",
      contentHtml: "<p>hello world</p>",
      extractedHtml: null,
      imageUrl: null,
      publishedAt: null,
      isRead: true,
      isStarred: false,
      readLater: false,
      aiSummary: null,
      translatedHtml: null,
      translatedLang: null,
      translatedTitle: null,
      enclosures: [],
      tags: [],
      articleKind: "standard",
      mergedSources: [],
    },
    aiGlobalChat: vi.fn(),
    aiChatAbort: vi.fn(async () => {}),
    aiChatListSessions: vi.fn(async (): Promise<AiChatSession[]> => []),
    aiChatGetMessages: vi.fn(async (): Promise<AiChatMessageRow[]> => []),
    aiChatDeleteSession: vi.fn(async () => {}),
    getArticle: vi.fn(),
    listFeeds: vi.fn(async () => []),
    listFolders: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    createHighlight: vi.fn(
      async (_input: {
        articleId: number;
        quote: string;
        note?: string | null;
        color?: string;
      }) => 101,
    ),
    getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
    exportHighlightsObsidian: vi.fn(
      async (_vaultPath: string, _articleId?: number) => "/vault/notes.md",
    ),
    saveTextFile: vi.fn(async (..._args: unknown[]) => true),
    toastError: vi.fn(),
    reportError: vi.fn(),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    aiGlobalChat: h.aiGlobalChat,
    aiChatAbort: h.aiChatAbort,
    aiChatListSessions: h.aiChatListSessions,
    aiChatGetMessages: h.aiChatGetMessages,
    aiChatDeleteSession: h.aiChatDeleteSession,
    getArticle: h.getArticle,
    listFeeds: h.listFeeds,
    listFolders: h.listFolders,
    listTags: h.listTags,
    createHighlight: h.createHighlight,
    getSetting: h.getSetting,
    exportHighlightsObsidian: h.exportHighlightsObsidian,
  };
});

vi.mock("../lib/save", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/save")>();
  return {
    ...actual,
    saveTextFile: (...args: unknown[]) => h.saveTextFile(...args),
  };
});

vi.mock("../toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../toast")>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      error: (...args: unknown[]) => h.toastError(...args),
    },
    reportError: (...args: unknown[]) => h.reportError(...args),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

const renderPanel = (open = true) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AIChatPanel open={open} onClose={() => {}} />
    </QueryClientProvider>,
  );
};

async function ask(question: string, container: HTMLElement) {
  const box = container.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: question } });
  fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
  await waitFor(() => expect(h.aiGlobalChat).toHaveBeenCalled());
  return h.aiGlobalChat.mock.calls[h.aiGlobalChat.mock.calls.length - 1];
}

describe("AIChatPanel (Global)", () => {
  beforeEach(() => {
    h.aiGlobalChat.mockReset();
    h.aiChatAbort.mockReset().mockResolvedValue(undefined);
    h.aiChatListSessions.mockReset().mockResolvedValue([]);
    h.getArticle.mockReset().mockResolvedValue(h.article);
    h.createHighlight.mockReset().mockResolvedValue(101);
    h.getSetting.mockReset().mockResolvedValue(null);
    h.exportHighlightsObsidian.mockReset().mockResolvedValue("/vault/notes.md");
    h.saveTextFile.mockReset().mockResolvedValue(true);
    h.toastError.mockReset();
    h.reportError.mockReset();
    useUi.setState({
      aiChatWidth: 360,
      selectedArticleId: 7,
      aiActiveSessionId: null,
      aiPinnedContexts: [],
      aiPendingPrompt: null,
    });
  });
  afterEach(() => cleanup());

  it("streams deltas and tool traces, and attaches current article context", async () => {
    h.aiGlobalChat.mockImplementation(
      (
        _runId: string,
        _sid: string | null,
        _ctx: unknown,
        _history: unknown,
        _q: string,
        onToken: (e: { type: string; data?: unknown }) => void,
      ) => {
        onToken({
          type: "toolCall",
          data: { id: "t1", name: "search_articles", args: '{"query":"test"}' },
        });
        onToken({
          type: "toolResult",
          data: { id: "t1", name: "search_articles", summary: "3 articles" },
        });
        onToken({ type: "delta", data: "Hel" });
        onToken({ type: "delta", data: "lo there" });
        onToken({ type: "done" });
        return Promise.resolve();
      },
    );
    const { container } = renderPanel();
    await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));
    const [, , contexts, history, question] = await ask(
      "这篇文章讲了什么？",
      container,
    );
    expect(history).toEqual([]);
    expect(question).toBe("这篇文章讲了什么？");
    expect(contexts).toEqual([
      { kind: "article", articleId: 7, title: "An Article" },
    ]);
    await waitFor(() => expect(container.textContent).toContain("Hello there"));
    expect(container.textContent).toContain("3 articles");
  });

  it("keeps the user's question and offers a retry when the stream errors", async () => {
    h.aiGlobalChat.mockImplementation(
      (
        _runId: string,
        _sid: string | null,
        _ctx: unknown,
        _history: unknown,
        _q: string,
        onToken: (e: { type: string; data?: unknown }) => void,
      ) => {
        onToken({ type: "delta", data: "first answer" });
        onToken({ type: "done" });
        return Promise.resolve();
      },
    );
    const { container } = renderPanel();
    await ask("第一问", container);
    await waitFor(() =>
      expect(container.textContent).toContain("first answer"),
    );

    h.aiGlobalChat.mockImplementation(
      (
        _runId: string,
        _sid: string | null,
        _ctx: unknown,
        _history: unknown,
        _q: string,
        onToken: (e: { type: string; data?: unknown }) => void,
      ) => {
        onToken({ type: "error", data: "provider down" });
        return Promise.resolve();
      },
    );
    await ask("第二问", container);
    await waitFor(() => expect(container.textContent).toContain("第二问"));
    const retry = container.querySelector(
      ".ai-chat-failed .empty-retry",
    ) as HTMLButtonElement;
    expect(retry).not.toBeNull();

    h.aiGlobalChat.mockImplementation(
      (
        _runId: string,
        _sid: string | null,
        _ctx: unknown,
        _history: unknown,
        _q: string,
        onToken: (e: { type: string; data?: unknown }) => void,
      ) => {
        onToken({ type: "delta", data: "现在好了" });
        onToken({ type: "done" });
        return Promise.resolve();
      },
    );
    await act(async () => {
      fireEvent.click(retry);
    });
    await waitFor(() => expect(h.aiGlobalChat).toHaveBeenCalledTimes(3));
    const [, , , history, question] = h.aiGlobalChat.mock.calls[2];
    expect(question).toBe("第二问");
    expect(history).toEqual([
      { role: "user", content: "第一问" },
      { role: "assistant", content: "first answer" },
    ]);
    await waitFor(() => expect(container.textContent).toContain("现在好了"));
  });

  it("renders nothing when closed and docks when open", () => {
    const { container } = renderPanel(false);
    expect(container.querySelector(".ai-chat")).toBeNull();
    const opened = renderPanel(true);
    expect(opened.container.querySelector(".ai-chat--docked")).not.toBeNull();
  });

  it("auto-sends a prompt queued while the panel is already open and idle", async () => {
    // The reader's empty-state "summarize this timeline" action sets
    // aiPendingPrompt without toggling open/busy — the queue itself must
    // trigger the send, or the prompt would sit until some later interaction.
    h.aiGlobalChat.mockResolvedValue(undefined);
    const { container } = renderPanel(true);
    await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));

    const queuedContexts: AiContextRef[] = [
      { kind: "view", query: { kind: "all" }, label: "All articles" },
    ];
    await act(async () => {
      useUi.setState({
        aiPendingPrompt: {
          text: "Summarize this timeline",
          contexts: queuedContexts,
        },
      });
    });
    await waitFor(() => expect(h.aiGlobalChat).toHaveBeenCalledTimes(1));
    const [, , contexts, history, question] = h.aiGlobalChat.mock.calls[0];
    expect(question).toBe("Summarize this timeline");
    expect(history).toEqual([]);
    // The queued item's contexts are sent verbatim — not the auto context of
    // the render that happened to fire the send (an article is open here).
    expect(contexts).toEqual(queuedContexts);
    // Consuming is one-shot: the queue is empty afterwards.
    expect(useUi.getState().aiPendingPrompt).toBeNull();
    expect(container.textContent).toContain("Summarize this timeline");
  });

  it("sends a queued prompt with the context captured at queue time", async () => {
    // The reader's empty-state action queues a timeline summary while a reply
    // is still streaming; the user then switches to another feed. When the
    // panel goes idle and the queued prompt finally sends, it must summarize
    // the timeline it was queued on — the snapshot — not the switched-to feed.
    let releaseFirst!: () => void;
    const firstRun = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    // The hanging first exchange; every later call (the queued send) resolves.
    h.aiGlobalChat.mockImplementationOnce(() => firstRun);
    h.aiGlobalChat.mockResolvedValue(undefined);
    useUi.setState({ selectedArticleId: null }); // no article → timeline context
    const { container } = renderPanel(true);
    await waitFor(() =>
      expect(container.querySelector("textarea")).not.toBeNull(),
    );

    // The first exchange occupies the panel; the timeline summary is queued
    // mid-run, while the "all" view is still active.
    await ask("first question", container);
    await act(async () => {
      useUi.getState().askAiSummarizeTimeline();
    });
    // The user switches timeline while the first reply is streaming.
    await act(async () => {
      useUi.setState({
        query: { kind: "feed", value: 3 },
        queryLabel: "Other feed",
      });
    });
    // First reply ends → the panel goes idle → the queued prompt sends.
    await act(async () => {
      releaseFirst();
    });
    await waitFor(() => expect(h.aiGlobalChat).toHaveBeenCalledTimes(2));
    const [, , contexts, , question] = h.aiGlobalChat.mock.calls[1];
    expect(question).toBe(i18n.t("ai.summarizeTimelinePrompt"));
    // Queue-time snapshot: the "all" view, NOT the feed switched to after.
    expect(contexts).toEqual([
      {
        kind: "view",
        query: { kind: "all" },
        label: i18n.t("smart.all"),
      },
    ]);
    expect(useUi.getState().aiPendingPrompt).toBeNull();
  });

  it("keeps the composer draft on a queued auto-send; editor submit still clears it", async () => {
    // Editor submission sends the draft itself, so it must clear the composer.
    h.aiGlobalChat.mockResolvedValue(undefined);
    const { container } = renderPanel(true);
    await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));
    const box = container.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "first typed question" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(h.aiGlobalChat).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(box.value).toBe(""));

    // A queued auto-send carries its own text, not the composer's — while a
    // reply streams (or right after one ends) the user may already be typing
    // the next question, and draining the queue must not wipe that draft.
    fireEvent.change(box, { target: { value: "next question I am typing" } });
    const queuedContexts: AiContextRef[] = [
      { kind: "view", query: { kind: "all" }, label: "All articles" },
    ];
    await act(async () => {
      useUi.setState({
        aiPendingPrompt: {
          text: "Summarize this timeline",
          contexts: queuedContexts,
        },
      });
    });
    await waitFor(() => expect(h.aiGlobalChat).toHaveBeenCalledTimes(2));
    expect(h.aiGlobalChat.mock.calls[1][4]).toBe("Summarize this timeline");
    // The queued send left the user's half-typed question untouched.
    expect(box.value).toBe("next question I am typing");
    expect(useUi.getState().aiPendingPrompt).toBeNull();
  });

  it("skips renderMarkdown for historical turns and coalesces delta bursts per frame", async () => {
    const raf = mockAnimationFrames();
    const renderSpy = vi.spyOn(markdown, "renderMarkdown");

    const flushFrames = async () => {
      await act(async () => {
        raf.flush();
      });
    };

    try {
      h.aiGlobalChat.mockImplementation(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          question: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          onToken({ type: "delta", data: `Answer for **${question}**` });
          onToken({ type: "done" });
          return Promise.resolve();
        },
      );

      const { container } = renderPanel();
      await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));

      await ask("Turn 1", container);
      await waitFor(() =>
        expect(container.textContent).toContain("Answer for Turn 1"),
      );
      await ask("Turn 2", container);
      await waitFor(() =>
        expect(container.textContent).toContain("Answer for Turn 2"),
      );
      await ask("Turn 3", container);
      await waitFor(() =>
        expect(container.textContent).toContain("Answer for Turn 3"),
      );

      renderSpy.mockClear();

      let emit!: (e: { type: string; data?: unknown }) => void;
      let resolveRun!: () => void;
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          emit = onToken;
          return new Promise<void>((res) => {
            resolveRun = res;
          });
        },
      );

      await ask("Turn 4", container);
      await waitFor(() => expect(emit).toBeDefined());

      // 10 chunks in frame 1 should schedule only one rAF and not reparse yet.
      await act(async () => {
        for (let i = 0; i < 10; i++) {
          emit({ type: "delta", data: `chunk${i} ` });
        }
      });
      expect(raf.pendingCount).toBe(1);
      expect(renderSpy).toHaveBeenCalledTimes(0);

      await flushFrames();
      expect(renderSpy).toHaveBeenCalledTimes(1);
      expect(renderSpy.mock.calls[0][0]).toBe(
        "chunk0 chunk1 chunk2 chunk3 chunk4 chunk5 chunk6 chunk7 chunk8 chunk9 ",
      );

      // 10 chunks in frame 2 should coalesce into a single additional renderMarkdown call.
      await act(async () => {
        for (let i = 10; i < 20; i++) {
          emit({ type: "delta", data: `chunk${i} ` });
        }
      });
      expect(raf.pendingCount).toBe(1);
      expect(renderSpy).toHaveBeenCalledTimes(1);

      await flushFrames();
      expect(renderSpy).toHaveBeenCalledTimes(2);

      // Historical turns must never have been reparsed during Turn 4 streaming.
      for (const [arg] of renderSpy.mock.calls) {
        expect(arg).not.toContain("Answer for **Turn 1**");
        expect(arg).not.toContain("Answer for **Turn 2**");
        expect(arg).not.toContain("Answer for **Turn 3**");
      }

      await act(async () => {
        emit({ type: "done" });
        resolveRun();
      });
      expect(container.textContent).toContain("chunk19");
    } finally {
      raf.restore();
      renderSpy.mockRestore();
    }
  });

  it("flushes buffered deltas synchronously before toolCall, toolResult, and error", async () => {
    const raf = mockAnimationFrames();

    try {
      let emit!: (e: { type: string; data?: unknown }) => void;
      let resolveRun!: () => void;
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          emit = onToken;
          return new Promise<void>((res) => {
            resolveRun = res;
          });
        },
      );

      const { container } = renderPanel();
      await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));
      await ask("Tool order", container);
      await waitFor(() => expect(emit).toBeDefined());

      await act(async () => {
        emit({ type: "delta", data: "Before " });
        emit({ type: "delta", data: "tool. " });
        emit({
          type: "toolCall",
          data: { id: "t1", name: "search_articles", args: "{}" },
        });
      });
      expect(container.textContent).toContain("Before tool.");
      expect(raf.pendingCount).toBe(0);

      await act(async () => {
        emit({ type: "delta", data: "After tool. " });
        emit({
          type: "toolResult",
          data: { id: "t1", name: "search_articles", summary: "2 hits" },
        });
      });
      expect(container.textContent).toContain("Before tool. After tool.");
      expect(container.textContent).toContain("2 hits");
      expect(raf.pendingCount).toBe(0);

      await act(async () => {
        emit({ type: "delta", data: "Trailing before error." });
        emit({ type: "error", data: "boom" });
        resolveRun();
      });
      expect(container.textContent).toContain("Trailing before error.");
      expect(h.toastError).toHaveBeenCalledWith("boom");
    } finally {
      raf.restore();
    }
  });

  it("cancels pending frames on new chat and unmount and preserves papr://article links", async () => {
    const raf = mockAnimationFrames();

    try {
      let emit!: (e: { type: string; data?: unknown }) => void;
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          emit = onToken;
          return new Promise<void>(() => {});
        },
      );

      const { container, unmount } = renderPanel();
      await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));
      await ask("Will abort", container);
      await waitFor(() => expect(emit).toBeDefined());

      await act(async () => {
        emit({ type: "delta", data: "stale text" });
      });
      expect(raf.pendingCount).toBe(1);
      const staleCb = Array.from(raf.callbacks.values())[0];

      // Start new chat cancels pending rAF and clears buffered text.
      const newChatBtn = container.querySelector(
        `button[aria-label="${i18n.t("ai.newChat")}"]`,
      ) as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(newChatBtn);
      });
      expect(raf.cafSpy).toHaveBeenCalled();
      expect(raf.pendingCount).toBe(0);

      // Even if a stale rAF callback fires, it must not leak into the new chat.
      await act(async () => {
        staleCb(performance.now());
      });
      expect(container.textContent).not.toContain("stale text");

      // Citation link navigation still works inside AssistantMarkdown.
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          onToken({
            type: "delta",
            data: "Read [this piece](papr://article/42).",
          });
          onToken({ type: "done" });
          return Promise.resolve();
        },
      );
      await ask("Cite article", container);
      const link = await waitFor(() => {
        const a = container.querySelector(
          '.ai-prose a[href="papr://article/42"]',
        );
        expect(a).not.toBeNull();
        return a as HTMLAnchorElement;
      });
      const openSpy = vi.spyOn(useUi.getState(), "openArticle");
      fireEvent.click(link);
      expect(openSpy).toHaveBeenCalledWith(42);
      openSpy.mockRestore();

      // Unmounting with a pending frame cancels rAF and aborts the active run.
      let emit2!: (e: { type: string; data?: unknown }) => void;
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          emit2 = onToken;
          return new Promise<void>(() => {});
        },
      );
      await ask("Unmount mid-stream", container);
      await waitFor(() => expect(emit2).toBeDefined());
      await act(async () => {
        emit2({ type: "delta", data: "pending before unmount" });
      });
      expect(raf.pendingCount).toBe(1);

      unmount();
      expect(raf.pendingCount).toBe(0);
      expect(h.aiChatAbort).toHaveBeenCalled();
    } finally {
      raf.restore();
    }
  });

  it("keeps the new run's frame and buffered deltas when a stale frame callback fires", async () => {
    const raf = mockAnimationFrames();

    try {
      let emitA!: (e: { type: string; data?: unknown }) => void;
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          emitA = onToken;
          return new Promise<void>(() => {});
        },
      );

      const { container } = renderPanel();
      await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));
      await ask("Old run", container);
      await waitFor(() => expect(emitA).toBeDefined());

      await act(async () => {
        emitA({ type: "delta", data: "stale text" });
      });
      expect(raf.pendingCount).toBe(1);
      const staleCb = Array.from(raf.callbacks.values())[0];

      // New chat cancels the old frame and clears the old buffer.
      const newChatBtn = container.querySelector(
        `button[aria-label="${i18n.t("ai.newChat")}"]`,
      ) as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(newChatBtn);
      });
      expect(raf.pendingCount).toBe(0);

      let emitB!: (e: { type: string; data?: unknown }) => void;
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          emitB = onToken;
          return new Promise<void>(() => {});
        },
      );
      await ask("New run", container);
      await waitFor(() => expect(emitB).toBeDefined());

      await act(async () => {
        emitB({ type: "delta", data: "fresh" });
      });
      expect(raf.pendingCount).toBe(1);
      const freshCb = Array.from(raf.callbacks.values())[0];

      // A late old callback must not cancel the new run's frame or drop its buffer.
      await act(async () => {
        staleCb(performance.now());
        emitB({ type: "delta", data: " text" });
      });
      expect(raf.pendingCount).toBe(1);

      await act(async () => {
        freshCb(performance.now());
      });
      expect(container.textContent).toContain("fresh text");
      expect(container.textContent).not.toContain("stale text");
    } finally {
      raf.restore();
    }
  });

  it("guards deleteSession with withUndo recovery and ignores rapid repeat clicks", async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    h.aiChatListSessions.mockResolvedValue([
      {
        id: "sess-1",
        title: "Saved Thread",
        createdAt: "2026-12-16 08:00:00",
        updatedAt: "2026-12-16 08:00:00",
      },
    ]);

    const { container, findByText, getByTitle } = renderPanel(true);
    fireEvent.click(getByTitle(i18n.t("ai.history")));
    await findByText("Saved Thread");

    vi.useFakeTimers();
    try {
      const delBtn = container.querySelector(
        ".ai-history-del",
      ) as HTMLButtonElement;
      fireEvent.click(delBtn);

      expect(container.querySelector(".ai-history-row")).toBeNull();
      expect(h.aiChatDeleteSession).not.toHaveBeenCalled();
      const undoToast = useToasts.getState().toasts.at(-1);
      expect(undoToast?.action?.label).toBe("Undo");

      act(() => {
        undoToast?.action?.run();
        useToasts.getState().dismiss(undoToast!.id, "action");
      });
      expect(container.textContent).toContain("Saved Thread");
      expect(h.aiChatDeleteSession).not.toHaveBeenCalled();

      const delBtn2 = container.querySelector(
        ".ai-history-del",
      ) as HTMLButtonElement;
      fireEvent.click(delBtn2);
      fireEvent.click(delBtn2); // repeat click ignored
      await act(async () => {
        vi.advanceTimersByTime(6500);
      });
      expect(h.aiChatDeleteSession).toHaveBeenCalledTimes(1);
      expect(h.aiChatDeleteSession).toHaveBeenCalledWith("sess-1");
    } finally {
      vi.useRealTimers();
      useToasts.getState().clear();
    }
  });

  it("renders history rows as sibling select and icon-btn-sm delete buttons without nested interactive roles", async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    h.aiChatListSessions.mockResolvedValue([
      {
        id: "sess-a",
        title: "First Session",
        createdAt: "2026-12-16 08:00:00",
        updatedAt: "2026-12-16 08:00:00",
      },
      {
        id: "sess-b",
        title: "Second Session",
        createdAt: "2026-12-16 09:00:00",
        updatedAt: "2026-12-16 09:00:00",
      },
    ]);
    h.aiChatGetMessages.mockReset().mockResolvedValue([]);

    const { container, findByText, getByTitle } = renderPanel(true);
    fireEvent.click(getByTitle(i18n.t("ai.history")));
    await findByText("First Session");

    const rows = container.querySelectorAll(".ai-history-row");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.getAttribute("role")).toBeNull();
      const selectBtn = row.querySelector("button.ai-history-select");
      const delBtn = row.querySelector("button.ai-history-del.icon-btn-sm");
      expect(selectBtn).not.toBeNull();
      expect(delBtn).not.toBeNull();
      expect(selectBtn?.contains(delBtn)).toBe(false);
      expect(delBtn?.closest('[role="button"]')).toBeNull();
    }

    // Clicking delete does not fire loadSession (aiChatGetMessages).
    const firstDel = rows[0].querySelector(
      "button.ai-history-del",
    ) as HTMLButtonElement;
    fireEvent.click(firstDel);
    expect(h.aiChatGetMessages).not.toHaveBeenCalled();

    // Clicking the sibling select button loads that session.
    const secondSelect = container.querySelector(
      ".ai-history-row button.ai-history-select",
    ) as HTMLButtonElement;
    fireEvent.click(secondSelect);
    await waitFor(() =>
      expect(h.aiChatGetMessages).toHaveBeenCalledWith("sess-b"),
    );
    useToasts.getState().clear();
  });

  it("localizes coded AI stream errors via persistedErrorText", async () => {
    await i18n.changeLanguage("zh");
    h.aiGlobalChat.mockImplementation(
      (
        _runId: string,
        _sid: string | null,
        _ctx: unknown,
        _history: unknown,
        _q: string,
        onToken: (e: { type: string; data?: unknown }) => void,
      ) => {
        onToken({ type: "error", data: "aiIncompleteResponse" });
        return Promise.resolve();
      },
    );
    const { container } = renderPanel(true);
    await ask("测试错误本地化", container);
    await waitFor(() =>
      expect(h.toastError).toHaveBeenCalledWith(
        i18n.t("error.aiIncompleteResponse"),
      ),
    );
    await i18n.changeLanguage("en");
  });

  it("shows loading, error with retry, and empty states in the history drawer", async () => {
    await i18n.changeLanguage("en");
    let resolveSessions!: (v: AiChatSession[]) => void;
    h.aiChatListSessions.mockImplementationOnce(
      () =>
        new Promise<AiChatSession[]>((res) => {
          resolveSessions = res;
        }),
    );

    const { container, getByTitle } = renderPanel(true);
    fireEvent.click(getByTitle(i18n.t("ai.history")));

    // Loading state while fetching sessions
    await waitFor(() =>
      expect(
        container.querySelector(".ai-history-drawer")?.textContent,
      ).toContain(i18n.t("common.loading")),
    );
    expect(
      container.querySelector(".ai-history-drawer")?.textContent,
    ).not.toContain(i18n.t("ai.noHistory"));

    // Resolve empty -> shows noHistory
    await act(async () => {
      resolveSessions([]);
    });
    await waitFor(() =>
      expect(
        container.querySelector(".ai-history-drawer")?.textContent,
      ).toContain(i18n.t("ai.noHistory")),
    );

    cleanup();

    // Error state with working retry button
    h.aiChatListSessions
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce([
        {
          id: "sess-recovered",
          title: "Recovered Chat",
          createdAt: "2026-12-20 08:00:00",
          updatedAt: "2026-12-20 08:00:00",
        },
      ]);

    const second = renderPanel(true);
    fireEvent.click(second.getByTitle(i18n.t("ai.history")));
    await waitFor(() =>
      expect(
        second.container.querySelector(".ai-history-drawer")?.textContent,
      ).toContain(i18n.t("common.loadFailed")),
    );

    const retryBtn = second.container.querySelector(
      ".ai-history-drawer .empty-retry",
    ) as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    fireEvent.click(retryBtn);
    await waitFor(() =>
      expect(
        second.container.querySelector(".ai-history-drawer")?.textContent,
      ).toContain("Recovered Chat"),
    );
  });

  it("shows thread loading state with aria-busy while switching sessions and hides empty guide", async () => {
    await i18n.changeLanguage("en");
    h.aiChatListSessions.mockResolvedValue([
      {
        id: "sess-slow",
        title: "Slow Session",
        createdAt: "2026-12-20 08:00:00",
        updatedAt: "2026-12-20 08:00:00",
      },
    ]);
    let resolveMessages!: (
      v: Array<{
        id: number;
        sessionId: string;
        role: "user" | "assistant";
        content: string;
        contextsJson: string | null;
        toolsJson: string | null;
        createdAt: string;
      }>,
    ) => void;
    h.aiChatGetMessages.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveMessages = res;
        }),
    );

    const { container, findByText, getByTitle } = renderPanel(true);
    fireEvent.click(getByTitle(i18n.t("ai.history")));
    const btn = await findByText("Slow Session");
    fireEvent.click(btn);

    const thread = container.querySelector(".ai-chat-thread") as HTMLElement;
    await waitFor(() => expect(thread.getAttribute("aria-busy")).toBe("true"));
    expect(thread.querySelector(".ai-chat-empty")).toBeNull();
    expect(thread.querySelector(".ai-loading")?.textContent).toContain(
      i18n.t("common.loading"),
    );

    await act(async () => {
      resolveMessages([
        {
          id: 1,
          sessionId: "sess-slow",
          role: "user",
          content: "Loaded question",
          contextsJson: null,
          toolsJson: null,
          createdAt: "2026-12-20 08:00:00",
        },
      ]);
    });
    await waitFor(() => {
      expect(thread.getAttribute("aria-busy")).toBe("false");
      expect(thread.textContent).toContain("Loaded question");
    });
  });

  it("shows noResults empty state in @ context picker when filter matches nothing", async () => {
    await i18n.changeLanguage("en");
    const { container } = renderPanel(true);
    const addCtxBtn = container.querySelector(
      ".ai-ctx-add",
    ) as HTMLButtonElement;
    fireEvent.click(addCtxBtn);

    const filterInput = container.querySelector(
      ".ai-ctx-picker-input",
    ) as HTMLInputElement;
    expect(filterInput).not.toBeNull();
    fireEvent.change(filterInput, {
      target: { value: "zzzz-no-such-context-match" },
    });

    const emptyNotice = container.querySelector(
      ".ai-ctx-picker-list .ai-history-empty",
    );
    expect(emptyNotice).not.toBeNull();
    expect(emptyNotice?.textContent).toBe(i18n.t("commandPalette.noResults"));
  });

  describe("Custom quick prompts & leading / slash command menu", () => {
    const STORAGE_KEY = "papr-ai-quick-prompts-v1";

    beforeEach(async () => {
      await i18n.changeLanguage("en");
      localStorage.removeItem(STORAGE_KEY);
    });

    afterEach(() => {
      localStorage.removeItem(STORAGE_KEY);
      vi.restoreAllMocks();
    });

    it("adds, deduplicates, validates 500-char and 20-item limits, persists, and deletes custom prompts", () => {
      const { container, unmount } = renderPanel(true);

      // Mutual exclusion with @ context picker
      const addCtxBtn = container.querySelector(
        ".ai-ctx-add:not(.ai-prompts-btn)",
      ) as HTMLButtonElement;
      const promptsBtn = container.querySelector(
        ".ai-prompts-btn",
      ) as HTMLButtonElement;
      fireEvent.click(addCtxBtn);
      expect(container.querySelector(".ai-ctx-picker")).not.toBeNull();

      fireEvent.click(promptsBtn);
      expect(container.querySelector(".ai-ctx-picker")).toBeNull();
      expect(container.querySelector(".ai-prompts-drawer")).not.toBeNull();

      const labelInput = container.querySelector(
        ".ai-prompts-input",
      ) as HTMLInputElement;
      const promptInput = container.querySelector(
        ".ai-prompts-textarea",
      ) as HTMLTextAreaElement;
      const addBtn = container.querySelector(
        ".ai-prompts-add-btn",
      ) as HTMLButtonElement;

      // Reject > 500 chars
      fireEvent.change(promptInput, { target: { value: "a".repeat(501) } });
      fireEvent.click(addBtn);
      expect(container.querySelector(".ai-prompts-error")?.textContent).toMatch(
        /500/,
      );

      // Add a valid custom prompt
      fireEvent.change(labelInput, { target: { value: "Counterarguments" } });
      fireEvent.change(promptInput, {
        target: {
          value: "List 3 counterarguments to the author's main claim.",
        },
      });
      fireEvent.click(addBtn);

      expect(container.querySelector(".ai-prompts-error")).toBeNull();
      const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
      expect(persisted).toHaveLength(1);
      expect(persisted[0].label).toBe("Counterarguments");

      // Duplicate prompt (case-insensitive) is rejected
      fireEvent.change(promptInput, {
        target: {
          value: "list 3 counterarguments to the author's main claim.",
        },
      });
      fireEvent.click(addBtn);
      expect(container.querySelector(".ai-prompts-error")?.textContent).toMatch(
        /exists/i,
      );

      // Empty state renders custom prompt before built-in starters
      const starterChips = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          ".ai-starters .ai-starter-chip",
        ),
      );
      expect(starterChips[0].textContent).toBe("Counterarguments");
      expect(
        starterChips[0].classList.contains("ai-starter-chip--custom"),
      ).toBe(true);

      // Unmount and remount to verify localStorage persistence recovery
      unmount();
      const remounted = renderPanel(true);
      const remountedChips = Array.from(
        remounted.container.querySelectorAll<HTMLButtonElement>(
          ".ai-starters .ai-starter-chip",
        ),
      );
      expect(remountedChips[0].textContent).toBe("Counterarguments");

      // Delete the custom prompt
      fireEvent.click(
        remounted.container.querySelector(
          ".ai-prompts-btn",
        ) as HTMLButtonElement,
      );
      fireEvent.click(
        remounted.container.querySelector(
          ".ai-prompts-del",
        ) as HTMLButtonElement,
      );
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]")).toEqual([]);
      remounted.unmount();

      // Verify 20-item limit
      const twenty = Array.from({ length: 20 }, (_, idx) => ({
        id: `p-${idx}`,
        label: `Prompt ${idx + 1}`,
        prompt: `Custom prompt number ${idx + 1}`,
      }));
      localStorage.setItem(STORAGE_KEY, JSON.stringify(twenty));
      const capped = renderPanel(true);
      fireEvent.click(
        capped.container.querySelector(".ai-prompts-btn") as HTMLButtonElement,
      );
      fireEvent.change(
        capped.container.querySelector(
          ".ai-prompts-textarea",
        ) as HTMLTextAreaElement,
        {
          target: { value: "21st prompt should be rejected" },
        },
      );
      fireEvent.click(
        capped.container.querySelector(
          ".ai-prompts-add-btn",
        ) as HTMLButtonElement,
      );
      expect(
        capped.container.querySelector(".ai-prompts-error")?.textContent,
      ).toMatch(/20/);
    });

    it("opens leading / slash menu, filters candidates, supports Arrow/Enter/Tab/Escape, and ignores IME and mid-text /", () => {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify([
          {
            id: "c1",
            label: "Glossary",
            prompt: "Extract a glossary of key technical terms.",
          },
          {
            id: "c2",
            label: "Critique",
            prompt: "Critique the methodology of this article.",
          },
        ]),
      );

      const { container } = renderPanel(true);
      const composer = container.querySelector(
        ".ai-chat-composer textarea",
      ) as HTMLTextAreaElement;

      // Mid-text `/` and multiline `/` do not open the slash menu
      fireEvent.change(composer, {
        target: { value: "Check https://example.com/a" },
      });
      expect(container.querySelector(".ai-slash-menu")).toBeNull();

      fireEvent.change(composer, { target: { value: "/gloss\nsecond line" } });
      expect(container.querySelector(".ai-slash-menu")).toBeNull();

      // Leading `/` opens menu with custom prompts first
      fireEvent.change(composer, { target: { value: "/" } });
      const options = container.querySelectorAll<HTMLButtonElement>(
        ".ai-slash-menu .ai-slash-item",
      );
      expect(options.length).toBeGreaterThanOrEqual(2);
      expect(options[0].textContent).toContain("Glossary");
      expect(options[0].getAttribute("aria-selected")).toBe("true");

      // IME composition events must not navigate or select or send
      fireEvent.keyDown(composer, {
        key: "ArrowDown",
        isComposing: true,
      });
      fireEvent.keyDown(composer, {
        key: "Enter",
        isComposing: true,
      });
      expect(options[0].getAttribute("aria-selected")).toBe("true");
      expect(h.aiGlobalChat).not.toHaveBeenCalled();

      // ArrowDown moves highlight to Critique, ArrowUp moves back, ArrowDown again + Tab inserts prompt
      fireEvent.keyDown(composer, { key: "ArrowDown" });
      expect(options[1].getAttribute("aria-selected")).toBe("true");
      fireEvent.keyDown(composer, { key: "ArrowUp" });
      expect(options[0].getAttribute("aria-selected")).toBe("true");
      fireEvent.keyDown(composer, { key: "ArrowDown" });
      fireEvent.keyDown(composer, { key: "Tab" });

      expect(composer.value).toBe("Critique the methodology of this article.");
      expect(container.querySelector(".ai-slash-menu")).toBeNull();
      expect(h.aiGlobalChat).not.toHaveBeenCalled();

      // Keyword filter + Enter selects filtered item without sending
      fireEvent.change(composer, { target: { value: "/gloss" } });
      const filtered = container.querySelectorAll<HTMLButtonElement>(
        ".ai-slash-menu .ai-slash-item",
      );
      expect(filtered).toHaveLength(1);
      expect(filtered[0].textContent).toContain("Glossary");

      fireEvent.keyDown(composer, { key: "Enter" });
      expect(composer.value).toBe("Extract a glossary of key technical terms.");
      expect(h.aiGlobalChat).not.toHaveBeenCalled();

      // Escape dismisses the slash menu while keeping draft intact
      fireEvent.change(composer, { target: { value: "/crit" } });
      expect(container.querySelector(".ai-slash-menu")).not.toBeNull();
      fireEvent.keyDown(composer, { key: "Escape" });
      expect(container.querySelector(".ai-slash-menu")).toBeNull();
      expect(composer.value).toBe("/crit");
    });

    it("degrades safely when localStorage contains invalid JSON or throws", () => {
      localStorage.setItem(STORAGE_KEY, "{not valid json");
      const first = renderPanel(true);
      expect(
        first.container.querySelectorAll(".ai-starter-chip--custom"),
      ).toHaveLength(0);
      first.unmount();

      const storageTarget =
        typeof Storage !== "undefined" && localStorage instanceof Storage
          ? Storage.prototype
          : localStorage;
      vi.spyOn(storageTarget, "getItem").mockImplementation(() => {
        throw new Error("SecurityError");
      });
      vi.spyOn(storageTarget, "setItem").mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });

      const second = renderPanel(true);
      expect(
        second.container.querySelectorAll(".ai-starter-chip--custom"),
      ).toHaveLength(0);
      fireEvent.click(
        second.container.querySelector(".ai-prompts-btn") as HTMLButtonElement,
      );
      fireEvent.change(
        second.container.querySelector(
          ".ai-prompts-textarea",
        ) as HTMLTextAreaElement,
        { target: { value: "Works even if storage throws" } },
      );
      expect(() =>
        fireEvent.click(
          second.container.querySelector(
            ".ai-prompts-add-btn",
          ) as HTMLButtonElement,
        ),
      ).not.toThrow();
      expect(
        second.container.querySelector(".ai-prompts-error")?.textContent,
      ).toMatch(/local storage/i);

      // Deleting when storage throws also surfaces the warning instead of silently dropping it
      fireEvent.click(
        second.container.querySelector(".ai-prompts-del") as HTMLButtonElement,
      );
      expect(
        second.container.querySelector(".ai-prompts-error")?.textContent,
      ).toMatch(/local storage/i);
    });

    it("deduplicates colliding IDs and caps label length on load", () => {
      const longLabel = "L".repeat(120);
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify([
          { id: "dup", label: longLabel, prompt: "First unique prompt" },
          { id: "dup", label: "Second", prompt: "Second unique prompt" },
          { id: "qp-3", label: "Explicit qp-3", prompt: "Third unique prompt" },
          { label: "Auto qp-3", prompt: "Fourth unique prompt" },
        ]),
      );

      const { container } = renderPanel(true);
      fireEvent.click(
        container.querySelector(".ai-prompts-btn") as HTMLButtonElement,
      );
      const rows = container.querySelectorAll(".ai-prompts-row");
      expect(rows).toHaveLength(4);
      expect(
        rows[0].querySelector(".ai-prompts-row-label")?.textContent?.length,
      ).toBe(80);
      expect(
        (container.querySelector(".ai-prompts-input") as HTMLInputElement)
          .maxLength,
      ).toBe(80);

      // Deleting the first row removes only that row (no colliding id wipeout)
      fireEvent.click(
        rows[0].querySelector(".ai-prompts-del") as HTMLButtonElement,
      );
      expect(container.querySelectorAll(".ai-prompts-row")).toHaveLength(3);
      const remaining = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
      expect(remaining).toHaveLength(3);
      expect(new Set(remaining.map((r: { id: string }) => r.id)).size).toBe(3);
    });

    it("wires combobox ARIA attributes, scrolls active slash option into view, and keeps slash menu closed when inserting a /-prefixed prompt", () => {
      const originalScrollIntoViewDesc = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        "scrollIntoView",
      );
      const scrollIntoViewMock = vi.fn();
      HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify([
            {
              id: "slash-1",
              label: "Slash Command Prompt",
              prompt: "/summarize key points in bullets",
            },
            {
              id: "slash-2",
              label: "Second Prompt",
              prompt: "Second prompt body",
            },
          ]),
        );

        const { container } = renderPanel(true);
        const composer = container.querySelector(
          ".ai-chat-composer textarea",
        ) as HTMLTextAreaElement;

        expect(composer.getAttribute("role")).toBe("combobox");
        expect(composer.getAttribute("aria-expanded")).toBe("false");
        expect(composer.getAttribute("aria-controls")).toBeNull();

        fireEvent.change(composer, { target: { value: "/" } });
        const slashMenu = container.querySelector(
          ".ai-slash-menu",
        ) as HTMLElement;
        expect(slashMenu.getAttribute("role")).toBeNull();
        const listbox = container.querySelector(
          ".ai-slash-list[role='listbox']",
        ) as HTMLElement;
        expect(listbox).not.toBeNull();
        const options =
          listbox.querySelectorAll<HTMLButtonElement>(".ai-slash-item");
        expect(composer.getAttribute("aria-expanded")).toBe("true");
        expect(composer.getAttribute("aria-controls")).toBe(listbox.id);
        expect(composer.getAttribute("aria-activedescendant")).toBe(
          options[0].id,
        );
        for (const opt of options) {
          expect(opt.getAttribute("role")).toBe("option");
          expect(opt.tabIndex).toBe(-1);
        }
        expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: "nearest" });

        scrollIntoViewMock.mockClear();
        fireEvent.keyDown(composer, { key: "ArrowDown" });
        expect(composer.getAttribute("aria-activedescendant")).toBe(
          options[1].id,
        );
        expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: "nearest" });

        // Zero-match slash filter renders role="status" aria-live="polite" without an empty listbox
        fireEvent.change(composer, {
          target: { value: "/no-such-prompt-xyz" },
        });
        expect(container.querySelector("[role='listbox']")).toBeNull();
        const emptyStatus = container.querySelector(
          ".ai-slash-menu .ai-history-empty[role='status']",
        ) as HTMLElement;
        expect(emptyStatus).not.toBeNull();
        expect(emptyStatus.getAttribute("aria-live")).toBe("polite");
        expect(composer.getAttribute("aria-controls")).toBeNull();
        expect(composer.getAttribute("aria-activedescendant")).toBeNull();

        // Restore match and verify selecting a prompt that starts with `/` does NOT reopen slash menu
        fireEvent.change(composer, { target: { value: "/" } });
        fireEvent.keyDown(composer, { key: "Enter" });
        expect(composer.value).toBe("/summarize key points in bullets");
        expect(container.querySelector(".ai-slash-menu")).toBeNull();
        expect(composer.getAttribute("aria-expanded")).toBe("false");

        // Drawer button selection also keeps slash menu dismissed for /-prefixed prompts
        fireEvent.click(
          container.querySelector(".ai-prompts-btn") as HTMLButtonElement,
        );
        fireEvent.click(
          container.querySelector(".ai-prompts-use") as HTMLButtonElement,
        );
        expect(composer.value).toBe("/summarize key points in bullets");
        expect(container.querySelector(".ai-slash-menu")).toBeNull();

        // Subsequent user edit re-enables slash menu matching
        fireEvent.change(composer, { target: { value: "/sum" } });
        expect(container.querySelector(".ai-slash-menu")).not.toBeNull();
      } finally {
        if (originalScrollIntoViewDesc) {
          Object.defineProperty(
            HTMLElement.prototype,
            "scrollIntoView",
            originalScrollIntoViewDesc,
          );
        } else {
          // @ts-expect-error restoring test-defined property
          delete HTMLElement.prototype.scrollIntoView;
        }
      }
    });

    it("associates visible labels and validation errors on quick prompts form and includes item names in delete/close buttons", async () => {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify([
          {
            id: "qp-a",
            label: "Alpha Summary",
            prompt: "Summarize alpha",
          },
        ]),
      );
      h.aiChatListSessions.mockResolvedValue([
        {
          id: "sess-1",
          title: "Rust Async Notes",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ]);
      useUi.setState({
        aiPinnedContexts: [
          {
            kind: "selection",
            articleId: 7,
            title: "An Article",
            quote: "Quoted text",
          },
        ],
      });

      const { container, getByLabelText, getByTitle } = renderPanel(true);

      // Context chip remove button includes context label
      const ctxClose = container.querySelector(
        ".ai-ctx-chip--quote .ai-ctx-x",
      ) as HTMLButtonElement;
      expect(ctxClose.getAttribute("aria-label")).toContain("Quoted text");
      expect(ctxClose.getAttribute("title")).toContain("Quoted text");

      // History session delete button includes session title
      fireEvent.click(getByTitle(i18n.t("ai.history")));
      await waitFor(() => {
        const histDel = container.querySelector(
          ".ai-history-del",
        ) as HTMLButtonElement | null;
        expect(histDel).not.toBeNull();
        expect(histDel?.getAttribute("aria-label")).toContain(
          "Rust Async Notes",
        );
        expect(histDel?.getAttribute("title")).toContain("Rust Async Notes");
      });

      // Open quick prompts drawer
      fireEvent.click(
        container.querySelector(".ai-prompts-btn") as HTMLButtonElement,
      );

      // Visible <label htmlFor> elements associate with input and textarea
      const labels = container.querySelectorAll<HTMLLabelElement>(
        ".ai-prompts-form label.ai-prompts-field-label",
      );
      expect(labels).toHaveLength(2);
      const titleInput = getByLabelText(
        labels[0].textContent ?? "",
      ) as HTMLInputElement;
      const bodyTextarea = getByLabelText(
        labels[1].textContent ?? "",
      ) as HTMLTextAreaElement;
      expect(titleInput.classList.contains("ai-prompts-input")).toBe(true);
      expect(bodyTextarea.classList.contains("ai-prompts-textarea")).toBe(true);
      expect(bodyTextarea.getAttribute("aria-invalid")).toBe("false");
      expect(bodyTextarea.getAttribute("aria-describedby")).toBeNull();

      // Submitting empty prompt wires aria-invalid and aria-describedby to error element
      fireEvent.submit(
        container.querySelector(".ai-prompts-form") as HTMLFormElement,
      );
      const errorEl = container.querySelector(
        ".ai-prompts-error",
      ) as HTMLElement;
      expect(errorEl).not.toBeNull();
      expect(errorEl.id).toBeTruthy();
      expect(bodyTextarea.getAttribute("aria-invalid")).toBe("true");
      expect(bodyTextarea.getAttribute("aria-describedby")).toBe(errorEl.id);

      // Typing clears error and resets aria-invalid / aria-describedby
      fireEvent.change(bodyTextarea, { target: { value: "Valid prompt" } });
      expect(container.querySelector(".ai-prompts-error")).toBeNull();
      expect(bodyTextarea.getAttribute("aria-invalid")).toBe("false");
      expect(bodyTextarea.getAttribute("aria-describedby")).toBeNull();

      // Quick prompt delete button includes item label
      const promptDel = container.querySelector(
        ".ai-prompts-del",
      ) as HTMLButtonElement;
      expect(promptDel.getAttribute("aria-label")).toContain("Alpha Summary");
      expect(promptDel.getAttribute("title")).toContain("Alpha Summary");
    });
  });

  describe("message actions, multi-select curation, stop recovery & <think> folding", () => {
    it("folds <think> reasoning and saves single Q&A note without <think> text", async () => {
      h.aiGlobalChat.mockImplementation(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          onToken({
            type: "delta",
            data: "<think>secret chain of thought</think>\nCRDT avoids central conflicts.",
          });
          onToken({ type: "done" });
          return Promise.resolve();
        },
      );

      const prevRev = useUi.getState().highlightsRevision;
      const { container } = renderPanel();
      await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));
      await ask("What is CRDT?", container);

      await waitFor(() =>
        expect(container.querySelector("details.ai-think-card")).not.toBeNull(),
      );
      expect(container.textContent).toContain("CRDT avoids central conflicts.");

      const saveBtn = container.querySelector(
        '.ai-msg-action-btn[aria-label="Save note"], .ai-msg-action-btn[aria-label="存笔记"], .ai-msg-action-btn[aria-label="ノート保存"]',
      ) as HTMLButtonElement;
      expect(saveBtn).not.toBeNull();
      await act(async () => {
        fireEvent.click(saveBtn);
      });

      await waitFor(() => expect(h.createHighlight).toHaveBeenCalledTimes(1));
      const payload = h.createHighlight.mock.calls[0][0];
      expect(payload.articleId).toBe(7);
      expect(payload.quote).toContain("What is CRDT?");
      expect(payload.note).toContain("CRDT avoids central conflicts.");
      expect(payload.note).not.toContain("secret chain of thought");
      expect(useUi.getState().highlightsRevision).toBe(prevRev + 1);
    });

    it("supports multi-select merge save, save each, and Obsidian export with fallback", async () => {
      let turn = 0;
      h.aiGlobalChat.mockImplementation(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          turn += 1;
          onToken({ type: "delta", data: `Answer ${turn}` });
          onToken({ type: "done" });
          return Promise.resolve();
        },
      );

      const { container } = renderPanel();
      await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));
      await ask("Question 1", container);
      await waitFor(() => expect(container.textContent).toContain("Answer 1"));
      await ask("Question 2", container);
      await waitFor(() => expect(container.textContent).toContain("Answer 2"));

      // Enter multi-select via first assistant message
      const selectBtns = container.querySelectorAll<HTMLButtonElement>(
        '.ai-msg-action-btn[aria-label="Select"], .ai-msg-action-btn[aria-label="多选"], .ai-msg-action-btn[aria-label="複数選択"]',
      );
      expect(selectBtns.length).toBe(2);
      fireEvent.click(selectBtns[0]);

      const checkboxes =
        container.querySelectorAll<HTMLInputElement>(".ai-msg-checkbox");
      expect(checkboxes.length).toBe(2);
      expect(checkboxes[0].checked).toBe(true);
      expect(checkboxes[1].checked).toBe(false);
      fireEvent.click(checkboxes[1]);
      expect(checkboxes[1].checked).toBe(true);

      // Merge save -> 1 highlight containing both turns
      const mergeBtn = container.querySelector(
        ".ai-multiselect-btn.primary",
      ) as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(mergeBtn);
      });
      await waitFor(() => expect(h.createHighlight).toHaveBeenCalledTimes(1));
      expect(h.createHighlight.mock.calls[0][0].note).toContain("Question 1");
      expect(h.createHighlight.mock.calls[0][0].note).toContain("Question 2");

      // Re-enter multi-select, select both, and save each -> 2 highlights
      h.createHighlight.mockClear();
      fireEvent.click(selectBtns[0]);
      const boxes2 =
        container.querySelectorAll<HTMLInputElement>(".ai-msg-checkbox");
      fireEvent.click(boxes2[1]);
      const eachBtn = container.querySelectorAll<HTMLButtonElement>(
        ".ai-multiselect-btn",
      )[1];
      await act(async () => {
        fireEvent.click(eachBtn);
      });
      await waitFor(() => expect(h.createHighlight).toHaveBeenCalledTimes(2));

      // Re-enter multi-select and export to Obsidian (configured vault)
      h.getSetting.mockResolvedValueOnce(
        JSON.stringify({
          builtins: { obsidian: { vaultPath: "/Users/me/Vault" } },
        }),
      );
      fireEvent.click(selectBtns[0]);
      const obsBtn = container.querySelectorAll<HTMLButtonElement>(
        ".ai-multiselect-btn",
      )[2];
      await act(async () => {
        fireEvent.click(obsBtn);
      });
      await waitFor(() =>
        expect(h.exportHighlightsObsidian).toHaveBeenCalledTimes(1),
      );
      expect(h.exportHighlightsObsidian.mock.calls[0][0]).toBe(
        "/Users/me/Vault",
      );

      // Without configured vault, falls back to saveTextFile without crashing
      h.getSetting.mockResolvedValueOnce(null);
      fireEvent.click(selectBtns[0]);
      const obsBtn2 = container.querySelectorAll<HTMLButtonElement>(
        ".ai-multiselect-btn",
      )[2];
      await act(async () => {
        fireEvent.click(obsBtn2);
      });
      await waitFor(() => expect(h.saveTextFile).toHaveBeenCalledTimes(1));
    });

    it("preserves partial text on stop, offers re-edit and per-message retry", async () => {
      let resolveStream!: () => void;
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          onToken({ type: "delta", data: "Partial streamed text" });
          return new Promise<void>((res) => {
            resolveStream = res;
          });
        },
      );

      const { container } = renderPanel();
      await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));
      await ask("How does SQLite sync?", container);

      const stopBtn = container.querySelector(
        ".tb-btn.send.stop",
      ) as HTMLButtonElement;
      expect(stopBtn).not.toBeNull();
      await act(async () => {
        fireEvent.click(stopBtn);
      });
      resolveStream();

      await waitFor(() =>
        expect(container.querySelector(".ai-msg-stopped-badge")).not.toBeNull(),
      );
      expect(container.textContent).toContain("Partial streamed text");

      // Re-edit fills draft textarea
      const reeditBtn = container.querySelector(
        '.ai-msg-action-btn[aria-label="Edit prompt"], .ai-msg-action-btn[aria-label="放回编辑"], .ai-msg-action-btn[aria-label="再編集"]',
      ) as HTMLButtonElement;
      expect(reeditBtn).not.toBeNull();
      fireEvent.click(reeditBtn);
      const box = container.querySelector("textarea") as HTMLTextAreaElement;
      expect(box.value).toBe("How does SQLite sync?");

      // Message-level retry re-runs that turn
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          onToken({ type: "delta", data: "Fresh retried answer" });
          onToken({ type: "done" });
          return Promise.resolve();
        },
      );
      const retryBtn = container.querySelector(
        '.ai-msg-action-btn[aria-label="Retry"], .ai-msg-action-btn[aria-label="重新回答"], .ai-msg-action-btn[aria-label="再回答"]',
      ) as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(retryBtn);
      });
      await waitFor(() =>
        expect(container.textContent).toContain("Fresh retried answer"),
      );
      expect(container.querySelector(".ai-msg-stopped-badge")).toBeNull();
    });

    it("archives single, merged, and per-message notes to the conversation article rather than the currently open article", async () => {
      await i18n.changeLanguage("en");
      useToasts.getState().clear();
      const session: AiChatSession = {
        id: "sess-history",
        title: "Article A Notes",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      };
      const historyRows: AiChatMessageRow[] = [
        {
          id: 1,
          sessionId: "sess-history",
          role: "user",
          content: "Summarize Article A",
          createdAt: "2026-01-01T00:00:01Z",
          contextsJson: JSON.stringify([
            { kind: "article", articleId: 9, title: "Article A" },
          ]),
          toolsJson: null,
        },
        {
          id: 2,
          sessionId: "sess-history",
          role: "assistant",
          content: "Summary of Article A",
          createdAt: "2026-01-01T00:00:02Z",
          contextsJson: null,
          toolsJson: null,
        },
        {
          id: 3,
          sessionId: "sess-history",
          role: "user",
          content: "Compare with Article C",
          createdAt: "2026-01-01T00:00:03Z",
          contextsJson: JSON.stringify([
            { kind: "article", articleId: 12, title: "Article C" },
          ]),
          toolsJson: null,
        },
        {
          id: 4,
          sessionId: "sess-history",
          role: "assistant",
          content: "Comparison with Article C",
          createdAt: "2026-01-01T00:00:04Z",
          contextsJson: null,
          toolsJson: null,
        },
      ];
      h.aiChatListSessions.mockResolvedValue([session]);
      h.aiChatGetMessages.mockResolvedValue(historyRows);

      // Currently reading Article B (id: 7), while loading session from Article A (id: 9)
      useUi.setState({ selectedArticleId: 7, aiActiveSessionId: null });
      const { container, findByText, getByTitle } = renderPanel();
      fireEvent.click(getByTitle(i18n.t("ai.history")));
      const sessionBtn = await findByText("Article A Notes");
      fireEvent.click(sessionBtn);
      await waitFor(() =>
        expect(container.textContent).toContain("Summary of Article A"),
      );

      // Single save targets Article A (id: 9) and names Article A in toast
      const saveBtns = container.querySelectorAll<HTMLButtonElement>(
        '.ai-msg-action-btn[aria-label="Save note"]',
      );
      expect(saveBtns.length).toBe(2);
      await act(async () => {
        fireEvent.click(saveBtns[0]);
      });
      await waitFor(() => expect(h.createHighlight).toHaveBeenCalledTimes(1));
      expect(h.createHighlight.mock.calls[0][0].articleId).toBe(9);
      expect(
        useToasts.getState().toasts.some((t) => t.text.includes("Article A")),
      ).toBe(true);

      // Enter multi-select: verify message-level select/deselect labels (never "Done")
      const selectBtns = container.querySelectorAll<HTMLButtonElement>(
        '.ai-msg-action-btn[aria-label="Select"]',
      );
      fireEvent.click(selectBtns[0]);
      const actionBtnsAfter = container.querySelectorAll<HTMLButtonElement>(
        '.ai-msg-action-btn[aria-label="Deselect message"], .ai-msg-action-btn[aria-label="Select message"]',
      );
      expect(actionBtnsAfter.length).toBe(2);
      expect(actionBtnsAfter[0].getAttribute("aria-label")).toBe(
        "Deselect message",
      );
      expect(actionBtnsAfter[1].getAttribute("aria-label")).toBe(
        "Select message",
      );

      // Select second message too
      fireEvent.click(actionBtnsAfter[1]);
      expect(actionBtnsAfter[1].getAttribute("aria-label")).toBe(
        "Deselect message",
      );

      // Merged save uses first selected turn's article (9) & title ("Article A")
      h.createHighlight.mockClear();
      const mergeBtn = container.querySelector(
        ".ai-multiselect-btn.primary",
      ) as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(mergeBtn);
      });
      await waitFor(() => expect(h.createHighlight).toHaveBeenCalledTimes(1));
      expect(h.createHighlight.mock.calls[0][0].articleId).toBe(9);
      expect(h.createHighlight.mock.calls[0][0].quote).toContain("Article A");
      expect(h.createHighlight.mock.calls[0][0].quote).not.toContain(
        "An Article",
      );

      // Save each archives turn 1 -> article 9 and turn 2 -> article 12
      h.createHighlight.mockClear();
      const selectBtns2 = container.querySelectorAll<HTMLButtonElement>(
        '.ai-msg-action-btn[aria-label="Select"]',
      );
      fireEvent.click(selectBtns2[0]);
      const checkboxes =
        container.querySelectorAll<HTMLInputElement>(".ai-msg-checkbox");
      fireEvent.click(checkboxes[1]);
      const eachBtn = container.querySelectorAll<HTMLButtonElement>(
        ".ai-multiselect-btn",
      )[1];
      await act(async () => {
        fireEvent.click(eachBtn);
      });
      await waitFor(() => expect(h.createHighlight).toHaveBeenCalledTimes(2));
      expect(h.createHighlight.mock.calls.map((c) => c[0].articleId)).toEqual([
        9, 12,
      ]);
    });

    it("dismisses nested popovers before multi-select on Escape in LIFO order", async () => {
      await i18n.changeLanguage("en");
      h.aiGlobalChat.mockImplementationOnce(
        (
          _runId: string,
          _sid: string | null,
          _ctx: unknown,
          _history: unknown,
          _q: string,
          onToken: (e: { type: string; data?: unknown }) => void,
        ) => {
          onToken({ type: "delta", data: "Hello world" });
          onToken({ type: "done" });
          return Promise.resolve();
        },
      );

      const { container, getByTitle } = renderPanel();
      await waitFor(() => expect(h.getArticle).toHaveBeenCalledWith(7));
      await ask("Hi", container);
      await waitFor(() =>
        expect(container.textContent).toContain("Hello world"),
      );

      // Enter multi-select
      const selectBtn = container.querySelector(
        '.ai-msg-action-btn[aria-label="Select"]',
      ) as HTMLButtonElement;
      fireEvent.click(selectBtn);
      expect(container.querySelector(".ai-multiselect-bar")).not.toBeNull();

      // Open history popover on top of multi-select
      fireEvent.click(getByTitle(i18n.t("ai.history")));
      expect(container.querySelector(".ai-history-drawer")).not.toBeNull();

      // First Escape closes history popover only; multi-select stays active
      fireEvent.keyDown(window, { key: "Escape" });
      expect(container.querySelector(".ai-history-drawer")).toBeNull();
      expect(container.querySelector(".ai-multiselect-bar")).not.toBeNull();

      // Second Escape exits multi-select
      fireEvent.keyDown(window, { key: "Escape" });
      expect(container.querySelector(".ai-multiselect-bar")).toBeNull();
    });
  });
});

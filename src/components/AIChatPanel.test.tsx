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
import { useToasts } from "../toast";
import type { AiChatSession, AiContextRef } from "../types";
import AIChatPanel from "./AIChatPanel";

const h = vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }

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
    aiChatGetMessages: vi.fn(async () => []),
    aiChatDeleteSession: vi.fn(async () => {}),
    getArticle: vi.fn(),
    listFeeds: vi.fn(async () => []),
    listFolders: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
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
    const frameCallbacks = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextFrameId++;
        frameCallbacks.set(id, cb);
        return id;
      });
    const cafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        frameCallbacks.delete(id);
      });
    const renderSpy = vi.spyOn(markdown, "renderMarkdown");

    const flushFrames = async () => {
      const pending = Array.from(frameCallbacks.entries());
      frameCallbacks.clear();
      await act(async () => {
        for (const [, cb] of pending) cb(performance.now());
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
      expect(frameCallbacks.size).toBe(1);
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
      expect(frameCallbacks.size).toBe(1);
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
      rafSpy.mockRestore();
      cafSpy.mockRestore();
      renderSpy.mockRestore();
    }
  });

  it("flushes buffered deltas synchronously before toolCall, toolResult, and error", async () => {
    const frameCallbacks = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextFrameId++;
        frameCallbacks.set(id, cb);
        return id;
      });
    const cafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        frameCallbacks.delete(id);
      });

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
      expect(frameCallbacks.size).toBe(0);

      await act(async () => {
        emit({ type: "delta", data: "After tool. " });
        emit({
          type: "toolResult",
          data: { id: "t1", name: "search_articles", summary: "2 hits" },
        });
      });
      expect(container.textContent).toContain("Before tool. After tool.");
      expect(container.textContent).toContain("2 hits");
      expect(frameCallbacks.size).toBe(0);

      await act(async () => {
        emit({ type: "delta", data: "Trailing before error." });
        emit({ type: "error", data: "boom" });
        resolveRun();
      });
      expect(container.textContent).toContain("Trailing before error.");
      expect(h.toastError).toHaveBeenCalledWith("boom");
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it("cancels pending frames on new chat and unmount and preserves papr://article links", async () => {
    const frameCallbacks = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextFrameId++;
        frameCallbacks.set(id, cb);
        return id;
      });
    const cafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        frameCallbacks.delete(id);
      });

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
      expect(frameCallbacks.size).toBe(1);
      const staleCb = Array.from(frameCallbacks.values())[0];

      // Start new chat cancels pending rAF and clears buffered text.
      const newChatBtn = container.querySelector(
        `button[aria-label="${i18n.t("ai.newChat")}"]`,
      ) as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(newChatBtn);
      });
      expect(cafSpy).toHaveBeenCalled();
      expect(frameCallbacks.size).toBe(0);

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
      expect(frameCallbacks.size).toBe(1);

      unmount();
      expect(frameCallbacks.size).toBe(0);
      expect(h.aiChatAbort).toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it("keeps the new run's frame and buffered deltas when a stale frame callback fires", async () => {
    const frameCallbacks = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextFrameId++;
        frameCallbacks.set(id, cb);
        return id;
      });
    const cafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        frameCallbacks.delete(id);
      });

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
      expect(frameCallbacks.size).toBe(1);
      const staleCb = Array.from(frameCallbacks.values())[0];

      // New chat cancels the old frame and clears the old buffer.
      const newChatBtn = container.querySelector(
        `button[aria-label="${i18n.t("ai.newChat")}"]`,
      ) as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(newChatBtn);
      });
      expect(frameCallbacks.size).toBe(0);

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
      expect(frameCallbacks.size).toBe(1);
      const freshCb = Array.from(frameCallbacks.values())[0];

      // A late old callback must not cancel the new run's frame or drop its buffer.
      await act(async () => {
        staleCb(performance.now());
        emitB({ type: "delta", data: " text" });
      });
      expect(frameCallbacks.size).toBe(1);

      await act(async () => {
        freshCb(performance.now());
      });
      expect(container.textContent).toContain("fresh text");
      expect(container.textContent).not.toContain("stale text");
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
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
      const undoAction = useToasts.getState().current?.action;
      expect(undoAction?.label).toBe("Undo");

      const firstToastId = useToasts.getState().current?.id;
      act(() => {
        undoAction?.run();
        useToasts.getState().dismiss(firstToastId, "action");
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
});

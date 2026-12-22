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
import { usePlayer } from "../player";
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { AiBriefing } from "../types";
import AIBriefingView from "./AIBriefingView";

const h = vi.hoisted(() => {
  return {
    listFolders: vi.fn(async () => []),
    listFeeds: vi.fn(async () => []),
    getSetting: vi.fn(async (): Promise<string | null> => null),
    setSetting: vi.fn(async () => {}),
    aiListBriefings: vi.fn(async (): Promise<AiBriefing[]> => []),
    aiGenerateBriefing: vi.fn(),
    aiDeleteBriefing: vi.fn(async () => {}),
    exportBriefingAudio: vi.fn(async (): Promise<string | null> => null),
    aiChatAbort: vi.fn(async () => {}),
    toastError: vi.fn(),
    reportError: vi.fn(),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFolders: h.listFolders,
    listFeeds: h.listFeeds,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    aiListBriefings: h.aiListBriefings,
    aiGenerateBriefing: h.aiGenerateBriefing,
    aiDeleteBriefing: h.aiDeleteBriefing,
    exportBriefingAudio: h.exportBriefingAudio,
    aiChatAbort: h.aiChatAbort,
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

const renderBriefingView = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AIBriefingView />
    </QueryClientProvider>,
  );
};

describe("AIBriefingView", () => {
  beforeEach(() => {
    h.listFolders.mockReset().mockResolvedValue([]);
    h.listFeeds.mockReset().mockResolvedValue([]);
    h.getSetting.mockReset().mockResolvedValue(null);
    h.setSetting.mockReset().mockResolvedValue(undefined);
    h.aiListBriefings.mockReset().mockResolvedValue([]);
    h.aiGenerateBriefing.mockReset();
    h.aiDeleteBriefing.mockReset().mockResolvedValue(undefined);
    h.aiChatAbort.mockReset().mockResolvedValue(undefined);
    h.toastError.mockReset();
    h.reportError.mockReset();
  });

  afterEach(() => cleanup());

  it("coalesces streaming delta bursts to one renderMarkdown call per animation frame", async () => {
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
      let emit!: (e: { type: string; data?: string }) => void;
      let resolveRun!: (v: AiBriefing | null) => void;
      h.aiGenerateBriefing.mockImplementationOnce((_args, onToken) => {
        emit = onToken;
        return new Promise<AiBriefing | null>((res) => {
          resolveRun = res;
        });
      });

      const { container } = renderBriefingView();
      const genBtn = container.querySelector(
        ".briefing-controls .s-btn.primary",
      ) as HTMLButtonElement;
      fireEvent.click(genBtn);
      await waitFor(() => expect(emit).toBeDefined());

      renderSpy.mockClear();

      // Frame 1: 10 delta chunks should coalesce into 1 renderMarkdown call.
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

      // Frame 2: 10 more delta chunks should coalesce into 1 more call.
      await act(async () => {
        for (let i = 10; i < 20; i++) {
          emit({ type: "delta", data: `chunk${i} ` });
        }
      });
      expect(frameCallbacks.size).toBe(1);
      expect(renderSpy).toHaveBeenCalledTimes(1);

      await flushFrames();
      expect(renderSpy).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain("chunk19");

      await act(async () => {
        emit({ type: "done" });
        resolveRun(null);
      });
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
      renderSpy.mockRestore();
    }
  });

  it("flushes buffered deltas synchronously on done and error without dropping text", async () => {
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
      // 1. Synchronous flush on done
      let emitDone!: (e: { type: string; data?: string }) => void;
      let resolveDone!: (v: AiBriefing | null) => void;
      h.aiGenerateBriefing.mockImplementationOnce((_args, onToken) => {
        emitDone = onToken;
        return new Promise<AiBriefing | null>((res) => {
          resolveDone = res;
        });
      });

      const { container } = renderBriefingView();
      const genBtn = () =>
        container.querySelector(
          ".briefing-controls .s-btn.primary",
        ) as HTMLButtonElement;

      fireEvent.click(genBtn());
      await waitFor(() => expect(emitDone).toBeDefined());

      await act(async () => {
        emitDone({ type: "delta", data: "Briefing " });
        emitDone({ type: "delta", data: "complete." });
        emitDone({ type: "done" });
      });
      expect(frameCallbacks.size).toBe(0);
      expect(container.textContent).toContain("Briefing complete.");

      await act(async () => {
        resolveDone(null);
      });

      // 2. Synchronous flush on error
      let emitErr!: (e: { type: string; data?: string }) => void;
      let resolveErr!: (v: AiBriefing | null) => void;
      h.aiGenerateBriefing.mockImplementationOnce((_args, onToken) => {
        emitErr = onToken;
        return new Promise<AiBriefing | null>((res) => {
          resolveErr = res;
        });
      });

      await waitFor(() => expect(genBtn()).not.toBeNull());
      fireEvent.click(genBtn());
      await waitFor(() => expect(emitErr).toBeDefined());

      await act(async () => {
        emitErr({ type: "delta", data: "Partial " });
        emitErr({ type: "delta", data: "before failure." });
        emitErr({ type: "error", data: "rate limited" });
      });
      expect(frameCallbacks.size).toBe(0);
      expect(container.textContent).toContain("Partial before failure.");
      expect(h.toastError).toHaveBeenCalledWith("rate limited");

      await act(async () => {
        resolveErr(null);
      });
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it("cancels pending animation frames and aborts on unmount without leaking stale callbacks", async () => {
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
      let emit!: (e: { type: string; data?: string }) => void;
      h.aiGenerateBriefing.mockImplementationOnce((_args, onToken) => {
        emit = onToken;
        return new Promise<AiBriefing | null>(() => {});
      });

      const { container, unmount } = renderBriefingView();
      const genBtn = container.querySelector(
        ".briefing-controls .s-btn.primary",
      ) as HTMLButtonElement;
      fireEvent.click(genBtn);
      await waitFor(() => expect(emit).toBeDefined());

      await act(async () => {
        emit({ type: "delta", data: "pending chunk" });
      });
      expect(frameCallbacks.size).toBe(1);
      const staleCb = Array.from(frameCallbacks.values())[0];

      unmount();
      expect(cafSpy).toHaveBeenCalled();
      expect(frameCallbacks.size).toBe(0);
      expect(h.aiChatAbort).toHaveBeenCalledTimes(1);

      // Firing stale rAF or late delta events after unmount must be safe no-ops.
      expect(() => {
        staleCb(performance.now());
        emit({ type: "delta", data: "late chunk" });
      }).not.toThrow();
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it("opens cited articles when clicking papr://article/<id> links", async () => {
    const saved: AiBriefing = {
      id: 1,
      title: "Morning Briefing",
      scopeLabel: "All",
      days: 1,
      content: "Top story: [Important Post](papr://article/99)",
      articleCount: 5,
      createdAt: "2026-12-16 08:00:00",
    };
    h.aiListBriefings.mockResolvedValue([saved]);

    const { container } = renderBriefingView();
    const link = await waitFor(() => {
      const a = container.querySelector(
        '.briefing-prose a[href="papr://article/99"]',
      );
      expect(a).not.toBeNull();
      return a as HTMLAnchorElement;
    });

    const openSpy = vi.spyOn(useUi.getState(), "openArticle");
    fireEvent.click(link);
    expect(openSpy).toHaveBeenCalledWith(99);
    openSpy.mockRestore();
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
      let emitA!: (e: { type: string; data?: string }) => void;
      let resolveA!: (v: AiBriefing | null) => void;
      h.aiGenerateBriefing.mockImplementationOnce((_args, onToken) => {
        emitA = onToken;
        return new Promise<AiBriefing | null>((res) => {
          resolveA = res;
        });
      });

      const { container } = renderBriefingView();
      const genBtn = () =>
        container.querySelector(
          ".briefing-controls .s-btn.primary",
        ) as HTMLButtonElement;
      fireEvent.click(genBtn());
      await waitFor(() => expect(emitA).toBeDefined());

      await act(async () => {
        emitA({ type: "delta", data: "stale text" });
      });
      expect(frameCallbacks.size).toBe(1);
      const staleCb = Array.from(frameCallbacks.values())[0];

      await act(async () => {
        resolveA(null);
      });
      await waitFor(() => expect(genBtn()).not.toBeNull());
      expect(frameCallbacks.size).toBe(0);

      let emitB!: (e: { type: string; data?: string }) => void;
      h.aiGenerateBriefing.mockImplementationOnce((_args, onToken) => {
        emitB = onToken;
        return new Promise<AiBriefing | null>(() => {});
      });
      fireEvent.click(genBtn());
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

  it("renders warm skeletons during briefings.isLoading without flashing empty copy", async () => {
    await i18n.changeLanguage("en");
    h.aiListBriefings.mockReturnValueOnce(new Promise<AiBriefing[]>(() => {}));

    const { container, queryByText } = renderBriefingView();
    expect(container.querySelectorAll('[role="status"]').length).toBe(2);
    expect(container.querySelector(".sk-article")).toBeTruthy();
    expect(queryByText(i18n.t("briefing.emptyTitle"))).toBeNull();
    expect(queryByText(i18n.t("briefing.noHistory"))).toBeNull();
  });

  it("renders error StateView with Retry in both panes on briefings.isError and recovers on Retry", async () => {
    await i18n.changeLanguage("en");
    const saved: AiBriefing = {
      id: 42,
      title: "Recovered Briefing",
      scopeLabel: "All",
      days: 1,
      content: "Recovered content",
      articleCount: 3,
      createdAt: "2026-12-16 09:00:00",
    };
    h.aiListBriefings
      .mockRejectedValueOnce(new Error("cache read failed"))
      .mockResolvedValueOnce([saved]);

    const { findAllByRole, findByText, queryByText } = renderBriefingView();

    const retryBtns = await findAllByRole("button", { name: "Retry" });
    expect(retryBtns.length).toBe(2);
    expect(queryByText(i18n.t("briefing.emptyTitle"))).toBeNull();

    fireEvent.click(retryBtns[1]);
    await findByText("Recovered content");
    expect(h.aiListBriefings).toHaveBeenCalledTimes(2);
  });

  it("guards briefing deletion with withUndo recovery and ignores rapid repeat clicks", async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    const saved: AiBriefing = {
      id: 7,
      title: "Morning Digest",
      scopeLabel: "All",
      days: 1,
      content: "Digest body",
      articleCount: 4,
      createdAt: "2026-12-16 08:00:00",
    };
    h.aiListBriefings.mockResolvedValue([saved]);

    const { container, findByText } = renderBriefingView();
    await findByText("Digest body");

    vi.useFakeTimers();
    try {
      const delBtn = container.querySelector(
        ".briefing-history-del",
      ) as HTMLButtonElement;
      fireEvent.click(delBtn);

      // Optimistically removed and Undo toast shown; backend not called yet.
      expect(container.querySelector(".briefing-history-item")).toBeNull();
      expect(h.aiDeleteBriefing).not.toHaveBeenCalled();
      const undoAction = useToasts.getState().current?.action;
      expect(undoAction?.label).toBe("Undo");

      // Undo restores the briefing without calling backend delete.
      const firstToastId = useToasts.getState().current?.id;
      act(() => {
        undoAction?.run();
        useToasts.getState().dismiss(firstToastId, "action");
      });
      expect(container.textContent).toContain("Morning Digest");
      expect(h.aiDeleteBriefing).not.toHaveBeenCalled();

      // Delete again and let the undo window elapse.
      const delBtn2 = container.querySelector(
        ".briefing-history-del",
      ) as HTMLButtonElement;
      fireEvent.click(delBtn2);
      fireEvent.click(delBtn2); // repeat click ignored
      await act(async () => {
        vi.advanceTimersByTime(6500);
      });
      expect(h.aiDeleteBriefing).toHaveBeenCalledTimes(1);
      expect(h.aiDeleteBriefing).toHaveBeenCalledWith(7);
    } finally {
      vi.useRealTimers();
      useToasts.getState().clear();
    }
  });

  it("renders briefing history items as sibling select and icon-btn-sm delete buttons without nested interactive roles", async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    const list: AiBriefing[] = [
      {
        id: 10,
        title: "Morning Digest",
        scopeLabel: "All",
        days: 1,
        content: "Morning body",
        articleCount: 4,
        createdAt: "2026-12-16 08:00:00",
      },
      {
        id: 11,
        title: "Evening Digest",
        scopeLabel: "All",
        days: 1,
        content: "Evening body",
        articleCount: 6,
        createdAt: "2026-12-16 18:00:00",
      },
    ];
    h.aiListBriefings.mockResolvedValue(list);

    const { container, findByText } = renderBriefingView();
    await findByText("Morning body");

    const items = container.querySelectorAll(".briefing-history-item");
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.getAttribute("role")).toBeNull();
      const selectBtn = item.querySelector("button.briefing-history-select");
      const delBtn = item.querySelector(
        "button.briefing-history-del.icon-btn-sm",
      );
      expect(selectBtn).not.toBeNull();
      expect(delBtn).not.toBeNull();
      expect(selectBtn?.contains(delBtn)).toBe(false);
      expect(delBtn?.closest('[role="button"]')).toBeNull();
    }

    // Clicking the second item's select button switches active briefing.
    fireEvent.click(
      items[1].querySelector("button.briefing-history-select") as HTMLElement,
    );
    await findByText("Evening body");

    // Deleting the first item does not switch selection back to the first item.
    fireEvent.click(
      items[0].querySelector("button.briefing-history-del") as HTMLElement,
    );
    expect(container.textContent).toContain("Evening body");
    expect(container.textContent).not.toContain("Morning body");
    useToasts.getState().clear();
  });

  it("starts a briefing TTS track via Listen and exports WAV audio via Export Audio", async () => {
    await i18n.changeLanguage("en");
    usePlayer.getState().close();
    h.exportBriefingAudio.mockReset();
    h.exportBriefingAudio.mockResolvedValue("/tmp/morning-briefing.wav");

    const saved: AiBriefing = {
      id: 21,
      title: "Morning Spoken Digest",
      scopeLabel: "All",
      days: 1,
      content:
        "## Top Stories\n\nFirst spoken sentence. Second spoken sentence.",
      articleCount: 5,
      createdAt: "2026-12-16 08:00:00",
    };
    h.aiListBriefings.mockResolvedValue([saved]);

    const { findByRole, findByText } = renderBriefingView();
    await findByText(/First spoken sentence/);

    const listenBtn = await findByRole("button", { name: /^Listen$/i });
    fireEvent.click(listenBtn);

    const track = usePlayer.getState().track;
    expect(track?.kind).toBe("tts");
    expect(usePlayer.getState().playing).toBe(true);
    if (track?.kind === "tts") {
      expect(track.briefingId).toBe(21);
      expect(track.articleId).toBeUndefined();
      expect(track.sentences.length).toBeGreaterThanOrEqual(2);
    }

    // Clicking Pause toggles playback off.
    const pauseBtn = await findByRole("button", { name: /^Pause$/i });
    fireEvent.click(pauseBtn);
    expect(usePlayer.getState().playing).toBe(false);

    // Export Audio invokes export_briefing_audio with briefingId.
    const exportBtn = await findByRole("button", { name: /Export audio/i });
    fireEvent.click(exportBtn);
    await waitFor(() => {
      expect(h.exportBriefingAudio).toHaveBeenCalledWith(21);
    });
    usePlayer.getState().close();
  });

  it("opens target article and highlight when clicking a papr://highlight link and toggles resurface setting", async () => {
    await i18n.changeLanguage("en");
    const saved: AiBriefing = {
      id: 30,
      title: "Morning Digest · 1d",
      scopeLabel: "All",
      days: 1,
      content:
        "## Old Knowledge Resurface\n\nRevisit [Editorial Quiet](papr://highlight/77/402) from your archive.",
      articleCount: 3,
      createdAt: "2026-12-22 08:00:00",
    };
    h.aiListBriefings.mockResolvedValue([saved]);

    const { findByRole } = renderBriefingView();
    const link = await findByRole("link", { name: "Editorial Quiet" });
    fireEvent.click(link);

    const ui = useUi.getState();
    expect(ui.selectedArticleId).toBe(77);
    expect(ui.pendingHighlightScroll).toEqual(
      expect.objectContaining({ articleId: 77, highlightId: 402 }),
    );

    const resurfaceBtn = await findByRole("button", { name: /Resurface/i });
    expect(resurfaceBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(resurfaceBtn);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith(
        "briefing_resurface_highlights",
        "false",
      );
    });
  });
});

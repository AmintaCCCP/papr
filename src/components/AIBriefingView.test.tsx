// @vitest-environment jsdom
import { readFileSync } from "node:fs";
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
import { mockAnimationFrames } from "../test/rafMock";
import { useToasts } from "../toast";
import type { AiBriefing } from "../types";
import AIBriefingView from "./AIBriefingView";

const h = vi.hoisted(() => {
  const listeners = new Map<
    string,
    Array<(event: { payload: unknown }) => void>
  >();
  return {
    listeners,
    listen: vi.fn(
      async (
        event: string,
        cb: (e: { payload: unknown }) => void,
      ): Promise<() => void> => {
        const arr = listeners.get(event) ?? [];
        arr.push(cb);
        listeners.set(event, arr);
        return () => {
          const cur = listeners.get(event) ?? [];
          listeners.set(
            event,
            cur.filter((fn) => fn !== cb),
          );
        };
      },
    ),
    listFolders: vi.fn(async () => []),
    listFeeds: vi.fn(async () => []),
    getSetting: vi.fn(async (): Promise<string | null> => null),
    setSetting: vi.fn(async () => {}),
    aiListBriefings: vi.fn(async (): Promise<AiBriefing[]> => []),
    aiGenerateBriefing: vi.fn(),
    aiDeleteBriefing: vi.fn(async () => {}),
    exportBriefingAudio: vi.fn(async (): Promise<string | null> => null),
    aiChatAbort: vi.fn(async () => {}),
    revealItemInDir: vi.fn(async (_path: string) => {}),
    toastError: vi.fn(),
    reportError: vi.fn(),
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: h.listen,
}));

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
  revealItemInDir: (path: string) => h.revealItemInDir(path),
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
    h.listeners.clear();
    h.listen.mockClear();
    h.listFolders.mockReset().mockResolvedValue([]);
    h.listFeeds.mockReset().mockResolvedValue([]);
    h.getSetting.mockReset().mockResolvedValue(null);
    h.setSetting.mockReset().mockResolvedValue(undefined);
    h.aiListBriefings.mockReset().mockResolvedValue([]);
    h.aiGenerateBriefing.mockReset();
    h.aiDeleteBriefing.mockReset().mockResolvedValue(undefined);
    h.aiChatAbort.mockReset().mockResolvedValue(undefined);
    h.revealItemInDir.mockReset().mockResolvedValue(undefined);
    h.toastError.mockReset();
    h.reportError.mockReset();
    useToasts.getState().clear();
    usePlayer.getState().close();
  });

  afterEach(() => cleanup());

  it("coalesces streaming delta bursts to one renderMarkdown call per animation frame", async () => {
    const raf = mockAnimationFrames();
    const renderSpy = vi.spyOn(markdown, "renderMarkdown");

    const flushFrames = async () => {
      await act(async () => {
        raf.flush();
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
      expect(raf.pendingCount).toBe(1);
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
      expect(raf.pendingCount).toBe(1);
      expect(renderSpy).toHaveBeenCalledTimes(1);

      await flushFrames();
      expect(renderSpy).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain("chunk19");

      await act(async () => {
        emit({ type: "done" });
        resolveRun(null);
      });
    } finally {
      raf.restore();
      renderSpy.mockRestore();
    }
  });

  it("flushes buffered deltas synchronously on done and error without dropping text", async () => {
    const raf = mockAnimationFrames();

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
      expect(raf.pendingCount).toBe(0);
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
      expect(raf.pendingCount).toBe(0);
      expect(container.textContent).toContain("Partial before failure.");
      expect(h.toastError).toHaveBeenCalledWith("rate limited");

      await act(async () => {
        resolveErr(null);
      });
    } finally {
      raf.restore();
    }
  });

  it("cancels pending animation frames and aborts on unmount without leaking stale callbacks", async () => {
    const raf = mockAnimationFrames();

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
      expect(raf.pendingCount).toBe(1);
      const staleCb = Array.from(raf.callbacks.values())[0];

      unmount();
      expect(raf.cafSpy).toHaveBeenCalled();
      expect(raf.pendingCount).toBe(0);
      expect(h.aiChatAbort).toHaveBeenCalledTimes(1);

      // Firing stale rAF or late delta events after unmount must be safe no-ops.
      expect(() => {
        staleCb(performance.now());
        emit({ type: "delta", data: "late chunk" });
      }).not.toThrow();
    } finally {
      raf.restore();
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
    // Plain click opens the right-side source preview drawer without leaving the briefing
    fireEvent.click(link);
    expect(openSpy).not.toHaveBeenCalled();
    expect(container.querySelector(".briefing-preview-drawer")).not.toBeNull();

    // Cmd/Ctrl+click preserves direct jump to full article reader
    fireEvent.click(link, { ctrlKey: true });
    expect(openSpy).toHaveBeenCalledWith(99);
    openSpy.mockRestore();
  });

  it("keeps the new run's frame and buffered deltas when a stale frame callback fires", async () => {
    const raf = mockAnimationFrames();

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
      expect(raf.pendingCount).toBe(1);
      const staleCb = Array.from(raf.callbacks.values())[0];

      await act(async () => {
        resolveA(null);
      });
      await waitFor(() => expect(genBtn()).not.toBeNull());
      expect(raf.pendingCount).toBe(0);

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
      const undoToast = useToasts.getState().toasts.at(-1);
      expect(undoToast?.action?.label).toBe("Undo");

      // Undo restores the briefing without calling backend delete.
      act(() => {
        undoToast?.action?.run();
        useToasts.getState().dismiss(undoToast!.id, "action");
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
      expect(track.lang).toBe("en-US");
      expect(track.sentences.length).toBeGreaterThanOrEqual(2);
    }

    // Clicking Pause toggles playback off.
    const pauseBtn = await findByRole("button", { name: /^Pause$/i });
    fireEvent.click(pauseBtn);
    expect(usePlayer.getState().playing).toBe(false);

    // Export Audio invokes export_briefing_audio with briefingId and shows Reveal toast.
    const exportBtn = await findByRole("button", { name: /Export audio/i });
    fireEvent.click(exportBtn);
    await waitFor(() => {
      expect(h.exportBriefingAudio).toHaveBeenCalledWith(21);
      expect(useToasts.getState().toasts.at(-1)?.action?.label).toBe("Reveal");
    });
    useToasts.getState().toasts.at(-1)?.action?.run();
    expect(h.revealItemInDir).toHaveBeenCalledWith("/tmp/morning-briefing.wav");
    usePlayer.getState().close();
    useToasts.getState().clear();
  });

  it("scopes audio export progress to the exporting briefing, syncs sidebar selection, and closes PlayerBar when deleting the playing briefing", async () => {
    await i18n.changeLanguage("en");
    const list: AiBriefing[] = [
      {
        id: 31,
        title: "First Briefing",
        scopeLabel: "All",
        days: 1,
        content: "First briefing spoken sentence.",
        articleCount: 3,
        createdAt: "2026-12-16 08:00:00",
      },
      {
        id: 32,
        title: "Second Briefing",
        scopeLabel: "All",
        days: 1,
        content: "Second briefing spoken sentence.",
        articleCount: 4,
        createdAt: "2026-12-16 18:00:00",
      },
    ];
    h.aiListBriefings.mockResolvedValue(list);

    let resolveExport!: (v: string | null) => void;
    h.exportBriefingAudio.mockImplementationOnce(
      () =>
        new Promise<string | null>((res) => {
          resolveExport = res;
        }),
    );

    const { container, findByRole, findByText } = renderBriefingView();
    await findByText(/First briefing spoken sentence/);

    // Start listening to briefing 31
    fireEvent.click(await findByRole("button", { name: /^Listen$/i }));
    expect(usePlayer.getState().track?.kind).toBe("tts");

    // Start exporting briefing 31 and emit progress 2/5
    fireEvent.click(await findByRole("button", { name: /Export audio/i }));
    await act(async () => {
      for (const cb of h.listeners.get("briefing-audio-progress") ?? []) {
        cb({
          payload: { briefingId: 31, currentSection: 2, totalSections: 5 },
        });
      }
    });
    expect(container.textContent).toContain("Exporting 2/5");

    // Switch to briefing 32 in sidebar -> export button is NOT busy, and useUi.selectedBriefingId updates
    const selectBtns = container.querySelectorAll(
      "button.briefing-history-select",
    );
    fireEvent.click(selectBtns[1]);
    await findByText(/Second briefing spoken sentence/);
    expect(useUi.getState().selectedBriefingId).toBe(32);
    const secondExportBtn = await findByRole("button", {
      name: /Export audio/i,
    });
    expect((secondExportBtn as HTMLButtonElement).disabled).toBe(false);

    // Simulating PlayerBar title click calls openBriefing(31) and switches back to briefing 31
    act(() => {
      useUi.getState().openBriefing(31);
    });
    await findByText(/First briefing spoken sentence/);

    // Finish export
    await act(async () => {
      resolveExport("/tmp/first.wav");
    });

    // Deleting the currently playing briefing (31) closes PlayerBar while keeping undo restore working
    const delBtns = container.querySelectorAll("button.briefing-history-del");
    fireEvent.click(delBtns[0]);
    expect(usePlayer.getState().track).toBeNull();
    expect(useToasts.getState().toasts.at(-1)?.action?.label).toBe("Undo");

    useToasts.getState().clear();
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

    const { findByRole, container } = renderBriefingView();
    const link = await findByRole("link", { name: "Editorial Quiet" });
    // Plain click opens the source preview drawer in place without navigating to 77
    fireEvent.click(link);
    expect(container.querySelector(".briefing-preview-drawer")).not.toBeNull();
    expect(useUi.getState().selectedArticleId).not.toBe(77);

    // Cmd/Ctrl+click jumps directly to the target article and highlight
    fireEvent.click(link, { metaKey: true });

    const ui = useUi.getState();
    expect(ui.selectedArticleId).toBe(77);
    expect(ui.pendingHighlightScroll).toEqual(
      expect.objectContaining({ articleId: 77, highlightId: 402 }),
    );
    expect(ui.readerBackStack).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          briefingId: 30,
          title: "Morning Digest · 1d",
        }),
      ]),
    );

    // Returning from the highlight restores the briefing view and selected briefing
    act(() => {
      useUi.getState().returnToPreviousArticle();
    });
    expect(useUi.getState().briefingOpen).toBe(true);
    expect(useUi.getState().selectedBriefingId).toBe(30);

    const resurfaceBtn = await findByRole("button", { name: /Resurface/i });
    expect(resurfaceBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(resurfaceBtn);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith(
        "briefing_resurface_highlights",
        "false",
      );
    });
    expect(
      useToasts.getState().toasts.some((t) => /resurface/i.test(t.text)),
    ).toBe(true);
  });

  it("localizes coded stream errors and disables history selection buttons while streaming", async () => {
    await i18n.changeLanguage("zh");
    const saved: AiBriefing = {
      id: 41,
      title: "Morning Digest · 1d",
      scopeLabel: "All",
      days: 1,
      content: "## Existing Briefing",
      articleCount: 2,
      createdAt: "2026-12-22 08:00:00",
    };
    h.aiListBriefings.mockResolvedValue([saved]);

    let emit!: (e: { type: string; data?: string }) => void;
    let resolveRun!: (v: AiBriefing | null) => void;
    h.aiGenerateBriefing.mockImplementationOnce((_args, onToken) => {
      emit = onToken;
      return new Promise<AiBriefing | null>((res) => {
        resolveRun = res;
      });
    });

    const { container } = renderBriefingView();
    await waitFor(() =>
      expect(
        container.querySelector(".briefing-history-select"),
      ).not.toBeNull(),
    );

    const historyBtn = container.querySelector(
      ".briefing-history-select",
    ) as HTMLButtonElement;
    expect(historyBtn.disabled).toBe(false);
    expect(historyBtn.getAttribute("aria-disabled")).toBe("false");

    const genBtn = container.querySelector(
      ".briefing-controls .s-btn.primary",
    ) as HTMLButtonElement;
    fireEvent.click(genBtn);
    await waitFor(() => expect(emit).toBeDefined());

    // History button is disabled during streaming
    expect(historyBtn.disabled).toBe(true);
    expect(historyBtn.getAttribute("aria-disabled")).toBe("true");

    await act(async () => {
      emit({ type: "error", data: "aiIncompleteResponse" });
      resolveRun(null);
    });

    await waitFor(() => {
      expect(h.toastError).toHaveBeenCalledWith(
        i18n.t("error.aiIncompleteResponse"),
      );
      expect(historyBtn.disabled).toBe(false);
      expect(historyBtn.getAttribute("aria-disabled")).toBe("false");
    });
    await i18n.changeLanguage("en");
  });

  it("separates the briefing header title block from direct action buttons and preserves all three actions", async () => {
    await i18n.changeLanguage("zh");
    const saved: AiBriefing = {
      id: 55,
      title: "AI 每日精选简报 · 科技与工程深度动态汇总",
      scopeLabel: "全部",
      days: 1,
      content: "## 今日要点\n- 要点一",
      articleCount: 12,
      createdAt: "2026-12-24 08:00:00",
      scheduleId: 1,
      scheduledDate: "2026-12-24",
    };
    h.aiListBriefings.mockResolvedValue([saved]);

    const { container } = renderBriefingView();
    await waitFor(() => {
      expect(
        container.querySelector(".briefing-article-title-block .article-title"),
      ).not.toBeNull();
    });

    const head = container.querySelector(".briefing-article-head");
    const titleBlock = head?.querySelector(".briefing-article-title-block");
    const actions = head?.querySelector(".briefing-article-actions");
    expect(head).not.toBeNull();
    expect(titleBlock?.querySelector("h1.article-title")?.textContent).toBe(
      saved.title,
    );
    expect(actions).not.toBeNull();
    expect(titleBlock?.contains(actions ?? null)).toBe(false);

    const actionLabels = Array.from(
      actions?.querySelectorAll("button") ?? [],
    ).map((btn) => btn.textContent?.trim());
    expect(actionLabels).toEqual([
      i18n.t("briefing.listen"),
      i18n.t("briefing.exportAudio"),
      i18n.t("briefing.askFollowUp"),
    ]);

    // History item exposes full title via tooltip and renders metadata spans
    const historyTitle = container.querySelector(".briefing-history-title");
    expect(historyTitle?.getAttribute("title")).toBe(saved.title);
    expect(
      container.querySelectorAll(".briefing-history-meta > span").length,
    ).toBeGreaterThanOrEqual(3);

    await i18n.changeLanguage("en");
  });

  it("enforces isolated briefingUi.css rules for stacked header, symmetric list gutters, and single-pane schedule modal", () => {
    const css = readFileSync("src/briefingUi.css", "utf8");
    const viewSource = readFileSync(
      "src/components/AIBriefingView.tsx",
      "utf8",
    );
    expect(viewSource).toContain('import "../briefingUi.css";');

    // 1. Header stacks vertically so action buttons never squeeze the title
    expect(css).toMatch(
      /\.briefing-article-head\s*\{[^}]*flex-direction:\s*column/,
    );
    expect(css).toMatch(
      /\.briefing-article-title-block\s*\{[^}]*min-width:\s*0/,
    );

    // 2. History list keeps symmetric scrollbar gutters, balanced padding, and single-line metadata
    expect(css).toMatch(
      /\.briefing-history-list\s*\{[^}]*scrollbar-gutter:\s*stable\s+both-edges/,
    );
    expect(css).toMatch(
      /\.briefing-history-select\s*\{[^}]*padding:\s*8px\s+10px/,
    );
    expect(css).toMatch(/\.briefing-history-meta\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(css).toMatch(/\.briefing-history-del\s*\{[^}]*position:\s*absolute/);

    // 3. Schedule modal overrides .settings-window's 230px two-column grid with single-pane flex
    expect(css).toMatch(
      /\.settings-window\.briefing-schedule-modal\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*height:\s*auto/s,
    );
  });
});

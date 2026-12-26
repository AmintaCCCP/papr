// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUi } from "../store";
import type { ArticleSummary, HybridSearchHit } from "../types";
import CommandPalette from "./CommandPalette";

const hit = (overrides: Partial<HybridSearchHit> = {}): HybridSearchHit => ({
  article: {
    id: 7,
    feedId: 1,
    feedTitle: "Tech",
    sourceType: "rss",
    title: "端侧推理实战",
    author: null,
    snippet: "body",
    url: null,
    imageUrl: null,
    publishedAt: null,
    isRead: false,
    isStarred: false,
    readLater: false,
    articleKind: "standard",
    mergedSourceCount: 0,
  } as ArticleSummary,
  matchSource: "both",
  similarityPct: 84,
  score: 0.03,
  ...overrides,
});

const h = vi.hoisted(() => {
  return {
    searchArticlesHybrid: vi.fn(async () => [] as HybridSearchHit[]),
    searchArticlesDsl: vi.fn(async () => [] as ArticleSummary[]),
    listSavedViews: vi.fn(async () => []),
    listFeeds: vi.fn(async () => []),
    setSetting: vi.fn(async () => {}),
    getSetting: vi.fn(async () => null),
    refreshTray: vi.fn(async () => {}),
    embeddingGetStatus: vi.fn(async () => ({
      engine: "builtin",
      modelId: "builtin:multilingual-e5-small-q8",
      modelReady: true,
      downloading: false,
      downloadPct: 100,
      indexedCount: 12,
      totalEligible: 20,
      paused: false,
      lastError: null,
    })),
  };
});

vi.mock("../api", () => ({ ...h }));

function renderPalette(onNavigateArticle = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <CommandPalette
        open
        onClose={() => {}}
        onAction={() => {}}
        onNavigateFeed={() => {}}
        onNavigateArticle={onNavigateArticle}
      />
    </QueryClientProvider>,
  );
  return { onNavigateArticle };
}

describe("CommandPalette hybrid search", () => {
  beforeEach(() => {
    localStorage.clear();
    useUi.getState().setPref({ searchMode: "hybrid" });
    h.searchArticlesHybrid.mockResolvedValue([hit()]);
    h.searchArticlesHybrid.mockClear();
    h.searchArticlesDsl.mockResolvedValue([]);
    h.searchArticlesDsl.mockClear();
    h.embeddingGetStatus.mockClear();
  });
  afterEach(cleanup);

  it("calls the backend with the persisted mode and renders the hit badge", async () => {
    renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "端侧" } });

    await waitFor(
      () =>
        expect(h.searchArticlesHybrid).toHaveBeenCalledWith(
          "端侧",
          "hybrid",
          10,
        ),
      { timeout: 1500 },
    );
    expect(await screen.findByText("端侧推理实战")).toBeTruthy();
    expect(screen.getByText("Both 84%")).toBeTruthy();
  });

  it("switches mode from the tri-state pills", async () => {
    renderPalette();
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "端侧" },
    });
    await waitFor(() => expect(h.searchArticlesHybrid).toHaveBeenCalled());
    fireEvent.click(screen.getByText("Semantic"));
    await waitFor(
      () =>
        expect(h.searchArticlesHybrid).toHaveBeenCalledWith(
          "端侧",
          "semantic",
          10,
        ),
      { timeout: 1500 },
    );
    expect(useUi.getState().prefs.searchMode).toBe("semantic");
  });

  it("degrades to a gentle prompt when semantic mode is picked without a model", async () => {
    h.searchArticlesHybrid.mockResolvedValue([]);
    h.embeddingGetStatus.mockResolvedValue({
      engine: "builtin",
      modelId: "builtin:multilingual-e5-small-q8",
      modelReady: false,
      downloading: false,
      downloadPct: 0,
      indexedCount: 0,
      totalEligible: 0,
      paused: false,
      lastError: null,
    });
    useUi.getState().setPref({ searchMode: "semantic" });
    renderPalette();
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "zzz" },
    });

    expect(
      await screen.findByText("The semantic model is not downloaded yet"),
    ).toBeTruthy();
  });

  it("does not fire Enter or Alt+M while an IME candidate is composing and does not trap Tab", async () => {
    const { onNavigateArticle } = renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "端侧" } });
    await screen.findByText("端侧推理实战");

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "m", altKey: true, isComposing: true });
    expect(onNavigateArticle).not.toHaveBeenCalled();
    expect(useUi.getState().prefs.searchMode).toBe("hybrid");

    // Plain Tab must not be prevented or switch search mode
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(useUi.getState().prefs.searchMode).toBe("hybrid");
  });

  it("cycles search mode with Alt+M and supports arrow navigation with an accurate group label", () => {
    renderPalette();
    const input = screen.getByRole("combobox");
    const modeGroup = screen.getByRole("group", { name: "Search mode" });
    expect(modeGroup.getAttribute("aria-label")).not.toBe("Hybrid");

    // Alt+M cycles hybrid -> exact -> semantic -> hybrid
    fireEvent.keyDown(input, { key: "m", altKey: true });
    expect(useUi.getState().prefs.searchMode).toBe("exact");
    fireEvent.keyDown(input, { key: "M", altKey: true });
    expect(useUi.getState().prefs.searchMode).toBe("semantic");
    fireEvent.keyDown(input, { key: "m", altKey: true });
    expect(useUi.getState().prefs.searchMode).toBe("hybrid");

    // ArrowRight / ArrowLeft inside .cp-mode-tabs moves focus and switches mode
    const modeButtons =
      modeGroup.querySelectorAll<HTMLButtonElement>("button.cp-mode-tab");
    modeButtons[0].focus();
    fireEvent.keyDown(modeButtons[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(modeButtons[1]);
    expect(useUi.getState().prefs.searchMode).toBe("exact");

    fireEvent.keyDown(modeButtons[1], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(modeButtons[0]);
    expect(useUi.getState().prefs.searchMode).toBe("hybrid");
  });

  it("keeps empty states, status notices, and retry buttons outside role=listbox with aria-live=polite", async () => {
    h.searchArticlesHybrid.mockRejectedValueOnce(new Error("boom"));
    renderPalette();
    const input = screen.getByRole("combobox");
    const listbox = screen.getByRole("listbox");
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);

    // Partial match error: notice & retry button must be outside role="listbox"
    fireEvent.change(input, { target: { value: "Settings" } });
    const partialRetry = await screen.findByRole("button", { name: "Retry" });
    expect(listbox.contains(partialRetry)).toBe(false);
    expect(listbox.querySelector(".cp-notice")).toBeNull();
    const partialStatus = screen.getByRole("status");
    expect(listbox.contains(partialStatus)).toBe(false);
    expect(partialStatus.getAttribute("aria-live")).toBe("polite");

    // Empty match error: .cp-empty & retry button must be outside role="listbox"
    h.searchArticlesHybrid.mockRejectedValueOnce(new Error("timeout"));
    fireEvent.change(input, { target: { value: "zzzzz" } });
    const emptyRetry = await screen.findByRole("button", { name: "Retry" });
    expect(listbox.contains(emptyRetry)).toBe(false);
    expect(listbox.querySelector(".cp-empty")).toBeNull();
    expect(listbox.children.length).toBe(0);
    const emptyStatus = screen.getByRole("status");
    expect(listbox.contains(emptyStatus)).toBe(false);
    expect(emptyStatus.getAttribute("aria-live")).toBe("polite");
  });

  it("shows Searching status beneath partial local matches and retries on error in both partial and empty states", async () => {
    // 1. Partial local match ("Settings") while article search is pending then errors -> retry recovers
    let rejectFirst!: (err: Error) => void;
    h.searchArticlesHybrid
      .mockImplementationOnce(
        () =>
          new Promise<HybridSearchHit[]>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce([
        hit({ article: { ...hit().article, title: "Settings Guide" } }),
      ]);

    renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Settings" } });

    // Local action matches synchronously, and trailing searching indicator is shown immediately.
    expect(screen.getByText("Open Settings…")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Searching");

    await waitFor(() =>
      expect(h.searchArticlesHybrid).toHaveBeenCalledTimes(1),
    );
    rejectFirst(new Error("network down"));

    const retryBtn = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByText(/Search failed/i)).toBeTruthy();

    fireEvent.click(retryBtn);
    expect(await screen.findByText("Settings Guide")).toBeTruthy();
    expect(h.searchArticlesHybrid).toHaveBeenCalledTimes(2);

    // 2. Empty local match ("zzzzz") when article search errors -> retry button in empty state
    h.searchArticlesHybrid.mockRejectedValueOnce(new Error("timeout"));
    h.searchArticlesHybrid.mockResolvedValueOnce([
      hit({ article: { ...hit().article, id: 88, title: "Recovered Hit" } }),
    ]);

    fireEvent.change(input, { target: { value: "zzzzz" } });
    const emptyRetryBtn = await screen.findByRole("button", { name: "Retry" });
    fireEvent.click(emptyRetryBtn);
    expect(await screen.findByText("Recovered Hit")).toBeTruthy();
  });

  it("does not call searchArticlesDsl or flash an error while mid-typing a trailing DSL operator", async () => {
    h.searchArticlesDsl.mockRejectedValue(
      new Error("Missing value for operator 'state:'"),
    );
    renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "state:" } });

    await new Promise((r) => setTimeout(r, 260));
    expect(h.searchArticlesDsl).not.toHaveBeenCalled();
    expect(screen.queryByText(/Search failed/i)).toBeNull();
  });
});

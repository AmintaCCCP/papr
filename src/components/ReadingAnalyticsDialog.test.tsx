// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import {
  buildFeedSignalRankings,
  computeFeedSignalRow,
} from "../lib/feedSignalStats";
import { hasActiveOverlay } from "../lib/overlay";
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { FeedHealthItem, FeedHealthSummary } from "../types";
import ReadingAnalyticsDialog from "./ReadingAnalyticsDialog";

function makeHealthItem(overrides: Partial<FeedHealthItem>): FeedHealthItem {
  return {
    id: 1,
    feedUrl: "https://example.com/rss",
    siteUrl: "https://example.com",
    title: "Example Feed",
    faviconUrl: null,
    folderId: null,
    folderName: null,
    sourceType: "rss",
    lastFetchedAt: null,
    lastSuccessAt: null,
    fetchError: null,
    lastErrorClass: null,
    consecutiveFailures: 0,
    nextRetryAt: null,
    autoPausedAt: null,
    refreshIntervalMin: 60,
    effectiveIntervalMin: 60,
    isPaused: false,
    unreadCount: 10,
    totalArticles: 20,
    recentArticleCount: 10,
    recentUnreadCount: 9,
    lastArticleAt: null,
    lagMinutes: null,
    categories: [],
    ...overrides,
  };
}

function renderDialog(onClose = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <ReadingAnalyticsDialog onClose={onClose} />
    </QueryClientProvider>,
  );
}

describe("ReadingAnalyticsDialog", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useUi.setState({ readingAnalyticsPaused: false });
  });

  it("renders aggregated reading stats and supports two-step clear confirmation", async () => {
    const getSpy = vi.spyOn(api, "getReadingAnalytics").mockResolvedValue({
      windowDays: 30,
      totalDurationSecs: 5400,
      readingDurationSecs: 3600,
      audioDurationSecs: 1200,
      ttsDurationSecs: 600,
      completedCount: 12,
      sessionCount: 18,
      mediaBreakdown: [
        { sourceType: "rss", durationSecs: 3600, sessionCount: 12 },
        { sourceType: "podcast", durationSecs: 1800, sessionCount: 6 },
      ],
      topSources: [
        {
          feedId: 1,
          feedTitle: "Rust Weekly",
          sourceType: "rss",
          faviconUrl: null,
          durationSecs: 3000,
          sessionCount: 8,
        },
      ],
      hourlyBuckets: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        durationSecs: hour === 9 ? 1800 : 0,
      })),
    });
    const clearSpy = vi
      .spyOn(api, "clearReadingSessions")
      .mockResolvedValue(18);

    renderDialog();

    await waitFor(() => {
      expect(screen.getByText("1h 30m")).toBeTruthy();
    });
    expect(screen.getByText("Rust Weekly")).toBeTruthy();
    expect(getSpy).toHaveBeenCalledWith(30);

    // Switch window to 7d
    fireEvent.click(screen.getByRole("button", { name: /7 days|7 天|7日間/ }));
    await waitFor(() => {
      expect(getSpy).toHaveBeenCalledWith(7);
      expect(screen.getByText("1h 30m")).toBeTruthy();
    });

    // Two-step clear history
    const clearBtn = screen.getByRole("button", {
      name: /Clear history|清除记录|履歴を消去/,
    });
    fireEvent.click(clearBtn);
    expect(clearSpy).not.toHaveBeenCalled();

    const confirmBtn = screen.getByRole("button", {
      name: /Confirm clear|确认清除|消去を確定/,
    });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(clearSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("distinguishes load errors from empty state and supports retry", async () => {
    const getSpy = vi
      .spyOn(api, "getReadingAnalytics")
      .mockRejectedValueOnce(new Error("SQLite busy"))
      .mockResolvedValueOnce({
        windowDays: 30,
        totalDurationSecs: 1800,
        readingDurationSecs: 1800,
        audioDurationSecs: 0,
        ttsDurationSecs: 0,
        completedCount: 2,
        sessionCount: 3,
        mediaBreakdown: [
          { sourceType: "rss", durationSecs: 1800, sessionCount: 3 },
        ],
        topSources: [],
        hourlyBuckets: Array.from({ length: 24 }, (_, hour) => ({
          hour,
          durationSecs: 0,
        })),
      });

    renderDialog();

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });
    expect(
      screen.getByText(
        /Failed to load reading analytics|加载阅读统计失败|読書統計の読み込みに失敗しました/,
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Retry|重试|再試行/ }));
    await waitFor(() => {
      expect(screen.getAllByText("30m").length).toBeGreaterThan(0);
    });
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it("computes feed signal rankings with boundary conditions and fallback to totals", () => {
    const fallbackRow = computeFeedSignalRow(
      makeHealthItem({
        id: 99,
        title: "Archive Deep Read",
        recentArticleCount: 0,
        recentUnreadCount: 0,
        totalArticles: 10,
        unreadCount: 2,
      }),
    );
    expect(fallbackRow.readRate).toBeCloseTo(0.8);
    expect(fallbackRow.effectiveReadCount).toBe(8);

    const items: FeedHealthItem[] = [
      makeHealthItem({
        id: 1,
        title: "Noisy Wire",
        recentArticleCount: 40,
        recentUnreadCount: 39,
        categories: ["high_noise"],
      }),
      makeHealthItem({
        id: 2,
        title: "Spam Blog",
        recentArticleCount: 15,
        recentUnreadCount: 14,
      }),
      makeHealthItem({
        id: 3,
        title: "Paused Noise",
        recentArticleCount: 50,
        recentUnreadCount: 50,
        isPaused: true,
        categories: ["high_noise"],
      }),
      makeHealthItem({
        id: 4,
        title: "Deep Essays",
        recentArticleCount: 10,
        recentUnreadCount: 1,
      }),
      makeHealthItem({
        id: 5,
        title: "Classic Archive",
        recentArticleCount: 0,
        recentUnreadCount: 0,
        totalArticles: 5,
        unreadCount: 1,
      }),
    ];

    const { highNoise, highValue } = buildFeedSignalRankings(items);
    expect(highNoise.map((r) => r.feed.title)).toEqual([
      "Noisy Wire",
      "Spam Blog",
    ]);
    expect(highValue.map((r) => r.feed.title)).toEqual([
      "Deep Essays",
      "Classic Archive",
    ]);
  });

  it("renders dual Feed Signal lists even when reading duration is empty and supports pause, daily, and undoable unsubscribe", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.spyOn(api, "getReadingAnalytics").mockResolvedValue({
        windowDays: 30,
        totalDurationSecs: 0,
        readingDurationSecs: 0,
        audioDurationSecs: 0,
        ttsDurationSecs: 0,
        completedCount: 0,
        sessionCount: 0,
        mediaBreakdown: [],
        topSources: [],
        hourlyBuckets: Array.from({ length: 24 }, (_, hour) => ({
          hour,
          durationSecs: 0,
        })),
      });

      const summary: FeedHealthSummary = {
        dormantDays: 60,
        highNoiseDays: 30,
        highNoiseThreshold: 20,
        totalFeeds: 3,
        counts: {
          failing: 0,
          autoPaused: 0,
          lagging: 0,
          dormant: 0,
          highNoise: 2,
        },
        items: [
          makeHealthItem({
            id: 11,
            title: "Breaking Firehose",
            recentArticleCount: 50,
            recentUnreadCount: 49,
            categories: ["high_noise"],
          }),
          makeHealthItem({
            id: 12,
            title: "Already Daily Noise",
            recentArticleCount: 20,
            recentUnreadCount: 19,
            refreshIntervalMin: 1440,
            effectiveIntervalMin: 1440,
            categories: ["high_noise"],
          }),
          makeHealthItem({
            id: 13,
            title: "Systems Journal",
            recentArticleCount: 8,
            recentUnreadCount: 1,
          }),
        ],
      };

      const healthSpy = vi
        .spyOn(api, "getFeedHealthSummary")
        .mockResolvedValue(summary);
      const pauseSpy = vi.spyOn(api, "bulkSetFeedsPaused").mockResolvedValue(1);
      const intervalSpy = vi
        .spyOn(api, "setFeedRefreshInterval")
        .mockResolvedValue(undefined);
      const deleteSpy = vi.spyOn(api, "bulkDeleteFeeds").mockResolvedValue(1);

      renderDialog();

      const signalTab = screen.getByRole("tab", {
        name: /Feed signal|订阅源信噪比|購読シグナル比/,
      });
      fireEvent.click(signalTab);

      await waitFor(() => {
        expect(screen.getByText("Breaking Firehose")).toBeTruthy();
        expect(screen.getByText("Systems Journal")).toBeTruthy();
      });
      expect(healthSpy).toHaveBeenCalledWith({ highNoiseDays: 30 });

      // Pause action
      const pauseBtn = screen.getByRole("button", {
        name: /^(Pause|暂停抓取|取得を一時停止): Breaking Firehose$/,
      });
      await act(async () => {
        fireEvent.click(pauseBtn);
      });
      await waitFor(() => {
        expect(pauseSpy).toHaveBeenCalledWith([11], true);
      });
      expect(
        screen.getByRole("button", {
          name: /^(Resume|恢复抓取|取得を再開): Breaking Firehose$/,
        }),
      ).toBeTruthy();

      // Slow to daily action
      const dailyBtn = screen.getByRole("button", {
        name: /^(Daily|降频至每日|1日1回に変更): Breaking Firehose$/,
      });
      await act(async () => {
        fireEvent.click(dailyBtn);
      });
      await waitFor(() => {
        expect(intervalSpy).toHaveBeenCalledWith(11, 1440);
      });
      const alreadyDailyBtn = screen.getByRole("button", {
        name: /^(Daily ✓|已降频|日次設定済み): Breaking Firehose$/,
      }) as HTMLButtonElement;
      expect(alreadyDailyBtn.disabled).toBe(true);

      // Unsubscribe -> optimistic hide + undo restores without calling bulkDeleteFeeds
      const unsubBtn = screen.getByRole("button", {
        name: /^(Unsubscribe|取消订阅|購読解除): Breaking Firehose$/,
      });
      fireEvent.click(unsubBtn);
      expect(screen.queryByText("Breaking Firehose")).toBeNull();
      expect(deleteSpy).not.toHaveBeenCalled();

      const undoToast = useToasts
        .getState()
        .toasts.find((item) => item.priority === "undo");
      expect(undoToast).toBeTruthy();
      act(() => {
        undoToast?.action?.run();
      });
      expect(screen.getByText("Breaking Firehose")).toBeTruthy();
      expect(deleteSpy).not.toHaveBeenCalled();

      // Unsubscribe again and let 6s timer expire -> commits bulkDeleteFeeds
      fireEvent.click(
        screen.getByRole("button", {
          name: /^(Unsubscribe|取消订阅|購読解除): Breaking Firehose$/,
        }),
      );
      expect(screen.queryByText("Breaking Firehose")).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(6100);
      });
      await waitFor(() => {
        expect(deleteSpy).toHaveBeenCalledWith([11]);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers modal overlay attributes, supports tablist keyboard navigation, hides All in signal view, and shows all-time summary for fallback rows", async () => {
    vi.spyOn(api, "getReadingAnalytics").mockResolvedValue({
      windowDays: 30,
      totalDurationSecs: 1200,
      readingDurationSecs: 1200,
      audioDurationSecs: 0,
      ttsDurationSecs: 0,
      completedCount: 3,
      sessionCount: 4,
      mediaBreakdown: [],
      topSources: [],
      hourlyBuckets: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        durationSecs: 0,
      })),
    });

    const healthSpy = vi.spyOn(api, "getFeedHealthSummary").mockResolvedValue({
      dormantDays: 60,
      highNoiseDays: 30,
      highNoiseThreshold: 20,
      totalFeeds: 2,
      counts: {
        failing: 0,
        autoPaused: 0,
        lagging: 0,
        dormant: 0,
        highNoise: 0,
      },
      items: [
        makeHealthItem({
          id: 21,
          title: "Archive Essays",
          recentArticleCount: 0,
          recentUnreadCount: 0,
          totalArticles: 10,
          unreadCount: 1,
        }),
        makeHealthItem({
          id: 22,
          title: "Recent Dispatch",
          recentArticleCount: 8,
          recentUnreadCount: 2,
          totalArticles: 40,
          unreadCount: 5,
        }),
      ],
    });

    // Verify rateSource classification directly
    const allTimeRow = computeFeedSignalRow(
      makeHealthItem({
        id: 21,
        recentArticleCount: 0,
        recentUnreadCount: 0,
        totalArticles: 10,
        unreadCount: 1,
      }),
    );
    expect(allTimeRow.rateSource).toBe("all_time");

    const recentRow = computeFeedSignalRow(
      makeHealthItem({
        id: 22,
        recentArticleCount: 8,
        recentUnreadCount: 2,
      }),
    );
    expect(recentRow.rateSource).toBe("recent");

    const { container, unmount } = renderDialog();

    // Overlay contract
    const backdrop = container.querySelector(".modal-backdrop");
    expect(backdrop?.getAttribute("data-papr-overlay")).toBe("modal");
    expect(backdrop?.getAttribute("data-papr-overlay-id")).toBe(
      "reading-analytics",
    );
    expect(hasActiveOverlay()).toBe(true);

    // Duration view initially shows "All time" button
    expect(
      screen.getByRole("button", { name: /^(All time|全部|全期間)$/ }),
    ).toBeTruthy();

    // Roving tabIndex & keyboard navigation on role="tablist"
    const durationTab = screen.getByRole("tab", {
      name: /Reading time|阅读时长|読書時間/,
    });
    const signalTab = screen.getByRole("tab", {
      name: /Feed signal|订阅源信噪比|購読シグナル比/,
    });
    expect(durationTab.getAttribute("tabindex")).toBe("0");
    expect(signalTab.getAttribute("tabindex")).toBe("-1");

    durationTab.focus();
    fireEvent.keyDown(durationTab, { key: "ArrowRight" });
    expect(signalTab.getAttribute("aria-selected")).toBe("true");
    expect(signalTab.getAttribute("tabindex")).toBe("0");
    expect(durationTab.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(signalTab);

    // Signal view hides "All time" window button
    expect(
      screen.queryByRole("button", { name: /^(All time|全部|全期間)$/ }),
    ).toBeNull();

    // Renders all-time summary copy for fallback row (10 articles, 1 unread) instead of "0 recent"
    await waitFor(() => {
      expect(screen.getByText("Archive Essays")).toBeTruthy();
    });
    expect(
      screen.getByText(
        /10 all-time · 1 unread|累计 10 篇 · 1 未读|累計 10 件 · 未読 1/,
      ),
    ).toBeTruthy();

    // Switching signal window to 7d calls getFeedHealthSummary with highNoiseDays: 7
    fireEvent.click(screen.getByRole("button", { name: /7 days|7 天|7日間/ }));
    await waitFor(() => {
      expect(healthSpy).toHaveBeenCalledWith({ highNoiseDays: 7 });
    });

    // Keyboard Home / ArrowLeft switches back to Duration tab and restores "All time" button
    fireEvent.keyDown(signalTab, { key: "Home" });
    expect(durationTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(durationTab);
    expect(
      screen.getByRole("button", { name: /^(All time|全部|全期間)$/ }),
    ).toBeTruthy();

    // End jumps to Signal tab
    fireEvent.keyDown(durationTab, { key: "End" });
    expect(signalTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(signalTab);

    unmount();
    expect(hasActiveOverlay()).toBe(false);
  });
});

// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import { useUi } from "../store";
import ReadingAnalyticsDialog from "./ReadingAnalyticsDialog";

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
});

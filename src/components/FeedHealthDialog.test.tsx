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
import "../i18n";
import {
  classifyFeedError,
  countErrorCategories,
  getFeedErrorDiagnostic,
} from "../lib/feedHealthDiagnostics";
import { useToasts } from "../toast";
import type { FeedHealthItem, FeedHealthSummary, Folder } from "../types";

const h = vi.hoisted(() => ({
  getFeedHealthSummary: vi.fn(),
  listFolders: vi.fn(),
  bulkRetryFeeds: vi.fn(),
  bulkSetFeedsPaused: vi.fn(),
  bulkMoveFeeds: vi.fn(),
  bulkDeleteFeeds: vi.fn(),
  isTauriRuntime: vi.fn(() => true),
  exportDiagnosticReport: vi.fn(),
  saveTextFile: vi.fn(async () => true),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getFeedHealthSummary: h.getFeedHealthSummary,
    listFolders: h.listFolders,
    bulkRetryFeeds: h.bulkRetryFeeds,
    bulkSetFeedsPaused: h.bulkSetFeedsPaused,
    bulkMoveFeeds: h.bulkMoveFeeds,
    bulkDeleteFeeds: h.bulkDeleteFeeds,
    isTauriRuntime: h.isTauriRuntime,
    exportDiagnosticReport: h.exportDiagnosticReport,
  };
});

vi.mock("../lib/save", () => ({
  saveTextFile: h.saveTextFile,
}));

import FeedHealthDialog from "./FeedHealthDialog";

function makeItem(over: Partial<FeedHealthItem> = {}): FeedHealthItem {
  return {
    id: 1,
    title: "Broken Feed",
    feedUrl: "https://broken.example.com/rss.xml",
    siteUrl: "https://broken.example.com",
    folderId: null,
    folderName: null,
    sourceType: "rss",
    faviconUrl: null,
    refreshIntervalMin: 30,
    effectiveIntervalMin: 30,
    isPaused: false,
    consecutiveFailures: 5,
    lastFetchedAt: "2026-04-01 10:00:00",
    lastSuccessAt: "2026-03-31 10:00:00",
    lastErrorClass: "gone",
    fetchError: "HTTP 410 Gone",
    nextRetryAt: null,
    autoPausedAt: "2026-04-01 10:00:00",
    lastArticleAt: "2026-03-30 12:00:00",
    lagMinutes: 200,
    recentArticleCount: 0,
    recentUnreadCount: 0,
    unreadCount: 0,
    totalArticles: 10,
    categories: ["failing"],
    ...over,
  };
}

function makeSummary(over: Partial<FeedHealthSummary> = {}): FeedHealthSummary {
  const failingItem = makeItem({
    id: 1,
    title: "Gone Blog",
    lastErrorClass: "gone",
    autoPausedAt: "2026-04-01 10:00:00",
    isPaused: true,
    consecutiveFailures: 5,
    categories: ["failing"],
  });
  const failingActive = makeItem({
    id: 2,
    title: "Flaky News",
    feedUrl: "https://flaky.example.com/feed",
    siteUrl: "https://flaky.example.com",
    lastErrorClass: "timeout",
    autoPausedAt: null,
    isPaused: false,
    consecutiveFailures: 2,
    nextRetryAt: "2026-04-01 12:00:00",
    fetchError: "request timed out",
    categories: ["failing"],
  });
  const laggingItem = makeItem({
    id: 3,
    title: "Slow Site",
    feedUrl: "https://slow.example.com/feed",
    siteUrl: "https://slow.example.com",
    lastErrorClass: null,
    fetchError: null,
    autoPausedAt: null,
    isPaused: false,
    consecutiveFailures: 0,
    lagMinutes: 240,
    categories: ["lagging"],
  });
  const dormantItem = makeItem({
    id: 4,
    title: "Quiet Journal",
    feedUrl: "https://quiet.example.com/feed",
    siteUrl: "https://quiet.example.com",
    lastErrorClass: null,
    fetchError: null,
    autoPausedAt: null,
    isPaused: false,
    consecutiveFailures: 0,
    lastArticleAt: "2025-12-01 00:00:00",
    categories: ["dormant"],
  });
  const noisyItem = makeItem({
    id: 5,
    title: "Firehose Wire",
    feedUrl: "https://wire.example.com/feed",
    siteUrl: "https://wire.example.com",
    lastErrorClass: null,
    fetchError: null,
    autoPausedAt: null,
    isPaused: false,
    consecutiveFailures: 0,
    recentUnreadCount: 64,
    categories: ["high_noise"],
  });
  return {
    dormantDays: 30,
    highNoiseDays: 7,
    highNoiseThreshold: 30,
    totalFeeds: 5,
    counts: {
      failing: 2,
      lagging: 1,
      dormant: 1,
      highNoise: 1,
      autoPaused: 1,
    },
    items: [failingItem, failingActive, laggingItem, dormantItem, noisyItem],
    ...over,
  };
}

const FOLDERS: Folder[] = [
  { id: 10, name: "Archive", position: 0 },
  { id: 11, name: "Tech", position: 1 },
];

function renderDialog(onClose = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={qc}>
      <FeedHealthDialog onClose={onClose} />
    </QueryClientProvider>,
  );
  return { ...utils, qc, onClose };
}

describe("FeedHealthDialog", () => {
  beforeEach(() => {
    h.getFeedHealthSummary.mockReset();
    h.listFolders.mockReset();
    h.bulkRetryFeeds.mockReset();
    h.bulkSetFeedsPaused.mockReset();
    h.bulkMoveFeeds.mockReset();
    h.bulkDeleteFeeds.mockReset();
    h.isTauriRuntime.mockReset().mockReturnValue(true);
    h.exportDiagnosticReport.mockReset().mockResolvedValue({
      format: "json",
      suggestedFilename: "papr-diagnostics-20261225-160000.json",
      content: '{"ok":true}',
      byteLen: 11,
      writtenPath: null,
    });
    h.saveTextFile.mockReset().mockResolvedValue(true);
    h.listFolders.mockResolvedValue(FOLDERS);
    h.getFeedHealthSummary.mockResolvedValue(makeSummary());
    useToasts.getState().clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("renders all four health tabs with counts, error classes, and switches dormant window", async () => {
    const { findByText, getByRole, getByText } = renderDialog();

    await findByText("Gone Blog");
    expect(getByText("Flaky News")).toBeTruthy();
    expect(getByText("Auto-paused")).toBeTruthy();
    expect(getByText("Gone (410)")).toBeTruthy();
    expect(getByText("Timeout")).toBeTruthy();

    // Switch to Lagging tab
    fireEvent.click(getByRole("tab", { name: /Lagging/i }));
    await findByText("Slow Site");

    // Switch to Dormant tab and change window to 60d
    fireEvent.click(getByRole("tab", { name: /Dormant/i }));
    await findByText("Quiet Journal");
    fireEvent.click(getByRole("button", { name: "60d" }));
    await waitFor(() =>
      expect(h.getFeedHealthSummary).toHaveBeenCalledWith({ dormantDays: 60 }),
    );

    // Switch to High-noise tab
    fireEvent.click(getByRole("tab", { name: /High-noise/i }));
    await findByText("Firehose Wire");
    expect(getByText(/64 unread in 7d/i)).toBeTruthy();
  });

  it("supports multi-select bulk Retry, Pause, Resume, and Move to folder", async () => {
    h.bulkRetryFeeds.mockResolvedValue({
      attempted: 2,
      succeeded: 1,
      failed: 1,
    });
    h.bulkSetFeedsPaused.mockResolvedValue(2);
    h.bulkMoveFeeds.mockResolvedValue(2);

    const { findByText, getByLabelText, getByRole } = renderDialog();
    await findByText("Gone Blog");

    // Select both failing feeds via select-all
    fireEvent.click(getByLabelText("Select all"));

    // Bulk Retry
    fireEvent.click(getByRole("button", { name: /Retry/i }));
    await waitFor(() => expect(h.bulkRetryFeeds).toHaveBeenCalledWith([1, 2]));

    // Re-select and Bulk Resume (since feed 1 is paused)
    fireEvent.click(getByLabelText("Select all"));
    fireEvent.click(getByRole("button", { name: /Resume/i }));
    await waitFor(() =>
      expect(h.bulkSetFeedsPaused).toHaveBeenCalledWith([1, 2], false),
    );

    // Re-select and Bulk Pause (since feed 2 is active)
    fireEvent.click(getByLabelText("Select all"));
    fireEvent.click(getByRole("button", { name: /Pause/i }));
    await waitFor(() =>
      expect(h.bulkSetFeedsPaused).toHaveBeenCalledWith([1, 2], true),
    );

    // Re-select and Bulk Move to folder "Archive" (id 10)
    fireEvent.click(getByLabelText("Select all"));
    const select = getByLabelText("Move to folder…") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "10" } });
    await waitFor(() =>
      expect(h.bulkMoveFeeds).toHaveBeenCalledWith([1, 2], 10),
    );
  });

  it("supports undoable bulk Unsubscribe via withUndo (undo restores without deleting)", async () => {
    h.bulkDeleteFeeds.mockResolvedValue(1);
    const { findByText, getByLabelText, getByRole, queryByText } =
      renderDialog();
    await findByText("Gone Blog");

    // Select feed 1 ("Gone Blog") and click Unsubscribe
    fireEvent.click(getByLabelText("Gone Blog"));
    fireEvent.click(getByRole("button", { name: /Unsubscribe/i }));

    // Optimistically removed from modal list
    await waitFor(() => expect(queryByText("Gone Blog")).toBeNull());
    expect(h.bulkDeleteFeeds).not.toHaveBeenCalled();

    // Undo toast is active — trigger undo action
    const undoToast = useToasts.getState().toasts.find((i) => i.action);
    expect(undoToast).toBeTruthy();
    act(() => {
      undoToast?.action?.run();
    });

    // Feed reappears and backend delete was never called
    await findByText("Gone Blog");
    expect(h.bulkDeleteFeeds).not.toHaveBeenCalled();
  });

  it("commits bulkDeleteFeeds when undo window expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    h.bulkDeleteFeeds.mockResolvedValue(1);

    const { findByText, getByLabelText, getByRole, queryByText } =
      renderDialog();
    await findByText("Gone Blog");

    fireEvent.click(getByLabelText("Gone Blog"));
    fireEvent.click(getByRole("button", { name: /Unsubscribe/i }));

    await waitFor(() => expect(queryByText("Gone Blog")).toBeNull());

    await act(async () => {
      vi.advanceTimersByTime(6500);
    });

    await waitFor(() => expect(h.bulkDeleteFeeds).toHaveBeenCalledWith([1]));
  });

  it("closes on Escape key", async () => {
    const onClose = vi.fn();
    const { findByText } = renderDialog(onClose);
    await findByText("Gone Blog");

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("overrides the two-column .settings-window grid so dialog content fills the full width", async () => {
    const stylesCss = readFileSync("src/styles.css", "utf8");
    const { findByText, getByRole } = renderDialog();
    await findByText("Gone Blog");

    const dialog = getByRole("dialog");
    expect(dialog.classList.contains("settings-window")).toBe(true);
    expect(dialog.classList.contains("feed-health-window")).toBe(true);
    expect(dialog.querySelector(".settings-content")).toBeTruthy();

    const windowRule = stylesCss.match(/\.feed-health-window\s*\{([^}]*)\}/);
    expect(windowRule).toBeTruthy();
    const windowBody = windowRule?.[1] ?? "";
    expect(windowBody).toMatch(/display:\s*flex\b/);
    expect(windowBody).toMatch(/flex-direction:\s*column\b/);
    expect(windowBody).toMatch(/height:\s*auto\b/);

    const contentRule = stylesCss.match(
      /\.feed-health-window\s+\.settings-content\s*\{([^}]*)\}/,
    );
    expect(contentRule).toBeTruthy();
    const contentBody = contentRule?.[1] ?? "";
    expect(contentBody).toMatch(/flex:\s*1\s+1\s+auto\b/);
    expect(contentBody).toMatch(/min-height:\s*0\b/);
  });

  it("exposes per-row Open and Edit actions without toggling the row selection checkbox", async () => {
    const onClose = vi.fn();
    const onEditFeed = vi.fn();
    const onOpenFeed = vi.fn();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText, getByLabelText, getByRole } = render(
      <QueryClientProvider client={qc}>
        <FeedHealthDialog
          onClose={onClose}
          onEditFeed={onEditFeed}
          onOpenFeed={onOpenFeed}
        />
      </QueryClientProvider>,
    );

    await findByText("Gone Blog");

    const checkbox = getByLabelText("Gone Blog") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(getByRole("button", { name: "Open Gone Blog" }));
    expect(onOpenFeed).toHaveBeenCalledWith(1);
    expect(checkbox.checked).toBe(false);

    fireEvent.click(getByRole("button", { name: "Edit Gone Blog" }));
    expect(onEditFeed).toHaveBeenCalledWith(1);
    expect(checkbox.checked).toBe(false);
  });

  it("renders ListSkeleton while loading and common.loadFailed with error text and Retry on failure", async () => {
    let rejectSummary!: (err: Error) => void;
    h.getFeedHealthSummary.mockImplementationOnce(
      () =>
        new Promise<FeedHealthSummary>((_resolve, reject) => {
          rejectSummary = reject;
        }),
    );
    h.getFeedHealthSummary.mockResolvedValueOnce(makeSummary());

    const { getByRole, findByRole, findByText, queryByText } = renderDialog();

    const skeleton = getByRole("status");
    expect(skeleton.getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      rejectSummary(new Error("health query exploded"));
    });

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load");
    expect(alert.textContent).toContain("health query exploded");
    expect(queryByText(/Couldn't load articles/i)).toBeNull();

    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect(await findByText("Gone Blog")).toBeTruthy();
  });

  it("shows aria-busy and loading labels during bulk pause, resume, and move actions", async () => {
    let resolvePause!: (n: number) => void;
    let resolveResume!: (n: number) => void;
    let resolveMove!: (n: number) => void;
    h.bulkSetFeedsPaused
      .mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            resolvePause = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            resolveResume = resolve;
          }),
      );
    h.bulkMoveFeeds.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          resolveMove = resolve;
        }),
    );

    const { findByText, getByLabelText, getByRole } = renderDialog();
    await findByText("Flaky News");

    // Bulk pause
    fireEvent.click(getByLabelText("Flaky News"));
    const pauseBtn = getByRole("button", { name: /^Pause$/i });
    fireEvent.click(pauseBtn);
    await waitFor(() => {
      expect(pauseBtn.getAttribute("aria-busy")).toBe("true");
    });
    expect(pauseBtn.textContent).toContain("Loading");

    await act(async () => {
      resolvePause(1);
    });
    await waitFor(() => {
      expect(pauseBtn.getAttribute("aria-busy")).toBeNull();
    });

    // Bulk resume
    fireEvent.click(getByLabelText("Gone Blog"));
    const resumeBtn = getByRole("button", { name: /^Resume$/i });
    fireEvent.click(resumeBtn);
    await waitFor(() => {
      expect(resumeBtn.getAttribute("aria-busy")).toBe("true");
    });
    expect(resumeBtn.textContent).toContain("Loading");

    await act(async () => {
      resolveResume(1);
    });
    await waitFor(() => {
      expect(resumeBtn.isConnected).toBe(false);
    });

    // Bulk move
    fireEvent.click(getByLabelText("Flaky News"));
    const moveSelect = getByLabelText("Move to folder…") as HTMLSelectElement;
    fireEvent.change(moveSelect, { target: { value: "10" } });
    await waitFor(() => {
      expect(moveSelect.getAttribute("aria-busy")).toBe("true");
    });
    expect(moveSelect.disabled).toBe(true);
    expect(moveSelect.selectedOptions[0]?.textContent).toContain("Loading");

    await act(async () => {
      resolveMove(1);
    });
    await waitFor(() => {
      expect(moveSelect.getAttribute("aria-busy")).toBeNull();
    });
  });

  it("provides a quick diagnostic export button that exports JSON via saveTextFile", async () => {
    const { findByText, getByRole } = renderDialog();
    await findByText("Gone Blog");

    const exportBtn = getByRole("button", { name: /Export diagnostics/i });
    fireEvent.click(exportBtn);

    await waitFor(() => {
      expect(h.exportDiagnosticReport).toHaveBeenCalledWith("json");
      expect(h.saveTextFile).toHaveBeenCalledWith(
        '{"ok":true}',
        "papr-diagnostics-20261225-160000.json",
        "JSON",
        ["json"],
      );
    });
    expect(useToasts.getState().toasts[0]?.text).toContain(
      "papr-diagnostics-20261225-160000.json",
    );
  });

  it("implements complete tablist/tabpanel keyboard semantics and dormant window aria-pressed group", async () => {
    const { findByText, getByRole, getAllByRole } = renderDialog();
    await findByText("Gone Blog");

    const tablist = getByRole("tablist", { name: "Feed Health" });
    expect(tablist).toBeTruthy();

    const tabs = getAllByRole("tab");
    expect(tabs).toHaveLength(4);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(tabs[0].tabIndex).toBe(0);
    for (const inactive of tabs.slice(1)) {
      expect(inactive.tabIndex).toBe(-1);
    }

    const panel = getByRole("tabpanel");
    expect(tabs[0].getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[0].id);

    // ArrowRight -> Lagging, End -> High-noise, Home -> Failing, ArrowLeft -> High-noise
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].tabIndex).toBe(0);
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[1].id);

    fireEvent.keyDown(tabs[1], { key: "End" });
    expect(document.activeElement).toBe(tabs[3]);
    expect(tabs[3].getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(tabs[3], { key: "Home" });
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tabs[3]);
    expect(tabs[3].getAttribute("aria-selected")).toBe("true");

    // Navigate to Dormant tab and verify dormant window group + aria-pressed
    fireEvent.keyDown(tabs[3], { key: "ArrowLeft" });
    expect(tabs[2].getAttribute("aria-selected")).toBe("true");

    const windowGroup = getByRole("group", { name: "No new articles for" });
    expect(windowGroup.getAttribute("aria-labelledby")).toBeTruthy();
    const btn30 = getByRole("button", { name: "30d" });
    const btn60 = getByRole("button", { name: "60d" });
    const btn90 = getByRole("button", { name: "90d" });
    expect(btn30.getAttribute("aria-pressed")).toBe("true");
    expect(btn60.getAttribute("aria-pressed")).toBe("false");
    expect(btn90.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(btn60);
    expect(btn30.getAttribute("aria-pressed")).toBe("false");
    expect(btn60.getAttribute("aria-pressed")).toBe("true");
  });

  it("classifies all 6 feed error categories accurately and returns bilingual diagnostics", () => {
    expect(classifyFeedError("HTTP 404 Not Found")).toBe("not_found");
    expect(classifyFeedError("HTTP 410 Gone")).toBe("not_found");
    expect(classifyFeedError("HTTP 429 Too Many Requests")).toBe(
      "rate_limited",
    );
    expect(classifyFeedError("403 Forbidden by Cloudflare")).toBe(
      "rate_limited",
    );
    expect(classifyFeedError("request timed out")).toBe("timeout_network");
    expect(classifyFeedError("dns error: failed to lookup address")).toBe(
      "timeout_network",
    );
    expect(classifyFeedError("connection reset by peer")).toBe(
      "timeout_network",
    );
    expect(classifyFeedError("XML parse error: unexpected token")).toBe(
      "parse_error",
    );
    expect(classifyFeedError("error decoding response body")).toBe(
      "parse_error",
    );
    expect(classifyFeedError("TLS handshake failed: expired certificate")).toBe(
      "tls_ssl",
    );
    expect(classifyFeedError("HTTP 502 Bad Gateway")).toBe("other");
    expect(classifyFeedError(null, "tls_error")).toBe("tls_ssl");

    const counts = countErrorCategories([
      { fetchError: "HTTP 404" },
      { fetchError: "HTTP 429" },
      { fetchError: "dns error" },
      { fetchError: "XML parse error" },
      { fetchError: "SSL certificate expired" },
      { fetchError: "unknown error" },
    ]);
    expect(counts).toEqual({
      not_found: 1,
      rate_limited: 1,
      timeout_network: 1,
      parse_error: 1,
      tls_ssl: 1,
      other: 1,
    });

    const zhNotFound = getFeedErrorDiagnostic("not_found", "zh-CN");
    expect(zhNotFound.severity).toBe("permanent");
    expect(zhNotFound.advice).toContain("取消订阅");

    const enRateLimited = getFeedErrorDiagnostic("rate_limited", "en");
    expect(enRateLimited.severity).toBe("transient");
    expect(enRateLimited.advice).toMatch(/retry/i);
  });

  it("renders error category filter chips, plain-language advice, collapsible raw errors, and scopes bulk unsubscribe to filtered items", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    h.bulkDeleteFeeds.mockResolvedValue(1);
    const items: FeedHealthItem[] = [
      makeItem({
        id: 101,
        title: "Dead Feed 404",
        lastErrorClass: "not_found",
        fetchError: "HTTP 404 Not Found",
        categories: ["failing"],
      }),
      makeItem({
        id: 102,
        title: "Throttled Feed 429",
        lastErrorClass: "rate_limited",
        fetchError: "HTTP 429 Too Many Requests",
        categories: ["failing"],
      }),
      makeItem({
        id: 103,
        title: "Malformed XML Feed",
        lastErrorClass: "parse_error",
        fetchError: "XML parse error: invalid root",
        categories: ["failing"],
      }),
    ];
    h.getFeedHealthSummary.mockResolvedValue(
      makeSummary({
        totalFeeds: 3,
        counts: {
          failing: 3,
          lagging: 0,
          dormant: 0,
          highNoise: 0,
          autoPaused: 0,
        },
        items,
      }),
    );

    const { container, findByText, queryByText, getByLabelText, getByRole } =
      renderDialog();
    await findByText("Dead Feed 404");

    // Only present categories + All chip are rendered
    expect(
      container.querySelector('[data-error-filter="all"]')?.textContent,
    ).toContain("(3)");
    expect(
      container.querySelector('[data-error-filter="not_found"]')?.textContent,
    ).toContain("(1)");
    expect(
      container.querySelector('[data-error-filter="rate_limited"]')
        ?.textContent,
    ).toContain("(1)");
    expect(
      container.querySelector('[data-error-filter="parse_error"]')?.textContent,
    ).toContain("(1)");
    expect(container.querySelector('[data-error-filter="tls_ssl"]')).toBeNull();

    // Plain-language advice is visible; raw error is collapsed by default
    expect(container.querySelector(".feed-health-advice")).toBeTruthy();
    expect(container.querySelector(".feed-health-raw-detail")).toBeNull();

    // Expand raw error for the first row
    const rawToggles = container.querySelectorAll<HTMLButtonElement>(
      ".feed-health-raw-toggle",
    );
    expect(rawToggles.length).toBe(3);
    fireEvent.click(rawToggles[0]);
    expect(rawToggles[0].getAttribute("aria-expanded")).toBe("true");
    expect(
      container.querySelector(".feed-health-raw-detail")?.textContent,
    ).toContain("404");

    // Filter to Broken 404/410 only
    const notFoundChip = container.querySelector<HTMLButtonElement>(
      '[data-error-filter="not_found"]',
    )!;
    fireEvent.click(notFoundChip);
    expect(notFoundChip.getAttribute("aria-pressed")).toBe("true");
    expect(queryByText("Dead Feed 404")).toBeTruthy();
    expect(queryByText("Throttled Feed 429")).toBeNull();
    expect(queryByText("Malformed XML Feed")).toBeNull();

    // Select all within filtered view and bulk unsubscribe -> only deletes feed 101, preserving 429 & parse_error feeds
    fireEvent.click(getByLabelText("Select all"));
    fireEvent.click(getByRole("button", { name: /Unsubscribe/i }));

    await act(async () => {
      vi.advanceTimersByTime(6500);
    });
    await waitFor(() => expect(h.bulkDeleteFeeds).toHaveBeenCalledWith([101]));
  });
});

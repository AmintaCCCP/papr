// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { RssFeedPreviewResponse } from "../lib/feedPreviewTypes";
import { registerOverlayEscape } from "../lib/overlay";
import FeedQuickPreviewPopover from "./FeedQuickPreviewPopover";

const h = vi.hoisted(() => ({
  previewRssFeed:
    vi.fn<
      (url: string, maxItems?: number) => Promise<RssFeedPreviewResponse>
    >(),
}));

vi.mock("../api", () => ({
  previewRssFeed: h.previewRssFeed,
  setSetting: vi.fn(async () => {}),
  refreshTray: vi.fn(async () => {}),
}));

function makeSamplePreview(): RssFeedPreviewResponse {
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
  return {
    feedUrl: "https://www.ruanyifeng.com/blog/atom.xml",
    siteUrl: "https://www.ruanyifeng.com/blog/",
    title: "阮一峰的网络日志",
    description: "记录软件工程、前端技术与科技爱好者周刊。",
    faviconUrl: null,
    totalItems: 12,
    items: [
      {
        title: "科技爱好者周刊（第 342 期）：AI 编程工具的演进",
        url: "https://www.ruanyifeng.com/blog/2026/03/weekly-issue-342.html",
        summary: "记录每周值得分享的科技内容。",
        publishedAt: twoDaysAgo,
      },
      {
        title: "CSS 锚点定位（Anchor Positioning）实用指南",
        url: "https://www.ruanyifeng.com/blog/2026/03/anchor.html",
        summary: "原生 CSS 实现弹出层精准对齐。",
        publishedAt: "2026-03-11T08:00:00Z",
      },
      {
        title: "为什么本地优先（Local-first）软件正在兴起",
        url: "https://www.ruanyifeng.com/blog/2026/03/local-first.html",
        summary: "分析 CRDT 同步架构的普及趋势。",
        publishedAt: "2026-03-07T08:00:00Z",
      },
      {
        title: "WebAssembly 在边缘计算中的新实践",
        url: "https://www.ruanyifeng.com/blog/2026/03/wasm.html",
        summary: "轻量级沙箱与毫秒级冷启动。",
        publishedAt: "2026-03-03T08:00:00Z",
      },
      {
        title: "关于个人知识库与长期写作的几点思考",
        url: "https://www.ruanyifeng.com/blog/2026/02/writing.html",
        summary: "用自己的语言复述与归档。",
        publishedAt: "2026-02-28T08:00:00Z",
      },
    ],
    activity: {
      latestPublishedAt: twoDaysAgo,
      postsLast30Days: 12,
      estimatedWeeklyFrequency: 3.0,
      activityTier: "active",
    },
  };
}

function renderWithQuery(ui: React.ReactElement, queryClient?: QueryClient) {
  const qc =
    queryClient ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
  return {
    qc,
    ...render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>),
  };
}

describe("FeedQuickPreviewPopover", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("zh-CN");
  });

  afterEach(() => {
    cleanup();
  });

  it("renders loading skeleton before preview resolves, then shows activity summary and 5 sample articles", async () => {
    let resolvePreview!: (res: RssFeedPreviewResponse) => void;
    h.previewRssFeed.mockImplementation(
      () =>
        new Promise<RssFeedPreviewResponse>((resolve) => {
          resolvePreview = resolve;
        }),
    );

    const onSubscribe = vi.fn();
    const onClose = vi.fn();

    const { getByText, container } = renderWithQuery(
      <FeedQuickPreviewPopover
        url="https://www.ruanyifeng.com/blog/atom.xml"
        initialTitle="阮一峰的网络日志"
        isSubscribed={false}
        onSubscribe={onSubscribe}
        onClose={onClose}
      />,
    );

    expect(
      container.querySelector('[aria-label="正在加载订阅源预览"]'),
    ).not.toBeNull();

    resolvePreview(makeSamplePreview());

    await waitFor(() => {
      expect(getByText("近期活跃")).toBeTruthy();
    });

    expect(getByText(/近 30 天 12 篇/)).toBeTruthy();
    expect(getByText(/约 3 篇\/周/)).toBeTruthy();
    expect(
      getByText("科技爱好者周刊（第 342 期）：AI 编程工具的演进"),
    ).toBeTruthy();
    expect(getByText("关于个人知识库与长期写作的几点思考")).toBeTruthy();
    expect(container.querySelectorAll(".html-preview-item")).toHaveLength(5);

    fireEvent.click(getByText("直接订阅"));
    expect(onSubscribe).toHaveBeenCalledWith(
      "https://www.ruanyifeng.com/blog/atom.xml",
    );
  });

  it("renders error state and retries when clicking retry", async () => {
    h.previewRssFeed
      .mockRejectedValueOnce({ code: "noFeedFound" })
      .mockResolvedValueOnce(makeSamplePreview());

    const { getByText } = renderWithQuery(
      <FeedQuickPreviewPopover
        url="https://example.com"
        isSubscribed={false}
        onSubscribe={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(getByText("无法预览此订阅源")).toBeTruthy();
    });

    const retryBtn = getByText(i18n.t("common.retry"));
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(getByText("近期活跃")).toBeTruthy();
    });
    expect(h.previewRssFeed).toHaveBeenCalledTimes(2);
  });

  it("renders empty state when feed has zero articles and disables subscribe when already subscribed", async () => {
    h.previewRssFeed.mockResolvedValue({
      feedUrl: "https://empty.example.com/feed.xml",
      siteUrl: "https://empty.example.com",
      title: "Empty Feed",
      description: null,
      faviconUrl: null,
      totalItems: 0,
      items: [],
      activity: {
        latestPublishedAt: null,
        postsLast30Days: 0,
        estimatedWeeklyFrequency: null,
        activityTier: "unknown",
      },
    });

    const onSubscribe = vi.fn();
    const { getByText, getByRole } = renderWithQuery(
      <FeedQuickPreviewPopover
        url="https://empty.example.com/feed.xml"
        isSubscribed={true}
        onSubscribe={onSubscribe}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(getByText("该订阅源暂无可展示的文章")).toBeTruthy();
    });

    const subBtn = getByRole("button", {
      name: i18n.t("explore.subscribed"),
    }) as HTMLButtonElement;
    expect(subBtn.disabled).toBe(true);
    fireEvent.click(subBtn);
    expect(onSubscribe).not.toHaveBeenCalled();
  });

  it("closes only the preview popover on Escape without triggering an outer overlay Escape handler", async () => {
    h.previewRssFeed.mockResolvedValue(makeSamplePreview());
    const outerClose = vi.fn();
    const unregisterOuter = registerOverlayEscape(outerClose);
    const popoverClose = vi.fn();

    try {
      const { getByText } = renderWithQuery(
        <FeedQuickPreviewPopover
          url="https://www.ruanyifeng.com/blog/atom.xml"
          isSubscribed={false}
          onSubscribe={vi.fn()}
          onClose={popoverClose}
        />,
      );

      await waitFor(() => {
        expect(getByText("近期活跃")).toBeTruthy();
      });

      fireEvent.keyDown(window, { key: "Escape" });

      expect(popoverClose).toHaveBeenCalledTimes(1);
      expect(outerClose).not.toHaveBeenCalled();
    } finally {
      unregisterOuter();
    }
  });
});

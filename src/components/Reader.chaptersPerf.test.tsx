// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { usePlayer } from "../player";
import { useUi } from "../store";
import Reader from "./Reader";

const h = vi.hoisted(() => ({
  article: {
    id: 301,
    feedId: 1,
    feedTitle: "Podcast Feed",
    sourceType: "rss" as const,
    title: "Chaptered Podcast Episode",
    author: "Host",
    url: "https://example.com/episode-301",
    contentHtml:
      "<p>Episode show notes:</p><ul><li>00:00 Intro</li><li>02:00 Main Discussion</li><li>10:00 Q&amp;A</li></ul>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-12-01T10:00:00Z",
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [
      {
        id: 1,
        url: "https://example.com/episode-301.mp3",
        mimeType: "audio/mpeg",
        lengthBytes: 1024000,
        durationSecs: 1200,
      },
    ],
    tags: [],
    articleKind: "podcast",
    mergedSources: [],
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRuleActions: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
    listIntegrations: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    topicListForArticle: vi.fn(async () => []),
    getPodcastDownload: vi.fn(async () => null),
    openPageView: vi.fn(async () => undefined),
    closePageView: vi.fn(async () => undefined),
    setPageViewBounds: vi.fn(async () => undefined),
    setPageViewVisible: vi.fn(async () => undefined),
    fetchImage: vi.fn(async (): Promise<number[]> => [137, 80, 78, 71]),
  };
});

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver =
    StubResizeObserver as unknown as typeof ResizeObserver;
}

beforeEach(() => {
  useUi.setState({
    selectedArticleId: 301,
    readerView: "reader",
    modalOpen: false,
    menuOpen: false,
  });
  usePlayer.setState({
    track: {
      kind: "audio",
      articleId: 301,
      title: "Chaptered Podcast Episode",
      feedTitle: "Podcast Feed",
      src: "https://example.com/episode-301.mp3",
      durationSecs: 1200,
    },
    playing: true,
    currentTime: 10,
    duration: 1200,
    seekTarget: null,
    seekRevision: 0,
    queue: [],
    sleepTimer: null,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Reader chapters popover and currentTime render isolation", () => {
  it("causes 0 Reader commits across 20 setCurrentTime ticks while closed and while open, and highlights/seeks chapters", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let readerCommits = 0;
    const onRender = () => {
      readerCommits += 1;
    };

    render(
      <QueryClientProvider client={qc}>
        <Profiler id="Reader" onRender={onRender}>
          <Reader onToast={() => {}} />
        </Profiler>
      </QueryClientProvider>,
    );

    const chaptersBtn = await screen.findByRole("button", {
      name: /Chapters \(3\)/i,
    });

    // 1. Popover closed: 20 currentTime updates must cause 0 Reader commits.
    readerCommits = 0;
    for (let i = 1; i <= 20; i++) {
      act(() => {
        usePlayer.getState().setCurrentTime(10 + i * 2);
      });
    }
    expect(readerCommits).toBe(0);

    // 2. Open chapters popover: Intro (0:00) is active at currentTime = 50s.
    fireEvent.click(chaptersBtn);
    const menu = screen.getByRole("menu", { name: "Chapters" });
    expect(menu).toBeTruthy();
    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    expect(items[0].className).toContain("is-active");
    expect(items[1].className).not.toContain("is-active");

    // 3. Popover open: 20 intra-chapter currentTime updates must cause 0 commits.
    readerCommits = 0;
    for (let i = 1; i <= 20; i++) {
      act(() => {
        usePlayer.getState().setCurrentTime(50 + i * 2); // 52..90s (still chapter 0)
      });
    }
    expect(readerCommits).toBe(0);

    // 4. Crossing the 120s chapter boundary updates ReaderChaptersPopover once
    //    (1 subtree commit) and moves `is-active` to chapter 1.
    readerCommits = 0;
    act(() => {
      usePlayer.getState().setCurrentTime(125);
    });
    expect(readerCommits).toBe(1);

    const updatedItems = screen.getAllByRole("menuitem");
    expect(updatedItems[0].className).not.toContain("is-active");
    expect(updatedItems[1].className).toContain("is-active");

    // 5. Clicking a chapter seeks to its startSec and closes the popover.
    fireEvent.click(updatedItems[2]);
    expect(usePlayer.getState().seekTarget).toBe(600);
    expect(screen.queryByRole("menu", { name: "Chapters" })).toBeNull();
  });
});

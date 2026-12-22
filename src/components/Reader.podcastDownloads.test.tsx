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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { errorText } from "../lib/errors";
import { usePlayer } from "../player";
import { useUi } from "../store";
import type { ArticleDetail, PodcastDownload } from "../types";
import Reader from "./Reader";

function makeEpisode(id: number): ArticleDetail {
  return {
    id,
    feedId: 10,
    feedTitle: "Offline Pod",
    sourceType: "podcast",
    title: `Episode ${id}`,
    author: "Host",
    url: `https://podcast.example.com/ep/${id}`,
    contentHtml: "<p>Show notes</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-12-20T00:00:00Z",
    isRead: false,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [
      {
        url: `https://cdn.example.com/ep-${id}.mp3`,
        mimeType: "audio/mpeg",
        length: 13_107_200,
      },
    ],
    tags: [],
    articleKind: "standard",
    durationSecs: 1800,
    transcriptUrl: null,
    transcriptType: null,
    mergedSources: [],
  };
}

const h = vi.hoisted(() => ({
  articles: new Map<number, ArticleDetail>(),
  downloads: new Map<number, PodcastDownload | null>(),
  downloadPodcastEpisode: vi.fn<(id: number) => Promise<PodcastDownload>>(),
  cancelPodcastDownload: vi.fn<(id: number) => Promise<boolean>>(),
  deletePodcastDownload: vi.fn<(id: number) => Promise<boolean>>(),
  progressListeners: new Set<
    (ev: {
      payload: {
        articleId: number;
        downloadedBytes: number;
        totalBytes: number | null;
        status: string;
      };
    }) => void
  >(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (
      eventName: string,
      cb: (ev: {
        payload: {
          articleId: number;
          downloadedBytes: number;
          totalBytes: number | null;
          status: string;
        };
      }) => void,
    ) => {
      if (eventName === "podcast-download-progress") {
        h.progressListeners.add(cb);
        return () => {
          h.progressListeners.delete(cb);
        };
      }
      return () => {};
    },
  ),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    setSetting: vi.fn().mockResolvedValue(undefined),
    refreshTray: vi.fn().mockResolvedValue(undefined),
    getArticle: vi.fn(async (id: number) => {
      const found = h.articles.get(id);
      if (!found) throw new Error(`Missing article ${id}`);
      return found;
    }),
    listFeeds: vi.fn(async () => [
      {
        id: 10,
        feedUrl: "https://podcast.example.com/feed.xml",
        siteUrl: "https://podcast.example.com",
        title: "Offline Pod",
        description: null,
        faviconUrl: null,
        folderId: null,
        sourceType: "podcast" as const,
        lastFetchedAt: null,
        fetchError: null,
        unreadCount: 0,
        refreshIntervalMin: null,
        autoTranslate: false,
        openMode: "feed",
      },
    ]),
    getSetting: vi.fn(async () => null),
    getRuleActions: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    getPodcastAsrConfig: vi.fn(async () => ({
      mode: "local" as const,
      language: "auto",
      cloudProvider: "doubao" as const,
      cloudBaseUrl: "",
      cloudModel: "",
      hasCloudApiKey: false,
    })),
    fetchPodcastChapters: vi.fn(async () => []),
    getPodcastDownload: vi.fn(
      async (id: number) => h.downloads.get(id) ?? null,
    ),
    downloadPodcastEpisode: h.downloadPodcastEpisode,
    cancelPodcastDownload: h.cancelPodcastDownload,
    deletePodcastDownload: h.deletePodcastDownload,
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderReader(onToast = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    onToast,
    ...render(
      <QueryClientProvider client={qc}>
        <Reader onToast={onToast} />
      </QueryClientProvider>,
    ),
  };
}

describe("Reader offline podcast downloads", () => {
  beforeEach(async () => {
    localStorage.clear();
    vi.clearAllMocks();
    h.articles.clear();
    h.downloads.clear();
    h.progressListeners.clear();
    h.articles.set(101, makeEpisode(101));
    h.articles.set(102, makeEpisode(102));
    h.cancelPodcastDownload.mockResolvedValue(true);
    h.deletePodcastDownload.mockResolvedValue(true);
    await i18n.changeLanguage("en");
    usePlayer.getState().close();
    useUi.setState({ selectedArticleId: 101 });
  });

  afterEach(() => {
    cleanup();
  });

  it("scopes download pending/progress state to the active episode and suppresses toast on deliberate cancel", async () => {
    const dlDeferred = deferred<PodcastDownload>();
    h.downloadPodcastEpisode.mockReturnValueOnce(dlDeferred.promise);
    const { onToast } = renderReader();

    const downloadBtn = await screen.findByRole("button", {
      name: "Download",
    });
    fireEvent.click(downloadBtn);

    // Episode 101 shows downloading state.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Downloading…" })).toBeTruthy();
    });

    // Switch to Episode 102 while Episode 101 is still downloading.
    act(() => {
      useUi.setState({ selectedArticleId: 102 });
    });

    // Episode 102 must show its own Download button, never Episode 101's progress/cancel.
    await waitFor(() => {
      expect(screen.getByText("Episode 102")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Downloading…" })).toBeNull();
    });

    // Switch back to Episode 101 and simulate deliberate cancellation error.
    act(() => {
      useUi.setState({ selectedArticleId: 101 });
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Downloading…" })).toBeTruthy();
    });

    await act(async () => {
      dlDeferred.reject({ code: "podcastDownloadCancelled" });
      await dlDeferred.promise.catch(() => {});
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
    });
    // Deliberate cancel must not display an error toast.
    expect(onToast).not.toHaveBeenCalled();
    // And errorText localizes the code cleanly instead of falling back to error.unknown.
    expect(errorText({ code: "podcastDownloadCancelled" })).toBe(
      "Podcast download cancelled",
    );
  });

  it("confirms cached episode deletion via ConfirmDialog showing formatted size with focus on Cancel", async () => {
    h.downloads.set(101, {
      articleId: 101,
      url: "https://cdn.example.com/ep-101.mp3",
      filePath: "/cache/episode-101.mp3",
      mimeType: "audio/mpeg",
      totalBytes: 13_107_200, // 12.5 MB
      downloadedBytes: 13_107_200,
      status: "completed",
      error: null,
      createdAt: "2026-12-20T00:00:00Z",
      lastAccessedAt: "2026-12-20T00:00:00Z",
    });

    renderReader();

    const offlineBtn = await screen.findByRole("button", { name: "Offline" });
    fireEvent.click(offlineBtn);

    // Must not delete immediately; ConfirmDialog opens with formatted size.
    expect(h.deletePodcastDownload).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("12.5 MB");

    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancelBtn);

    // Cancelling leaves the cached file untouched.
    fireEvent.click(cancelBtn);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(h.deletePodcastDownload).not.toHaveBeenCalled();

    // Confirming deletes the cached episode.
    fireEvent.click(offlineBtn);
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    await waitFor(() => {
      expect(h.deletePodcastDownload).toHaveBeenCalledWith(101);
    });
  });
});

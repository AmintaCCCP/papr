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
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { ArticleDetail, PodcastAsrConfig } from "../types";
import Reader from "./Reader";

const ASR_TRANSCRIPT_HTML =
  '<section class="podcast-transcript"><p class="podcast-cue" data-start="0" data-end="6"><button type="button" class="podcast-ts" data-start="0">0:00</button><span class="podcast-cue-text">Hello from ASR fallback transcript.</span></p></section>';

function makeEpisode(
  id: number,
  title: string,
  transcriptUrl: string | null,
): ArticleDetail {
  return {
    id,
    feedId: 10,
    feedTitle: "Deep Dive Podcast",
    sourceType: "rss",
    title,
    author: "Host",
    url: `https://podcast.example.com/ep/${id}`,
    contentHtml: "<p>Episode show notes.</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-12-20T00:00:00Z",
    isRead: true,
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
        length: 1234567,
      },
    ],
    tags: [],
    articleKind: "standard",
    durationSecs: 900,
    transcriptUrl,
    transcriptType: transcriptUrl ? "text/vtt" : null,
    mergedSources: [],
  };
}

const h = vi.hoisted(() => ({
  articles: new Map<number, ArticleDetail>(),
  asrConfig: {
    mode: "local",
    language: "auto",
    cloudProvider: "groq",
    cloudBaseUrl: "",
    cloudModel: "whisper-large-v3-turbo",
    hasCloudApiKey: false,
  } as PodcastAsrConfig,
  fetchPodcastTranscript: vi.fn(),
  transcribePodcastAudio: vi.fn(),
  cancelPodcastAsr: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    setSetting: vi.fn().mockResolvedValue(undefined),
    refreshTray: vi.fn().mockResolvedValue(undefined),
    getArticle: vi.fn(async (id: number) => {
      const found = h.articles.get(id);
      if (!found) throw new Error(`Missing mocked article ${id}`);
      return found;
    }),
    listFeeds: vi.fn(async () => [
      {
        id: 10,
        feedUrl: "https://podcast.example.com/feed.xml",
        siteUrl: "https://podcast.example.com",
        title: "Deep Dive Podcast",
        description: null,
        faviconUrl: null,
        folderId: null,
        sourceType: "rss" as const,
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
    getPodcastAsrConfig: vi.fn(async () => h.asrConfig),
    fetchPodcastTranscript: h.fetchPodcastTranscript,
    transcribePodcastAudio: h.transcribePodcastAudio,
    cancelPodcastAsr: h.cancelPodcastAsr,
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function renderReader() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onToast = vi.fn();
  const utils = render(
    <QueryClientProvider client={qc}>
      <Reader onToast={onToast} />
    </QueryClientProvider>,
  );
  return { ...utils, qc, onToast };
}

describe("Reader official transcript failure & one-click ASR fallback", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    h.articles.clear();
    h.articles.set(
      101,
      makeEpisode(
        101,
        "Episode 101: Broken RSS Transcript",
        "https://cdn.example.com/ep-101.vtt",
      ),
    );
    h.articles.set(
      102,
      makeEpisode(
        102,
        "Episode 102: Fresh Episode",
        "https://cdn.example.com/ep-102.vtt",
      ),
    );
    h.asrConfig = {
      mode: "local",
      language: "auto",
      cloudProvider: "groq",
      cloudBaseUrl: "",
      cloudModel: "whisper-large-v3-turbo",
      hasCloudApiKey: false,
    };
    h.fetchPodcastTranscript.mockReset();
    h.transcribePodcastAudio.mockReset();
    h.cancelPodcastAsr.mockReset().mockResolvedValue(undefined);
    useUi.setState({
      selectedArticleId: 101,
      aiOpen: false,
      aiChatOpen: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("switches to transcript tab with inline error, supports Retry, and runs ASR with forceAsr=true", async () => {
    h.fetchPodcastTranscript.mockRejectedValueOnce({
      code: "podcastNoTranscript",
      detail: null,
    });

    const { onToast } = renderReader();

    // Initially only Load transcript is shown in the episode bar (no Transcribe Audio).
    const loadBtn = await screen.findByRole("button", {
      name: "Load transcript",
    });
    expect(
      screen.queryByRole("button", { name: "Transcribe Audio" }),
    ).toBeNull();

    // Clicking Load transcript fails -> switches to Transcript tab, shows inline alert & ASR fallback.
    fireEvent.click(loadBtn);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Could not load an official transcript from this episode's RSS feed",
    );
    expect(onToast).toHaveBeenCalledWith(
      "Could not load an official transcript from this episode's RSS feed",
    );

    // Both the episode bar and transcript view now expose Transcribe Audio.
    const transcribeBtns = screen.getAllByRole("button", {
      name: "Transcribe Audio",
    });
    expect(transcribeBtns.length).toBeGreaterThanOrEqual(2);

    // Clicking Retry clears the stale error while loading and re-invokes fetchPodcastTranscript.
    let rejectRetry!: (err: unknown) => void;
    h.fetchPodcastTranscript.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRetry = reject;
        }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
    expect(h.fetchPodcastTranscript).toHaveBeenCalledTimes(2);

    // Reject retry with an HTTP error so inline error reappears.
    act(() => {
      rejectRetry(new Error("HTTP 404 Not Found"));
    });
    const retryAlert = await screen.findByRole("alert");
    expect(retryAlert.textContent).toBe("HTTP 404 Not Found");

    // Clicking Transcribe Audio calls api.transcribePodcastAudio with forceAsr=true and renders cues.
    h.transcribePodcastAudio.mockImplementationOnce(
      async (articleId: number, _runId: string, onEvent) => {
        onEvent?.({
          runId: _runId,
          stage: "transcribing",
          progress: 0.5,
          elapsedSecs: 2,
        });
        const ep = h.articles.get(articleId);
        if (ep) {
          h.articles.set(articleId, {
            ...ep,
            extractedHtml: ASR_TRANSCRIPT_HTML,
          });
        }
        return {
          extractedHtml: ASR_TRANSCRIPT_HTML,
          cueCount: 1,
          source: "asr",
        };
      },
    );

    const fallbackTranscribeBtns = screen.getAllByRole("button", {
      name: "Transcribe Audio",
    });
    fireEvent.click(fallbackTranscribeBtns[fallbackTranscribeBtns.length - 1]);

    await waitFor(() => {
      expect(h.transcribePodcastAudio).toHaveBeenCalledTimes(1);
    });
    const callArgs = h.transcribePodcastAudio.mock.calls[0];
    expect(callArgs[0]).toBe(101);
    expect(typeof callArgs[1]).toBe("string");
    expect(typeof callArgs[2]).toBe("function");
    expect(callArgs[3]).toBe(true);

    expect(
      await screen.findByText("Hello from ASR fallback transcript."),
    ).toBeTruthy();
  });

  it("clears the official transcript error when switching to another episode", async () => {
    h.fetchPodcastTranscript.mockRejectedValueOnce(
      new Error("HTTP 500 Internal Server Error"),
    );

    renderReader();

    const loadBtn = await screen.findByRole("button", {
      name: "Load transcript",
    });
    fireEvent.click(loadBtn);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("HTTP 500 Internal Server Error");

    // Switch to episode 102 -> previous error clears and healthy state is shown.
    act(() => {
      useUi.setState({ selectedArticleId: 102 });
    });

    await screen.findByText("Episode 102: Fresh Episode");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Transcribe Audio" }),
    ).toBeNull();
  });
});

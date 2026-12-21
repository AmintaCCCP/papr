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
import * as api from "../api";
import i18n from "../i18n";
import { usePlayer } from "../player";
import { setPodcastAsrQueryClient, usePodcastAsr } from "../podcastAsr";
import { useUi } from "../store";
import { useToasts } from "../toast";
import { useTranslationJobs } from "../translation";
import type { ArticleDetail, PodcastAsrProgressEvent } from "../types";

const mocks = vi.hoisted(() => ({
  articles: {} as Record<number, ArticleDetail>,
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async (id: number) => mocks.articles[id] ?? null),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
    listFeeds: vi.fn(async () => []),
    articleRuleActions: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    listArticleTopics: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    setArticleTags: vi.fn(async () => {}),
    extractFullText: vi.fn(async () => ""),
    aiSummarize: vi.fn(async () => ""),
    aiTranslate: vi.fn(async () => ""),
    fetchImage: vi.fn(async () => []),
    getPodcastAsrConfig: vi.fn(async () => ({
      mode: "local" as const,
      language: "auto",
      cloudProvider: "doubao" as const,
      cloudBaseUrl:
        "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash",
      cloudModel: "bigmodel",
      hasCloudApiKey: false,
    })),
    transcribePodcastAudio: vi.fn(),
    cancelPodcastAsr: vi.fn(async () => undefined),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

import Reader from "./Reader";

function makeEpisode(
  id: number,
  overrides: Partial<ArticleDetail> = {},
): ArticleDetail {
  return {
    id,
    feedId: 1,
    feedTitle: "Deep Dive Podcast",
    feedIcon: null,
    guid: `ep-${id}`,
    title: `Episode ${id}`,
    url: `https://example.com/ep/${id}`,
    author: "Host",
    summary: "Show notes summary.",
    contentHtml: `<p>Show notes for episode ${id}.</p>`,
    extractedHtml: null,
    translatedTitle: null,
    translatedHtml: null,
    translatedLang: null,
    imageUrl: null,
    publishedAt: 1_700_000_000,
    fetchedAt: 1_700_000_000,
    isRead: false,
    isStarred: false,
    readLater: false,
    tags: [],
    enclosures: [
      {
        url: `https://example.com/ep-${id}.mp3`,
        mimeType: "audio/mpeg",
        length: 12_345_678,
      },
    ],
    sourceType: "rss",
    articleKind: "standard",
    digestMeta: null,
    triageScore: null,
    triageStatus: null,
    triageReason: null,
    triageMatchedTag: null,
    transcriptUrl: null,
    transcriptType: null,
    durationSecs: 1800,
    ...overrides,
  } as ArticleDetail;
}

describe("Reader podcast ASR navigation persistence", () => {
  beforeEach(async () => {
    localStorage.clear();
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
    usePlayer.getState().close();
    useTranslationJobs.setState({ jobs: {} });
    usePodcastAsr.getState().reset();
    setPodcastAsrQueryClient(null);
    useToasts.getState().clear();
    useUi.setState({ selectedArticleId: 10, briefingOpen: false });
    mocks.articles = {
      10: makeEpisode(10),
      20: makeEpisode(20, { enclosures: [], title: "Regular Article 20" }),
    };
  });

  afterEach(() => {
    cleanup();
    usePodcastAsr.getState().reset();
    setPodcastAsrQueryClient(null);
    usePlayer.getState().close();
  });

  it("keeps transcription running across article switches and restores live progress and Cancel on return", async () => {
    let emitProgress: ((ev: PodcastAsrProgressEvent) => void) | undefined;
    let rejectRun!: (err: unknown) => void;
    let capturedRunId = "";

    vi.mocked(api.transcribePodcastAudio).mockImplementationOnce(
      (_articleId, runId, onEvent) => {
        capturedRunId = runId;
        emitProgress = onEvent;
        return new Promise((_resolve, reject) => {
          rejectRun = reject;
        });
      },
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    const transcribeBtn = await waitFor(() =>
      screen.getByRole("button", { name: "Transcribe Audio" }),
    );
    fireEvent.click(transcribeBtn);

    await waitFor(() => {
      expect(
        container.querySelector(".podcast-asr-progress-track"),
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    });

    // Switch to article B while episode A is transcribing.
    act(() => {
      useUi.setState({ selectedArticleId: 20 });
    });

    await waitFor(() => {
      expect(screen.getByText("Regular Article 20")).toBeTruthy();
    });
    expect(api.cancelPodcastAsr).not.toHaveBeenCalled();

    // Progress continues updating in the background while viewing article B.
    act(() => {
      emitProgress?.({
        runId: capturedRunId,
        stage: "transcribing",
        progress: 0.64,
        elapsedSecs: 25,
      });
    });

    // Return to episode A — live progress and Cancel button are restored.
    act(() => {
      useUi.setState({ selectedArticleId: 10 });
    });

    await waitFor(() => {
      expect(
        container
          .querySelector(".podcast-asr-progress-track")
          ?.getAttribute("aria-valuenow"),
      ).toBe("64");
      expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    });

    // Clicking Cancel cancels the original runId and clears state on ack.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(api.cancelPodcastAsr).toHaveBeenCalledWith(capturedRunId);

    act(() => {
      rejectRun({ code: "asrCancelled" });
    });

    await waitFor(() => {
      expect(container.querySelector(".podcast-asr-progress-track")).toBeNull();
    });
  });

  it("completes transcription in background, invalidates article cache, and displays transcript upon return", async () => {
    let resolveRun!: () => void;

    vi.mocked(api.transcribePodcastAudio).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRun = () =>
            resolve({
              html: '<section class="podcast-transcript"><p data-start="0">Hello from background ASR</p></section>',
              cues: [
                {
                  startSec: 0,
                  endSec: 5,
                  text: "Hello from background ASR",
                  speaker: null,
                },
              ],
              format: "asr",
            });
        }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    const transcribeBtn = await waitFor(() =>
      screen.getByRole("button", { name: "Transcribe Audio" }),
    );
    fireEvent.click(transcribeBtn);

    await waitFor(() => {
      expect(
        container.querySelector(".podcast-asr-progress-track"),
      ).toBeTruthy();
    });

    // Switch to article B.
    act(() => {
      useUi.setState({ selectedArticleId: 20 });
    });
    await waitFor(() => {
      expect(screen.getByText("Regular Article 20")).toBeTruthy();
    });

    // Backend persists the transcript to episode 10 and resolves the ASR job.
    mocks.articles[10] = makeEpisode(10, {
      extractedHtml:
        '<section class="podcast-transcript"><p class="podcast-cue" data-start="0" data-end="5"><span class="podcast-text">Hello from background ASR</span></p></section>',
    });

    act(() => {
      resolveRun();
    });

    await waitFor(() => {
      expect(usePodcastAsr.getState().transcriptions[10]).toBeUndefined();
      expect(useToasts.getState().toasts.at(-1)?.text).toContain("Episode 10");
    });

    // Return to episode A — the freshly invalidated transcript is displayed.
    act(() => {
      useUi.setState({ selectedArticleId: 10 });
    });

    await waitFor(() => {
      expect(screen.getByText("Hello from background ASR")).toBeTruthy();
    });
  });
});

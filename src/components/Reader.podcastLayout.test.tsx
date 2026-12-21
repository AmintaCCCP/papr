// @vitest-environment jsdom
// @ts-expect-error @types/node is not installed in tsconfig.json
import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { usePlayer } from "../player";
import { usePodcastAsr } from "../podcastAsr";
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { ArticleDetail, PodcastAsrConfig } from "../types";
import Reader from "./Reader";

const stylesCss = readFileSync("src/styles.css", "utf8");

function makeMultiEnclosureEpisode(
  id: number,
  enclosures: ArticleDetail["enclosures"],
  overrides: Partial<ArticleDetail> = {},
): ArticleDetail {
  return {
    id,
    feedId: 10,
    feedTitle: "Deep Dive Podcast",
    sourceType: "podcast",
    title: `Episode ${id}: Consolidating Playback`,
    author: "Host",
    url: `https://podcast.example.com/ep/${id}`,
    contentHtml:
      "<p>00:00 Intro</p><p>05:30 Main topic</p><p>12:00 Wrap-up</p>",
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
    enclosures,
    tags: [],
    articleKind: "standard",
    durationSecs: 3420,
    transcriptUrl: "https://cdn.example.com/ep-1.vtt",
    transcriptType: "text/vtt",
    mergedSources: [],
    ...overrides,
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
    getPodcastAsrConfig: vi.fn(async () => h.asrConfig),
    fetchPodcastTranscript: h.fetchPodcastTranscript,
    fetchPodcastChapters: vi.fn(async () => []),
    getPodcastDownload: vi.fn(async () => null),
    downloadPodcastEpisode: vi.fn(async () => null),
    cancelPodcastDownload: vi.fn(async () => {}),
    deletePodcastDownload: vi.fn(async () => {}),
    transcribePodcastAudio: vi.fn(),
    cancelPodcastAsr: vi.fn(async () => {}),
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

describe("Reader podcast layout & deduplicated playback controls", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    usePlayer.getState().close();
    usePodcastAsr.getState().reset();
    useToasts.getState().clear();
    h.articles.clear();
    h.fetchPodcastTranscript.mockReset();
    useUi.setState({
      selectedArticleId: 301,
      aiOpen: false,
      aiChatOpen: false,
    });
  });

  afterEach(() => {
    cleanup();
    usePlayer.getState().close();
    usePodcastAsr.getState().reset();
    vi.restoreAllMocks();
  });

  it("renders only a single episode-bar and play button even when RSS provides duplicate or alternate audio enclosures", async () => {
    h.articles.set(
      301,
      makeMultiEnclosureEpisode(301, [
        {
          url: "https://cdn.example.com/ep-301.mp3",
          mimeType: "AUDIO/MPEG",
          length: 1234567,
        },
        {
          url: "https://cdn.example.com/ep-301.mp3",
          mimeType: "audio/mpeg",
          length: 1234567,
        },
        {
          url: "https://cdn.example.com/ep-301.m4a",
          mimeType: "audio/mp4",
          length: 987654,
        },
      ]),
    );

    const { container, onToast } = renderReader();

    const playBtn = await screen.findByRole("button", {
      name: /Play episode/i,
    });
    expect(container.querySelectorAll(".episode-bar")).toHaveLength(1);
    expect(container.querySelectorAll(".episode-bar-main")).toHaveLength(1);
    expect(container.querySelectorAll(".episode-bar-nav")).toHaveLength(1);
    expect(container.querySelectorAll("button.episode")).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: /Play episode/i }),
    ).toHaveLength(1);

    // Clicking play loads the primary audio enclosure (with resolved chapters) into the player.
    fireEvent.click(playBtn);
    expect(usePlayer.getState().track).toMatchObject({
      kind: "audio",
      articleId: 301,
      src: "https://cdn.example.com/ep-301.mp3",
      chapters: expect.arrayContaining([
        expect.objectContaining({ startSec: 0, title: "Intro" }),
      ]),
    });

    // Queue, offline Download, and Chapters controls remain accessible inside the single episode-bar.
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    expect(onToast).toHaveBeenCalledWith("Added to Up Next");
    expect(usePlayer.getState().queue).toHaveLength(1);

    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();

    const chaptersBtn = screen.getByRole("button", { name: /Chapters/i });
    fireEvent.click(chaptersBtn);
    expect(screen.getByRole("menu", { name: /Chapters/i })).toBeTruthy();
  });

  it("marks transcript loading buttons aria-busy while fetching official transcript", async () => {
    h.articles.set(
      301,
      makeMultiEnclosureEpisode(301, [
        {
          url: "https://cdn.example.com/ep-301.mp3",
          mimeType: "audio/mpeg",
          length: 1234567,
        },
      ]),
    );

    let resolveFetch!: () => void;
    h.fetchPodcastTranscript.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const { container } = renderReader();

    const transcriptTab = await screen.findByRole("tab", {
      name: "Transcript",
    });
    fireEvent.click(transcriptTab);

    // Empty transcript container sits inside .podcast-transcript-body > .podcast-transcript-shell.
    expect(
      container.querySelector(
        ".podcast-transcript-body .podcast-transcript-shell .podcast-asr-empty",
      ),
    ).toBeTruthy();

    const loadBtns = screen.getAllByRole("button", {
      name: "Load transcript",
    });
    fireEvent.click(loadBtns[loadBtns.length - 1]);

    await waitFor(() => {
      const busyBtns = container.querySelectorAll('button[aria-busy="true"]');
      expect(busyBtns.length).toBeGreaterThanOrEqual(2);
    });

    resolveFetch();
  });

  it("aligns .podcast-asr-empty to the full article column width without narrow max-width centering", () => {
    const emptyBlock =
      stylesCss.match(/\.podcast-asr-empty\s*\{[^}]*\}/)?.[0] ?? "";
    expect(emptyBlock).toContain("width: 100%;");
    expect(emptyBlock).not.toContain("max-width: 560px");
    expect(emptyBlock).not.toContain("margin: 28px auto");

    const primaryBtnBlock =
      stylesCss.match(/\.podcast-asr-btn\.primary\s*\{[^}]*\}/)?.[0] ?? "";
    expect(primaryBtnBlock).toContain("color: var(--on-accent);");
  });
});

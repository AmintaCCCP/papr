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
import "../i18n";
import { usePlayer } from "../player";
import { useUi } from "../store";
import { useTranslationJobs } from "../translation";
import type { ArticleDetail } from "../types";

const mocks = vi.hoisted(() => ({
  article: null as ArticleDetail | null,
  highlights: [
    {
      id: 7,
      articleId: 42,
      quote: "saved highlight",
      prefix: "First sentence with ",
      suffix: " inside.",
      textOffset: 20,
      color: "yellow",
      note: "",
      createdAt: 1_700_000_000,
    },
  ] as unknown[],
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => mocks.article),
    getSetting: vi.fn(async (key: string) => {
      if (key === "translate_target_lang") return "zh";
      if (key === "translate_engine") return "llm";
      return null;
    }),
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
    listFeeds: vi.fn(async () => []),
    articleRuleActions: vi.fn(async () => []),
    listHighlights: vi.fn(async () => mocks.highlights),
    listArticleTopics: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    setArticleTags: vi.fn(async () => {}),
    extractFullText: vi.fn(async () => ""),
    aiSummarize: vi.fn(async () => ""),
    aiTranslate: vi.fn(async () => ""),
    fetchImage: vi.fn(async () => []),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

import Reader from "./Reader";

function makeArticle(overrides: Partial<ArticleDetail> = {}): ArticleDetail {
  return {
    id: 42,
    feedId: 1,
    feedTitle: "Editorial Weekly",
    feedIcon: null,
    guid: "g-42",
    title: "Listening to the Printed Word",
    url: "https://example.com/listening",
    author: "Ada",
    summary: "",
    contentHtml:
      '<p id="p1">First sentence with saved highlight inside.</p><p id="p2">Second sentence ready to jump.</p>',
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
    enclosures: [],
    sourceType: "rss",
    articleKind: "standard",
    digestMeta: null,
    triageScore: null,
    triageStatus: null,
    triageReason: null,
    triageMatchedTag: null,
    ...overrides,
  } as ArticleDetail;
}

describe("Reader Read Aloud integration", () => {
  beforeEach(() => {
    localStorage.clear();
    usePlayer.getState().close();
    useTranslationJobs.setState({ jobs: {} });
    useUi.getState().setPref({ translationDisplayMode: "bilingual" });
    useUi.setState({ selectedArticleId: 42 });
    mocks.highlights = [
      {
        id: 7,
        articleId: 42,
        quote: "saved highlight",
        prefix: "First sentence with ",
        suffix: " inside.",
        textOffset: 20,
        color: "yellow",
        note: "",
        createdAt: 1_700_000_000,
      },
    ];
    mocks.article = makeArticle();
  });

  afterEach(() => {
    cleanup();
    usePlayer.getState().close();
    vi.restoreAllMocks();
  });

  it("exposes Read Aloud inside the Reader more menu, starts TTS without mutating marks, and supports click-to-jump", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    const moreBtn = await waitFor(() =>
      screen.getByTestId("reader-more-menu-btn"),
    );
    await waitFor(() => {
      expect(container.querySelectorAll("mark[data-hl='7']").length).toBe(1);
    });
    // Core reading buttons remain directly on the 48px toolbar.
    expect(screen.getByRole("button", { name: "Star (S)" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Translate article" }),
    ).toBeTruthy();
    expect(moreBtn.closest(".reader-toolbar")).toBeTruthy();

    // Start Read Aloud from the More menu.
    fireEvent.click(moreBtn);
    const readAloudBtn = screen.getByRole("menuitem", { name: "Read aloud" });
    fireEvent.click(readAloudBtn);

    const state = usePlayer.getState();
    expect(state.track?.kind).toBe("tts");
    expect(state.playing).toBe(true);
    if (state.track?.kind === "tts") {
      expect(state.track.sentences).toEqual([
        "First sentence with saved highlight inside.",
        "Second sentence ready to jump.",
      ]);
    }

    // Existing mark[data-hl] stays intact and un-nested.
    const marks = container.querySelectorAll("mark[data-hl='7']");
    expect(marks.length).toBe(1);
    expect(marks[0].textContent).toBe("saved highlight");

    // Clicking the second paragraph jumps playback to sentence index 1.
    const p2 = container.querySelector("#p2") as HTMLElement;
    await act(async () => {
      fireEvent.click(p2);
    });
    expect(usePlayer.getState().sentenceIndex).toBe(1);
    expect(usePlayer.getState().playing).toBe(true);
  });

  it("speaks only .papr-bilingual-tr blocks under targetLang in bilingual articles and aligns click-to-jump", async () => {
    mocks.highlights = [];
    mocks.article = makeArticle({
      contentHtml:
        "<p>First English paragraph.</p><p>Second English paragraph.</p>",
      translatedHtml: "<p>第一段中文。</p><p>第二段中文。</p>",
      translatedLang: "zh",
      translatedTitle: "中文标题",
      translatedBlocks: [
        { key: "b0", html: "<p>第一段中文。</p>" },
        { key: "b1", html: "<p>第二段中文。</p>" },
      ],
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector(".tr-seg")).not.toBeNull();
    });
    const segButtons = Array.from(container.querySelectorAll(".tr-seg button"));
    fireEvent.click(segButtons[1]); // Bilingual

    await waitFor(() => {
      expect(container.querySelectorAll(".papr-bilingual-tr").length).toBe(2);
    });

    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Read aloud" }));

    const state = usePlayer.getState();
    expect(state.track?.kind).toBe("tts");
    expect(state.playing).toBe(true);
    if (state.track?.kind === "tts") {
      expect(state.track.lang).toBe("zh");
      expect(state.track.sentences).toEqual(["第一段中文。", "第二段中文。"]);
    }

    // Click the second translated block -> jumps to sentence index 1.
    const trBlocks = container.querySelectorAll(".papr-bilingual-tr");
    await act(async () => {
      fireEvent.click(trBlocks[1]);
    });
    expect(usePlayer.getState().sentenceIndex).toBe(1);
  });

  it("speaks only translated tweet blocks under targetLang in bilingual tweet cards", async () => {
    mocks.highlights = [];
    mocks.article = makeArticle({
      contentHtml:
        '<div class="x-tweet"><div class="x-tweet-head"><span class="x-author"><strong>Jack</strong><span class="x-handle">@jack</span></span></div><div class="x-tweet-body">Hello from X.</div></div>',
      translatedHtml:
        '<div class="x-tweet"><div class="x-tweet-head"><span class="x-author"><strong>Jack</strong><span class="x-handle">@jack</span></span></div><div class="x-tweet-body">来自 X 的问候。</div></div>',
      translatedLang: "zh",
      translatedBlocks: [{ key: "t0", html: "来自 X 的问候。" }],
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector(".tr-seg")).not.toBeNull();
    });
    const segButtons = Array.from(container.querySelectorAll(".tr-seg button"));
    fireEvent.click(segButtons[1]); // Bilingual

    await waitFor(() => {
      expect(
        container.querySelector(".papr-bilingual-tweet-tr"),
      ).not.toBeNull();
    });

    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Read aloud" }));
    const state = usePlayer.getState();
    expect(state.track?.kind).toBe("tts");
    if (state.track?.kind === "tts") {
      expect(state.track.lang).toBe("zh");
      expect(state.track.sentences).toEqual(["来自 X 的问候。"]);
    }
  });

  it("falls back to source text with lang undefined when bilingual mode is active before blocks arrive", async () => {
    mocks.highlights = [];
    mocks.article = makeArticle({
      contentHtml: "<p>Original source sentence.</p>",
      translatedHtml: null,
      translatedLang: null,
      translatedBlocks: [],
    });
    useTranslationJobs.setState({
      jobs: {
        42: {
          status: "translating",
          done: 0,
          total: 2,
          html: "",
          blocks: {},
          title: "",
          lang: "zh",
          engine: "llm",
          token: 1,
        },
      },
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector(".tr-seg")).not.toBeNull();
    });
    const segButtons = Array.from(container.querySelectorAll(".tr-seg button"));
    fireEvent.click(segButtons[1]); // Bilingual while streaming with no blocks yet

    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Read aloud" }));
    const state = usePlayer.getState();
    expect(state.track?.kind).toBe("tts");
    if (state.track?.kind === "tts") {
      expect(state.track.lang).toBeUndefined();
      expect(state.track.sentences).toEqual(["Original source sentence."]);
    }
  });

  it("stops stale TTS when switching between Original, Bilingual, Translation, and Extracted Full Text", async () => {
    mocks.highlights = [];
    mocks.article = makeArticle({
      contentHtml: "<p>Original summary sentence.</p>",
      extractedHtml: "<p>Extracted full text sentence.</p>",
      translatedHtml: "<p>纯译文句子。</p>",
      translatedLang: "zh",
      translatedBlocks: [{ key: "b0", html: "<p>双语译文句子。</p>" }],
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector(".tr-seg")).not.toBeNull();
    });

    // Start TTS in Original view.
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Read aloud" }));
    expect(usePlayer.getState().track?.kind).toBe("tts");
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    expect(
      screen
        .getByRole("menuitem", { name: "Pause read aloud" })
        .classList.contains("on"),
    ).toBe(true);
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));

    // Switch Original -> Bilingual -> stops stale TTS and resets menu item.
    const segButtons = Array.from(container.querySelectorAll(".tr-seg button"));
    fireEvent.click(segButtons[1]);
    await waitFor(() => {
      expect(usePlayer.getState().track).toBeNull();
      expect(usePlayer.getState().playing).toBe(false);
    });
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    expect(
      screen
        .getByRole("menuitem", { name: "Read aloud" })
        .classList.contains("on"),
    ).toBe(false);

    // Start TTS in Bilingual, then switch to Translation -> stops stale TTS.
    fireEvent.click(screen.getByRole("menuitem", { name: "Read aloud" }));
    expect(usePlayer.getState().track?.kind).toBe("tts");
    fireEvent.click(segButtons[2]);
    await waitFor(() => {
      expect(usePlayer.getState().track).toBeNull();
    });

    // Start TTS in Translation, then switch to Original -> stops stale TTS.
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Read aloud" }));
    expect(usePlayer.getState().track?.kind).toBe("tts");
    fireEvent.click(segButtons[0]);
    await waitFor(() => {
      expect(usePlayer.getState().track).toBeNull();
    });

    // Start TTS in Original, then toggle Extracted Full Text -> stops stale TTS.
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Read aloud" }));
    expect(usePlayer.getState().track?.kind).toBe("tts");
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Toggle full text / summary" }),
    );
    await waitFor(() => {
      expect(usePlayer.getState().track).toBeNull();
    });
  });

  it("leaves podcast audio and other articles' TTS uninterrupted when switching views", async () => {
    mocks.highlights = [];
    mocks.article = makeArticle({
      contentHtml: "<p>Original body.</p>",
      translatedHtml: "<p>译文正文。</p>",
      translatedLang: "zh",
      translatedBlocks: [{ key: "b0", html: "<p>译文正文。</p>" }],
    });

    // 1. Podcast audio on the same article stays active across view switches.
    usePlayer.getState().play({
      kind: "audio",
      articleId: 42,
      title: "Episode 1",
      feedTitle: "Podcast",
      src: "https://example.com/ep1.mp3",
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector(".tr-seg")).not.toBeNull();
    });
    const segButtons = Array.from(container.querySelectorAll(".tr-seg button"));
    fireEvent.click(segButtons[1]); // Bilingual
    expect(usePlayer.getState().track?.kind).toBe("audio");
    expect(usePlayer.getState().playing).toBe(true);

    // 2. TTS belonging to a different article stays active across view switches.
    act(() => {
      usePlayer.getState().play({
        kind: "tts",
        articleId: 999,
        title: "Other Article",
        feedTitle: "Other Feed",
        sentences: ["Other sentence."],
        bodyVersion: "<p>Other sentence.</p>",
      });
    });
    fireEvent.click(segButtons[2]); // Translation
    expect(usePlayer.getState().track?.kind).toBe("tts");
    expect(usePlayer.getState().track?.articleId).toBe(999);
    expect(usePlayer.getState().playing).toBe(true);
  });
});

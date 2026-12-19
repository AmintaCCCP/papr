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
import type { ArticleDetail } from "../types";

const mocks = vi.hoisted(() => ({
  article: null as ArticleDetail | null,
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => mocks.article),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
    listFeeds: vi.fn(async () => []),
    articleRuleActions: vi.fn(async () => []),
    listHighlights: vi.fn(async () => [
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
    ]),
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
    useUi.setState({ selectedArticleId: 42 });
    mocks.article = makeArticle();
  });

  afterEach(() => {
    cleanup();
    usePlayer.getState().close();
    vi.restoreAllMocks();
  });

  it("renders a direct top-level Read Aloud toolbar button, starts TTS without mutating marks, and supports click-to-jump", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    const readAloudBtn = await waitFor(() =>
      screen.getByRole("button", { name: "Read aloud" }),
    );
    await waitFor(() => {
      expect(container.querySelectorAll("mark[data-hl='7']").length).toBe(1);
    });
    // All existing top-level toolbar buttons remain direct buttons.
    expect(screen.getByRole("button", { name: "Star (S)" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Translate article" }),
    ).toBeTruthy();
    expect(readAloudBtn.closest(".reader-toolbar")).toBeTruthy();

    // Start Read Aloud.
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
});

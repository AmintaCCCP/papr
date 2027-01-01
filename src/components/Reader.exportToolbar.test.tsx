// @vitest-environment jsdom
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
import * as exportDoc from "../lib/exportDocument";
import * as save from "../lib/save";
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { ArticleDetail, PodcastTranscriptCue } from "../types";
import AIChatPanel from "./AIChatPanel";
import HighlightsView from "./HighlightsView";
import PodcastStudyPanel from "./PodcastStudyPanel";
import PodcastTranscriptView from "./PodcastTranscriptView";
import Reader from "./Reader";

const h = vi.hoisted(() => ({
  integrationsSetting: JSON.stringify({
    useAiSummary: false,
    builtins: {
      eagle: { enabled: true },
      readwise: { enabled: true, token: "rw_token_123" },
    },
    customs: [],
  }),
  article: {
    id: 77,
    feedId: 1,
    feedTitle: "Editorial Feed",
    sourceType: "rss" as const,
    title: "Export Parity Article",
    author: "Ada",
    url: "https://example.com/export-parity",
    contentHtml:
      "<p>Hello world from Papr.</p><pre><code>let n = 1;</code></pre>",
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
    podcastGuide: "## Episode Guide\n\nKey ideas here.",
    podcastDeepRead: "## Deep Read\n\nThorough analysis.",
    enclosures: [],
    tags: [],
    articleKind: "standard" as const,
    mergedSources: [],
  } as ArticleDetail,
  highlights: [
    {
      id: 9,
      articleId: 77,
      quote: "Quiet typography lets ideas breathe.",
      prefix: "",
      suffix: "",
      textOffset: 0,
      color: "yellow",
      note: "Remember this",
      createdAt: "2026-12-20T00:00:00Z",
      articleTitle: "Export Parity Article",
      articleUrl: "https://example.com/export-parity",
      feedId: 1,
      feedTitle: "Editorial Feed",
      publishedAt: "2026-12-20T00:00:00Z",
    },
  ],
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => [
      {
        id: 1,
        feedUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        title: "Editorial Feed",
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
    listFolders: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    listAllHighlights: vi.fn(async () => h.highlights),
    getSetting: vi.fn(async (key: string) =>
      key === "integrations" ? h.integrationsSetting : null,
    ),
    getRuleActions: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    generateArticleInfoCard: vi.fn(async () => ({
      topMeta: "EDITORIAL · RSS",
      title: "Export Parity Article",
      titleAccent: null,
      lead: "Summary lead.",
      columns: [
        { index: "01", label: "One", body: "Body one" },
        { index: "02", label: "Two", body: "Body two" },
        { index: "03", label: "Three", body: "Body three" },
      ],
      metrics: [
        { label: "M1", value: "1" },
        { label: "M2", value: "2" },
        { label: "M3", value: "3" },
        { label: "M4", value: "4" },
      ],
      specs: [
        { label: "S1", value: "A" },
        { label: "S2", value: "B" },
      ],
      claim: "Main claim.",
      closer: "Closing note.",
      sourceUrl: "https://example.com/export-parity",
    })),
    aiChatAbort: vi.fn(async () => {}),
    aiChatListSessions: vi.fn(async () => [
      {
        id: "sess-1",
        title: "Architecture Q&A",
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      },
    ]),
    aiChatGetMessages: vi.fn(async () => [
      {
        id: 1,
        sessionId: "sess-1",
        role: "user",
        content: "What are the key takeaways?",
        contextsJson: null,
        toolsJson: null,
        createdAt: "2026-12-20T00:00:00Z",
      },
      {
        id: 2,
        sessionId: "sess-1",
        role: "assistant",
        content: "Here are the **key takeaways**.",
        contextsJson: null,
        toolsJson: null,
        createdAt: "2026-12-20T00:00:01Z",
      },
    ]),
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
};

function makeQc() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

describe("Reader export toolbar, study panels, transcript, AI chat, and HighlightsView poster trigger", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    useUi.setState({ selectedArticleId: 77, aiActiveSessionId: "sess-1" });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps all existing desktop toolbar buttons and enabled integration buttons visible alongside Export PDF & Markdown", async () => {
    const pdfSpy = vi
      .spyOn(exportDoc, "exportDocumentAsPdf")
      .mockResolvedValue("saved");
    const mdSpy = vi
      .spyOn(save, "exportArticleMarkdown")
      .mockResolvedValue(true);

    render(
      <QueryClientProvider client={makeQc()}>
        <Reader onToast={vi.fn()} />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("reader-more-menu-btn")).toBeTruthy(),
    );

    // Core reading actions remain directly visible on the 48px toolbar
    expect(screen.getByRole("button", { name: /Star/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Read later/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Tags/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /AI summary/i })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /AI chat about this article/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Reading appearance/i }),
    ).toBeTruthy();

    // Enabled integrations stay visible as top-level toolbar buttons
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Eagle/i })).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: /Readwise/i })).toBeTruthy();

    // Open More menu -> Secondary reading actions & Export PDF / Markdown
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    expect(
      screen.getByRole("menuitem", { name: /Article AI Info Card/i }),
    ).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Share/i })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Read aloud/i })).toBeTruthy();
    expect(
      screen.getByRole("menuitem", { name: /Open in browser/i }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Export PDF" }));
    await waitFor(() => expect(pdfSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Export Markdown" }));
    await waitFor(() => expect(mdSpy).toHaveBeenCalledWith(77, false));
  });

  it("exposes Export Markdown and Export PDF on PodcastStudyPanel for both Guide and Deep Read", async () => {
    const pdfSpy = vi
      .spyOn(exportDoc, "exportDocumentAsPdf")
      .mockResolvedValue("saved");
    const saveTextSpy = vi.spyOn(save, "saveTextFile").mockResolvedValue(true);

    const { rerender } = render(
      <QueryClientProvider client={makeQc()}>
        <PodcastStudyPanel
          kind="guide"
          article={h.article}
          audioTrack={null}
          showInlineTimestamps={true}
        />
      </QueryClientProvider>,
    );

    // Episode Guide now has both Export Markdown and Export PDF
    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    await waitFor(() => expect(saveTextSpy).toHaveBeenCalledTimes(1));
    expect(saveTextSpy.mock.calls[0][1]).toContain("-guide.md");

    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(pdfSpy).toHaveBeenCalledTimes(1));

    rerender(
      <QueryClientProvider client={makeQc()}>
        <PodcastStudyPanel
          kind="deepread"
          article={h.article}
          audioTrack={null}
          showInlineTimestamps={true}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(pdfSpy).toHaveBeenCalledTimes(2));
  });

  it("exposes Export Markdown and Export PDF on PodcastTranscriptView", async () => {
    const pdfSpy = vi
      .spyOn(exportDoc, "exportDocumentAsPdf")
      .mockResolvedValue("saved");
    const saveTextSpy = vi.spyOn(save, "saveTextFile").mockResolvedValue(true);
    const cues: PodcastTranscriptCue[] = [
      { startSec: 0, endSec: 5, speaker: "Host", text: "Hello listeners" },
    ];
    const scrollRef = { current: null };

    render(
      <PodcastTranscriptView
        articleId={77}
        articleTitle="Export Parity Article"
        cues={cues}
        audioTrack={null}
        translationMode="original"
        translatedBlocks={{}}
        scrollContainerRef={scrollRef}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    await waitFor(() => expect(saveTextSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(pdfSpy).toHaveBeenCalledTimes(1));
  });

  it("exposes Export Markdown and Export PDF in AIChatPanel header when messages exist", async () => {
    const pdfSpy = vi
      .spyOn(exportDoc, "exportDocumentAsPdf")
      .mockResolvedValue("saved");
    const saveTextSpy = vi.spyOn(save, "saveTextFile").mockResolvedValue(true);

    render(
      <QueryClientProvider client={makeQc()}>
        <AIChatPanel open={true} onClose={vi.fn()} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /History/i }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Architecture Q&A" }),
      ).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Architecture Q&A" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Export PDF" })).toBeTruthy(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    await waitFor(() => expect(saveTextSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(pdfSpy).toHaveBeenCalledTimes(1));
  });

  it("opens QuotePosterModal from a HighlightsView row", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arcTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn((t: string) => ({ width: t.length * 8 })),
    } as unknown as CanvasRenderingContext2D);

    render(
      <QueryClientProvider client={makeQc()}>
        <HighlightsView onToast={vi.fn()} />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Quote Poster" })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Quote Poster" }));
    expect(
      screen.getByRole("dialog", { name: "Quote Poster Studio" }),
    ).toBeTruthy();
  });

  it("opens ArticleInfoCardModal from Reader, ignores drag-out clicks, and closes on backdrop click and Escape", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn((t: string) => ({ width: t.length * 8 })),
    } as unknown as CanvasRenderingContext2D);

    render(
      <QueryClientProvider client={makeQc()}>
        <Reader onToast={vi.fn()} />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("reader-more-menu-btn")).toBeTruthy(),
    );

    // Open modal from More menu
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Article AI Info Card/i }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Article AI Info Card",
    });
    const backdrop = dialog.parentElement as HTMLElement;

    // Drag-out (mousedown inside dialog, mouseup/click on backdrop) stays open
    fireEvent.mouseDown(dialog);
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
    expect(
      screen.getByRole("dialog", { name: "Article AI Info Card" }),
    ).toBeTruthy();

    // Full backdrop click (both mousedown & mouseup on backdrop) closes modal
    fireEvent.mouseDown(backdrop);
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Article AI Info Card" }),
      ).toBe(null),
    );

    // Re-open and close via LIFO Escape stack
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Article AI Info Card/i }),
    );
    await screen.findByRole("dialog", { name: "Article AI Info Card" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Article AI Info Card" }),
      ).toBe(null),
    );
  });
});

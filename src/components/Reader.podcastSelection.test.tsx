// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import { useTranslationJobs } from "../translation";
import type { ArticleDetail, Highlight } from "../types";
import Reader from "./Reader";

const h = vi.hoisted(() => {
  const podcastArticle: ArticleDetail = {
    id: 501,
    feedId: 10,
    feedTitle: "Craft Podcast",
    sourceType: "podcast",
    title: "Calm Tools for Deep Thinking",
    author: "Host Name",
    url: "https://example.com/podcast/501",
    contentHtml:
      "<p>Show notes with a memorable summary sentence for highlighting.</p>",
    extractedHtml:
      '<section class="podcast-transcript"><p class="podcast-cue" data-start="5025" data-end="5035"><span class="podcast-speaker">Host</span><span class="podcast-text">Crafted execution means zero overlapping toolbars.</span></p></section>',
    imageUrl: null,
    publishedAt: "2026-12-15T10:00:00Z",
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    translatedBlocks: [],
    enclosures: [
      {
        url: "https://example.com/podcast/501.mp3",
        mimeType: "audio/mpeg",
        length: 1024000,
      },
    ],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
    triage: null,
    durationSecs: 3600,
    transcriptUrl: "https://example.com/podcast/501.vtt",
    transcriptType: "text/vtt",
    podcastGuide: "## Episode Guide\n\nKey ideas from the conversation.",
    podcastDeepRead:
      "Deep Read analysis paragraph with [01:23:45] timestamped discussion about quiet craft.",
  };

  const podcastFeed = {
    id: 10,
    feedUrl: "https://example.com/podcast/feed.xml",
    siteUrl: null,
    title: "Craft Podcast",
    description: null,
    faviconUrl: null,
    folderId: null,
    sourceType: "podcast" as const,
    lastFetchedAt: null,
    fetchError: null,
    unreadCount: 1,
    refreshIntervalMin: null,
    autoTranslate: false,
    openMode: null as "reader" | "extracted" | "web" | null,
  };

  return {
    article: podcastArticle,
    feed: podcastFeed,
    highlights: [] as Highlight[],
    transcriptCues: [
      {
        startSec: 5025,
        endSec: 5035,
        speaker: "Host",
        text: "Crafted execution means zero overlapping toolbars.",
      },
    ],
    createHighlight: vi.fn(async () => 99),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => [h.feed]),
    getSetting: vi.fn(async () => null),
    getRuleActions: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => h.highlights),
    createHighlight: h.createHighlight,
    getRelatedArticles: vi.fn(async () => []),
    getPodcastTranscript: vi.fn(async () => h.transcriptCues),
    getAsrStatus: vi.fn(async () => ({
      engine: "none",
      configured: false,
      running: false,
    })),
    openPageView: vi.fn(async () => {}),
    closePageView: vi.fn(async () => {}),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function renderReader() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <Reader onToast={vi.fn()} />
    </QueryClientProvider>,
  );
}

function selectTextNode(node: Node, start = 0, end?: number) {
  const textLen = (node.textContent ?? "").length;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end ?? textLen);
  range.getBoundingClientRect = () =>
    ({
      left: 160,
      top: 220,
      width: 110,
      height: 18,
      right: 270,
      bottom: 238,
      x: 160,
      y: 220,
      toJSON: () => ({}),
    }) as DOMRect;
  const sel = window.getSelection();
  if (!sel) throw new Error("selection unavailable");
  sel.removeAllRanges();
  sel.addRange(range);
}

describe("Reader podcast tab selection scoping", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    h.highlights = [
      {
        id: 701,
        articleId: 501,
        quote: "memorable summary",
        prefix: "Show notes with a ",
        suffix: " sentence for highlighting.",
        textOffset: 18,
        color: "yellow",
        note: "Existing note",
        createdAt: "2026-12-20T00:00:00Z",
      },
    ];
    h.createHighlight.mockReset().mockResolvedValue(99);
    useTranslationJobs.setState({ jobs: {} });
    useUi.setState((state) => ({
      selectedArticleId: 501,
      pendingHighlightScroll: null,
      highlightsRevision: 0,
      prefs: {
        ...state.prefs,
        podcastStudyTabsEnabled: true,
        podcastDefaultTab: "transcript",
      },
    }));
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    cleanup();
  });

  it("shows only PodcastSelectionBar in Transcript and Deep Read, and restores HighlightLayer when switching to Show Notes", async () => {
    const { container, getByRole } = renderReader();

    // Opens directly on Transcript via prefs.podcastDefaultTab
    const cueText = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".podcast-cue-text");
      if (!el) throw new Error("transcript cue not mounted");
      return el;
    });

    const transcriptShell = container.querySelector<HTMLElement>(
      ".podcast-transcript-shell",
    );
    if (!transcriptShell || !cueText.firstChild) {
      throw new Error("missing transcript nodes");
    }

    selectTextNode(cueText.firstChild, 0, 17);
    await act(async () => {
      fireEvent.mouseUp(transcriptShell);
      await new Promise((r) => window.setTimeout(r, 15));
    });

    await waitFor(() => {
      expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();
    });
    expect(container.querySelector(".hl-toolbar")).toBeNull();

    // Switch to Deep Read tab and select text -> only PodcastSelectionBar mounts
    window.getSelection()?.removeAllRanges();
    fireEvent.click(
      getByRole("tab", { name: i18n.t("reader.podcastDeepRead") }),
    );

    const deepReadProse = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        ".podcast-study-prose.is-deepread p",
      );
      if (!el) throw new Error("deepread prose not mounted");
      return el;
    });
    const studyPanel = container.querySelector<HTMLElement>(
      ".podcast-study-panel",
    );
    if (!studyPanel || !deepReadProse.firstChild) {
      throw new Error("missing deep read nodes");
    }

    selectTextNode(deepReadProse.firstChild, 0, 18);
    await act(async () => {
      fireEvent.mouseUp(studyPanel);
      await new Promise((r) => window.setTimeout(r, 15));
    });

    await waitFor(() => {
      expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();
    });
    expect(container.querySelector(".hl-toolbar")).toBeNull();

    // Switch to Show Notes -> existing <mark> renders, clicking opens popover, selection opens .hl-toolbar
    window.getSelection()?.removeAllRanges();
    fireEvent.click(
      getByRole("tab", { name: i18n.t("reader.podcastShowNotes") }),
    );

    const mark = await waitFor(() => {
      const m = container.querySelector<HTMLElement>('mark[data-hl="701"]');
      if (!m) throw new Error("existing Show Notes mark not rendered");
      return m;
    });

    await act(async () => {
      fireEvent.click(mark);
    });
    await waitFor(() => {
      expect(container.querySelector(".hl-popover")).toBeTruthy();
    });

    const showNotesBody = container.querySelector<HTMLElement>(".article-body");
    const showNotesPara = showNotesBody?.querySelector("p");
    if (!showNotesBody || !showNotesPara?.firstChild) {
      throw new Error("missing show notes body");
    }
    selectTextNode(showNotesPara.firstChild, 0, 10);
    await act(async () => {
      fireEvent.mouseUp(showNotesBody);
      await new Promise((r) => window.setTimeout(r, 15));
    });

    await waitFor(() => {
      expect(container.querySelector(".hl-toolbar")).toBeTruthy();
    });
    expect(container.querySelector(".podcast-selection-bar")).toBeNull();

    // Clicking a swatch creates a highlight
    const swatch = container.querySelector<HTMLButtonElement>(".hl-swatch");
    if (!swatch) throw new Error("missing highlight swatch");
    await act(async () => {
      fireEvent.click(swatch);
    });
    await waitFor(() => {
      expect(h.createHighlight).toHaveBeenCalledTimes(1);
    });
  });

  it("preserves Show Notes highlights and selection after switching Show Notes -> Transcript -> Show Notes", async () => {
    useUi.setState((state) => ({
      prefs: {
        ...state.prefs,
        podcastDefaultTab: "shownotes",
      },
    }));

    const { container, getByRole } = renderReader();

    // Initially on Show Notes
    await waitFor(() => {
      expect(container.querySelector('mark[data-hl="701"]')).toBeTruthy();
    });

    // Switch to Transcript
    fireEvent.click(
      getByRole("tab", { name: i18n.t("reader.podcastTranscript") }),
    );
    await waitFor(() => {
      expect(container.querySelector(".podcast-transcript-shell")).toBeTruthy();
    });
    expect(container.querySelector('mark[data-hl="701"]')).toBeNull();

    // Switch back to Show Notes
    fireEvent.click(
      getByRole("tab", { name: i18n.t("reader.podcastShowNotes") }),
    );
    await waitFor(() => {
      expect(container.querySelector('mark[data-hl="701"]')).toBeTruthy();
    });

    // Selecting text in Show Notes still opens .hl-toolbar
    const showNotesBody = container.querySelector<HTMLElement>(".article-body");
    const showNotesPara = showNotesBody?.querySelector("p");
    if (!showNotesBody || !showNotesPara?.firstChild) {
      throw new Error("missing show notes body");
    }
    selectTextNode(showNotesPara.firstChild, 0, 10);
    await act(async () => {
      fireEvent.mouseUp(showNotesBody);
      await new Promise((r) => window.setTimeout(r, 15));
    });

    await waitFor(() => {
      expect(container.querySelector(".hl-toolbar")).toBeTruthy();
    });
  });
});

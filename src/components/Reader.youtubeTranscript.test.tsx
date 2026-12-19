// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { useUi } from "../store";
import Reader from "./Reader";

const h = vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }

  const transcriptHtml =
    '<section class="yt-transcript">' +
    '<p class="yt-cue"><button type="button" class="yt-ts" data-yt-start="0">0:00</button> <span class="yt-cue-text">Introductory remarks.</span></p>' +
    '<p class="yt-cue"><button type="button" class="yt-ts" data-yt-start="42">0:42</button> <span class="yt-cue-text">Deep dive into Rust captions.</span></p>' +
    "</section>";

  const youtubeArticleWithTranscript = {
    id: 501,
    feedId: 10,
    feedTitle: "Systems Talks",
    sourceType: "youtube" as const,
    title: "Native Rust Caption Extraction",
    author: "Speaker",
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    contentHtml: "<p>Short RSS description.</p>",
    extractedHtml: transcriptHtml,
    imageUrl: null,
    publishedAt: null,
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "standard" as const,
    mergedSources: [],
  };

  return {
    youtubeArticleWithTranscript,
    getArticle: vi.fn(),
    extractFulltext: vi.fn(),
    openUrl: vi.fn(async () => {}),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: h.getArticle,
    extractFulltext: h.extractFulltext,
    listFeeds: vi.fn(async () => []),
    getSetting: vi.fn(async () => null),
    getRuleActions: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    markRead: vi.fn(async () => {}),
    listArticles: vi.fn(async () => []),
    articleIndex: vi.fn(async () => null),
    setSetting: vi.fn(async () => {}),
    getRelatedArticles: vi.fn(async () => []),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));

Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const renderWithQc = (ui: React.ReactElement) => {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
};

describe("Reader YouTube jump-to-time transcript", () => {
  afterEach(cleanup);

  beforeEach(() => {
    h.getArticle.mockReset();
    h.extractFulltext.mockReset();
    h.openUrl.mockClear();
    useUi.setState({
      query: { kind: "all" },
      queryLabel: "All Articles",
      selectedArticleId: null,
      unreadOnly: false,
      readerBackStack: [],
      pendingRestoreScrollTop: null,
    });
  });

  it("renders a privacy-enhanced enablejsapi iframe and seeks via postMessage on timestamp click", async () => {
    h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
    useUi.setState({ selectedArticleId: 501 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const iframe = await waitFor(() => {
      const el = container.querySelector("iframe.reader-yt-frame");
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });

    expect(iframe.getAttribute("src")).toBe(
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0",
    );

    const postMessage = vi.fn();
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: { postMessage },
    });

    const toggleBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle transcript / description"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(toggleBtn);

    const tsBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        'button[data-yt-start="42"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    fireEvent.click(tsBtn);

    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({
        event: "command",
        func: "seekTo",
        args: [42, true],
      }),
      "https://www.youtube-nocookie.com",
    );
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({
        event: "command",
        func: "playVideo",
        args: [],
      }),
      "https://www.youtube-nocookie.com",
    );

    // Iframe src stays untouched (no reload), and the clicked cue becomes active.
    expect(iframe.getAttribute("src")).toBe(
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0",
    );
    await waitFor(() => {
      const activeBtn = container.querySelector<HTMLButtonElement>(
        'button[data-yt-start="42"]',
      );
      expect(activeBtn?.classList.contains("is-active")).toBe(true);
      expect(
        activeBtn?.closest(".yt-cue")?.classList.contains("is-active"),
      ).toBe(true);
    });
    expect(h.openUrl).not.toHaveBeenCalled();
  });

  it("extracts a YouTube transcript in one click and seeks on cue click", async () => {
    const unextracted = {
      ...h.youtubeArticleWithTranscript,
      id: 502,
      extractedHtml: null,
    };
    let extracted = false;
    h.getArticle.mockImplementation(async () =>
      extracted ? { ...h.youtubeArticleWithTranscript, id: 502 } : unextracted,
    );
    h.extractFulltext.mockImplementation(async () => {
      extracted = true;
      return h.youtubeArticleWithTranscript.extractedHtml;
    });
    useUi.setState({ selectedArticleId: 502 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const extractBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Extract transcript"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(extractBtn);

    const tsBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        'button[data-yt-start="0"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    expect(h.extractFulltext).toHaveBeenCalledWith(502);

    const iframe = container.querySelector(
      "iframe.reader-yt-frame",
    ) as HTMLIFrameElement;
    const postMessage = vi.fn();
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: { postMessage },
    });

    fireEvent.click(tsBtn);
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({
        event: "command",
        func: "seekTo",
        args: [0, true],
      }),
      "https://www.youtube-nocookie.com",
    );
  });
});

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
import "../i18n";
import { useUi } from "../store";
import Reader from "./Reader";

const h = vi.hoisted(() => {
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
    getYoutubeEmbedOrigin: vi.fn(),
    openUrl: vi.fn(async () => {}),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: h.getArticle,
    extractFulltext: h.extractFulltext,
    getYoutubeEmbedOrigin: h.getYoutubeEmbedOrigin,
    listFeeds: vi.fn(async () => []),
    getSetting: vi.fn(async () => null),
    getRuleActions: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    markRead: vi.fn(async () => {}),
    listArticles: vi.fn(async () => []),
    articleIndex: vi.fn(async () => null),
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
    getRelatedArticles: vi.fn(async () => []),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

type MockIoCallback = (entries: IntersectionObserverEntry[]) => void;

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  callback: MockIoCallback;
  observed: Element[] = [];
  constructor(cb: MockIoCallback) {
    this.callback = cb;
    MockIntersectionObserver.instances.push(this);
  }
  observe(el: Element) {
    this.observed.push(el);
  }
  unobserve() {}
  disconnect() {
    this.observed = [];
  }
  trigger(isIntersecting: boolean, bottom = isIntersecting ? 100 : -40) {
    const target = this.observed[0];
    if (!target) return;
    this.callback([
      {
        target,
        isIntersecting,
        boundingClientRect: {
          top: bottom - 300,
          bottom,
          left: 0,
          right: 600,
          width: 600,
          height: 300,
          x: 0,
          y: bottom - 300,
          toJSON: () => ({}),
        },
        rootBounds: {
          top: 0,
          bottom: 800,
          left: 0,
          right: 800,
          width: 800,
          height: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        },
        intersectionRect: {} as DOMRectReadOnly,
        intersectionRatio: isIntersecting ? 1 : 0,
        time: 0,
      } as IntersectionObserverEntry,
    ]);
  }
}

const renderWithQc = (ui: React.ReactElement) => {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
};

describe("Reader YouTube jump-to-time transcript", () => {
  afterEach(() => {
    cleanup();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    MockIntersectionObserver.instances = [];
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1024,
    });
  });

  beforeEach(() => {
    MockIntersectionObserver.instances = [];
    globalThis.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1280,
    });
    h.getArticle.mockReset();
    h.extractFulltext.mockReset();
    h.getYoutubeEmbedOrigin.mockReset();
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

  it("loads transcript from the inline bar with loading state and toggles description in sync with toolbar", async () => {
    const unextracted = {
      ...h.youtubeArticleWithTranscript,
      id: 503,
      extractedHtml: null,
    };
    let extracted = false;
    let resolveExtract: ((val: string) => void) | null = null;
    h.getArticle.mockImplementation(async () =>
      extracted ? { ...h.youtubeArticleWithTranscript, id: 503 } : unextracted,
    );
    h.extractFulltext.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveExtract = (val: string) => {
            extracted = true;
            resolve(val);
          };
        }),
    );
    useUi.setState({ selectedArticleId: 503 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    // Inline bar renders directly below .reader-yt-slot in idle state.
    const loadBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-action",
      );
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toBe("Load transcript");
      return btn as HTMLButtonElement;
    });
    const slot = container.querySelector(".reader-yt-slot");
    expect(slot?.nextElementSibling?.classList.contains("reader-yt-bar")).toBe(
      true,
    );

    // Click Load transcript -> enters loading state with disabled + aria-busy.
    fireEvent.click(loadBtn);
    await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-action",
      );
      expect(btn?.disabled).toBe(true);
      expect(btn?.getAttribute("aria-busy")).toBe("true");
      expect(btn?.textContent).toBe("Loading transcript…");
    });
    expect(h.extractFulltext).toHaveBeenCalledWith(503);

    // Resolve extraction -> bar switches to Showing transcript / Show description.
    await act(async () => {
      resolveExtract?.(h.youtubeArticleWithTranscript.extractedHtml);
    });
    await waitFor(() => {
      const bar = container.querySelector(".reader-yt-bar");
      expect(bar?.getAttribute("data-state")).toBe("showing");
      expect(bar?.textContent).toContain("Showing transcript");
      const status = bar?.querySelector(".reader-yt-bar-status");
      expect(status?.getAttribute("role")).toBe("status");
      expect(status?.getAttribute("aria-live")).toBe("polite");
      expect(bar?.querySelector(".reader-yt-bar-action")?.textContent).toBe(
        "Show description",
      );
    });

    // Clicking Show description toggles back to Transcript ready / Show transcript,
    // staying synchronized with the toolbar toggle button.
    const showDescBtn = container.querySelector<HTMLButtonElement>(
      ".reader-yt-bar .reader-yt-bar-action",
    )!;
    fireEvent.click(showDescBtn);
    await waitFor(() => {
      const bar = container.querySelector(".reader-yt-bar");
      expect(bar?.getAttribute("data-state")).toBe("ready");
      expect(bar?.textContent).toContain("Transcript ready");
      expect(bar?.querySelector(".reader-yt-bar-action")?.textContent).toBe(
        "Show transcript",
      );
      const tbBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle transcript / description"]',
      );
      expect(tbBtn?.getAttribute("aria-pressed")).toBe("false");
    });
  });

  it("shows No captions available and retryable error states while preserving description", async () => {
    const noCaptionsArticle = {
      ...h.youtubeArticleWithTranscript,
      id: 504,
      extractedHtml: null,
    };
    h.getArticle.mockResolvedValue(noCaptionsArticle);
    h.extractFulltext.mockRejectedValueOnce({ code: "youtubeNoCaptions" });
    useUi.setState({ selectedArticleId: 504 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const loadBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-action",
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(loadBtn);

    await waitFor(() => {
      const bar = container.querySelector(".reader-yt-bar");
      expect(bar?.getAttribute("data-state")).toBe("empty");
      expect(bar?.textContent).toContain("No captions available");
      expect(container.querySelector(".article-body")?.textContent).toContain(
        "Short RSS description.",
      );
    });

    // Switch to another video that fails with a transient error -> Retry works.
    const failingArticle = {
      ...h.youtubeArticleWithTranscript,
      id: 505,
      extractedHtml: null,
    };
    let retried = false;
    h.getArticle.mockImplementation(async () =>
      retried ? { ...h.youtubeArticleWithTranscript, id: 505 } : failingArticle,
    );
    h.extractFulltext
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockImplementationOnce(async () => {
        retried = true;
        return h.youtubeArticleWithTranscript.extractedHtml;
      });
    act(() => {
      useUi.setState({ selectedArticleId: 505 });
    });

    const loadBtn2 = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-action",
      );
      expect(btn?.textContent).toBe("Load transcript");
      return btn as HTMLButtonElement;
    });
    fireEvent.click(loadBtn2);

    const retryBtn = await waitFor(() => {
      const bar = container.querySelector(".reader-yt-bar");
      expect(bar?.getAttribute("data-state")).toBe("error");
      expect(bar?.textContent).toContain("Could not load transcript");
      const btn = bar?.querySelector<HTMLButtonElement>(
        ".reader-yt-bar-action",
      );
      expect(btn?.textContent).toBe("Retry");
      return btn as HTMLButtonElement;
    });

    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(
        container.querySelector(".reader-yt-bar")?.getAttribute("data-state"),
      ).toBe("showing");
    });
  });

  it("docks without remounting the iframe, supports dismiss/cue re-dock, return-to-top, and resets on article switch", async () => {
    const secondArticle = {
      ...h.youtubeArticleWithTranscript,
      id: 507,
      title: "Second Talk",
      url: "https://www.youtube.com/watch?v=9bZkp7q19f0",
    };
    h.getArticle.mockImplementation(async (id: number) =>
      id === 507 ? secondArticle : h.youtubeArticleWithTranscript,
    );
    useUi.setState({ selectedArticleId: 501 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    // Open the loaded transcript via the inline bar.
    const showTranscriptBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-action",
      );
      expect(btn?.textContent).toBe("Show transcript");
      return btn as HTMLButtonElement;
    });
    fireEvent.click(showTranscriptBtn);

    await waitFor(() => {
      expect(
        container.querySelector('button[data-yt-start="42"]'),
      ).not.toBeNull();
    });

    const iframeBefore = container.querySelector("iframe.reader-yt-frame");
    expect(iframeBefore).not.toBeNull();
    const postMessage = vi.fn();
    Object.defineProperty(iframeBefore, "contentWindow", {
      configurable: true,
      value: { postMessage },
    });

    // Simulate scrolling past the inline video slot.
    const observer =
      MockIntersectionObserver.instances[
        MockIntersectionObserver.instances.length - 1
      ];
    expect(observer).toBeDefined();
    act(() => {
      observer.trigger(false, -120);
    });

    await waitFor(() => {
      expect(
        container
          .querySelector(".reader-yt-slot")
          ?.classList.contains("is-docked"),
      ).toBe(true);
    });

    // Exact same iframe DOM node is preserved (no reload / unmount).
    const iframeAfter = container.querySelector("iframe.reader-yt-frame");
    expect(iframeAfter).toBe(iframeBefore);

    // Dismissing hides the floating overlay.
    const dismissBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide mini-player"]',
    )!;
    fireEvent.click(dismissBtn);
    await waitFor(() => {
      expect(
        container
          .querySelector(".reader-yt-slot")
          ?.classList.contains("is-docked"),
      ).toBe(false);
    });

    // Clicking a timestamp cue while scrolled down re-enables docking,
    // seeks the player, updates the mini-player header, and keeps scrollTop intact.
    const scroller = container.querySelector<HTMLDivElement>(".reader-scroll")!;
    scroller.scrollTop = 640;
    const tsBtn = container.querySelector<HTMLButtonElement>(
      'button[data-yt-start="42"]',
    )!;
    fireEvent.click(tsBtn);

    await waitFor(() => {
      expect(
        container
          .querySelector(".reader-yt-slot")
          ?.classList.contains("is-docked"),
      ).toBe(true);
      expect(
        container.querySelector(".reader-yt-mini-status")?.textContent,
      ).toBe("Playing 00:42");
    });
    expect(scroller.scrollTop).toBe(640);
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({
        event: "command",
        func: "seekTo",
        args: [42, true],
      }),
      "https://www.youtube-nocookie.com",
    );

    // Return to top button scrolls back to the video slot.
    const slot = container.querySelector<HTMLDivElement>(".reader-yt-slot")!;
    const scrollIntoViewSpy = vi.fn();
    slot.scrollIntoView = scrollIntoViewSpy;
    const returnBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Return to top"]',
    )!;
    fireEvent.click(returnBtn);
    expect(scrollIntoViewSpy).toHaveBeenCalled();

    // Switching to another article resets docking cleanly.
    act(() => {
      useUi.setState({ selectedArticleId: 507 });
    });
    await waitFor(() => {
      expect(
        container.querySelector("iframe.reader-yt-frame")?.getAttribute("src"),
      ).toContain("9bZkp7q19f0");
      expect(
        container
          .querySelector(".reader-yt-slot")
          ?.classList.contains("is-docked"),
      ).toBe(false);
    });
  });

  it("disables floating docking on narrow viewports", async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 760,
    });
    h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
    useUi.setState({ selectedArticleId: 501 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const showTranscriptBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-action",
      );
      expect(btn?.textContent).toBe("Show transcript");
      return btn as HTMLButtonElement;
    });
    fireEvent.click(showTranscriptBtn);

    await waitFor(() => {
      expect(
        container.querySelector('button[data-yt-start="42"]'),
      ).not.toBeNull();
    });

    const observer =
      MockIntersectionObserver.instances[
        MockIntersectionObserver.instances.length - 1
      ];
    act(() => {
      observer.trigger(false, -120);
    });

    expect(
      container
        .querySelector(".reader-yt-slot")
        ?.classList.contains("is-docked"),
    ).toBe(false);
  });

  it("loads the loopback HTTP embed bridge in Tauri and relays seekTo postMessages to its origin", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
    h.getYoutubeEmbedOrigin.mockResolvedValue("http://localhost:45123");
    useUi.setState({ selectedArticleId: 501 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const iframe = await waitFor(() => {
      const el = container.querySelector("iframe.reader-yt-frame");
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });

    expect(iframe.getAttribute("src")).toBe(
      "http://localhost:45123/embed/dQw4w9WgXcQ",
    );

    const postMessage = vi.fn();
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: { postMessage },
    });

    fireEvent.load(iframe);
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({ event: "listening" }),
      "http://localhost:45123",
    );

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
      "http://localhost:45123",
    );
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({
        event: "command",
        func: "playVideo",
        args: [],
      }),
      "http://localhost:45123",
    );
  });

  it("logs an error and falls back to direct youtube-nocookie embed if bridge origin fails", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
      h.getYoutubeEmbedOrigin.mockRejectedValue(new Error("bind failed"));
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
      expect(errSpy).toHaveBeenCalledWith(
        "[papr] YouTube embed bridge failed; falling back to direct embed:",
        expect.any(Error),
      );
    } finally {
      errSpy.mockRestore();
    }
  });
});

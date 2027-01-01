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
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { PlatformAuthStatus } from "../types";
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
    openYoutubeView: vi.fn(async () => {}),
    setYoutubeViewBounds: vi.fn(async () => {}),
    seekYoutubeView: vi.fn(async () => {}),
    closeYoutubeView: vi.fn(async () => {}),
    reloadYoutubeView: vi.fn(async () => {}),
    openYoutubeSignin: vi.fn(async () => {}),
    getYoutubeAuthStatus: vi.fn(async () => false),
    getPlatformAuthStatus: vi.fn(
      async (): Promise<PlatformAuthStatus> => ({
        platform: "youtube",
        signedIn: false,
        circuitOpen: false,
        needsReauth: false,
        errorCode: null,
        reason: null,
        trippedAt: null,
        cookieUpdatedAt: null,
        recommendAltAccount: false,
      }),
    ),
    listenHandlers: new Map<string, (event: { payload: unknown }) => void>(),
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
    openYoutubeView: h.openYoutubeView,
    setYoutubeViewBounds: h.setYoutubeViewBounds,
    seekYoutubeView: h.seekYoutubeView,
    closeYoutubeView: h.closeYoutubeView,
    reloadYoutubeView: h.reloadYoutubeView,
    openYoutubeSignin: h.openYoutubeSignin,
    getYoutubeAuthStatus: h.getYoutubeAuthStatus,
    getPlatformAuthStatus: h.getPlatformAuthStatus,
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
  listen: vi.fn(
    async (name: string, cb: (event: { payload: unknown }) => void) => {
      h.listenHandlers.set(name, cb);
      return () => {
        if (h.listenHandlers.get(name) === cb) {
          h.listenHandlers.delete(name);
        }
      };
    },
  ),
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
    h.openYoutubeView.mockReset().mockResolvedValue(undefined);
    h.setYoutubeViewBounds.mockReset().mockResolvedValue(undefined);
    h.seekYoutubeView.mockReset().mockResolvedValue(undefined);
    h.closeYoutubeView.mockReset().mockResolvedValue(undefined);
    h.reloadYoutubeView.mockReset().mockResolvedValue(undefined);
    h.openYoutubeSignin.mockReset().mockResolvedValue(undefined);
    h.getYoutubeAuthStatus.mockReset().mockResolvedValue(false);
    h.getPlatformAuthStatus.mockReset().mockResolvedValue({
      platform: "youtube",
      signedIn: false,
      circuitOpen: false,
      needsReauth: false,
      errorCode: null,
      reason: null,
      trippedAt: null,
      cookieUpdatedAt: null,
      recommendAltAccount: false,
    });
    h.listenHandlers.clear();
    h.extractFulltext.mockReset();
    h.getYoutubeEmbedOrigin.mockReset();
    h.openUrl.mockClear();
    useToasts.getState().clear();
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

    const moreBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="reader-more-menu-btn"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(moreBtn);
    const toggleBtn = screen.getByRole("menuitem", {
      name: "Toggle transcript / description",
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

    const moreBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="reader-more-menu-btn"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(moreBtn);
    const extractBtn = screen.getByRole("menuitem", {
      name: "Extract transcript",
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
    });
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    const tbBtn = screen.getByRole("menuitem", {
      name: "Toggle transcript / description",
    });
    expect(tbBtn.classList.contains("on")).toBe(false);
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

  it("localizes YouTube playability errors in the transcript bar and toast", async () => {
    const signInArticle = {
      ...h.youtubeArticleWithTranscript,
      id: 506,
      extractedHtml: null,
    };
    h.getArticle.mockResolvedValue(signInArticle);
    h.extractFulltext.mockRejectedValueOnce({
      code: "youtubeSignInRequired",
      detail: "Sign in to confirm you're not a bot",
    });
    useUi.setState({ selectedArticleId: 506 });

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
      expect(bar?.getAttribute("data-state")).toBe("error");
      expect(bar?.textContent).toContain(
        "YouTube requires sign-in to access this video",
      );
      expect(bar?.textContent).toContain("Sign in to confirm you're not a bot");
      expect(bar?.textContent).not.toContain("Could not load transcript");
    });
    expect(
      useToasts
        .getState()
        .toasts.some((toast) =>
          toast.text.includes("YouTube requires sign-in to access this video"),
        ),
    ).toBe(true);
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

  it("hosts the YouTube player in a native child webview in Tauri, routes seeks via seekYoutubeView, hides under overlays, and closes on unmount", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
    useUi.setState({ selectedArticleId: 501, modalOpen: false });

    const { container, unmount } = renderWithQc(<Reader onToast={() => {}} />);

    const host = await waitFor(() => {
      const el = container.querySelector<HTMLDivElement>(
        '.reader-yt-frame[data-yt-native="true"]',
      );
      expect(el).not.toBeNull();
      return el as HTMLDivElement;
    });

    // No nested YouTube iframe is rendered under `tauri://localhost`.
    expect(container.querySelector("iframe.reader-yt-frame")).toBeNull();

    await waitFor(() => {
      expect(h.openYoutubeView).toHaveBeenCalledWith(
        "dQw4w9WgXcQ",
        expect.objectContaining({
          x: expect.any(Number),
          y: expect.any(Number),
          width: expect.any(Number),
          height: expect.any(Number),
          visible: expect.any(Boolean),
        }),
      );
    });

    // Give the host and scroller realistic rects so overlay toggling produces a
    // visible -> hidden transition.
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue({
      left: 300,
      top: 120,
      right: 940,
      bottom: 480,
      width: 640,
      height: 360,
      x: 300,
      y: 120,
      toJSON: () => ({}),
    });
    const scroller = container.querySelector<HTMLDivElement>(".reader-scroll");
    if (scroller) {
      vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
        left: 260,
        top: 50,
        right: 1200,
        bottom: 800,
        width: 940,
        height: 750,
        x: 260,
        y: 50,
        toJSON: () => ({}),
      });
    }

    // Trigger a layout sync via scroll so bounds become visible, then open a modal.
    if (scroller) {
      fireEvent.scroll(scroller);
    }
    await waitFor(() => {
      expect(h.setYoutubeViewBounds).toHaveBeenCalledWith({
        x: 300,
        y: 120,
        width: 640,
        height: 360,
        visible: true,
      });
    });

    act(() => {
      useUi.setState({ modalOpen: true });
    });
    await waitFor(() => {
      expect(h.setYoutubeViewBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        visible: false,
      });
    });

    act(() => {
      useUi.setState({ modalOpen: false });
    });

    // Clicking a transcript timestamp seeks via the native webview command.
    const moreBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="reader-more-menu-btn"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(moreBtn);
    const toggleBtn = screen.getByRole("menuitem", {
      name: "Toggle transcript / description",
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

    await waitFor(() => {
      expect(h.seekYoutubeView).toHaveBeenCalledWith(42);
    });

    unmount();
    await waitFor(() => {
      expect(h.closeYoutubeView).toHaveBeenCalled();
    });
  });

  it("shows a retryable error instead of a broken iframe if openYoutubeView rejects", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
      h.openYoutubeView
        .mockRejectedValueOnce(new Error("child webview failed"))
        .mockResolvedValue(undefined);
      h.getYoutubeEmbedOrigin.mockResolvedValue("http://localhost:45123");
      useUi.setState({ selectedArticleId: 501 });

      const { container } = renderWithQc(<Reader onToast={() => {}} />);

      const errorBox = await waitFor(() => {
        const el = container.querySelector(".reader-yt-frame-error");
        expect(el).not.toBeNull();
        return el as HTMLDivElement;
      });

      expect(errorBox.textContent).toContain(
        "Could not start the video player",
      );
      expect(container.querySelector("iframe.reader-yt-frame")).toBeNull();
      expect(h.getYoutubeEmbedOrigin).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledWith(
        "[papr] Native YouTube child webview failed:",
        expect.any(Error),
      );

      fireEvent.click(errorBox.querySelector("button")!);
      await waitFor(() => {
        expect(h.openYoutubeView).toHaveBeenCalledTimes(2);
      });
    } finally {
      errSpy.mockRestore();
    }
  });

  it("exposes YouTube sign-in and reload controls in Tauri and updates on youtube-auth-changed", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
    h.getYoutubeAuthStatus.mockResolvedValue(false);
    useUi.setState({ selectedArticleId: 501 });
    const onToast = vi.fn();

    const { container } = renderWithQc(<Reader onToast={onToast} />);

    const signInBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-util",
      );
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toBe("Sign in");
      return btn as HTMLButtonElement;
    });

    // Sticky top toolbar also exposes Sign in so it is always visible above the fold.
    const toolbarSignInBtn =
      container.querySelector<HTMLButtonElement>(".tb-yt-signin");
    expect(toolbarSignInBtn).not.toBeNull();
    expect(toolbarSignInBtn?.textContent).toBe("Sign in");

    fireEvent.click(signInBtn);
    await waitFor(() => {
      expect(h.openYoutubeSignin).toHaveBeenCalledTimes(1);
    });

    const reloadBtn = container.querySelector<HTMLButtonElement>(
      '.reader-yt-bar button[aria-label="Reload video player"]',
    )!;
    fireEvent.click(reloadBtn);
    await waitFor(() => {
      expect(h.reloadYoutubeView).toHaveBeenCalledTimes(1);
    });

    // Simulate backend emitting youtube-auth-changed after sign-in completes.
    await waitFor(() => {
      expect(h.listenHandlers.has("youtube-auth-changed")).toBe(true);
    });
    act(() => {
      h.listenHandlers.get("youtube-auth-changed")?.({
        payload: { signedIn: true },
      });
    });

    await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-util",
      );
      expect(btn?.textContent).toBe("YouTube account");
      expect(
        container.querySelector<HTMLButtonElement>(".tb-yt-signin")
          ?.textContent,
      ).toBe("YouTube account");
      expect(onToast).toHaveBeenCalledWith(
        "Signed in to YouTube — video reloaded",
      );
    });
  });

  it("exposes YouTube sign-in and reload controls in web view for YouTube URLs", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.getArticle.mockResolvedValue({
      ...h.youtubeArticleWithTranscript,
      sourceType: "rss" as const,
    });
    h.getYoutubeAuthStatus.mockResolvedValue(false);
    useUi.setState({ selectedArticleId: 501 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const moreBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="reader-more-menu-btn"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    expect(container.querySelector(".tb-yt-signin")).not.toBeNull();
    fireEvent.click(moreBtn);
    const webToggleBtn = screen.getByRole("menuitemcheckbox", {
      name: "Open original page here",
    });

    fireEvent.click(webToggleBtn);

    const webSignInBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-webview-bar .reader-yt-bar-util",
      );
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toBe("Sign in");
      return btn as HTMLButtonElement;
    });

    fireEvent.click(webSignInBtn);
    await waitFor(() => {
      expect(h.openYoutubeSignin).toHaveBeenCalledTimes(1);
    });
    useUi.setState({ readerView: "reader" });
  });

  it("does not render desktop-only YouTube sign-in/reload controls outside Tauri", async () => {
    h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
    useUi.setState({ selectedArticleId: 501 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    await waitFor(() => {
      expect(container.querySelector(".reader-yt-bar")).not.toBeNull();
    });
    expect(container.querySelector(".reader-yt-bar-util")).toBeNull();
    expect(container.querySelector(".tb-yt-signin")).toBeNull();
  });

  it("clears activeYtSec, .is-active cues, and mini-player timestamp on reload and youtube-auth-changed", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
    h.getYoutubeAuthStatus.mockResolvedValue(false);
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

    const tsBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        'button[data-yt-start="42"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });

    // Dock the mini-player so we can verify its header status text as well.
    const observer =
      MockIntersectionObserver.instances[
        MockIntersectionObserver.instances.length - 1
      ];
    expect(observer).toBeDefined();
    act(() => {
      observer.trigger(false, -120);
    });

    // Click timestamp cue -> activates cue and shows Playing 00:42 in mini-player.
    fireEvent.click(tsBtn);
    await waitFor(() => {
      expect(tsBtn.classList.contains("is-active")).toBe(true);
      expect(tsBtn.closest(".yt-cue")?.classList.contains("is-active")).toBe(
        true,
      );
      expect(
        container.querySelector(".reader-yt-mini-status")?.textContent,
      ).toBe("Playing 00:42");
    });

    // Clicking Reload clears activeYtSec so cue highlight and mini-player timestamp reset.
    const reloadBtn = container.querySelector<HTMLButtonElement>(
      '.reader-yt-bar button[aria-label="Reload video player"]',
    )!;
    fireEvent.click(reloadBtn);
    await waitFor(() => {
      expect(h.reloadYoutubeView).toHaveBeenCalledTimes(1);
      expect(tsBtn.classList.contains("is-active")).toBe(false);
      expect(tsBtn.closest(".yt-cue")?.classList.contains("is-active")).toBe(
        false,
      );
      expect(
        container.querySelector(".reader-yt-mini-status")?.textContent,
      ).toBe("Video");
    });

    // Click cue again, then emit youtube-auth-changed -> also resets active cue and mini-player header.
    fireEvent.click(tsBtn);
    await waitFor(() => {
      expect(tsBtn.classList.contains("is-active")).toBe(true);
      expect(
        container.querySelector(".reader-yt-mini-status")?.textContent,
      ).toBe("Playing 00:42");
    });

    await waitFor(() => {
      expect(h.listenHandlers.has("youtube-auth-changed")).toBe(true);
    });
    act(() => {
      h.listenHandlers.get("youtube-auth-changed")?.({
        payload: { signedIn: true },
      });
    });

    await waitFor(() => {
      expect(tsBtn.classList.contains("is-active")).toBe(false);
      expect(tsBtn.closest(".yt-cue")?.classList.contains("is-active")).toBe(
        false,
      );
      expect(
        container.querySelector(".reader-yt-mini-status")?.textContent,
      ).toBe("Video");
    });
  });

  it("hides and restores native yt-player when a [data-papr-overlay] element mounts and unmounts", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.getArticle.mockResolvedValue(h.youtubeArticleWithTranscript);
    useUi.setState({ selectedArticleId: 501 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const frameHost = await waitFor(() => {
      const el = container.querySelector<HTMLDivElement>(
        '.reader-yt-frame[data-yt-native="true"]',
      );
      expect(el).not.toBeNull();
      return el as HTMLDivElement;
    });
    vi.spyOn(frameHost, "getBoundingClientRect").mockReturnValue({
      left: 300,
      top: 120,
      right: 940,
      bottom: 480,
      width: 640,
      height: 360,
      x: 300,
      y: 120,
      toJSON: () => ({}),
    });
    const scroller = container.querySelector<HTMLDivElement>(".reader-scroll");
    if (scroller) {
      vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
        left: 260,
        top: 50,
        right: 1200,
        bottom: 800,
        width: 940,
        height: 750,
        x: 260,
        y: 50,
        toJSON: () => ({}),
      });
      fireEvent.scroll(scroller);
    }

    await waitFor(() => {
      expect(h.setYoutubeViewBounds).toHaveBeenLastCalledWith({
        x: 300,
        y: 120,
        width: 640,
        height: 360,
        visible: true,
      });
    });

    // Mount a component-local popover with data-papr-overlay (without touching modalOpen).
    const popover = document.createElement("div");
    popover.setAttribute("data-papr-overlay", "popover");
    act(() => {
      document.body.appendChild(popover);
    });

    await waitFor(() => {
      expect(h.setYoutubeViewBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        visible: false,
      });
    });

    // Removing the overlay restores yt-player visibility.
    act(() => {
      popover.remove();
    });

    await waitFor(() => {
      expect(h.setYoutubeViewBounds).toHaveBeenLastCalledWith({
        x: 300,
        y: 120,
        width: 640,
        height: 360,
        visible: true,
      });
    });
  });

  it("prompts re-sign-in on youtubeAuthInvalid and clears the error on platform-auth-changed recovery", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const authArticle = {
      ...h.youtubeArticleWithTranscript,
      id: 509,
      extractedHtml: null,
    };
    h.getArticle.mockResolvedValue(authArticle);
    h.getYoutubeAuthStatus.mockResolvedValue(true);
    h.getPlatformAuthStatus.mockResolvedValue({
      platform: "youtube",
      signedIn: true,
      circuitOpen: false,
      needsReauth: false,
      errorCode: null,
      reason: null,
      trippedAt: null,
      cookieUpdatedAt: null,
      recommendAltAccount: false,
    });
    h.extractFulltext
      .mockRejectedValueOnce({
        code: "youtubeAuthInvalid",
        detail: "LOGIN_REQUIRED",
      })
      .mockResolvedValueOnce(
        '<div class="youtube-transcript"><p><a class="yt-ts" href="#t=0">0:00</a> Hello</p></div>',
      );
    useUi.setState({ selectedArticleId: 509 });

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
      expect(bar?.getAttribute("data-state")).toBe("error");
      expect(
        bar?.querySelector(".reader-yt-bar-status")?.getAttribute("role"),
      ).toBe("alert");
      const reSignInBtn = bar?.querySelector<HTMLButtonElement>(
        ".reader-yt-bar-util",
      );
      expect(reSignInBtn?.textContent).toBe("Re-sign in");
      expect(reSignInBtn?.classList.contains("is-reauth")).toBe(true);
    });

    // Clicking Re-sign in opens the in-app YouTube sign-in window.
    const reSignInBtn = container.querySelector<HTMLButtonElement>(
      ".reader-yt-bar .reader-yt-bar-util",
    )!;
    fireEvent.click(reSignInBtn);
    await waitFor(() => {
      expect(h.openYoutubeSignin).toHaveBeenCalledTimes(1);
    });

    // Backend emits platform-auth-changed after re-sign-in succeeds -> clears error.
    await waitFor(() => {
      expect(h.listenHandlers.has("platform-auth-changed")).toBe(true);
    });
    act(() => {
      h.listenHandlers.get("platform-auth-changed")?.({
        payload: {
          platform: "youtube",
          signedIn: true,
          circuitOpen: false,
          needsReauth: false,
          errorCode: null,
          reason: null,
          trippedAt: null,
          cookieUpdatedAt: "2026-12-25T10:05:00Z",
          recommendAltAccount: false,
        },
      });
    });

    await waitFor(() => {
      const bar = container.querySelector(".reader-yt-bar");
      expect(bar?.getAttribute("data-state")).toBe("idle");
      expect(
        bar?.querySelector<HTMLButtonElement>(".reader-yt-bar-util")
          ?.textContent,
      ).toBe("YouTube account");
    });

    // One-click retry now succeeds.
    fireEvent.click(
      container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-action",
      )!,
    );
    await waitFor(() => {
      expect(h.extractFulltext).toHaveBeenCalledTimes(2);
    });
  });

  it("does not clear ytNeedsReauth, auth error, or toast when youtube-auth-changed fires unverified", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const authArticle = {
      ...h.youtubeArticleWithTranscript,
      id: 510,
      extractedHtml: null,
    };
    h.getArticle.mockResolvedValue(authArticle);
    h.getPlatformAuthStatus.mockResolvedValue({
      platform: "youtube",
      signedIn: false,
      circuitOpen: false,
      needsReauth: true,
      errorCode: "youtubeAuthInvalid",
      reason: "LOGIN_REQUIRED",
      trippedAt: "2026-12-25T10:00:00Z",
      cookieUpdatedAt: null,
      recommendAltAccount: false,
    });
    h.extractFulltext.mockRejectedValueOnce({
      code: "youtubeAuthInvalid",
      detail: "LOGIN_REQUIRED",
    });
    const onToast = vi.fn();
    useUi.setState({ selectedArticleId: 510 });

    const { container } = renderWithQc(<Reader onToast={onToast} />);

    const loadBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-action",
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(loadBtn);

    await waitFor(() => {
      expect(
        container.querySelector(".reader-yt-bar")?.getAttribute("data-state"),
      ).toBe("error");
      expect(h.listenHandlers.has("youtube-auth-changed")).toBe(true);
      expect(h.listenHandlers.has("platform-auth-changed")).toBe(true);
    });

    // Closing yt-signin unverified emits youtube-auth-changed `{ signedIn: true }`.
    act(() => {
      h.listenHandlers.get("youtube-auth-changed")?.({
        payload: { signedIn: true },
      });
    });

    // Error state, re-auth button, and absence of signed-in toast must hold.
    expect(
      container.querySelector(".reader-yt-bar")?.getAttribute("data-state"),
    ).toBe("error");
    expect(
      container
        .querySelector(".reader-yt-bar .reader-yt-bar-util")
        ?.classList.contains("is-reauth"),
    ).toBe(true);
    expect(
      container.querySelector(".tb-yt-signin")?.classList.contains("is-reauth"),
    ).toBe(true);
    expect(onToast).not.toHaveBeenCalled();

    // Authoritative platform-auth-changed clears re-auth & error and toasts.
    act(() => {
      h.listenHandlers.get("platform-auth-changed")?.({
        payload: {
          platform: "youtube",
          signedIn: true,
          circuitOpen: false,
          needsReauth: false,
          errorCode: null,
          reason: null,
          trippedAt: null,
          cookieUpdatedAt: "2026-12-25T10:05:00Z",
          recommendAltAccount: false,
        },
      });
    });

    await waitFor(() => {
      expect(
        container.querySelector(".reader-yt-bar")?.getAttribute("data-state"),
      ).toBe("idle");
      expect(onToast).toHaveBeenCalledWith(
        "Signed in to YouTube — video reloaded",
      );
    });
  });

  it("reflects ytNeedsReauth in webview-mode toolbar and matches Sign in tooltip on youtubeSignInRequired when signed out", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const authArticle = {
      ...h.youtubeArticleWithTranscript,
      id: 511,
      extractedHtml: null,
    };
    h.getArticle.mockResolvedValue(authArticle);
    h.getPlatformAuthStatus.mockResolvedValue({
      platform: "youtube",
      signedIn: false,
      circuitOpen: false,
      needsReauth: false,
      errorCode: null,
      reason: null,
      trippedAt: null,
      cookieUpdatedAt: null,
      recommendAltAccount: false,
    });
    h.extractFulltext.mockRejectedValueOnce({
      code: "youtubeSignInRequired",
      detail: "sign in",
    });
    useUi.setState({ selectedArticleId: 511 });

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
      const barBtn = container.querySelector<HTMLButtonElement>(
        ".reader-yt-bar .reader-yt-bar-util",
      );
      expect(barBtn?.textContent).toBe("Sign in");
      expect(barBtn?.getAttribute("title")).toBe(
        "Sign in to YouTube if playback asks to confirm you’re not a bot",
      );
    });

    // Switch to webview mode and trigger needsReauth via platform-auth-changed.
    const webBtn = container.querySelector<HTMLButtonElement>(
      'button[title="Original web page"]',
    );
    if (webBtn) fireEvent.click(webBtn);

    act(() => {
      h.listenHandlers.get("platform-auth-changed")?.({
        payload: {
          platform: "youtube",
          signedIn: true,
          circuitOpen: false,
          needsReauth: true,
          errorCode: "youtubeAuthInvalid",
          reason: "bot check",
          trippedAt: "2026-12-25T10:00:00Z",
          cookieUpdatedAt: null,
          recommendAltAccount: false,
        },
      });
    });

    await waitFor(() => {
      const webviewYtBtn = container.querySelector<HTMLButtonElement>(
        ".reader-webview-bar .reader-yt-bar-util",
      );
      if (webviewYtBtn) {
        expect(webviewYtBtn.textContent).toBe("Re-sign in");
        expect(webviewYtBtn.classList.contains("is-reauth")).toBe(true);
      }
      expect(
        container
          .querySelector(".tb-yt-signin")
          ?.classList.contains("is-reauth"),
      ).toBe(true);
    });
  });
});

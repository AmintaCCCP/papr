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
  const makeArticle = (overrides: Record<string, unknown> = {}) => ({
    id: 42,
    feedId: 1,
    feedTitle: "Editorial Feed",
    sourceType: "rss" as const,
    title: "Resilient Reading Surface",
    author: "Ada",
    url: "https://example.com/resilient-reading",
    contentHtml:
      '<p>Lead paragraph</p><img src="https://cdn.example.com/photo.jpg" alt="photo"><p>Trailing prose</p>',
    extractedHtml: null,
    imageUrl: "https://cdn.example.com/hero.jpg",
    publishedAt: "2026-12-01T10:00:00Z",
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
    ...overrides,
  });
  return {
    article: makeArticle(),
    makeArticle,
    openPageView: vi.fn(async () => {}),
    closePageView: vi.fn(async () => {}),
    setPageViewBounds: vi.fn(async () => {}),
    setPageViewVisible: vi.fn(async () => {}),
    fetchImage: vi.fn(async (): Promise<number[]> => [137, 80, 78, 71]),
    openUrl: vi.fn(async () => {}),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (...args: unknown[]) => h.openUrl(...(args as [])),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRuleActions: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    getSetting: vi.fn(async () => null),
    listIntegrations: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    openPageView: (...args: unknown[]) => h.openPageView(...(args as [])),
    closePageView: (...args: unknown[]) => h.closePageView(...(args as [])),
    setPageViewBounds: (...args: unknown[]) =>
      h.setPageViewBounds(...(args as [])),
    setPageViewVisible: (...args: unknown[]) =>
      h.setPageViewVisible(...(args as [])),
    fetchImage: (...args: unknown[]) => h.fetchImage(...(args as [])),
  };
});

// jsdom lacks ResizeObserver; Reader attaches one to `.reader-webview-host`.
class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver =
    StubResizeObserver as unknown as typeof ResizeObserver;
}

function renderReader() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <Reader onToast={() => {}} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  h.article = h.makeArticle();
  h.openPageView.mockReset().mockResolvedValue(undefined);
  h.closePageView.mockReset().mockResolvedValue(undefined);
  h.setPageViewBounds.mockReset().mockResolvedValue(undefined);
  h.setPageViewVisible.mockReset().mockResolvedValue(undefined);
  h.fetchImage.mockReset().mockResolvedValue([137, 80, 78, 71]);
  h.openUrl.mockReset().mockResolvedValue(undefined);
  useUi.setState({
    selectedArticleId: 42,
    readerView: "reader",
    modalOpen: false,
    menuOpen: false,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Reader webview error guard", () => {
  it("renders a localized fallback in .reader-webview-host when openPageView rejects and supports Retry, Switch to Reader View, and Open in Browser", async () => {
    h.openPageView.mockRejectedValueOnce(new Error("webview failed"));
    renderReader();

    await waitFor(() => {
      expect(screen.getByText("Resilient Reading Surface")).toBeTruthy();
    });

    act(() => {
      useUi.getState().setReaderView("web");
    });

    await waitFor(() => {
      expect(screen.getByText("Couldn't open the original page")).toBeTruthy();
    });

    // Open in Browser works from the fallback panel.
    const openButtons = screen.getAllByRole("button", {
      name: /Open in browser/i,
    });
    fireEvent.click(openButtons[openButtons.length - 1]);
    expect(h.openUrl).toHaveBeenCalledWith(
      "https://example.com/resilient-reading",
    );

    // Retry re-invokes api.openPageView and clears the error once it resolves.
    h.openPageView.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(h.openPageView).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Couldn't open the original page")).toBeNull();
    });

    // Trigger another error and verify Switch to Reader View exits web mode.
    h.openPageView.mockRejectedValueOnce(new Error("webview failed again"));
    act(() => {
      useUi.getState().setReaderView("reader");
    });
    act(() => {
      useUi.getState().setReaderView("web");
    });
    await waitFor(() => {
      expect(screen.getByText("Couldn't open the original page")).toBeTruthy();
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Switch to Reader View" }),
    );
    expect(useUi.getState().readerView).toBe("reader");
  });
});

describe("Reader media stability and event-driven image recovery", () => {
  it("keeps a non-collapsing hero placeholder frame when hero recovery fails", async () => {
    h.fetchImage.mockRejectedValue(new Error("403 forbidden"));
    const { container } = renderReader();

    await waitFor(() => {
      expect(container.querySelector(".reader-hero-frame")).toBeTruthy();
    });

    const heroImg = container.querySelector(
      "img.reader-hero",
    ) as HTMLImageElement;
    expect(heroImg).toBeTruthy();

    fireEvent.error(heroImg);

    await waitFor(() => {
      const frame = container.querySelector(".reader-hero-frame");
      expect(frame?.className).toContain("reader-hero-frame--broken");
      expect(frame?.getAttribute("data-papr-state")).toBe("error");
      expect(screen.getByText("Image unavailable")).toBeTruthy();
    });
  });

  it("recovers body images via api.fetchImage preserving data-papr-src and never collapses failed images with display:none", async () => {
    h.article = h.makeArticle({
      imageUrl: null,
      contentHtml:
        '<p>Before</p><img id="ok-img" src="https://cdn.example.com/recover.png"><img id="bad-img" src="https://cdn.example.com/broken.png"><p>After</p>',
    });
    h.fetchImage.mockImplementation(async (url?: string) => {
      if (url === "https://cdn.example.com/recover.png") {
        return [137, 80, 78, 71];
      }
      throw new Error("not found");
    });

    const { container } = renderReader();

    await waitFor(() => {
      expect(container.querySelector("#ok-img")).toBeTruthy();
      expect(container.querySelector("#bad-img")).toBeTruthy();
    });

    const okImg = container.querySelector("#ok-img") as HTMLImageElement;
    const badImg = container.querySelector("#bad-img") as HTMLImageElement;

    fireEvent.error(okImg);
    fireEvent.error(badImg);

    await waitFor(() => {
      expect(okImg.dataset.paprSrc).toBe("https://cdn.example.com/recover.png");
      expect(okImg.getAttribute("src")).toMatch(/^data:image\//);
      expect(badImg.dataset.paprState).toBe("error");
      expect(badImg.dataset.paprSrc).toBe("https://cdn.example.com/broken.png");
      expect(badImg.style.display).not.toBe("none");
    });
  });
});

// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import Reader from "./Reader";

const h = vi.hoisted(() => {
  const baseArticle = {
    id: 10,
    feedId: 1,
    feedTitle: "Example Feed",
    sourceType: "rss" as const,
    title: "Scheme Test Article",
    author: "Author",
    url: "https://example.com/article",
    contentHtml:
      '<p><a href="https://example.com/ok">ok</a> <a href="mailto:user@example.com">mail</a> <a href="file:///tmp/papr-scheme-canary">file</a> <a href="javascript:alert(1)">js</a> <a href="tauri://localhost/index.html">tauri</a> <a href="custom-scheme://inert-marker/item">custom</a> <a href="papr://article/99">cite</a></p>',
    extractedHtml: null,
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
    article: { ...baseArticle },
    baseArticle,
    openMode: "feed" as "feed" | "web",
    openPageView: vi.fn(async () => {}),
    closePageView: vi.fn(async () => {}),
    setPageViewVisible: vi.fn(async () => {}),
    setPageViewBounds: vi.fn(async () => {}),
    openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
  };
});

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
        title: "Example Feed",
        description: null,
        faviconUrl: null,
        folderId: null,
        sourceType: "rss" as const,
        lastFetchedAt: null,
        fetchError: null,
        unreadCount: 0,
        refreshIntervalMin: null,
        autoTranslate: false,
        openMode: h.openMode,
      },
    ]),
    getSetting: vi.fn(async () => null),
    getRuleActions: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    openPageView: h.openPageView,
    closePageView: h.closePageView,
    setPageViewVisible: h.setPageViewVisible,
    setPageViewBounds: h.setPageViewBounds,
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (url: string) => h.openUrl(url),
}));

Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const renderReader = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <Reader onToast={() => {}} />
    </QueryClientProvider>,
  );
};

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.article = { ...h.baseArticle };
  h.openMode = "feed";
  h.openPageView.mockReset().mockResolvedValue(undefined);
  h.closePageView.mockReset().mockResolvedValue(undefined);
  h.setPageViewVisible.mockReset().mockResolvedValue(undefined);
  h.setPageViewBounds.mockReset().mockResolvedValue(undefined);
  h.openUrl.mockReset().mockResolvedValue(undefined);
  useUi.setState({
    selectedArticleId: 10,
    readerBackStack: [],
    modalOpen: false,
    menuOpen: false,
  });
});

afterEach(() => {
  cleanup();
});

describe("Reader URL scheme allowlist", () => {
  it("blocks disallowed schemes and allows http/https/mailto/papr://article links in body", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(container.querySelector(".article-body a")).toBeTruthy();
    });

    const links = Array.from(
      container.querySelectorAll<HTMLAnchorElement>(".article-body a"),
    );
    const byText = (label: string) =>
      links.find((el) => el.textContent === label)!;

    for (const bad of ["file", "js", "tauri", "custom"]) {
      fireEvent.click(byText(bad));
    }
    expect(h.openUrl).not.toHaveBeenCalled();

    fireEvent.click(byText("ok"));
    expect(h.openUrl).toHaveBeenCalledWith("https://example.com/ok");

    fireEvent.click(byText("mail"));
    expect(h.openUrl).toHaveBeenCalledWith("mailto:user@example.com");

    h.openUrl.mockClear();
    fireEvent.click(byText("cite"));
    expect(h.openUrl).not.toHaveBeenCalled();
    expect(useUi.getState().selectedArticleId).toBe(99);
  });

  it("never calls openPageView or renders web-view/browser buttons for disallowed article URLs", async () => {
    h.article = {
      ...h.baseArticle,
      url: "file:///tmp/papr-scheme-canary",
    };
    h.openMode = "web";

    const { container } = renderReader();
    await waitFor(() => {
      expect(container.querySelector(".article-body")).toBeTruthy();
    });

    expect(h.openPageView).not.toHaveBeenCalled();
    expect(h.openUrl).not.toHaveBeenCalled();
    expect(
      container.querySelector(
        `button[aria-label="${i18n.t("reader.tbWebView")}"]`,
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        `button[aria-label="${i18n.t("reader.tbOpenInBrowser")}"]`,
      ),
    ).toBeNull();
  });

  it("calls openPageView for valid https article URLs in web mode", async () => {
    h.article = {
      ...h.baseArticle,
      url: "https://example.com/article",
    };
    h.openMode = "web";

    renderReader();
    await waitFor(() => {
      expect(h.openPageView).toHaveBeenCalledWith(
        "https://example.com/article",
        expect.any(Object),
      );
    });
  });
});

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
import i18n from "../i18n";
import { OUTLINE_ALWAYS_VISIBLE_STORAGE_KEY, useUi } from "../store";
import Reader from "./Reader";

const h = vi.hoisted(() => {
  const makeArticle = (overrides: Record<string, unknown> = {}) => ({
    id: 201,
    feedId: 1,
    feedTitle: "Systems Journal",
    sourceType: "rss" as const,
    title: "Architecture Notes",
    author: "Lin",
    url: "https://systems.example.com/posts/architecture",
    contentHtml: `
      <h2>Overview</h2>
      <p>Inline icon test <img class="emoji" src="https://cdn.example.com/smile.png" width="20" height="20" alt="smile" /> inside prose.</p>
      <h3>Visual Diagram</h3>
      <p><img src="https://cdn.example.com/diagram-thumb.jpg?w=400" data-original="https://cdn.example.com/diagram-full.jpg" width="800" height="500" alt="System Diagram" /></p>
      <h2>Conclusion</h2>
      <p>Final thoughts.</p>
    `,
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-12-10T08:00:00Z",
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
    articles: new Map<number, ReturnType<typeof makeArticle>>(),
    makeArticle,
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async (id: number) => h.articles.get(id)),
    listFeeds: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRuleActions: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
    listIntegrations: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    topicListForArticle: vi.fn(async () => []),
    openPageView: vi.fn(async () => undefined),
    closePageView: vi.fn(async () => undefined),
    setPageViewBounds: vi.fn(async () => undefined),
    setPageViewVisible: vi.fn(async () => undefined),
  };
});

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver =
  StubResizeObserver as unknown as typeof ResizeObserver;

function renderReader(onToast = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    onToast,
    ...render(
      <QueryClientProvider client={qc}>
        <Reader onToast={onToast} />
      </QueryClientProvider>,
    ),
  };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.clear();
  h.articles.clear();
  h.articles.set(201, h.makeArticle({ id: 201 }));
  h.articles.set(
    202,
    h.makeArticle({
      id: 202,
      title: "Second Long Article",
      url: "https://systems.example.com/posts/second",
      contentHtml: "<h2>Part A</h2><p>Body A.</p><h2>Part B</h2><p>Body B.</p>",
    }),
  );
  h.articles.set(
    203,
    h.makeArticle({
      id: 203,
      title: "Short Note Without Outline",
      url: "",
      contentHtml: "<p>Just a short paragraph with no headings.</p>",
    }),
  );
  useUi.setState({
    selectedArticleId: 201,
    readerView: "reader",
    outlineAlwaysVisible: false,
    modalOpen: false,
    menuOpen: false,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Reader UX polish features", () => {
  it("renders side-by-side outline, persists always-show across articles, and collapses gracefully when an article has no outline", async () => {
    renderReader();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Outline" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Outline" }));
    const sidebar = await waitFor(() =>
      screen.getByTestId("reader-outline-sidebar"),
    );
    expect(sidebar.getAttribute("data-outline-mode")).toBe("docked");
    const stage = sidebar.closest(".reader-body-stage");
    expect(stage?.classList.contains("has-docked-outline")).toBe(true);
    const scrollCol = stage?.querySelector(".reader-scroll-column");
    expect(scrollCol).toBeTruthy();
    expect(
      sidebar.compareDocumentPosition(scrollCol as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Enable "Always show"
    const pinBtn = screen.getByTestId("reader-outline-always-show");
    expect(pinBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(pinBtn);
    expect(useUi.getState().outlineAlwaysVisible).toBe(true);
    expect(localStorage.getItem(OUTLINE_ALWAYS_VISIBLE_STORAGE_KEY)).toBe("1");
    expect(pinBtn.getAttribute("aria-pressed")).toBe("true");

    // Switch to another multi-heading article: outline stays open automatically.
    act(() => {
      useUi.setState({ selectedArticleId: 202 });
    });
    await waitFor(() => {
      expect(screen.getByText("Second Long Article")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Part A" })).toBeTruthy();
    });
    expect(screen.getByTestId("reader-outline-sidebar")).toBeTruthy();

    // Switch to an article without headings: outline gracefully collapses without turning off the preference.
    act(() => {
      useUi.setState({ selectedArticleId: 203 });
    });
    await waitFor(() => {
      expect(screen.getByText("Short Note Without Outline")).toBeTruthy();
    });
    expect(screen.queryByTestId("reader-outline-sidebar")).toBeNull();
    expect(useUi.getState().outlineAlwaysVisible).toBe(true);

    // Switch back to article 201: outline immediately appears again.
    act(() => {
      useUi.setState({ selectedArticleId: 201 });
    });
    await waitFor(() => {
      expect(screen.getByTestId("reader-outline-sidebar")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Overview" })).toBeTruthy();
    });
  });

  it("exposes Copy article URL in the reader more menu, copies to clipboard with toast, and disables when URL is missing", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { onToast } = renderReader();
    await waitFor(() => {
      expect(screen.getByTestId("reader-more-menu-btn")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    const copyUrlBtn = await waitFor(() =>
      screen.getByTestId("reader-copy-url-btn"),
    );
    expect((copyUrlBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(copyUrlBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "https://systems.example.com/posts/architecture",
      );
      expect(onToast).toHaveBeenCalledWith(i18n.t("reader.linkCopied"));
    });

    // Switch to article with empty URL -> menu item should be disabled.
    act(() => {
      useUi.setState({ selectedArticleId: 203 });
    });
    await waitFor(() => {
      expect(screen.getByText("Short Note Without Outline")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
    const disabledBtn = await waitFor(() =>
      screen.getByTestId("reader-copy-url-btn"),
    );
    expect((disabledBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps inline small icons unstretched/unwrapped and loads high-res originalSrc in Lightbox on large image click", async () => {
    const createdImages: Array<{
      src: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];
    const OriginalImage = window.Image;
    class MockImage {
      decoding = "";
      referrerPolicy = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src() {
        return this._src;
      }
      set src(val: string) {
        this._src = val;
        createdImages.push(this);
      }
    }
    vi.stubGlobal("Image", MockImage);

    try {
      const { container } = renderReader();
      await waitFor(() => {
        expect(container.querySelector(".article-body img")).toBeTruthy();
      });

      const inlineImg =
        container.querySelector<HTMLImageElement>('img[alt="smile"]')!;
      expect(inlineImg.dataset.paprImgKind).toBe("inline");
      expect(inlineImg.closest("button.reader-img-trigger")).toBeNull();

      const largeImg = container.querySelector<HTMLImageElement>(
        'img[alt="System Diagram"]',
      )!;
      expect(largeImg.dataset.paprImgKind).toBe("large");
      expect(largeImg.closest("button.reader-img-trigger")).toBeTruthy();

      // Click the large image to open Lightbox.
      fireEvent.click(largeImg);

      const lightboxImg = await waitFor(() => {
        const el = document.querySelector<HTMLImageElement>(".lightbox-img");
        expect(el).toBeTruthy();
        return el!;
      });
      // While preloading, Lightbox immediately shows the current src and loading indicator.
      expect(lightboxImg.getAttribute("src")).toBe(
        "https://cdn.example.com/diagram-thumb.jpg?w=400",
      );
      await waitFor(() => {
        expect(screen.getByTestId("lightbox-original-loading")).toBeTruthy();
      });
      expect(createdImages.length).toBeGreaterThan(0);
      expect(createdImages[createdImages.length - 1].src).toBe(
        "https://cdn.example.com/diagram-full.jpg",
      );

      // Once original image finishes loading, Lightbox seamlessly switches to originalSrc.
      act(() => {
        createdImages[createdImages.length - 1].onload?.();
      });
      await waitFor(() => {
        expect(lightboxImg!.getAttribute("src")).toBe(
          "https://cdn.example.com/diagram-full.jpg",
        );
        expect(lightboxImg!.getAttribute("data-original-loaded")).toBe("true");
        expect(screen.queryByTestId("lightbox-original-loading")).toBeNull();
      });
    } finally {
      vi.stubGlobal("Image", OriginalImage);
    }
  });

  it("manages focus, dialog semantics, and focus trapping in narrow outline drawer mode", async () => {
    const origGetBoundingClientRect =
      HTMLElement.prototype.getBoundingClientRect;
    const origGetClientRects = HTMLElement.prototype.getClientRects;

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("reader-body-stage")) {
          return {
            x: 0,
            y: 0,
            width: 520,
            height: 700,
            top: 0,
            right: 520,
            bottom: 700,
            left: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return origGetBoundingClientRect.call(this);
      },
    );
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
      function (this: HTMLElement) {
        if (this.closest("#reader-outline-sidebar")) {
          return [{ width: 100, height: 24 }] as unknown as DOMRectList;
        }
        return origGetClientRects.call(this);
      },
    );

    renderReader();

    const outlineBtn = await waitFor(() =>
      screen.getByRole("button", { name: "Outline" }),
    );
    outlineBtn.focus();
    expect(document.activeElement).toBe(outlineBtn);

    fireEvent.click(outlineBtn);

    const drawer = await waitFor(() =>
      screen.getByTestId("reader-outline-sidebar"),
    );
    expect(drawer.getAttribute("data-outline-mode")).toBe("drawer");
    expect(drawer.getAttribute("role")).toBe("dialog");
    expect(drawer.getAttribute("aria-modal")).toBe("true");

    // Focus moves inside the drawer upon opening.
    expect(drawer.contains(document.activeElement)).toBe(true);
    const pinBtn = screen.getByTestId("reader-outline-always-show");
    expect(document.activeElement).toBe(pinBtn);

    // Shift+Tab on the first focusable item wraps to the last item inside the drawer.
    const lastHeadingBtn = screen.getByRole("button", { name: "Conclusion" });
    fireEvent.keyDown(drawer, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastHeadingBtn);

    // Tab on the last focusable item wraps back to the first item.
    fireEvent.keyDown(drawer, { key: "Tab" });
    expect(document.activeElement).toBe(pinBtn);

    // Backdrop is a semantic button with accessible close label.
    const backdrop = screen.getByTestId("reader-outline-backdrop");
    expect(backdrop.tagName).toBe("BUTTON");

    // Escape closes the drawer and restores focus to the toolbar outline button.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("reader-outline-sidebar")).toBeNull();
    });
    expect(document.activeElement).toBe(outlineBtn);
  });
});

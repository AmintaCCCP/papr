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
import { useUi } from "../store";
import { useToasts } from "../toast";
import Reader from "./Reader";

const h = vi.hoisted(() => ({
  integrationsSetting: null as string | null,
  saveImagesToEagle: vi.fn(async () => 1),
  runIntegration: vi.fn(async () => ({ url: null })),
  article: {
    id: 42,
    feedId: 1,
    feedTitle: "Design Weekly",
    sourceType: "rss" as const,
    title: "Visual Systems",
    author: "Ada",
    url: "https://design.example.com/posts/visual-systems",
    contentHtml:
      '<p>Intro</p><p><img src="https://cdn.example.com/diagram.png" alt="System Diagram" /></p>',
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
  },
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => [
      {
        id: 1,
        feedUrl: "https://design.example.com/feed.xml",
        siteUrl: "https://design.example.com",
        title: "Design Weekly",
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
    getSetting: vi.fn(async (key: string) =>
      key === "integrations" ? h.integrationsSetting : null,
    ),
    getRuleActions: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    saveImagesToEagle: h.saveImagesToEagle,
    runIntegration: h.runIntegration,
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

describe("Reader Eagle integration & one-click image save", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    useUi.setState({ selectedArticleId: 42, aiOpen: false, aiChatOpen: false });
    h.integrationsSetting = JSON.stringify({
      useAiSummary: false,
      builtins: {
        eagle: { enabled: true },
      },
      customs: [],
    });
    h.saveImagesToEagle.mockReset().mockResolvedValue(1);
    h.runIntegration.mockReset().mockResolvedValue({ url: null });
  });

  afterEach(() => {
    cleanup();
    useToasts.getState().clear();
    vi.restoreAllMocks();
  });

  it("renders Eagle directly in the reader toolbar and runs integration on click", async () => {
    renderReader();
    const eagleToolbarBtn = await screen.findByRole("button", {
      name: "Send to Eagle",
    });
    fireEvent.click(eagleToolbarBtn);

    await waitFor(() => {
      expect(h.runIntegration).toHaveBeenCalledWith({
        kind: "eagle",
        useAiSummary: false,
        config: {},
        articleId: 42,
      });
      expect(useToasts.getState().toasts.at(-1)?.text).toBe("Saved to Eagle");
    });
  });

  it("shows floating Save to Eagle button on image hover and saves in one click", async () => {
    let resolveSave!: (count: number) => void;
    h.saveImagesToEagle.mockImplementationOnce(
      () =>
        new Promise<number>((res) => {
          resolveSave = res;
        }),
    );

    const { container } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body img")).toBeTruthy(),
    );

    const img = container.querySelector(
      ".article-body img",
    ) as HTMLImageElement;
    fireEvent.mouseOver(img);

    const saveBtn = await screen.findByRole("button", {
      name: "Save to Eagle",
    });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(saveBtn.getAttribute("aria-busy")).toBe("true");
      expect(saveBtn.textContent).toContain("Saving…");
    });
    expect(h.saveImagesToEagle).toHaveBeenCalledWith({
      urls: ["https://cdn.example.com/diagram.png"],
      website: "https://design.example.com/posts/visual-systems",
      title: "System Diagram",
      referer: "https://design.example.com/posts/visual-systems",
      endpoint: null,
    });

    await act(async () => {
      resolveSave(1);
    });

    await waitFor(() => {
      expect(useToasts.getState().toasts.at(-1)?.text).toBe("Saved to Eagle");
    });
  });

  it("shows actionable error toast when Eagle is unreachable", async () => {
    h.saveImagesToEagle.mockRejectedValueOnce({ code: "eagleUnreachable" });

    const { container } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body img")).toBeTruthy(),
    );

    const img = container.querySelector(
      ".article-body img",
    ) as HTMLImageElement;
    fireEvent.mouseOver(img);
    fireEvent.click(
      await screen.findByRole("button", { name: "Save to Eagle" }),
    );

    await waitFor(() => {
      expect(useToasts.getState().toasts.at(-1)?.tone).toBe("error");
      expect(useToasts.getState().toasts.at(-1)?.text).toContain(
        "localhost:41595",
      );
    });
  });

  it("adds Save to Eagle to right-click image context menu and Lightbox when enabled", async () => {
    const { container } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body img")).toBeTruthy(),
    );

    const img = container.querySelector(
      ".article-body img",
    ) as HTMLImageElement;
    fireEvent.contextMenu(img, { clientX: 40, clientY: 40 });

    const menuItem = await screen.findByRole("menuitem", {
      name: "Save to Eagle",
    });
    fireEvent.click(menuItem);

    await waitFor(() => {
      expect(h.saveImagesToEagle).toHaveBeenCalledTimes(1);
    });

    // Click the image to open Lightbox and verify its Save to Eagle button works.
    fireEvent.click(img);
    const lightboxSaveBtn = await screen.findByRole("button", {
      name: "Save to Eagle",
    });
    fireEvent.click(lightboxSaveBtn);

    await waitFor(() => {
      expect(h.saveImagesToEagle).toHaveBeenCalledTimes(2);
    });
  });

  it("hides Eagle toolbar, hover button, and context menu item when Eagle is disabled", async () => {
    h.integrationsSetting = null;
    const { container } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body img")).toBeTruthy(),
    );

    expect(screen.queryByRole("button", { name: "Send to Eagle" })).toBeNull();

    const img = container.querySelector(
      ".article-body img",
    ) as HTMLImageElement;
    fireEvent.mouseOver(img);
    expect(screen.queryByRole("button", { name: "Save to Eagle" })).toBeNull();

    fireEvent.contextMenu(img, { clientX: 40, clientY: 40 });
    expect(
      screen.queryByRole("menuitem", { name: "Save to Eagle" }),
    ).toBeNull();
  });
});

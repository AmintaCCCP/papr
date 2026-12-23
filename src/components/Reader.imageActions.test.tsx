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
  copyImage: vi.fn(async () => {}),
  saveImage: vi.fn(async () => true),
  saveImagesToEagle: vi.fn(async () => 1),
  article: {
    id: 55,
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
    copyImage: h.copyImage,
    saveImage: h.saveImage,
    saveImagesToEagle: h.saveImagesToEagle,
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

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

describe("Reader article image Copy image and Save to local actions", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    useUi.setState({ selectedArticleId: 55, aiOpen: false, aiChatOpen: false });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.integrationsSetting = null;
    h.copyImage.mockReset().mockResolvedValue(undefined);
    h.saveImage.mockReset().mockResolvedValue(true);
    h.saveImagesToEagle.mockReset().mockResolvedValue(1);
  });

  afterEach(() => {
    cleanup();
    useToasts.getState().clear();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  it("shows Copy image and Save to local in hover overlay even when Eagle is disabled, with busy feedback and toasts", async () => {
    let resolveCopy!: () => void;
    h.copyImage.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveCopy = res;
        }),
    );

    const { container } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body img")).toBeTruthy(),
    );
    const bodyBefore = container.querySelector(".article-body")?.innerHTML;

    const img = container.querySelector(
      ".article-body img",
    ) as HTMLImageElement;
    fireEvent.mouseOver(img);

    const copyBtn = await screen.findByRole("button", { name: "Copy image" });
    const saveBtn = await screen.findByRole("button", {
      name: "Save to local",
    });
    expect(screen.queryByRole("button", { name: "Save to Eagle" })).toBeNull();
    // Overlay toolbar must not mutate .article-body DOM.
    expect(container.querySelector(".article-body")?.innerHTML).toBe(
      bodyBefore,
    );

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copyBtn.getAttribute("aria-busy")).toBe("true");
      expect((copyBtn as HTMLButtonElement).disabled).toBe(true);
      expect(h.copyImage).toHaveBeenCalledWith(
        "https://cdn.example.com/diagram.png",
        "https://design.example.com/posts/visual-systems",
      );
    });

    await act(async () => {
      resolveCopy();
    });
    await waitFor(() => {
      expect(useToasts.getState().toasts.at(-1)?.text).toBe("Image copied");
    });

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(h.saveImage).toHaveBeenCalledWith(
        "https://cdn.example.com/diagram.png",
        "https://design.example.com/posts/visual-systems",
        "System Diagram",
      );
      expect(useToasts.getState().toasts.at(-1)?.text).toBe("Image saved");
    });
  });

  it("handles Save to local dialog cancellation silently and surfaces copy/save errors", async () => {
    h.saveImage.mockResolvedValueOnce(false);
    h.copyImage.mockRejectedValueOnce({ code: "imageDecodeFailed" });

    const { container } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body img")).toBeTruthy(),
    );

    const img = container.querySelector(
      ".article-body img",
    ) as HTMLImageElement;
    fireEvent.mouseOver(img);

    const saveBtn = await screen.findByRole("button", {
      name: "Save to local",
    });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(h.saveImage).toHaveBeenCalledTimes(1));
    // Cancelled save dialog should produce no toast at all.
    expect(useToasts.getState().toasts).toEqual([]);

    const copyBtn = await screen.findByRole("button", { name: "Copy image" });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(useToasts.getState().toasts.at(-1)?.tone).toBe("error");
      expect(useToasts.getState().toasts.at(-1)?.text).toBe(
        "Couldn't decode this image format",
      );
    });
  });

  it("exposes Copy image and Save to local in right-click image context menu", async () => {
    const { container } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body img")).toBeTruthy(),
    );

    const img = container.querySelector(
      ".article-body img",
    ) as HTMLImageElement;
    fireEvent.contextMenu(img, { clientX: 40, clientY: 40 });

    const copyItem = await screen.findByRole("menuitem", {
      name: "Copy image",
    });
    fireEvent.click(copyItem);
    await waitFor(() => expect(h.copyImage).toHaveBeenCalledTimes(1));

    fireEvent.contextMenu(img, { clientX: 40, clientY: 40 });
    const saveItem = await screen.findByRole("menuitem", {
      name: "Save to local",
    });
    fireEvent.click(saveItem);
    await waitFor(() => expect(h.saveImage).toHaveBeenCalledTimes(1));
  });

  it("exposes Copy image and Save to local in Lightbox and resolves original data-papr-src URL", async () => {
    const { container } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body img")).toBeTruthy(),
    );

    const img = container.querySelector(
      ".article-body img",
    ) as HTMLImageElement;
    // Simulate a hotlink-recovered image whose DOM src is an inline data: URL
    // while data-papr-src holds the original unproxied URL.
    img.dataset.paprSrc = "https://origin.example.com/full-res.png";
    img.setAttribute("src", "data:image/png;base64,AAAA");

    fireEvent.click(img);

    const lightboxCopy = await screen.findByRole("button", {
      name: "Copy image",
    });
    const lightboxSave = await screen.findByRole("button", {
      name: "Save to local",
    });

    fireEvent.click(lightboxCopy);
    await waitFor(() => {
      expect(h.copyImage).toHaveBeenCalledWith(
        "https://origin.example.com/full-res.png",
        "https://design.example.com/posts/visual-systems",
      );
    });

    fireEvent.click(lightboxSave);
    await waitFor(() => {
      expect(h.saveImage).toHaveBeenCalledWith(
        "https://origin.example.com/full-res.png",
        "https://design.example.com/posts/visual-systems",
        "System Diagram",
      );
    });
  });

  it("groups Copy image, Save to local, and Save to Eagle together when Eagle is enabled", async () => {
    h.integrationsSetting = JSON.stringify({
      useAiSummary: false,
      builtins: { eagle: { enabled: true } },
      customs: [],
    });

    const { container } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body img")).toBeTruthy(),
    );

    const img = container.querySelector(
      ".article-body img",
    ) as HTMLImageElement;
    fireEvent.mouseOver(img);

    expect(
      await screen.findByRole("button", { name: "Copy image" }),
    ).toBeTruthy();
    expect(
      await screen.findByRole("button", { name: "Save to local" }),
    ).toBeTruthy();
    expect(
      await screen.findByRole("button", { name: "Save to Eagle" }),
    ).toBeTruthy();
  });
});

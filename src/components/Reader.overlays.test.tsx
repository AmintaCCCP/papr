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
import ConfirmDialog from "./ConfirmDialog";
import Reader from "./Reader";

const h = vi.hoisted(() => ({
  getArticle: vi.fn(),
  openPageView: vi.fn(async () => {}),
  closePageView: vi.fn(async () => {}),
  setPageViewBounds: vi.fn(async () => {}),
  setPageViewVisible: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: h.getArticle,
    openPageView: h.openPageView,
    closePageView: h.closePageView,
    setPageViewBounds: h.setPageViewBounds,
    setPageViewVisible: h.setPageViewVisible,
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

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const standardArticle = {
  id: 601,
  feedId: 12,
  feedTitle: "Engineering Blog",
  sourceType: "rss" as const,
  title: "Native Overlay Layering",
  author: "Author",
  url: "https://example.com/native-overlay-layering",
  contentHtml: "<p>Readable article body.</p>",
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

const podcastArticleWithChapters = {
  ...standardArticle,
  id: 602,
  sourceType: "podcast" as const,
  title: "Calm Podcast Episode",
  contentHtml: "<p>00:00 Intro</p><p>05:30 Deep Dive</p><p>15:00 Wrap Up</p>",
  enclosures: [
    {
      url: "https://example.com/episode.mp3",
      mimeType: "audio/mpeg",
      lengthBytes: 12345678,
      durationSecs: 1800,
    },
  ],
};

function renderWithQc(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("Reader page-view overlay hiding and Podcast Chapters contract", () => {
  beforeEach(() => {
    localStorage.clear();
    h.getArticle.mockReset();
    h.openPageView.mockReset().mockResolvedValue(undefined);
    h.closePageView.mockReset().mockResolvedValue(undefined);
    h.setPageViewBounds.mockReset().mockResolvedValue(undefined);
    h.setPageViewVisible.mockReset().mockResolvedValue(undefined);
    useUi.setState({
      selectedArticleId: 601,
      readerView: "reader",
      modalOpen: false,
      menuOpen: false,
      focusMode: false,
    });
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("hides and restores page-view on component-local overlays without reloading", async () => {
    h.getArticle.mockResolvedValue(standardArticle);
    useUi.setState({ selectedArticleId: 601 });

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    // Enter Web View via the toolbar button.
    const moreBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="reader-more-menu-btn"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(moreBtn);
    const webBtn = screen.getByRole("menuitemcheckbox", {
      name: "Open original page here",
    });
    fireEvent.click(webBtn);

    await waitFor(() => {
      expect(h.openPageView).toHaveBeenCalledTimes(1);
    });
    h.setPageViewVisible.mockClear();

    // 1. Opening ReaderTypographyPopover hides page-view without closing/reopening it.
    const typoBtn = container.querySelector<HTMLButtonElement>(".tb-aa");
    expect(typoBtn).not.toBeNull();
    fireEvent.click(typoBtn as HTMLButtonElement);

    await waitFor(() => {
      expect(container.querySelector(".reader-typo-pop")).not.toBeNull();
      expect(h.setPageViewVisible).toHaveBeenLastCalledWith(false);
    });
    expect(h.openPageView).toHaveBeenCalledTimes(1);
    expect(h.closePageView).not.toHaveBeenCalled();

    // 2. Stacking a ConfirmDialog while typography is open keeps page-view hidden.
    const dialogMount = render(
      <ConfirmDialog
        title="Mark all read"
        message="Confirm?"
        confirmLabel="Mark read"
        onConfirm={() => {}}
        onClose={() => {}}
      />,
    );
    // Closing typography while ConfirmDialog is still mounted must NOT restore page-view yet.
    fireEvent.click(typoBtn as HTMLButtonElement);
    await waitFor(() => {
      expect(container.querySelector(".reader-typo-pop")).toBeNull();
    });
    expect(h.setPageViewVisible).toHaveBeenLastCalledWith(false);

    // 3. Unmounting the last active overlay restores page-view without reloading.
    dialogMount.unmount();
    await waitFor(() => {
      expect(h.setPageViewVisible).toHaveBeenLastCalledWith(true);
    });
    expect(h.openPageView).toHaveBeenCalledTimes(1);
    expect(h.closePageView).not.toHaveBeenCalled();
  });

  it("marks Podcast Chapters popover with data-papr-overlay, ignores IME Escape, and closes via capture-phase Escape", async () => {
    h.getArticle.mockResolvedValue(podcastArticleWithChapters);
    useUi.setState({ selectedArticleId: 602 });

    const bubbleEscape = vi.fn();
    const onBubble = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        bubbleEscape();
      }
    };
    window.addEventListener("keydown", onBubble);

    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const chaptersBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(
        ".podcast-chapters-wrap .episode-action-btn",
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(chaptersBtn);

    const popover = await waitFor(() => {
      const el = container.querySelector(".podcast-chapters-popover");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(popover.getAttribute("data-papr-overlay")).toBe("popover");

    // IME-composing Escape must not close the chapters popover.
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(container.querySelector(".podcast-chapters-popover")).toBeTruthy();

    const keyCode229Ev = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    });
    Object.defineProperty(keyCode229Ev, "keyCode", { value: 229 });
    window.dispatchEvent(keyCode229Ev);
    expect(container.querySelector(".podcast-chapters-popover")).toBeTruthy();

    // Normal Escape closes the chapters popover and prevents default.
    bubbleEscape.mockClear();
    const escEv = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    });
    act(() => {
      window.dispatchEvent(escEv);
    });

    expect(escEv.defaultPrevented).toBe(true);
    expect(bubbleEscape).not.toHaveBeenCalled();
    expect(container.querySelector(".podcast-chapters-popover")).toBeNull();

    window.removeEventListener("keydown", onBubble);
  });
});

// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import type { Feed } from "../types";

const SAMPLE_FEED: Feed = {
  id: 101,
  title: "Rust Weekly",
  feedUrl: "https://this-week-in-rust.org/rss.xml",
  siteUrl: "https://this-week-in-rust.org",
  description: null,
  faviconUrl: null,
  folderId: null,
  unreadCount: 3,
  fetchError: null,
  lastFetchedAt: null,
  refreshIntervalMin: null,
  sourceType: "rss",
  openMode: null,
  autoTranslate: false,
};

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: vi.fn(async () => [SAMPLE_FEED]),
    listFolders: vi.fn(async () => []),
    smartCounts: vi.fn(async () => ({
      all: 3,
      unread: 3,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    })),
    listTags: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    listSavedViews: vi.fn(async () => []),
    listPinnedSavedViewCounts: vi.fn(async () => []),
  };
});

import Sidebar from "./Sidebar";

describe("Sidebar feed context menu — Copy Feed URL", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(cleanup);

  function renderSidebar(onToast: (msg: string) => void) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={qc}>
        <Sidebar
          onAddFeed={() => {}}
          onOpenSettings={() => {}}
          onSearchClick={() => {}}
          onEditFeed={() => {}}
          onRefresh={() => {}}
          refreshing={false}
          onToast={onToast}
        />
      </QueryClientProvider>,
    );
  }

  it("copies the original feedUrl to clipboard and shows a success toast", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onToast = vi.fn();
    const { getByText } = renderSidebar(onToast);

    const feedItem = await waitFor(() => getByText("Rust Weekly"));
    const row = feedItem.closest(".sb-item");
    if (!row) throw new Error("Expected sidebar item row");
    fireEvent.contextMenu(row);

    const copyBtn = await waitFor(() =>
      getByText(i18n.t("sidebar.copyFeedUrl")),
    );
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(SAMPLE_FEED.feedUrl);
      expect(onToast).toHaveBeenCalledWith(
        i18n.t("sidebar.toastFeedUrlCopied"),
      );
    });
  });

  it("shows a fallback failure toast when clipboard write rejects", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("clipboard denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onToast = vi.fn();
    const { getByText } = renderSidebar(onToast);

    const feedItem = await waitFor(() => getByText("Rust Weekly"));
    const row = feedItem.closest(".sb-item");
    if (!row) throw new Error("Expected sidebar item row");
    fireEvent.contextMenu(row);

    const copyBtn = await waitFor(() =>
      getByText(i18n.t("sidebar.copyFeedUrl")),
    );
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(SAMPLE_FEED.feedUrl);
      expect(onToast).toHaveBeenCalledWith(
        i18n.t("sidebar.toastFeedUrlCopyFailed"),
      );
    });
  });
});

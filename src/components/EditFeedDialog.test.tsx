// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { Feed, HtmlPreviewResponse, HtmlSelectorRecipe } from "../types";
import EditFeedDialog from "./EditFeedDialog";

const SAVED_RECIPE: HtmlSelectorRecipe = {
  targetUrl: "https://notes.example.com/blog",
  itemSelector: "article.post",
  titleSelector: "h2 a",
  linkSelector: "h2 a",
  summarySelector: "p.excerpt",
  dateSelector: "time",
  imageSelector: null,
  linkAttr: null,
};

const HTML_FEED: Feed = {
  id: 42,
  title: "Quiet Engineering Notes",
  feedUrl: "https://notes.example.com/blog",
  siteUrl: "https://notes.example.com/blog",
  description: null,
  faviconUrl: null,
  folderId: null,
  unreadCount: 0,
  fetchError: "No items matched",
  lastFetchedAt: null,
  refreshIntervalMin: null,
  sourceType: "html_selector",
  openMode: null,
  autoTranslate: false,
};

const h = vi.hoisted(() => ({
  getHtmlSelectorRecipe: vi.fn(
    async (_feedId: number): Promise<HtmlSelectorRecipe> => SAVED_RECIPE,
  ),
  previewHtmlSelectorFeed: vi.fn(
    async (
      url: string,
      recipe: HtmlSelectorRecipe | null,
    ): Promise<HtmlPreviewResponse> => ({
      docUrl: url,
      pageTitle: "Quiet Engineering Notes",
      recipe: recipe ?? SAVED_RECIPE,
      suggestions: [],
      samples: [
        {
          title: "Repaired Post 1",
          url: "https://notes.example.com/posts/1",
          summary: "Now matching the updated DOM",
          publishedAt: "2026-04-05T00:00:00Z",
          imageUrl: null,
        },
      ],
      totalItems: 1,
    }),
  ),
  updateHtmlSelectorRecipe: vi.fn(
    async (_feedId: number, _recipe: HtmlSelectorRecipe): Promise<Feed> =>
      HTML_FEED,
  ),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getHtmlSelectorRecipe: h.getHtmlSelectorRecipe,
    previewHtmlSelectorFeed: h.previewHtmlSelectorFeed,
    updateHtmlSelectorRecipe: h.updateHtmlSelectorRecipe,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("EditFeedDialog for html_selector feeds", () => {
  it("loads saved selector recipe, previews edits, and saves updated recipe", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onToast = vi.fn();
    const onClose = vi.fn();

    const { getByLabelText, getByRole, getByText } = render(
      <QueryClientProvider client={qc}>
        <EditFeedDialog feed={HTML_FEED} onToast={onToast} onClose={onClose} />
      </QueryClientProvider>,
    );

    const itemInput = (await waitFor(() =>
      getByLabelText("Item selector"),
    )) as HTMLInputElement;
    await waitFor(() => {
      expect(itemInput.value).toBe("article.post");
    });

    fireEvent.change(itemInput, { target: { value: "section.entry" } });
    fireEvent.click(getByRole("button", { name: "Preview" }));

    await waitFor(() => {
      expect(h.previewHtmlSelectorFeed).toHaveBeenCalledWith(
        "https://notes.example.com/blog",
        expect.objectContaining({
          itemSelector: "section.entry",
          titleSelector: "h2 a",
        }),
      );
      expect(getByText("Repaired Post 1")).toBeTruthy();
    });

    fireEvent.click(getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(h.updateHtmlSelectorRecipe).toHaveBeenCalledWith(
        42,
        expect.objectContaining({
          targetUrl: "https://notes.example.com/blog",
          itemSelector: "section.entry",
          titleSelector: "h2 a",
        }),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});

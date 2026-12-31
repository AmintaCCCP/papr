// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { ArticleDetail } from "../types";
import BriefingSourcePreview from "./BriefingSourcePreview";

const mocks = vi.hoisted(() => ({
  getArticle: vi.fn<(id: number) => Promise<ArticleDetail>>(),
  markStarred: vi.fn<(id: number, starred: boolean) => Promise<void>>(),
  markReadLater: vi.fn<(id: number, value: boolean) => Promise<void>>(),
  markRead: vi.fn<(id: number, read: boolean) => Promise<void>>(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: mocks.getArticle,
    markStarred: mocks.markStarred,
    markReadLater: mocks.markReadLater,
    markRead: mocks.markRead,
  };
});

function makeArticleDetail(
  id: number,
  overrides: Partial<ArticleDetail> = {},
): ArticleDetail {
  return {
    id,
    feedId: 1,
    feedTitle: "Editorial Weekly",
    sourceType: "rss",
    title: `Article Title ${id}`,
    author: "Ada Lovelace",
    url: `https://example.com/${id}`,
    contentHtml: "<p>Fallback HTML paragraph content.</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: new Date(Date.now() - 3600_000).toISOString(),
    isRead: false,
    isStarred: false,
    readLater: false,
    aiSummary: "Structured AI summary of the article.",
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
    ...overrides,
  };
}

function renderPreview(
  props: Partial<React.ComponentProps<typeof BriefingSourcePreview>> = {},
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const citations = [
    { articleId: 101, label: "First Story" },
    { articleId: 202, label: "Second Story" },
  ];
  const onSelectCitation = vi.fn();
  const onClose = vi.fn();
  const onOpenFull = vi.fn();

  const res = render(
    <QueryClientProvider client={qc}>
      <BriefingSourcePreview
        citation={citations[0]}
        citations={citations}
        onSelectCitation={onSelectCitation}
        onClose={onClose}
        onOpenFull={onOpenFull}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { ...res, qc, citations, onSelectCitation, onClose, onOpenFull };
}

describe("BriefingSourcePreview", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    mocks.getArticle.mockReset();
    mocks.markStarred.mockReset().mockResolvedValue(undefined);
    mocks.markReadLater.mockReset().mockResolvedValue(undefined);
    mocks.markRead.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders article metadata, AI summary, and toggles star/readLater/read optimistically", async () => {
    mocks.getArticle.mockResolvedValue(makeArticleDetail(101));

    const { onOpenFull } = renderPreview();

    await waitFor(() => {
      expect(screen.getByText("Article Title 101")).toBeTruthy();
    });
    expect(screen.getByText("Editorial Weekly")).toBeTruthy();
    expect(
      screen.getByText("Structured AI summary of the article."),
    ).toBeTruthy();
    expect(screen.getByText("· 1 / 2")).toBeTruthy();

    const starBtn = screen.getByRole("button", { name: "星标" });
    fireEvent.click(starBtn);
    await waitFor(() => {
      expect(mocks.markStarred).toHaveBeenCalledWith(101, true);
      expect(screen.getByRole("button", { name: "取消星标" })).toBeTruthy();
    });

    const laterBtn = screen.getByRole("button", { name: "稍后阅读" });
    fireEvent.click(laterBtn);
    await waitFor(() => {
      expect(mocks.markReadLater).toHaveBeenCalledWith(101, true);
      expect(screen.getByRole("button", { name: "移出稍后" })).toBeTruthy();
    });

    const readBtn = screen.getByRole("button", { name: "标为已读" });
    fireEvent.click(readBtn);
    await waitFor(() => {
      expect(mocks.markRead).toHaveBeenCalledWith(101, true);
      expect(screen.getByRole("button", { name: "标为未读" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "进入全文精读" }));
    expect(onOpenFull).toHaveBeenCalledWith({
      articleId: 101,
      label: "First Story",
    });
  });

  it("falls back to plain-text excerpt when aiSummary is empty and supports prev/next and Escape", async () => {
    mocks.getArticle.mockResolvedValue(
      makeArticleDetail(101, {
        aiSummary: null,
        extractedHtml: "<p>Clean extracted text without markup.</p>",
      }),
    );

    const { onSelectCitation, onClose } = renderPreview();

    await waitFor(() => {
      expect(
        screen.getByText("Clean extracted text without markup."),
      ).toBeTruthy();
    });

    const prevBtn = screen.getByRole("button", { name: "上一篇来源" });
    const nextBtn = screen.getByRole("button", { name: "下一篇来源" });
    expect((prevBtn as HTMLButtonElement).disabled).toBe(true);
    expect((nextBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(nextBtn);
    expect(onSelectCitation).toHaveBeenCalledWith({
      articleId: 202,
      label: "Second Story",
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows deleted/error state with retry button and recovers on retry", async () => {
    mocks.getArticle
      .mockRejectedValueOnce(new Error("Article not found"))
      .mockResolvedValueOnce(makeArticleDetail(101));

    renderPreview();

    await waitFor(() => {
      expect(screen.getByText("无法加载该原文")).toBeTruthy();
      expect(screen.getByText("原文可能已被删除或取消订阅")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(screen.getByText("Article Title 101")).toBeTruthy();
    });
  });
});

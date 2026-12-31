// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useToasts } from "../toast";
import type { ArticleSummary } from "../types";
import MarkOlderReadMenu from "./MarkOlderReadMenu";

const mocks = vi.hoisted(() => ({
  listArticles: vi.fn<(...args: unknown[]) => Promise<ArticleSummary[]>>(),
  markArticlesReadIds:
    vi.fn<(ids: number[], read: boolean) => Promise<number[]>>(),
  markArticlesRead: vi.fn<(ids: number[], read: boolean) => Promise<number>>(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listArticles: mocks.listArticles,
    markArticlesReadIds: mocks.markArticlesReadIds,
    markArticlesRead: mocks.markArticlesRead,
  };
});

function makeUnread(id: number, daysAgo: number): ArticleSummary {
  const publishedAt = new Date(
    Date.now() - daysAgo * 24 * 60 * 60 * 1000,
  ).toISOString();
  return {
    id,
    feedId: 1,
    feedTitle: "Feed",
    sourceType: "rss",
    title: `Unread ${id}`,
    author: null,
    snippet: null,
    imageUrl: null,
    url: `https://example.com/${id}`,
    publishedAt,
    isRead: false,
    isStarred: false,
    readLater: false,
    articleKind: "standard",
    mergedSourceCount: 0,
  };
}

describe("MarkOlderReadMenu", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    useToasts.getState().clear();
    mocks.listArticles.mockReset();
    mocks.markArticlesReadIds.mockReset();
    mocks.markArticlesRead.mockReset().mockResolvedValue(0);
  });

  afterEach(() => {
    cleanup();
    useToasts.getState().clear();
  });

  it("loads live unread counts, disables 0-count options, and supports keyboard navigation + Escape focus restore", async () => {
    // 1 article 0.2d ago (today), 2 articles 2d ago (>1d, <3d) -> 1d: 2, 3d: 0, 7d: 0, all: 3
    mocks.listArticles.mockResolvedValue([
      makeUnread(1, 0.2),
      makeUnread(2, 2),
      makeUnread(3, 2.2),
    ]);

    render(
      <MarkOlderReadMenu
        query={{ kind: "all" }}
        triageFilter="all"
        onRequestMarkAll={vi.fn()}
        onAfterMarkRead={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "按时间清理未读选项" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const item1d = await screen.findByRole("menuitem", { name: /清理 1 天前/ });
    const item3d = screen.getByRole("menuitem", { name: /清理 3 天前/ });
    const item7d = screen.getByRole("menuitem", { name: /清理 7 天前/ });
    const itemAll = screen.getByRole("menuitem", { name: /全部标为已读/ });

    await waitFor(() => {
      expect(item1d.textContent).toContain("2");
      expect((item3d as HTMLButtonElement).disabled).toBe(true);
      expect((item7d as HTMLButtonElement).disabled).toBe(true);
      expect((itemAll as HTMLButtonElement).disabled).toBe(false);
    });

    // ArrowDown cycles across enabled items (item1d -> itemAll)
    item1d.focus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(itemAll);

    // Escape closes menu and restores focus to trigger
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("marks older unread articles as read, refreshes, and pushes an undo toast that restores them", async () => {
    const articles = [
      makeUnread(10, 0.1),
      makeUnread(11, 4),
      makeUnread(12, 8),
    ];
    mocks.listArticles.mockResolvedValue(articles);
    mocks.markArticlesReadIds.mockResolvedValue([11, 12]);
    const onAfterMarkRead = vi.fn();

    render(
      <MarkOlderReadMenu
        query={{ kind: "all" }}
        triageFilter="all"
        onRequestMarkAll={vi.fn()}
        onAfterMarkRead={onAfterMarkRead}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "按时间清理未读选项" }));
    const item3d = await screen.findByRole("menuitem", { name: /清理 3 天前/ });
    await waitFor(() =>
      expect((item3d as HTMLButtonElement).disabled).toBe(false),
    );

    fireEvent.click(item3d);

    await waitFor(() => {
      expect(mocks.markArticlesReadIds).toHaveBeenCalledWith([11, 12], true);
      expect(onAfterMarkRead).toHaveBeenCalledTimes(1);
    });

    // Undo toast pushed and restores exact changed IDs
    const toasts = useToasts.getState().toasts;
    expect(toasts.length).toBeGreaterThan(0);
    const undoToast = toasts[toasts.length - 1];
    expect(undoToast.text).toContain("2");
    expect(undoToast.action).toBeDefined();

    undoToast.action?.run();
    await waitFor(() => {
      expect(mocks.markArticlesRead).toHaveBeenCalledWith([11, 12], false);
      expect(onAfterMarkRead).toHaveBeenCalledTimes(2);
    });
  });

  it("delegates '全部标为已读' to onRequestMarkAll", async () => {
    mocks.listArticles.mockResolvedValue([makeUnread(1, 0.2)]);
    const onRequestMarkAll = vi.fn();

    render(
      <MarkOlderReadMenu
        query={{ kind: "all" }}
        triageFilter="all"
        onRequestMarkAll={onRequestMarkAll}
        onAfterMarkRead={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "按时间清理未读选项" }));
    const itemAll = await screen.findByRole("menuitem", {
      name: /全部标为已读/,
    });
    await waitFor(() =>
      expect((itemAll as HTMLButtonElement).disabled).toBe(false),
    );

    fireEvent.click(itemAll);
    expect(onRequestMarkAll).toHaveBeenCalledTimes(1);
  });
});

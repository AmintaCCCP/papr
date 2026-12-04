// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicOverview } from "../types";

vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
  }
});

const h = vi.hoisted(() => ({
  overviews: vi.fn(),
  update: vi.fn(),
  rematch: vi.fn(),
  remove: vi.fn(),
  markAll: vi.fn(),
  timeline: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listTopicOverviews: h.overviews,
    updateTopic: h.update,
    topicRematchAll: h.rematch,
    deleteTopic: h.remove,
    markAllRead: h.markAll,
    topicListTimeline: h.timeline,
  };
});

import TopicOverviewView from "./TopicOverviewView";
import { useUi } from "../store";

function overview(patch: Partial<TopicOverview>): TopicOverview {
  return {
    id: 1,
    name: "Rust",
    description: "Systems language",
    color: "clay",
    seedTags: ["rust"],
    mutedTags: [],
    threshold: 0.6,
    pinned: true,
    position: 0,
    articleCount: 12,
    unreadCount: 4,
    milestoneCount: 2,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    dailyCounts14d: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 2],
    todayCount: 2,
    recent3dCount: 3,
    prev3dCount: 1,
    deltaPct: 200,
    attentionScore: 4.0,
    topTags: ["rust"],
    milestones14d: [],
    ...patch,
  };
}

const rows = [
  overview({}),
  overview({
    id: 2,
    name: "SQLite",
    description: "",
    pinned: false,
    articleCount: 3,
    unreadCount: 1,
    milestoneCount: 0,
    todayCount: 1,
    recent3dCount: 1,
    prev3dCount: 0,
    deltaPct: null,
    attentionScore: 1.0,
  }),
];

function renderView() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TopicOverviewView />
    </QueryClientProvider>,
  );
}

describe("TopicOverviewView", () => {
  beforeEach(() => {
    h.overviews.mockReset();
    h.overviews.mockResolvedValue(rows);
    h.update.mockReset();
    h.update.mockResolvedValue(undefined);
    h.rematch.mockReset();
    h.remove.mockReset();
    h.markAll.mockReset();
    h.timeline.mockReset();
    h.timeline.mockResolvedValue([]);
    useUi.getState().setTopicsOverviewOpen(true);
  });
  afterEach(cleanup);

  it("renders the real aggregates, the trend and a 14-cell heat strip per lane", async () => {
    const { findByText, getAllByText, container } = renderView();

    await findByText("Rust");
    expect(getAllByText("4.0")).toHaveLength(1);
    expect(getAllByText("+200%")).toHaveLength(1);
    expect(getAllByText("12 articles · 4 unread · 2 milestones")).toHaveLength(1);
    // An empty previous window is shown as "new", never as +∞.
    expect(getAllByText("new")).toHaveLength(1);
    expect(container.querySelectorAll(".topic-heat-cell")).toHaveLength(28);
  });

  it("opens a lane and toggles its pin from the board", async () => {
    const { findAllByRole, getAllByText } = renderView();

    const open = await findAllByRole("button", { name: /Open/ });
    fireEvent.click(open[0]);
    const st = useUi.getState();
    expect(st.query).toEqual({ kind: "topic", value: 1 });
    expect(st.topicsOverviewOpen).toBe(false);

    fireEvent.click(getAllByText("Unpin from briefing")[0]);
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    expect(h.update.mock.calls[0][0]).toBe(1);
    expect(h.update.mock.calls[0][1].pinned).toBe(false);
  });

  it("opens the cross-topic axis tab and expands a day's clues into the Reader", async () => {
    const today = new Date().toISOString().slice(0, 10);
    h.overviews.mockResolvedValue([
      overview({
        milestones14d: [{ articleId: 9, title: "Milestone hit", date: today, note: "key" }],
        dailyCounts14d: Array.from({ length: 14 }, (_, i) => (i === 13 ? 2 : 0)),
      }),
    ]);
    h.timeline.mockResolvedValue([
      {
        date: today,
        items: [
          {
            article: {
              id: 9,
              feedId: 1,
              feedTitle: "Feed",
              sourceType: "rss",
              title: "Milestone hit",
              author: null,
              snippet: null,
              imageUrl: null,
              url: null,
              publishedAt: `${today}T00:00:00Z`,
              isRead: false,
              isStarred: false,
              readLater: false,
              articleKind: "standard",
              mergedSourceCount: 0,
              triage: null,
            },
            matchScore: 0.9,
            matchSource: "tag" as const,
            matchedTag: "rust",
            milestone: { id: 1, topicId: 1, articleId: 9, note: "key", pinnedAt: "" },
          },
        ],
      },
    ]);

    const { findByText, getByRole, container } = renderView();
    await findByText("Rust");

    // Baseline: the axis tab is not mounted until selected.
    expect(container.querySelector(".topic-axis")).toBeNull();
    fireEvent.click(getByRole("button", { name: "14-day timeline" }));

    const cell = await waitFor(() => {
      const c = container.querySelector<HTMLButtonElement>(
        `.topic-axis-row .topic-axis-cell[title^="${today}"]`,
      );
      expect(c).not.toBeNull();
      return c!;
    });
    // The milestone renders as the hollow ring on its date column.
    expect(cell.querySelector(".topic-axis-dot")).not.toBeNull();

    fireEvent.click(cell);
    await waitFor(() => expect(h.timeline).toHaveBeenCalledWith(1, 14));
    const article = await findByText("Milestone hit");
    expect(container.querySelector(".topic-axis-clues")).not.toBeNull();

    fireEvent.click(article.closest("button")!);
    const st = useUi.getState();
    expect(st.selectedArticleId).toBe(9);
    expect(st.topicsOverviewOpen).toBe(false);
  });
});

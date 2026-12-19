// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArticleSummary, TopicTimelineDay } from "../types";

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
  timeline: vi.fn(),
  prompt: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    topicListTimeline: h.timeline,
    topicBuildTimelinePrompt: h.prompt,
  };
});

import { useUi } from "../store";
import TopicTimelineView from "./TopicTimelineView";

const article = (id: number, title: string): ArticleSummary => ({
  id,
  feedId: 1,
  feedTitle: "Feed",
  sourceType: "rss",
  title,
  author: null,
  snippet: null,
  imageUrl: null,
  url: null,
  publishedAt: "2026-01-10T00:00:00Z",
  isRead: false,
  isStarred: false,
  readLater: false,
  articleKind: "standard",
  mergedSourceCount: 0,
  triage: null,
});

const days: TopicTimelineDay[] = [
  {
    date: "2026-01-10",
    items: [
      {
        article: article(1, "Agent frameworks"),
        matchScore: 0.88,
        matchSource: "both",
        matchedTag: "ai",
        milestone: null,
      },
    ],
  },
];

describe("TopicTimelineView", () => {
  beforeEach(() => {
    h.timeline.mockReset();
    h.prompt.mockReset();
    useUi.getState().setAiChatOpen(false);
  });
  afterEach(cleanup);

  it("renders days and queues the 14-day prompt to the AI chat panel", async () => {
    h.timeline.mockResolvedValue(days);
    h.prompt.mockResolvedValue("Summarize this topic");

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText, getByText } = render(
      <QueryClientProvider client={qc}>
        <TopicTimelineView
          topicId={4}
          topicName="Agents"
          days={14}
          onDaysChange={() => {}}
          onOpenArticle={() => {}}
        />
      </QueryClientProvider>,
    );

    await findByText("Agent frameworks");
    expect(getByText("2026-01-10")).toBeTruthy();

    fireEvent.click(getByText(/Summarize the last 14 days/));
    await waitFor(() => expect(h.prompt).toHaveBeenCalledWith(4, 14));

    const pending = useUi.getState().aiPendingPrompt;
    expect(pending?.text).toBe("Summarize this topic");
    expect(pending?.contexts).toEqual([
      { kind: "topic", topicId: 4, name: "Agents" },
    ]);
    expect(useUi.getState().aiChatOpen).toBe(true);
  });

  it("opens the article from a whole-row button, not just the title", async () => {
    h.timeline.mockResolvedValue(days);
    const onOpen = vi.fn();

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText } = render(
      <QueryClientProvider client={qc}>
        <TopicTimelineView
          topicId={4}
          topicName="Agents"
          days={14}
          onDaysChange={() => {}}
          onOpenArticle={onOpen}
          selectedArticleId={1}
        />
      </QueryClientProvider>,
    );

    const title = await findByText("Agent frameworks");
    // The title lives inside the row's <button>; a native button is what gives
    // the row Enter/Space activation and a focus ring for free.
    const row = title.closest("button");
    expect(row).not.toBeNull();
    expect(row?.querySelector(".topic-timeline-meta")).not.toBeNull();
    fireEvent.click(row!);
    expect(onOpen).toHaveBeenCalledWith(1);
    // The selected row carries the active style.
    expect(title.closest(".topic-timeline-item")?.className).toContain(
      "active",
    );
  });

  it("focuses one day from the 14-cell strip and restores all on a second click", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000)
      .toISOString()
      .slice(0, 10);
    h.timeline.mockResolvedValue([
      {
        date: today,
        items: [
          {
            article: article(2, "Today article"),
            matchScore: 0.8,
            matchSource: "tag" as const,
            matchedTag: "ai",
            milestone: null,
          },
        ],
      },
      {
        date: yesterday,
        items: [
          {
            article: article(3, "Yesterday article"),
            matchScore: 0.8,
            matchSource: "tag" as const,
            matchedTag: "ai",
            milestone: null,
          },
        ],
      },
    ]);

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText, getByTitle, queryByText, container } = render(
      <QueryClientProvider client={qc}>
        <TopicTimelineView
          topicId={4}
          topicName="Agents"
          days={14}
          onDaysChange={() => {}}
          onOpenArticle={() => {}}
          selectedArticleId={null}
        />
      </QueryClientProvider>,
    );

    await findByText("Yesterday article");
    expect(container.querySelectorAll(".topic-daystrip-cell")).toHaveLength(14);

    const cell = getByTitle(`${today} · 1`);
    fireEvent.click(cell);
    expect(queryByText("Yesterday article")).toBeNull();
    expect(container.querySelector(".topic-day-focus")?.textContent).toContain(
      today,
    );

    fireEvent.click(getByTitle(`${today} · 1`));
    await findByText("Yesterday article");
    expect(container.querySelector(".topic-day-focus")).toBeNull();
  });

  it("mounts only a window of rows for a long timeline", async () => {
    const many: TopicTimelineDay[] = [
      {
        date: "2026-01-10",
        items: Array.from({ length: 300 }, (_, i) => ({
          article: article(i + 1, `Article ${i + 1}`),
          matchScore: 0.8,
          matchSource: "vector" as const,
          matchedTag: null,
          milestone: null,
        })),
      },
    ];
    h.timeline.mockResolvedValue(many);

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container, findByText } = render(
      <QueryClientProvider client={qc}>
        <TopicTimelineView
          topicId={4}
          topicName="Agents"
          days={14}
          onDaysChange={() => {}}
          onOpenArticle={() => {}}
        />
      </QueryClientProvider>,
    );

    await findByText("Article 1");
    const mounted = container.querySelectorAll(".topic-timeline-item").length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(300);
  });

  it("places .topic-timeline-row and .topic-pin-btn.icon-btn-sm as siblings in .topic-timeline-head", async () => {
    h.timeline.mockResolvedValue(days);
    const onOpen = vi.fn();

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container, findByText } = render(
      <QueryClientProvider client={qc}>
        <TopicTimelineView
          topicId={4}
          topicName="Agents"
          days={14}
          onDaysChange={() => {}}
          onOpenArticle={onOpen}
        />
      </QueryClientProvider>,
    );

    await findByText("Agent frameworks");
    const head = container.querySelector(".topic-timeline-head");
    expect(head).not.toBeNull();
    const rowBtn = head?.querySelector("button.topic-timeline-row");
    const pinBtn = head?.querySelector("button.topic-pin-btn.icon-btn-sm");
    expect(rowBtn).not.toBeNull();
    expect(pinBtn).not.toBeNull();
    expect(rowBtn?.parentElement).toBe(head);
    expect(pinBtn?.parentElement).toBe(head);
    expect(rowBtn?.contains(pinBtn as Node)).toBe(false);

    // Clicking pin opens the milestone editor without opening the article.
    fireEvent.click(pinBtn as HTMLButtonElement);
    expect(onOpen).not.toHaveBeenCalled();
    expect(container.querySelector(".topic-milestone-editor")).not.toBeNull();
  });
});

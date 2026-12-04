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

import TopicTimelineView from "./TopicTimelineView";
import { useUi } from "../store";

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

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
    expect(pending?.contexts).toEqual([{ kind: "topic", topicId: 4, name: "Agents" }]);
    expect(useUi.getState().aiChatOpen).toBe(true);
  });
});

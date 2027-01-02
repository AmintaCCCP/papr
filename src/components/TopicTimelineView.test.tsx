// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArticleSummary, TopicTimelineDay } from "../types";

const h = vi.hoisted(() => ({
  timeline: vi.fn(),
  prompt: vi.fn(),
  markRead: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    topicListTimeline: h.timeline,
    topicBuildTimelinePrompt: h.prompt,
    markArticlesRead: h.markRead,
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
    h.markRead.mockReset();
    h.markRead.mockResolvedValue(undefined);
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
    fireEvent.click(row as HTMLButtonElement);
    expect(onOpen).toHaveBeenCalledWith(1);
    // The selected row carries the active style.
    expect(title.closest(".topic-timeline-item")?.className).toContain(
      "active",
    );
  });

  it("hides the calendar and filter strip by default, focuses one day from the Filter Popover, and restores all on a second click", async () => {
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
            matchScore: 0.85,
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
            matchScore: 0.65,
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
    // Default view must stay minimal: no persistent calendar grid, popover, or active strip.
    expect(container.querySelector(".topic-daystrip")).toBeNull();
    expect(container.querySelector(".ttf-filter-popover")).toBeNull();
    expect(container.querySelector(".ttf-status-strip")).toBeNull();

    // Open the on-demand Filter Popover.
    const filterBtn = container.querySelector<HTMLButtonElement>(
      "button.ttf-filter-trigger",
    );
    expect(filterBtn).not.toBeNull();
    fireEvent.click(filterBtn as HTMLButtonElement);
    expect(container.querySelector(".ttf-filter-popover")).not.toBeNull();
    expect(container.querySelectorAll(".topic-daystrip-cell")).toHaveLength(14);

    const cell = getByTitle(`${today} · 1`);
    fireEvent.click(cell);
    expect(queryByText("Yesterday article")).toBeNull();
    expect(container.querySelector(".topic-day-focus")?.textContent).toContain(
      today,
    );
    expect(container.querySelector(".ttf-filter-badge")?.textContent).toBe("1");

    fireEvent.click(getByTitle(`${today} · 1`));
    await findByText("Yesterday article");
    expect(container.querySelector(".topic-day-focus")).toBeNull();
    expect(container.querySelector(".ttf-status-strip")).toBeNull();
  });

  it("closes the Filter Popover on Escape and outside clicks", async () => {
    h.timeline.mockResolvedValue(days);

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText, container } = render(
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
    const filterBtn = container.querySelector<HTMLButtonElement>(
      "button.ttf-filter-trigger",
    );
    expect(filterBtn).not.toBeNull();

    // Open and close with Escape
    fireEvent.click(filterBtn as HTMLButtonElement);
    expect(container.querySelector(".ttf-filter-popover")).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".ttf-filter-popover")).toBeNull();

    // Open and close with outside mousedown
    fireEvent.click(filterBtn as HTMLButtonElement);
    expect(container.querySelector(".ttf-filter-popover")).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(container.querySelector(".ttf-filter-popover")).toBeNull();
  });

  it("supports high-relevance filtering and inline bulk mark-read confirmation for >= 15 items", async () => {
    const many: TopicTimelineDay[] = [
      {
        date: "2026-01-10",
        items: [
          ...Array.from({ length: 16 }, (_, i) => ({
            article: article(i + 1, `High ${i + 1}`),
            matchScore: 0.9,
            matchSource: "both" as const,
            matchedTag: "ai",
            milestone: null,
          })),
          {
            article: article(99, "Low match"),
            matchScore: 0.6,
            matchSource: "tag" as const,
            matchedTag: "ai",
            milestone: null,
          },
        ],
      },
    ];
    h.timeline.mockResolvedValue(many);

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText, queryByText, container } = render(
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

    await findByText("High 1");
    const filterBtn = container.querySelector<HTMLButtonElement>(
      "button.ttf-filter-trigger",
    );
    expect(filterBtn).not.toBeNull();
    fireEvent.click(filterBtn as HTMLButtonElement);
    const highSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"]',
    );
    expect(highSwitch).not.toBeNull();
    fireEvent.click(highSwitch as HTMLButtonElement);
    expect(queryByText("Low match")).toBeNull();

    // Active slim strip appears with bulk mark-read button for 16 unread items.
    const bulkBtn = container.querySelector<HTMLButtonElement>(
      "button.ttf-bulk-read-btn",
    );
    expect(bulkBtn).not.toBeNull();
    fireEvent.click(bulkBtn as HTMLButtonElement);

    // >= 15 items requires inline confirmation before calling markArticlesRead.
    expect(h.markRead).not.toHaveBeenCalled();
    const confirmBtn = container.querySelector<HTMLButtonElement>(
      "button.ttf-bulk-confirm-yes",
    );
    expect(confirmBtn).not.toBeNull();
    fireEvent.click(confirmBtn as HTMLButtonElement);

    await waitFor(() =>
      expect(h.markRead).toHaveBeenCalledWith(
        Array.from({ length: 16 }, (_, i) => i + 1),
        true,
      ),
    );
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

  it("aligns topic timeline surface tokens with the middle list pane (--panel-2) without --paper leakage", () => {
    const css = readFileSync(
      "src/components/TopicTimelineFilterBar.css",
      "utf8",
    );
    expect(css).not.toContain("var(--paper)");
    expect(css).toMatch(
      /\.topic-timeline\s*\{[\s\S]*?background:\s*var\(--panel-2\);/,
    );
    expect(css).toMatch(
      /\.ttf-topbar-wrap\s*\{[\s\S]*?background:\s*transparent;/,
    );
    expect(css).toMatch(
      /\.ttf-status-strip\s*\{[\s\S]*?background:\s*transparent;/,
    );
    expect(css).toMatch(
      /\.topic-timeline\s+\.topic-timeline-date\s*\{[\s\S]*?background:\s*transparent;/,
    );
    // Day header must not add a duplicate border-top under topbar / previous row.
    expect(css).not.toMatch(
      /\.topic-timeline\s+\.topic-timeline-date\s*\{[^}]*border-top:/,
    );
    // Switch track must contrast against its --panel row background.
    expect(css).toMatch(
      /\.ttf-switch\s*\{[\s\S]*?background:\s*var\(--panel-2\);/,
    );
    // Milestone unread dot must reset margin-top inside centered flex banner.
    expect(css).toMatch(
      /\.ttf-milestone-label\s+\.ttf-unread-dot\s*\{[\s\S]*?margin-top:\s*0;/,
    );
    // E-Ink is an overlay on any palette, including Paper dark.
    const paperDarkActive = css.search(
      /\[data-palette="paper"\]\[data-mode="dark"\]\s+\.topic-timeline\s+\.topic-timeline-item\.active\s*\{/,
    );
    const einkActive = css.search(
      /:root\[data-eink="on"\]\s+\.topic-timeline\s+\.topic-timeline-item\.active\s*\{/,
    );
    expect(paperDarkActive).toBeGreaterThanOrEqual(0);
    expect(einkActive).toBeGreaterThan(paperDarkActive);
  });

  it("links filter trigger and dialog via aria-controls/aria-labelledby, restores focus on close/Escape, and preserves live status region", async () => {
    const today = new Date().toISOString().slice(0, 10);
    h.timeline.mockResolvedValue([
      {
        date: today,
        items: [
          {
            article: article(10, "Milestone item"),
            matchScore: 0.92,
            matchSource: "both" as const,
            matchedTag: "ai",
            milestone: {
              id: 1,
              topicId: 4,
              articleId: 10,
              note: "Important shift",
              pinnedAt: `${today}T01:00:00Z`,
            },
          },
        ],
      },
    ]);

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText, container } = render(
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

    await findByText("Milestone item");
    const trigger = container.querySelector<HTMLButtonElement>(
      "button.ttf-filter-trigger",
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(trigger?.getAttribute("aria-controls")).toBeNull();

    // Open popover -> dialog id & aria-labelledby link properly
    fireEvent.click(trigger as HTMLButtonElement);
    const dialog = container.querySelector<HTMLElement>(
      '.ttf-filter-popover[role="dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(trigger?.getAttribute("aria-controls")).toBe(dialog?.id);
    const labelledBy = dialog?.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(
      dialog?.querySelector(`#${CSS.escape(labelledBy ?? "")}`)?.textContent,
    ).toBeTruthy();

    // Day cell has full accessible label and decorative milestone dot is aria-hidden
    const todayCell = container.querySelector<HTMLButtonElement>(
      `button.topic-daystrip-cell[title="${today} · 1"]`,
    );
    expect(todayCell?.getAttribute("aria-label")).toContain(today);
    expect(
      todayCell
        ?.querySelector(".topic-daystrip-milestone")
        ?.getAttribute("aria-hidden"),
    ).toBe("true");

    // Activating a popover filter keeps a role="status" live region in the DOM
    fireEvent.click(todayCell as HTMLButtonElement);
    const statusRegion = container.querySelector('[role="status"]');
    expect(statusRegion).not.toBeNull();
    expect(statusRegion?.textContent).toContain(today);

    // Close button restores focus to trigger
    const closeBtn = dialog?.querySelector<HTMLButtonElement>(
      "button.ttf-pop-close",
    );
    expect(closeBtn).not.toBeNull();
    fireEvent.click(closeBtn as HTMLButtonElement);
    expect(container.querySelector(".ttf-filter-popover")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Re-open and close via outside mousedown: should NOT steal focus back to trigger
    fireEvent.click(trigger as HTMLButtonElement);
    expect(container.querySelector(".ttf-filter-popover")).not.toBeNull();
    const rowBtn = container.querySelector<HTMLButtonElement>(
      "button.topic-timeline-row",
    );
    rowBtn?.focus();
    fireEvent.mouseDown(rowBtn as HTMLButtonElement);
    expect(container.querySelector(".ttf-filter-popover")).toBeNull();
    expect(document.activeElement).toBe(rowBtn);

    // Re-open and close via Escape: focus returns to the trigger.
    fireEvent.click(trigger as HTMLButtonElement);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".ttf-filter-popover")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("clears stale selectedSource when switching time windows removes that feed", async () => {
    const day30: TopicTimelineDay[] = [
      {
        date: "2026-01-10",
        items: [
          {
            article: {
              ...article(1, "Recent"),
              feedId: 1,
              feedTitle: "Feed A",
            },
            matchScore: 0.85,
            matchSource: "both",
            matchedTag: null,
            milestone: null,
          },
        ],
      },
      {
        date: "2025-12-20",
        items: [
          {
            article: { ...article(2, "Older"), feedId: 2, feedTitle: "Feed B" },
            matchScore: 0.85,
            matchSource: "both",
            matchedTag: null,
            milestone: null,
          },
        ],
      },
    ];
    const day14: TopicTimelineDay[] = [day30[0]];

    h.timeline.mockImplementation(async (_topicId: number, d: number) =>
      d === 30 ? day30 : day14,
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText, rerender, container } = render(
      <QueryClientProvider client={qc}>
        <TopicTimelineView
          topicId={4}
          topicName="Agents"
          days={30}
          onDaysChange={() => {}}
          onOpenArticle={() => {}}
        />
      </QueryClientProvider>,
    );

    await findByText("Older");
    // Open filter popover and select Feed B (only present in 30d)
    fireEvent.click(
      container.querySelector("button.ttf-filter-trigger") as HTMLButtonElement,
    );
    const feedBPill = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button.ttf-source-pill"),
    ).find((b) => b.textContent?.includes("Feed B"));
    expect(feedBPill).not.toBeNull();
    fireEvent.click(feedBPill as HTMLButtonElement);
    expect(container.querySelector(".ttf-filter-badge")?.textContent).toBe("1");

    // Switch to 14d where Feed B no longer exists -> stale source filter auto-clears
    rerender(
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

    await findByText("Recent");
    await waitFor(() => {
      expect(container.querySelector(".ttf-filter-badge")).toBeNull();
    });
  });

  it("renders empty states for empty timeline, milestone empty, and filtered empty with clear action", async () => {
    h.timeline.mockResolvedValueOnce([]);
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText, unmount, container } = render(
      <QueryClientProvider client={qc}>
        <TopicTimelineView
          topicId={9}
          topicName="Empty"
          days={14}
          onDaysChange={() => {}}
          onOpenArticle={() => {}}
        />
      </QueryClientProvider>,
    );

    await findByText(/No articles|暂无/);
    expect(
      container.querySelector<HTMLButtonElement>("button.ttf-filter-trigger")
        ?.disabled,
    ).toBe(true);
    unmount();

    // Non-empty timeline without milestones -> milestone tab shows milestone empty state + clear button
    h.timeline.mockResolvedValue(days);
    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view2 = render(
      <QueryClientProvider client={qc2}>
        <TopicTimelineView
          topicId={10}
          topicName="NoMilestones"
          days={14}
          onDaysChange={() => {}}
          onOpenArticle={() => {}}
        />
      </QueryClientProvider>,
    );

    await view2.findByText("Agent frameworks");
    const segBtns =
      view2.container.querySelectorAll<HTMLButtonElement>("button.ttf-seg-btn");
    expect(segBtns).toHaveLength(3);
    fireEvent.click(segBtns[2]);
    expect(
      view2.container.querySelector(".topic-timeline-empty"),
    ).not.toBeNull();
    const clearBtn = view2.container.querySelector<HTMLButtonElement>(
      "button.ttf-empty-clear-btn",
    );
    expect(clearBtn).not.toBeNull();
    fireEvent.click(clearBtn as HTMLButtonElement);
    await view2.findByText("Agent frameworks");
  });

  it("renders .ttf-dist-track as decorative aria-hidden without buttons and keeps .ttf-days-btn/.ttf-source-pill >= 24px", async () => {
    h.timeline.mockResolvedValue(days);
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
    await findByText("Agent frameworks");

    const filterTrigger = container.querySelector<HTMLButtonElement>(
      ".ttf-filter-trigger",
    )!;
    fireEvent.click(filterTrigger);

    const distTrack = container.querySelector(".ttf-dist-track")!;
    expect(distTrack).toBeTruthy();
    expect(distTrack.getAttribute("aria-hidden")).toBe("true");
    expect(distTrack.querySelectorAll("button")).toHaveLength(0);
    expect(
      distTrack.querySelectorAll("span.ttf-dist-seg").length,
    ).toBeGreaterThan(0);

    const pills = container.querySelectorAll<HTMLButtonElement>(
      "button.ttf-source-pill",
    );
    expect(pills.length).toBeGreaterThan(0);
    fireEvent.click(pills[0]);
    expect(pills[0].getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(pills[0]);
    expect(pills[0].getAttribute("aria-pressed")).toBe("false");

    const css = readFileSync(
      "src/components/TopicTimelineFilterBar.css",
      "utf8",
    );
    expect(css).toMatch(
      /\.ttf-days-btn\s*\{[\s\S]*?min-width:\s*24px;[\s\S]*?min-height:\s*24px;/,
    );
    expect(css).toMatch(
      /\.ttf-source-pill\s*\{[\s\S]*?min-width:\s*24px;[\s\S]*?min-height:\s*24px;/,
    );
  });
});

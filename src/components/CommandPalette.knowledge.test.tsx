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
import "../i18n";
import { useUi } from "../store";
import type { AiBriefing, HighlightWithArticle, Tag, Topic } from "../types";

const apiMock = vi.hoisted(() => ({
  listFeeds: vi.fn(),
  listSavedViews: vi.fn(),
  searchArticlesHybrid: vi.fn(),
  searchArticlesDsl: vi.fn(),
  embeddingGetStatus: vi.fn(),
  setSetting: vi.fn(async () => {}),
  getSetting: vi.fn(async () => null),
  refreshTray: vi.fn(async () => {}),
  listAllHighlights: vi.fn<() => Promise<HighlightWithArticle[]>>(),
  listTopics: vi.fn<() => Promise<Topic[]>>(),
  listTags: vi.fn<() => Promise<Tag[]>>(),
  aiListBriefings: vi.fn<() => Promise<AiBriefing[]>>(),
}));

vi.mock("../api", () => apiMock);

import CommandPalette from "./CommandPalette";

const SAMPLE_HIGHLIGHTS: HighlightWithArticle[] = [
  {
    id: 101,
    articleId: 501,
    quote: "Local semantic indexing keeps personal notes private.",
    prefix: "",
    suffix: "",
    textOffset: 12,
    color: "yellow",
    note: "Key privacy architecture",
    createdAt: "2026-12-20T08:00:00Z",
    articleTitle: "Private Local AI",
    articleUrl: "https://example.com/private-ai",
    feedId: 1,
    feedTitle: "Systems Weekly",
    publishedAt: "2026-12-20T08:00:00Z",
  },
];

const SAMPLE_TOPICS: Topic[] = [
  {
    id: 202,
    name: "Rust Systems",
    description: "Low-level Rust and SQLite engineering",
    color: "pine",
    seedTags: ["rust", "sqlite"],
    mutedTags: [],
    threshold: 0.6,
    pinned: true,
    position: 0,
    articleCount: 14,
    unreadCount: 3,
    milestoneCount: 1,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  },
];

const SAMPLE_TAGS: Tag[] = [
  {
    id: 303,
    name: "rust-lang",
    color: "#336699",
    position: 0,
    articleCount: 9,
  },
];

const SAMPLE_BRIEFINGS: AiBriefing[] = [
  {
    id: 404,
    title: "Weekly Rust & AI Agent Briefing",
    scopeLabel: "All",
    days: 7,
    articleCount: 12,
    content: "## Highlights\n- Rust agent tooling",
    createdAt: "2026-12-24T08:00:00Z",
    scheduleId: 1,
    scheduledDate: "2026-12-24",
  },
];

function renderPalette(
  props?: Partial<React.ComponentProps<typeof CommandPalette>>,
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <CommandPalette
          open
          onClose={vi.fn()}
          onAction={vi.fn()}
          onNavigateFeed={vi.fn()}
          onNavigateArticle={vi.fn()}
          {...props}
        />
      </QueryClientProvider>,
    ),
  };
}

describe("CommandPalette cross-knowledge search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.listFeeds.mockResolvedValue([]);
    apiMock.listSavedViews.mockResolvedValue([]);
    apiMock.searchArticlesHybrid.mockResolvedValue([]);
    apiMock.searchArticlesDsl.mockResolvedValue([]);
    apiMock.embeddingGetStatus.mockResolvedValue(null);
    apiMock.listAllHighlights.mockResolvedValue(SAMPLE_HIGHLIGHTS);
    apiMock.listTopics.mockResolvedValue(SAMPLE_TOPICS);
    apiMock.listTags.mockResolvedValue(SAMPLE_TAGS);
    apiMock.aiListBriefings.mockResolvedValue(SAMPLE_BRIEFINGS);
  });

  afterEach(() => {
    cleanup();
  });

  it("searches across highlights, topics, tags, and briefings and navigates with exact typed store actions", async () => {
    const onClose = vi.fn();
    const openHighlightSpy = vi.fn();
    const selectSpy = vi.fn();
    const openBriefingSpy = vi.fn();
    const origState = useUi.getState();
    useUi.setState({
      openHighlight: openHighlightSpy,
      select: selectSpy,
      openBriefing: openBriefingSpy,
    });

    try {
      renderPalette({ onClose });

      // Wait for all knowledge groups to populate
      await waitFor(() => {
        expect(screen.getByText(/Key privacy architecture/)).toBeTruthy();
        expect(screen.getByText("Rust Systems")).toBeTruthy();
        expect(screen.getByText("#rust-lang")).toBeTruthy();
        expect(
          screen.getByText("Weekly Rust & AI Agent Briefing"),
        ).toBeTruthy();
      });

      // Filter by query "Rust" — matches topic, tag, briefing
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "Rust" } });

      await waitFor(() => {
        expect(screen.getByText("Rust Systems")).toBeTruthy();
        expect(screen.getByText("#rust-lang")).toBeTruthy();
        expect(
          screen.getByText("Weekly Rust & AI Agent Briefing"),
        ).toBeTruthy();
      });

      // Click tag option -> calls select with numeric tag.id
      fireEvent.click(screen.getByText("#rust-lang"));
      expect(selectSpy).toHaveBeenCalledWith(
        { kind: "tag", value: 303 },
        "rust-lang",
      );
      expect(onClose).toHaveBeenCalled();

      // Click topic option -> calls select with numeric topic.id
      fireEvent.click(screen.getByText("Rust Systems"));
      expect(selectSpy).toHaveBeenCalledWith(
        { kind: "topic", value: 202 },
        "Rust Systems",
      );

      // Click briefing option -> calls openBriefing(briefing.id)
      fireEvent.click(screen.getByText("Weekly Rust & AI Agent Briefing"));
      expect(openBriefingSpy).toHaveBeenCalledWith(404);

      // Switch category to Highlights, clear query, press Enter -> calls openHighlight
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: "Highlights" }));
      await waitFor(() => {
        expect(screen.getByText(/Key privacy architecture/)).toBeTruthy();
        expect(screen.queryByText("#rust-lang")).toBeNull();
      });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(openHighlightSpy).toHaveBeenCalledWith(501, 101);
    } finally {
      useUi.setState({
        openHighlight: origState.openHighlight,
        select: origState.select,
        openBriefing: origState.openBriefing,
      });
    }
  });

  it("filters via category pills, supports keyboard arrow cycling, maintains continuous aria-activedescendant, and resets on reopen", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <CommandPalette
          open
          onClose={vi.fn()}
          onAction={vi.fn()}
          onNavigateFeed={vi.fn()}
          onNavigateArticle={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Rust Systems")).toBeTruthy();
    });

    // Keyboard ArrowRight on category pills moves from All -> Articles -> Highlights
    const allPill = screen.getByRole("button", { name: "All" });
    allPill.focus();
    fireEvent.keyDown(allPill, { key: "ArrowRight" });
    expect(
      screen
        .getByRole("button", { name: "Articles" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    const articlesPill = screen.getByRole("button", { name: "Articles" });
    fireEvent.keyDown(articlesPill, { key: "ArrowRight" });
    expect(
      screen
        .getByRole("button", { name: "Highlights" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // Reopening resets category back to All
    rerender(
      <QueryClientProvider client={qc}>
        <CommandPalette
          open={false}
          onClose={vi.fn()}
          onAction={vi.fn()}
          onNavigateFeed={vi.fn()}
          onNavigateArticle={vi.fn()}
        />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <CommandPalette
          open
          onClose={vi.fn()}
          onAction={vi.fn()}
          onNavigateFeed={vi.fn()}
          onNavigateArticle={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(
        screen
          .getByRole("button", { name: "All" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    });

    // Verify sequential option indices & aria-activedescendant across groups
    const options = screen.getAllByRole("option");
    expect(options.length).toBeGreaterThanOrEqual(4);
    options.forEach((opt, idx) => {
      expect(opt.getAttribute("id")).toBe(`cp-option-${idx}`);
      expect(opt.getAttribute("data-cp-index")).toBe(String(idx));
    });

    const input = screen.getByRole("combobox");
    expect(input.getAttribute("aria-activedescendant")).toBe("cp-option-0");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("cp-option-1");
  });

  it("isolates single knowledge source failures and retries only the failed source", async () => {
    apiMock.listAllHighlights.mockRejectedValueOnce(new Error("DB busy"));

    renderPalette();

    await waitFor(() => {
      // Other sources still render
      expect(screen.getByText("Rust Systems")).toBeTruthy();
      expect(screen.getByText("#rust-lang")).toBeTruthy();
      expect(screen.getByText("Weekly Rust & AI Agent Briefing")).toBeTruthy();
      // Partial failure notice identifies Highlights
      expect(screen.getByText(/Failed to load:.*Highlights/)).toBeTruthy();
    });

    apiMock.listAllHighlights.mockResolvedValueOnce(SAMPLE_HIGHLIGHTS);
    const topicsCallsBefore = apiMock.listTopics.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(screen.getByText(/Key privacy architecture/)).toBeTruthy();
      expect(screen.queryByText(/Failed to load:/)).toBeNull();
    });
    // Non-failed sources were not refetched
    expect(apiMock.listTopics.mock.calls.length).toBe(topicsCallsBefore);
  });
});

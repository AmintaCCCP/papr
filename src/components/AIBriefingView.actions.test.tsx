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
import {
  buildBriefingExportFilename,
  buildBriefingExportMarkdown,
  extractBriefingArticleIds,
  filterBriefings,
} from "../lib/briefingActions";
import { useToasts } from "../toast";
import type { AiBriefing } from "../types";

const mocks = vi.hoisted(() => ({
  listFolders: vi.fn(),
  listFeeds: vi.fn(),
  aiListBriefings: vi.fn<() => Promise<AiBriefing[]>>(),
  briefingListSchedules: vi.fn(),
  briefingListRuns: vi.fn(),
  briefingListGaps: vi.fn(),
  getSetting: vi.fn(),
  markArticlesReadIds:
    vi.fn<(ids: number[], read: boolean) => Promise<number[]>>(),
  markArticlesRead: vi.fn<(ids: number[], read: boolean) => Promise<void>>(),
  copyTextToClipboard: vi.fn<(text: string) => Promise<boolean>>(),
  saveTextFile:
    vi.fn<
      (
        content: string,
        defaultName: string,
        filterName: string,
        extensions: string[],
      ) => Promise<boolean>
    >(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
  revealItemInDir: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFolders: mocks.listFolders,
    listFeeds: mocks.listFeeds,
    aiListBriefings: mocks.aiListBriefings,
    briefingListSchedules: mocks.briefingListSchedules,
    briefingListRuns: mocks.briefingListRuns,
    briefingListGaps: mocks.briefingListGaps,
    getSetting: mocks.getSetting,
    markArticlesReadIds: mocks.markArticlesReadIds,
    markArticlesRead: mocks.markArticlesRead,
  };
});

vi.mock("../lib/clipboard", () => ({
  copyTextToClipboard: mocks.copyTextToClipboard,
}));

vi.mock("../lib/save", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/save")>();
  return {
    ...actual,
    saveTextFile: mocks.saveTextFile,
  };
});

import AIBriefingView from "./AIBriefingView";

const SCHEDULED_BRIEFING: AiBriefing = {
  id: 10,
  title: "Daily Rust & Systems Digest",
  scopeLabel: "All",
  days: 1,
  articleCount: 2,
  content: [
    "## Key Stories",
    "- [Rust 1.90](papr://article/101)",
    "- [SQLite WAL Internals](PAPR://ARTICLE/202)",
    "- Repeat link [Rust 1.90 again](papr://article/101)",
    "- External [Example](https://example.com/post)",
  ].join("\n"),
  createdAt: "2026-12-24 08:00:00",
  scheduleId: 1,
  scheduledDate: "2026-12-24",
};

const MANUAL_BRIEFING: AiBriefing = {
  id: 11,
  title: "Manual Design Notes",
  scopeLabel: "Design",
  days: 7,
  articleCount: 0,
  content: "## Overview\nNo direct article links here.",
  createdAt: "2026-12-22 14:30:00",
  scheduleId: null,
  scheduledDate: null,
};

function renderView() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <AIBriefingView />
      </QueryClientProvider>,
    ),
  };
}

describe("briefingActions pure helpers", () => {
  it("extracts unique positive article IDs in appearance order ignoring case and external URLs", () => {
    const ids = extractBriefingArticleIds(SCHEDULED_BRIEFING.content);
    expect(ids).toEqual([101, 202]);
    expect(extractBriefingArticleIds("No links https://example.com")).toEqual(
      [],
    );
  });

  it("builds YAML frontmatter Markdown and safe filenames", () => {
    const md = buildBriefingExportMarkdown(SCHEDULED_BRIEFING);
    expect(md).toContain("---\n");
    expect(md).toContain('title: "Daily Rust & Systems Digest"');
    expect(md).toContain('scheduled_date: "2026-12-24"');
    expect(md).toContain("article_count: 2");
    expect(md).toContain("# Daily Rust & Systems Digest");
    expect(md).toContain("[Rust 1.90](papr://article/101)");

    const filename = buildBriefingExportFilename({
      ...SCHEDULED_BRIEFING,
      title: "AI: Daily / Digest?",
    });
    expect(filename).toBe("2026-12-24-AI- Daily - Digest-.md");
  });

  it("filters briefings by scheduled/manual and keyword", () => {
    const all = [SCHEDULED_BRIEFING, MANUAL_BRIEFING];
    expect(filterBriefings(all, "", "scheduled").map((b) => b.id)).toEqual([
      10,
    ]);
    expect(filterBriefings(all, "", "manual").map((b) => b.id)).toEqual([11]);
    expect(filterBriefings(all, "sqlite", "all").map((b) => b.id)).toEqual([
      10,
    ]);
    expect(filterBriefings(all, "design", "scheduled")).toEqual([]);
  });
});

describe("AIBriefingView workflow closure", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
    useToasts.setState({ toasts: [] });
    mocks.listFolders.mockResolvedValue([]);
    mocks.listFeeds.mockResolvedValue([]);
    mocks.briefingListSchedules.mockResolvedValue([]);
    mocks.briefingListRuns.mockResolvedValue([]);
    mocks.briefingListGaps.mockResolvedValue([]);
    mocks.getSetting.mockResolvedValue("true");
    mocks.aiListBriefings.mockResolvedValue([
      SCHEDULED_BRIEFING,
      MANUAL_BRIEFING,
    ]);
    mocks.copyTextToClipboard.mockResolvedValue(true);
    mocks.saveTextFile.mockResolvedValue(true);
    mocks.markArticlesReadIds.mockResolvedValue([101]);
    mocks.markArticlesRead.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    useToasts.setState({ toasts: [] });
  });

  it("filters history by keyword and source segment, supports Escape clear and empty reset", async () => {
    renderView();

    await waitFor(() => {
      expect(
        screen.getAllByText("Daily Rust & Systems Digest").length,
      ).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("Manual Design Notes")).toBeTruthy();
    });

    const searchInput = screen.getByLabelText(
      "Search briefing history",
    ) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "Rust" } });
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.queryByText("Manual Design Notes")).toBeNull();

    // Escape clears query
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput.value).toBe("");
    expect(screen.getByText("Manual Design Notes")).toBeTruthy();

    // Switch to Manual filter
    fireEvent.click(screen.getByRole("button", { name: "Manual" }));
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.getByText("Manual Design Notes")).toBeTruthy();

    // Combining Manual + "Rust" yields empty filtered state with Reset filters
    fireEvent.change(searchInput, { target: { value: "Rust" } });
    expect(screen.getByText("No matching briefings")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(searchInput.value).toBe("");
    expect(screen.getByText("Manual Design Notes")).toBeTruthy();
  });

  it("copies Markdown, exports .md (honoring cancel), and marks covered articles read with precise undo", async () => {
    renderView();

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Mark as read (2)" }),
      ).toBeTruthy();
    });

    // Copy Markdown
    fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
    await waitFor(() => {
      expect(mocks.copyTextToClipboard).toHaveBeenCalledTimes(1);
    });
    expect(mocks.copyTextToClipboard.mock.calls[0]?.[0]).toContain(
      'title: "Daily Rust & Systems Digest"',
    );
    expect(
      useToasts
        .getState()
        .toasts.some((t) => t.text === "Copied briefing Markdown"),
    ).toBe(true);

    // Export .md — cancelled does not push exported toast
    mocks.saveTextFile.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Export .md" }));
    await waitFor(() => {
      expect(mocks.saveTextFile).toHaveBeenCalledTimes(1);
    });
    expect(
      useToasts
        .getState()
        .toasts.some((t) => t.text === "Exported briefing Markdown"),
    ).toBe(false);

    // Export .md — saved pushes exported toast
    mocks.saveTextFile.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "Export .md" }));
    await waitFor(() => {
      expect(mocks.saveTextFile).toHaveBeenCalledTimes(2);
      expect(
        useToasts
          .getState()
          .toasts.some((t) => t.text === "Exported briefing Markdown"),
      ).toBe(true);
    });
    expect(mocks.saveTextFile.mock.calls[1]?.[1]).toBe(
      "2026-12-24-Daily Rust & Systems Digest.md",
    );

    // Mark as read (2) -> only article 101 actually changed -> undo restores only [101]
    fireEvent.click(screen.getByRole("button", { name: "Mark as read (2)" }));
    await waitFor(() => {
      expect(mocks.markArticlesReadIds).toHaveBeenCalledWith([101, 202], true);
    });

    const undoToast = useToasts
      .getState()
      .toasts.find((t) => t.priority === "undo");
    expect(undoToast).toBeTruthy();
    expect(undoToast?.text).toBe("Marked 1 article as read");
    undoToast?.action?.run();

    await waitFor(() => {
      expect(mocks.markArticlesRead).toHaveBeenCalledWith([101], false);
    });

    // When all articles are already read (changedIds = []), shows already-read toast
    mocks.markArticlesReadIds.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole("button", { name: "Mark as read (2)" }));
    await waitFor(() => {
      expect(
        useToasts
          .getState()
          .toasts.some(
            (t) => t.text === "All referenced articles are already read",
          ),
      ).toBe(true);
    });

    // Selecting briefing with no papr://article links disables Mark as read button
    fireEvent.click(screen.getByText("Manual Design Notes"));
    await waitFor(() => {
      const btn = screen.getByRole("button", {
        name: "Mark as read",
      }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    });
  });
});

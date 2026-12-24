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
import { SETTINGS_OPEN_EVENT } from "../lib/settingsNav";
import { type AudioTrack, usePlayer } from "../player";
import { useToasts } from "../toast";
import type { AiEvent, ArticleDetail } from "../types";
import PodcastStudyPanel from "./PodcastStudyPanel";

const mocks = vi.hoisted(() => ({
  aiPodcastGuide: vi.fn(),
  aiPodcastDeepRead: vi.fn(),
  saveTextFile: vi.fn(async () => true),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
    aiPodcastGuide: mocks.aiPodcastGuide,
    aiPodcastDeepRead: mocks.aiPodcastDeepRead,
  };
});

vi.mock("../lib/save", () => ({
  saveTextFile: mocks.saveTextFile,
}));

const track: AudioTrack = {
  kind: "audio",
  articleId: 777,
  feedId: 12,
  title: "Designing Calm Software",
  feedTitle: "Craft Podcast",
  src: "https://example.com/ep777.mp3",
};

function makeArticle(overrides: Partial<ArticleDetail> = {}): ArticleDetail {
  return {
    id: 777,
    feedId: 12,
    feedTitle: "Craft Podcast",
    sourceType: "podcast",
    title: "Designing Calm Software",
    author: "Host",
    url: "https://example.com/ep777",
    contentHtml: "<p>Show notes</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-12-01T00:00:00Z",
    isRead: false,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    translatedBlocks: [],
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
    triage: null,
    durationSecs: 2400,
    transcriptUrl: "https://example.com/ep777.vtt",
    transcriptType: "text/vtt",
    podcastGuide: null,
    podcastDeepRead: null,
    ...overrides,
  };
}

function renderPanel(props: {
  kind: "guide" | "deepread";
  article: ArticleDetail;
  showInlineTimestamps?: boolean;
}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <PodcastStudyPanel
        kind={props.kind}
        article={props.article}
        audioTrack={track}
        showInlineTimestamps={props.showInlineTimestamps ?? true}
      />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  useToasts.getState().clear();
  usePlayer.setState({
    track: null,
    playing: false,
    currentTime: 0,
    seekTarget: null,
    seekRevision: 0,
  });
  mocks.aiPodcastGuide.mockReset();
  mocks.aiPodcastDeepRead.mockReset();
  mocks.saveTextFile.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
});

describe("PodcastStudyPanel", () => {
  it("renders cached Episode Guide without calling AI and seeks on timestamp click", () => {
    const article = makeArticle({
      podcastGuide:
        "## Takeaway\nBuild quiet tools.\n\n## Timeline\n- [02:15] Why calm defaults matter\n- [1:01:05] Closing thoughts",
    });

    renderPanel({ kind: "guide", article, showInlineTimestamps: true });

    expect(mocks.aiPodcastGuide).not.toHaveBeenCalled();
    expect(screen.getByText(/Build quiet tools/)).toBeTruthy();

    const tsBtn = screen.getByRole("button", { name: "[02:15]" });
    fireEvent.click(tsBtn);
    expect(usePlayer.getState().track?.articleId).toBe(777);
    expect(usePlayer.getState().seekTarget).toBe(135);

    const hrTsBtn = screen.getByRole("button", { name: "[1:01:05]" });
    fireEvent.click(hrTsBtn);
    expect(usePlayer.getState().seekTarget).toBe(3665);
  });

  it("hides inline timestamps when showInlineTimestamps is false", () => {
    const article = makeArticle({
      podcastDeepRead:
        "# Deep Dive\nCalm interfaces reduce cognitive load [04:30].",
    });

    renderPanel({ kind: "deepread", article, showInlineTimestamps: false });
    expect(screen.queryByRole("button", { name: "[04:30]" })).toBeNull();
    expect(
      screen.getByText(/Calm interfaces reduce cognitive load/),
    ).toBeTruthy();
  });

  it("streams Deep Read generation and exports Markdown", async () => {
    mocks.aiPodcastDeepRead.mockImplementation(
      async (_id: number, onToken: (e: AiEvent) => void) => {
        onToken({ type: "delta", data: "# Editorial Essay\n\n" });
        onToken({ type: "delta", data: "Deep insight here [05:00]." });
      },
    );

    renderPanel({ kind: "deepread", article: makeArticle() });
    fireEvent.click(
      screen.getByRole("button", { name: /Generate Deep Read/i }),
    );

    await waitFor(() => {
      expect(screen.getByText(/Deep insight here/)).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "[05:00]" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Export Markdown/i }));
    expect(mocks.saveTextFile).toHaveBeenCalledWith(
      "# Editorial Essay\n\nDeep insight here [05:00].",
      "Designing Calm Software-deep-read.md",
      "Markdown",
      ["md"],
    );
  });

  it("prompts to configure AI settings when no AI provider is configured", async () => {
    mocks.aiPodcastGuide.mockRejectedValue(
      new Error("aiNotConfigured: no api key"),
    );
    const openListener = vi.fn();
    window.addEventListener(SETTINGS_OPEN_EVENT, openListener);

    renderPanel({ kind: "guide", article: makeArticle() });
    fireEvent.click(
      screen.getByRole("button", { name: /Generate Episode Guide/i }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Configure an AI provider in Settings/i),
      ).toBeTruthy();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Configure AI Settings/i }),
    );
    expect(openListener).toHaveBeenCalledTimes(1);
    const evt = openListener.mock.calls[0][0] as CustomEvent<string>;
    expect(evt.detail).toBe("ai");
    window.removeEventListener(SETTINGS_OPEN_EVENT, openListener);
  });

  it("preserves cached text and shows inline retry banner when regenerate fails before first delta", async () => {
    mocks.aiPodcastGuide.mockRejectedValueOnce(new Error("network timeout"));

    const article = makeArticle({
      podcastGuide: "## Cached Guide\nOriginal confirmed takeaway.",
    });
    renderPanel({ kind: "guide", article });

    fireEvent.click(screen.getByRole("button", { name: /Regenerate/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });
    // Cached content remains intact
    expect(screen.getByText(/Original confirmed takeaway/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Retry/i })).toBeTruthy();

    // Clicking inline Retry recovers with new content
    mocks.aiPodcastGuide.mockImplementationOnce(
      async (_id: number, onToken: (e: AiEvent) => void) => {
        onToken({ type: "delta", data: "## Fresh Guide\nUpdated takeaway." });
      },
    );
    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));

    await waitFor(() => {
      expect(screen.getByText(/Updated takeaway/)).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("rolls back to cached snapshot when streaming errors mid-response and shows inline retry", async () => {
    mocks.aiPodcastDeepRead.mockImplementationOnce(
      async (_id: number, onToken: (e: AiEvent) => void) => {
        onToken({ type: "delta", data: "# Partial new draft" });
        onToken({ type: "error", data: "stream interrupted" });
      },
    );

    const article = makeArticle({
      podcastDeepRead: "# Cached Deep Read\nPreserved long-form notes.",
    });
    renderPanel({ kind: "deepread", article });

    fireEvent.click(screen.getByRole("button", { name: /Regenerate/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });
    expect(screen.getByText(/Preserved long-form notes/)).toBeTruthy();
    expect(screen.queryByText(/Partial new draft/)).toBeNull();
    expect(screen.getByRole("button", { name: /Retry/i })).toBeTruthy();
  });

  it("renders inline retry banner above partial text when initial stream fails mid-way", async () => {
    mocks.aiPodcastGuide.mockImplementationOnce(
      async (_id: number, onToken: (e: AiEvent) => void) => {
        onToken({ type: "delta", data: "## Partial Guide\nFirst paragraph." });
        onToken({ type: "error", data: "connection reset" });
      },
    );

    renderPanel({ kind: "guide", article: makeArticle() });
    fireEvent.click(
      screen.getByRole("button", { name: /Generate Episode Guide/i }),
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });
    expect(screen.getByText(/First paragraph/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Retry/i })).toBeTruthy();
  });

  it("ignores leading whitespace-only delta chunks before an error so cached text stays intact", async () => {
    mocks.aiPodcastGuide.mockImplementationOnce(
      async (_id: number, onToken: (e: AiEvent) => void) => {
        onToken({ type: "delta", data: "   \n  " });
        onToken({ type: "error", data: "upstream reset" });
      },
    );

    const article = makeArticle({
      podcastGuide: "## Cached Guide\nConfirmed summary stays visible.",
    });
    renderPanel({ kind: "guide", article });

    fireEvent.click(screen.getByRole("button", { name: /Regenerate/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });
    expect(screen.getByText(/Confirmed summary stays visible/)).toBeTruthy();
  });
});

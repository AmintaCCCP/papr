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
import type { CandidateTopicsResponse, Topic, TrendScanReport } from "../types";

const apiMock = vi.hoisted(() => ({
  listCandidateTopics: vi.fn<() => Promise<CandidateTopicsResponse>>(),
  scanCandidateTopics: vi.fn<() => Promise<TrendScanReport>>(),
  promoteCandidateTopic: vi.fn<(id: number) => Promise<Topic>>(),
  dismissCandidateTopic: vi.fn<(id: number) => Promise<void>>(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, ...apiMock };
});

import EmergingTrendsSection from "./EmergingTrendsSection";

function renderWithQuery(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("EmergingTrendsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.listCandidateTopics.mockResolvedValue({
      embeddingsEnabled: false,
      candidates: [
        {
          id: 11,
          label: "WebAssembly WASI",
          normalizedLabel: "webassembly wasi",
          seedTags: ["wasm", "wasi"],
          hitCount: 4,
          consecutiveDays: 3,
          feedCount: 3,
          state: "emerging",
          status: "promotable",
          firstSeenDate: "2026-04-01",
          lastSeenDate: "2026-04-04",
          sampleArticles: [
            {
              articleId: 101,
              title: "WASI Preview 3 lands in runtimes",
              feedTitle: "Bytecode News",
              publishedAt: "2026-04-04T10:00:00Z",
            },
          ],
        },
      ],
    });
    apiMock.scanCandidateTopics.mockResolvedValue({
      scannedArticles: 24,
      clustersFound: 2,
      promotableCount: 1,
      embeddingsUsed: false,
    });
    apiMock.promoteCandidateTopic.mockResolvedValue({
      id: 99,
      name: "WebAssembly WASI",
      description: "",
      color: "clay",
      seedTags: ["wasm", "wasi"],
      mutedTags: [],
      threshold: 0.86,
      pinned: true,
      position: 0,
      articleCount: 5,
      unreadCount: 3,
      milestoneCount: 0,
      createdAt: "2026-04-04T12:00:00Z",
      updatedAt: "2026-04-04T12:00:00Z",
    });
    apiMock.dismissCandidateTopic.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders zero-LLM candidates, embeddings hint, and wires scan/promote/dismiss", async () => {
    const onOpenArticle = vi.fn();
    renderWithQuery(<EmergingTrendsSection onOpenArticle={onOpenArticle} />);

    await waitFor(() => {
      expect(screen.getByText("WebAssembly WASI")).toBeTruthy();
    });

    expect(screen.getByText("Local · No LLM")).toBeTruthy();
    expect(
      screen.getByText(/Local embeddings are off — using cross-feed tags/),
    ).toBeTruthy();

    fireEvent.click(screen.getByText("WASI Preview 3 lands in runtimes"));
    expect(onOpenArticle).toHaveBeenCalledWith(101);

    fireEvent.click(screen.getByRole("button", { name: "Scan now" }));
    await waitFor(() => {
      expect(apiMock.scanCandidateTopics).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole("button", { name: "Promote to Topic" }));
    await waitFor(() => {
      expect(apiMock.promoteCandidateTopic).toHaveBeenCalledWith(11);
    });

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(apiMock.dismissCandidateTopic).toHaveBeenCalledWith(11);
    });
  });

  it("renders semantic h3/h4 headings and exposes role=status while loading", async () => {
    let resolveCandidates!: (res: CandidateTopicsResponse) => void;
    apiMock.listCandidateTopics.mockImplementationOnce(
      () =>
        new Promise<CandidateTopicsResponse>((resolve) => {
          resolveCandidates = resolve;
        }),
    );

    renderWithQuery(<EmergingTrendsSection onOpenArticle={vi.fn()} />);

    const sectionHeading = screen.getByRole("heading", {
      level: 3,
      name: /Emerging Trends/,
    });
    expect(sectionHeading).toBeTruthy();

    const loadingStatus = screen.getByRole("status");
    expect(loadingStatus.textContent).toBe("Loading…");

    resolveCandidates({
      embeddingsEnabled: true,
      candidates: [
        {
          id: 21,
          label: "Local-First Sync",
          normalizedLabel: "local-first sync",
          seedTags: ["crdt"],
          hitCount: 2,
          consecutiveDays: 2,
          feedCount: 2,
          state: "emerging",
          status: "promotable",
          firstSeenDate: "2026-04-01",
          lastSeenDate: "2026-04-02",
          sampleArticles: [],
        },
      ],
    });

    const cardHeading = await screen.findByRole("heading", {
      level: 4,
      name: "Local-First Sync",
    });
    expect(cardHeading).toBeTruthy();
  });
});

// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicHealthReport } from "../types";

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
  health: vi.fn(),
  toggle: vi.fn(),
  listTopics: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    topicGetHealth: h.health,
    topicToggleTagRule: h.toggle,
    listTopics: h.listTopics,
    updateTopic: vi.fn(),
  };
});

import TopicHealthDialog from "./TopicHealthDialog";

const report = (over: Partial<TopicHealthReport> = {}): TopicHealthReport => ({
  topicId: 7,
  totalMatches: 12,
  tagMatches: 9,
  vectorOnlyMatches: 3,
  milestoneCount: 1,
  hasVectorEngine: true,
  topTags: [
    {
      tagNorm: "ai",
      tagDisplay: "AI",
      hitCount: 8,
      vectorOnlyCount: 1,
      avgScore: 0.82,
      role: "seed",
      broad: false,
    },
    {
      tagNorm: "noise",
      tagDisplay: "noise",
      hitCount: 4,
      vectorOnlyCount: 4,
      avgScore: 0.61,
      role: "suspect_noise",
      broad: false,
    },
  ],
  mutedTags: [],
  ...over,
});

function renderDialog() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TopicHealthDialog topicId={7} topicName="Agents" onClose={() => {}} />
    </QueryClientProvider>,
  );
}

describe("TopicHealthDialog", () => {
  beforeEach(() => {
    h.health.mockReset();
    h.toggle.mockReset();
    h.listTopics.mockReset();
    h.listTopics.mockResolvedValue([]);
  });
  afterEach(cleanup);

  it("warns when a seed tag is too broad to carry the topic", async () => {
    h.health.mockResolvedValue(
      report({
        topTags: [
          {
            tagNorm: "apple",
            tagDisplay: "apple",
            hitCount: 410,
            vectorOnlyCount: 2,
            avgScore: 0.9,
            role: "seed",
            broad: true,
          },
        ],
      }),
    );

    const { findByText } = renderDialog();
    await findByText(/#apple/);
    expect(await findByText(/Too broad/)).toBeTruthy();
  });

  it("renders top tags and mutes a noise tag with a live count update", async () => {
    h.health.mockResolvedValue(report());
    const updated = report({ totalMatches: 8, mutedTags: ["noise"] });
    h.toggle.mockResolvedValue(updated);

    const { getByText, getAllByText, findByText } = renderDialog();
    await findByText("#AI");
    expect(getByText("#noise")).toBeTruthy();

    fireEvent.click(getAllByText("✕ Mute")[1]);
    await waitFor(() =>
      expect(h.toggle).toHaveBeenCalledWith(7, "noise", "mute"),
    );
    await findByText(/8 recent matches/);
  });

  it("promotes an organic tag to seed and unmutes from the muted chips", async () => {
    h.health.mockResolvedValue(
      report({
        topTags: [
          {
            tagNorm: "mcp",
            tagDisplay: "mcp",
            hitCount: 3,
            vectorOnlyCount: 0,
            avgScore: 0.7,
            role: "organic",
            broad: false,
          },
        ],
        mutedTags: ["spam"],
      }),
    );
    h.toggle.mockImplementation(async (_id: number, tag: string) =>
      report({ mutedTags: tag === "spam" ? [] : ["spam"] }),
    );

    const { getByText, findByText } = renderDialog();
    await findByText("#mcp");

    fireEvent.click(getByText("↑ Promote to seed"));
    await waitFor(() =>
      expect(h.toggle).toHaveBeenCalledWith(7, "mcp", "promote_seed"),
    );

    fireEvent.click(getByText("#spam ×"));
    await waitFor(() =>
      expect(h.toggle).toHaveBeenCalledWith(7, "spam", "unmute"),
    );
  });

  it("closes itself and opens Semantic Search settings when clicking Turn on", async () => {
    h.health.mockResolvedValue(report({ hasVectorEngine: false }));
    const onClose = vi.fn();
    const received: unknown[] = [];
    const onOpen = (e: Event) => received.push((e as CustomEvent).detail);
    window.addEventListener("papr:open-settings", onOpen);
    try {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const { container, findByText } = render(
        <QueryClientProvider client={qc}>
          <TopicHealthDialog topicId={7} topicName="Agents" onClose={onClose} />
        </QueryClientProvider>,
      );
      await findByText("#AI");
      const cta = container.querySelector<HTMLButtonElement>(".link-btn")!;
      expect(cta).not.toBeNull();
      fireEvent.click(cta);

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(received).toEqual(["semantic"]);
    } finally {
      window.removeEventListener("papr:open-settings", onOpen);
    }
  });

  it("renders visible Loose, Balanced, and Strict labels and accessible range attributes on the sensitivity slider", async () => {
    h.health.mockResolvedValue(report());
    h.listTopics.mockResolvedValue([
      {
        id: 7,
        name: "Agents",
        description: "",
        color: "clay",
        seedTags: ["ai"],
        mutedTags: [],
        threshold: 0.86,
        pinned: false,
        position: 0,
        articleCount: 12,
        unreadCount: 4,
        milestoneCount: 1,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ]);

    const { findByRole, getByText } = renderDialog();
    const slider = await findByRole("slider", { name: "Sensitivity" });
    expect(slider.getAttribute("aria-valuemin")).toBe("0.84");
    expect(slider.getAttribute("aria-valuemax")).toBe("0.9");
    expect(slider.getAttribute("aria-valuenow")).toBe("0.86");
    expect(slider.getAttribute("aria-valuetext")).toContain("Balanced");

    expect(getByText("Loose")).toBeTruthy();
    expect(getByText("Balanced")).toBeTruthy();
    expect(getByText("Strict")).toBeTruthy();
    expect(getByText("Balanced · 0.86")).toBeTruthy();

    fireEvent.change(slider, { target: { value: "0.88" } });
    expect(slider.getAttribute("aria-valuenow")).toBe("0.88");
    expect(slider.getAttribute("aria-valuetext")).toContain("Strict");
    expect(getByText("Strict · 0.88")).toBeTruthy();
  });
});

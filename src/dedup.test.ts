// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDedupJob } from "./dedup";
import i18n from "./i18n";
import type { DedupEvent } from "./types";

const h = vi.hoisted(() => ({
  aiDedupArticles: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    aiDedupArticles: h.aiDedupArticles,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.aiDedupArticles.mockReset();
  useDedupJob.getState().dismissBanner();
});

afterEach(() => {
  useDedupJob.getState().dismissBanner();
});

describe("useDedupJob clusterFailed error tracking", () => {
  it("localizes known error codes, preserves sanitized raw errors, caps at 20, and resets on start/dismiss", async () => {
    h.aiDedupArticles.mockImplementationOnce(
      async (
        req: { runId: string },
        onEvent: (ev: DedupEvent) => void,
      ): Promise<void> => {
        onEvent({
          type: "scanning",
          data: { runId: req.runId, candidateCount: 50 },
        });
        onEvent({
          type: "clustersFound",
          data: { runId: req.runId, clusterCount: 25, totalSources: 50 },
        });
        onEvent({
          type: "clusterFailed",
          data: {
            runId: req.runId,
            index: 1,
            total: 25,
            topic: "Cluster 1",
            error: "aiDedupIncomplete",
          },
        });
        onEvent({
          type: "clusterFailed",
          data: {
            runId: req.runId,
            index: 2,
            total: 25,
            topic: "Cluster 2",
            error: "noAiKey",
          },
        });
        for (let i = 3; i <= 25; i++) {
          onEvent({
            type: "clusterFailed",
            data: {
              runId: req.runId,
              index: i,
              total: 25,
              topic: `Cluster ${i}`,
              error: `AI API error 400 Bad Request: unsupported model #${i}`,
            },
          });
        }
        onEvent({
          type: "done",
          data: {
            runId: req.runId,
            candidateCount: 50,
            mergedCount: 0,
            sourceCount: 0,
            failedCount: 25,
            cancelled: false,
            firstMergedArticleId: null,
          },
        });
      },
    );

    await useDedupJob.getState().start({ kind: "unread" }, "Unread", () => {});

    const state = useDedupJob.getState();
    expect(state.phase).toBe("done");
    expect(state.failedCount).toBe(25);
    expect(state.clusterErrors).toHaveLength(20);
    expect(state.clusterErrors[0]).toEqual({
      index: 1,
      topic: "Cluster 1",
      error: i18n.t("error.aiDedupIncomplete"),
    });
    expect(state.clusterErrors[1]).toEqual({
      index: 2,
      topic: "Cluster 2",
      error: i18n.t("error.noAiKey"),
    });
    expect(state.clusterErrors[2]).toEqual({
      index: 3,
      topic: "Cluster 3",
      error: "AI API error 400 Bad Request: unsupported model #3",
    });

    useDedupJob.getState().dismissBanner();
    expect(useDedupJob.getState().clusterErrors).toEqual([]);
  });
});

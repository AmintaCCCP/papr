// Background AI-dedup jobs. The run streams live progress over its IPC
// channel and keeps going while the user switches folders or opens articles —
// the state lives here, not in the list component, so nothing interrupts it.
// A single in-flight guard prevents concurrent runs from double-merging.

import { create } from "zustand";
import * as api from "./api";
import { errorText, persistedErrorText } from "./lib/errors";
import { useUi } from "./store";
import { reportError } from "./toast";
import type { ArticleQuery, DedupEvent } from "./types";

export type DedupPhase = "idle" | "scanning" | "merging" | "done" | "error";

const DEFAULT_DEDUP_WINDOW_HOURS = 72;
const MAX_CLUSTER_ERRORS = 20;

export interface DedupClusterError {
  index?: number;
  topic: string;
  error: string;
}

export interface DedupJobState {
  phase: DedupPhase;
  runId: string | null;
  scopeLabel: string;
  candidateCount: number;
  clusterCount: number;
  doneClusters: number;
  mergedSourceCount: number;
  failedCount: number;
  clusterErrors: DedupClusterError[];
  currentTopic: string;
  firstMergedArticleId: number | null;
  mergedArticleIds: number[];
  cancelled: boolean;
  errorMessage: string | null;

  start: (
    query: ArticleQuery,
    scopeLabel: string,
    onMutated: () => void,
  ) => Promise<void>;
  /** One digest was undone or deleted (reader / row menu): keep the completion bar's
   *  "open first" target and id list pointing only at surviving digests. */
  mergedDigestRemoved: (mergedArticleId: number) => void;
  /** Multiple digests were bulk-cleaned: prune all removed ids from banner state. */
  mergedDigestsRemoved: (mergedArticleIds: number[]) => void;
  cancel: () => void;
  dismissBanner: () => void;
}

export const useDedupJob = create<DedupJobState>((set, get) => ({
  phase: "idle",
  runId: null,
  scopeLabel: "",
  candidateCount: 0,
  clusterCount: 0,
  doneClusters: 0,
  mergedSourceCount: 0,
  failedCount: 0,
  clusterErrors: [],
  currentTopic: "",
  firstMergedArticleId: null,
  mergedArticleIds: [],
  cancelled: false,
  errorMessage: null,

  start: async (query, scopeLabel, onMutated) => {
    const cur = get();
    if (cur.phase === "scanning" || cur.phase === "merging") return;

    const runId = `dedup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    set({
      phase: "scanning",
      runId,
      scopeLabel,
      candidateCount: 0,
      clusterCount: 0,
      doneClusters: 0,
      mergedSourceCount: 0,
      failedCount: 0,
      clusterErrors: [],
      currentTopic: "",
      firstMergedArticleId: null,
      mergedArticleIds: [],
      cancelled: false,
      errorMessage: null,
    });

    try {
      await api.aiDedupArticles(
        {
          runId,
          query,
          windowHours: DEFAULT_DEDUP_WINDOW_HOURS,
          // An "Allow Once" from the budget banner bypasses the cap for this run.
          bypassBudgetOnce: useUi.getState().takeBudgetBypass(),
        },
        (ev: DedupEvent) => {
          if (get().runId !== runId) return;
          switch (ev.type) {
            case "scanning":
              set({
                phase: "scanning",
                candidateCount: ev.data.candidateCount,
              });
              break;
            case "clustersFound":
              // A zero-cluster result stays "running" until the `done` event:
              // the backend may still be waiting on the write lock to finish
              // the run, and re-opening the start button here would let the
              // next run hit `dedupAlreadyRunning` and drop this run's final
              // events (the event guard keys off the run id).
              set({
                phase: ev.data.clusterCount > 0 ? "merging" : "scanning",
                clusterCount: ev.data.clusterCount,
              });
              break;
            case "clusterStarted":
              set({
                phase: "merging",
                currentTopic: ev.data.topic,
                clusterCount: ev.data.total,
              });
              break;
            case "clusterMerged":
              set((s) => ({
                doneClusters: s.doneClusters + 1,
                mergedSourceCount:
                  s.mergedSourceCount + ev.data.sourceArticleIds.length,
                firstMergedArticleId:
                  s.firstMergedArticleId ?? ev.data.mergedArticleId,
                mergedArticleIds: [
                  ...s.mergedArticleIds,
                  ev.data.mergedArticleId,
                ],
              }));
              onMutated(); // 每合并完 1 组立刻刷新列表和未读数！
              break;
            case "clusterFailed":
              set((s) => {
                const message = persistedErrorText(ev.data.error);
                const nextErrors =
                  s.clusterErrors.length < MAX_CLUSTER_ERRORS
                    ? [
                        ...s.clusterErrors,
                        {
                          index: ev.data.index,
                          topic: ev.data.topic,
                          error: message,
                        },
                      ]
                    : s.clusterErrors;
                return {
                  failedCount: s.failedCount + 1,
                  clusterErrors: nextErrors,
                };
              });
              break;
            case "done":
              set({
                phase: "done",
                candidateCount: ev.data.candidateCount,
                clusterCount: ev.data.mergedCount,
                doneClusters: ev.data.mergedCount,
                mergedSourceCount: ev.data.sourceCount,
                failedCount: ev.data.failedCount,
                cancelled: ev.data.cancelled,
                firstMergedArticleId: ev.data.firstMergedArticleId,
              });
              if (ev.data.mergedCount > 0) onMutated();
              break;
          }
        },
      );
    } catch (e) {
      if (get().runId === runId) {
        // 必须用 errorText(e)，禁止 String(e)（Tauri AppError 序列化为对象，String(e) 会输出 "[object Object]"）
        set({ phase: "error", errorMessage: errorText(e) });
      }
      reportError(e);
    }
  },

  mergedDigestRemoved: (mergedArticleId) =>
    set((s) => {
      if (!s.mergedArticleIds.includes(mergedArticleId)) return {};
      const remaining = s.mergedArticleIds.filter((x) => x !== mergedArticleId);
      return {
        mergedArticleIds: remaining,
        // The "open first" button must never target a deleted digest: point
        // it at the first surviving one, or hide it when none are left.
        firstMergedArticleId:
          s.firstMergedArticleId === mergedArticleId
            ? (remaining[0] ?? null)
            : s.firstMergedArticleId,
      };
    }),

  mergedDigestsRemoved: (mergedArticleIds) =>
    set((s) => {
      if (mergedArticleIds.length === 0 || s.mergedArticleIds.length === 0) {
        return {};
      }
      const removedSet = new Set(mergedArticleIds);
      const remaining = s.mergedArticleIds.filter((x) => !removedSet.has(x));
      if (remaining.length === s.mergedArticleIds.length) return {};
      return {
        mergedArticleIds: remaining,
        firstMergedArticleId:
          s.firstMergedArticleId != null &&
          removedSet.has(s.firstMergedArticleId)
            ? (remaining[0] ?? null)
            : s.firstMergedArticleId,
      };
    }),

  cancel: () => {
    const id = get().runId;
    if (id) {
      api.aiChatAbort(id).catch(() => {});
    }
  },

  dismissBanner: () =>
    set({
      phase: "idle",
      runId: null,
      currentTopic: "",
      mergedArticleIds: [],
      clusterErrors: [],
      errorMessage: null,
    }),
}));

// Background podcast ASR (speech-to-text) jobs and local Qwen3-ASR model
// downloads. Mirrors `useTranslationJobs` in `src/translation.ts`: both
// per-article transcriptions and the global local model download live outside
// React component state so switching articles, switching Settings tabs, or
// closing Settings never cancels or orphans in-flight work.

import type { QueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import * as api from "./api";
import i18n from "./i18n";
import { errorText } from "./lib/errors";
import { useUi } from "./store";
import { toast } from "./toast";
import type { PodcastAsrProgressEvent, PodcastAsrStage } from "./types";

export type PodcastAsrJobStatus = "running" | "error";

export interface PodcastTranscriptionJob {
  articleId: number;
  runId: string;
  /** Monotonic identity for this run. Every channel/promise handler checks this
   *  token against the store before patching so late events from a cancelled or
   *  superseded run can never overwrite a newer run. */
  token: number;
  status: PodcastAsrJobStatus;
  progress: PodcastAsrProgressEvent | null;
  error: string | null;
  articleTitle?: string;
}

export interface PodcastModelDownloadState {
  runId: string | null;
  token: number;
  downloading: boolean;
  stage: PodcastAsrStage | string;
  pct: number;
  bytes: { done: number; total: number } | null;
  error: string | null;
}

export interface StartTranscriptionOptions {
  queryClient?: QueryClient;
  articleTitle?: string;
  forceAsr?: boolean;
}

export interface StartModelDownloadOptions {
  queryClient?: QueryClient;
}

const INITIAL_MODEL_DOWNLOAD: PodcastModelDownloadState = {
  runId: null,
  token: 0,
  downloading: false,
  stage: "downloading_model",
  pct: 0,
  bytes: null,
  error: null,
};

let nextToken = 1;
let boundQueryClient: QueryClient | null = null;

/** Register the app-level QueryClient so background completions invalidate
 *  React Query caches even if the originating view has unmounted. */
export function setPodcastAsrQueryClient(qc: QueryClient | null): void {
  boundQueryClient = qc;
}

function isAsrCancelledError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "asrCancelled"
  );
}

/** Monotonic progress reducer for local model setup: percentages and byte
 *  counts never move backward across multi-file downloads or retry hiccups,
 *  and `done` is clamped to `total` if a later Content-Length is smaller. */
function reduceModelProgress(
  prev: PodcastModelDownloadState,
  ev: PodcastAsrProgressEvent,
): PodcastModelDownloadState {
  let pct = prev.pct;
  let bytes = prev.bytes;
  if (ev.stage !== "error" && ev.stage !== "cancelled") {
    const nextPct = Math.round(Math.max(0, Math.min(1, ev.progress)) * 100);
    pct = Math.max(prev.pct, nextPct);
    if (
      typeof ev.downloadedBytes === "number" &&
      typeof ev.totalBytes === "number" &&
      ev.totalBytes > 0
    ) {
      const done = ev.downloadedBytes;
      const total = ev.totalBytes;
      bytes = {
        done: Math.min(
          total,
          prev.bytes ? Math.max(prev.bytes.done, done) : done,
        ),
        total,
      };
    }
  }
  return {
    ...prev,
    stage: ev.stage,
    pct,
    bytes,
  };
}

interface PodcastAsrState {
  /** Active or failed per-article transcription jobs keyed by `articleId`. */
  transcriptions: Record<number, PodcastTranscriptionJob>;
  /** Global local Qwen3-ASR model download state. */
  modelDownload: PodcastModelDownloadState;
  /** True while `PodcastSection` in Settings is mounted on screen. */
  settingsMounted: boolean;

  startTranscription: (
    articleId: number,
    opts?: StartTranscriptionOptions,
  ) => void;
  cancelTranscription: (articleId: number) => void;
  startModelDownload: (opts?: StartModelDownloadOptions) => void;
  cancelModelDownload: () => void;
  handleProgressEvent: (ev: PodcastAsrProgressEvent) => void;
  setSettingsMounted: (mounted: boolean) => void;
  setModelDownloadError: (error: string | null) => void;
  clearModelDownloadError: () => void;
  reset: () => void;
}

export const usePodcastAsr = create<PodcastAsrState>((set, get) => {
  const patchTranscriptionIfCurrent = (
    articleId: number,
    token: number,
    fn: (job: PodcastTranscriptionJob) => PodcastTranscriptionJob | null,
  ) =>
    set((s) => {
      const cur = s.transcriptions[articleId];
      if (!cur || cur.token !== token) return s;
      const next = fn(cur);
      if (next === null) {
        const rest = { ...s.transcriptions };
        delete rest[articleId];
        return { transcriptions: rest };
      }
      return { transcriptions: { ...s.transcriptions, [articleId]: next } };
    });

  return {
    transcriptions: {},
    modelDownload: { ...INITIAL_MODEL_DOWNLOAD },
    settingsMounted: false,

    startTranscription: (articleId, opts) => {
      const cur = get().transcriptions[articleId];
      if (cur?.status === "running") return;

      const token = nextToken++;
      const runId = `asr-${articleId}-${Date.now()}-${token}`;
      const articleTitle = opts?.articleTitle;
      const targetQc = opts?.queryClient ?? boundQueryClient;

      set((s) => ({
        transcriptions: {
          ...s.transcriptions,
          [articleId]: {
            articleId,
            runId,
            token,
            status: "running",
            progress: {
              runId,
              stage: "downloading_audio",
              progress: 0,
              elapsedSecs: 0,
            },
            error: null,
            articleTitle,
          },
        },
      }));

      void api
        .transcribePodcastAudio(
          articleId,
          runId,
          (ev) => {
            if (ev.stage === "error" || ev.stage === "cancelled") return;
            patchTranscriptionIfCurrent(articleId, token, (job) =>
              job.status === "running" ? { ...job, progress: ev } : job,
            );
          },
          opts?.forceAsr,
        )
        .then(() => {
          const qc = targetQc ?? boundQueryClient;
          if (qc) {
            void qc.invalidateQueries({ queryKey: ["article", articleId] });
          }
          patchTranscriptionIfCurrent(articleId, token, () => null);

          const ui = useUi.getState();
          const viewingArticle =
            ui.selectedArticleId === articleId && !ui.briefingOpen;
          if (!viewingArticle) {
            const label = i18n.t("reader.podcastAsrStageCompleted");
            toast.show(articleTitle ? `${label}: ${articleTitle}` : label);
          }
        })
        .catch((err) => {
          const latest = get().transcriptions[articleId];
          if (!latest || latest.token !== token) return;
          if (isAsrCancelledError(err)) {
            patchTranscriptionIfCurrent(articleId, token, () => null);
            return;
          }
          const msg = errorText(err);
          patchTranscriptionIfCurrent(articleId, token, (job) => ({
            ...job,
            status: "error",
            error: msg,
          }));
          toast.error(msg);
        });
    },

    cancelTranscription: (articleId) => {
      const job = get().transcriptions[articleId];
      if (job?.status !== "running") return;
      void api.cancelPodcastAsr(job.runId);
    },

    startModelDownload: (opts) => {
      if (get().modelDownload.downloading) return;

      const token = nextToken++;
      const runId = `asr-model-${Date.now()}-${token}`;
      const targetQc = opts?.queryClient ?? boundQueryClient;

      set({
        modelDownload: {
          runId,
          token,
          downloading: true,
          stage: "downloading_binary",
          pct: 0,
          bytes: null,
          error: null,
        },
      });

      void api
        .downloadPodcastAsrModel(runId, (ev) => {
          set((s) => {
            if (!s.modelDownload.downloading || s.modelDownload.token !== token)
              return s;
            return {
              modelDownload: reduceModelProgress(s.modelDownload, ev),
            };
          });
        })
        .then((status) => {
          const qc = targetQc ?? boundQueryClient;
          if (qc) {
            qc.setQueryData(["podcast-asr-status"], status);
            void qc.invalidateQueries({ queryKey: ["podcast-asr-status"] });
          }
          set((s) =>
            s.modelDownload.token === token
              ? { modelDownload: { ...INITIAL_MODEL_DOWNLOAD, token } }
              : s,
          );
          if (!get().settingsMounted) {
            toast.show(i18n.t("settings.podcast.asrModelDownloadComplete"));
          }
        })
        .catch((err) => {
          if (get().modelDownload.token !== token) return;
          if (isAsrCancelledError(err)) {
            set((s) =>
              s.modelDownload.token === token
                ? { modelDownload: { ...INITIAL_MODEL_DOWNLOAD, token } }
                : s,
            );
            return;
          }
          const msg = errorText(err);
          set((s) =>
            s.modelDownload.token === token
              ? {
                  modelDownload: {
                    ...INITIAL_MODEL_DOWNLOAD,
                    token,
                    error: msg,
                  },
                }
              : s,
          );
          if (!get().settingsMounted) {
            toast.error(msg);
          }
        })
        .finally(() => {
          const qc = targetQc ?? boundQueryClient;
          if (qc) {
            void qc.invalidateQueries({ queryKey: ["podcast-asr-status"] });
          }
        });
    },

    cancelModelDownload: () => {
      const { downloading, runId } = get().modelDownload;
      if (!downloading || !runId) return;
      void api.cancelPodcastAsr(runId);
    },

    handleProgressEvent: (ev) => {
      if (!ev?.runId) return;
      set((s) => {
        if (s.modelDownload.downloading && s.modelDownload.runId === ev.runId) {
          return {
            modelDownload: reduceModelProgress(s.modelDownload, ev),
          };
        }
        if (ev.stage === "error" || ev.stage === "cancelled") {
          return s;
        }
        for (const job of Object.values(s.transcriptions)) {
          if (job.status === "running" && job.runId === ev.runId) {
            return {
              transcriptions: {
                ...s.transcriptions,
                [job.articleId]: { ...job, progress: ev },
              },
            };
          }
        }
        return s;
      });
    },

    setSettingsMounted: (mounted) => set({ settingsMounted: mounted }),

    setModelDownloadError: (error) =>
      set((s) => ({
        modelDownload: { ...s.modelDownload, error },
      })),

    clearModelDownloadError: () =>
      set((s) =>
        s.modelDownload.error === null
          ? s
          : { modelDownload: { ...s.modelDownload, error: null } },
      ),

    reset: () =>
      set({
        transcriptions: {},
        modelDownload: { ...INITIAL_MODEL_DOWNLOAD },
        settingsMounted: false,
      }),
  };
});

/** Subscribe the store to the global `podcast-asr-progress` Tauri event emitted
 *  by `download_podcast_asr_model` and `transcribe_podcast_audio`. Returns a
 *  cleanup function suitable for `useEffect`. */
export function subscribePodcastAsrProgress(): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listen<PodcastAsrProgressEvent>("podcast-asr-progress", (event) => {
    if (disposed) return;
    usePodcastAsr.getState().handleProgressEvent(event.payload);
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}

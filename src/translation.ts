// Background article-translation jobs. A translation runs to completion
// independently of which article is on screen, so several can be in flight at
// once and switching articles never interrupts them. The reader subscribes to
// the job for the article it is showing; progress arrives per batch (not per
// token) so the webview's main thread stays responsive on a long article.

import { create } from "zustand";
import * as api from "./api";
import { useUi } from "./store";
import { reportError } from "./toast";
import type { TranslatedBlock } from "./types";

/** `"aborted"` is a non-terminal state: the IPC call returned without a `done`
 *  event yet, so the reader stops waiting — but a late `done` may still arrive
 *  and flip the job back to `"done"`. Only a rejected call or a `discarded`
 *  event is a terminal `"error"`. */
export type JobStatus = "translating" | "done" | "error" | "aborted";

export interface TranslationJob {
  status: JobStatus;
  /** Batches completed so far. */
  done: number;
  /** Total batches the body was split into (0 until the first event arrives). */
  total: number;
  /** Accumulated translated HTML, grown as batches arrive. */
  html: string;
  /** Streaming map of deterministic block key (`b0`/`t0`, …) → sanitized
   *  translated HTML fragment, updated per batch for live bilingual rendering. */
  blocks: Record<string, string>;
  /** Translated article title, set once before the body batches. */
  title: string;
  /** The target language code this job was started for. */
  lang: string;
  /** The engine this job was started with (`llm` / `google` / `deepl` / `bing`). */
  engine: string;
  /** Identity of this job run. Starting a new translation replaces the store
   *  entry, but the replaced job's IPC channel keeps delivering events — every
   *  handler checks this token against the store before patching, so a late
   *  event from a dead run can never write into its replacement. */
  token: number;
}

function mergeBlocks(
  prev: Record<string, string>,
  incoming?: TranslatedBlock[],
): Record<string, string> {
  if (!incoming || incoming.length === 0) return prev;
  const next = { ...prev };
  for (const b of incoming) {
    next[b.key] = b.html;
  }
  return next;
}

interface TranslationState {
  jobs: Record<number, TranslationJob>;
  /** Start a background translation for an article into `lang` with `engine`. A
   *  no-op if an identical job (same language and engine) is already running
   *  and `force` is false; any other in-flight or finished job is replaced. */
  translate: (
    articleId: number,
    lang: string,
    engine: string,
    force?: boolean,
  ) => void;
  /** Drop a job (e.g. after its cached result has been read back from the DB). */
  clear: (articleId: number) => void;
}

let nextToken = 1;

export const useTranslationJobs = create<TranslationState>((set, get) => {
  // Patch the article's job only when `token` is still the registered run —
  // see `token` on TranslationJob.
  const patchIfCurrent = (
    articleId: number,
    token: number,
    fn: (j: TranslationJob) => TranslationJob,
  ) =>
    set((s) => {
      const cur = s.jobs[articleId];
      if (!cur || cur.token !== token) return s;
      return { jobs: { ...s.jobs, [articleId]: fn(cur) } };
    });

  return {
    jobs: {},

    translate: (articleId, lang, engine, force = false) => {
      const cur = get().jobs[articleId];
      // An identical job already streaming — leave it alone unless forced.
      if (
        !force &&
        cur?.status === "translating" &&
        cur.lang === lang &&
        cur.engine === engine
      )
        return;
      const token = nextToken++;
      set((s) => ({
        jobs: {
          ...s.jobs,
          [articleId]: {
            status: "translating",
            done: 0,
            total: 0,
            html: "",
            blocks: {},
            title: "",
            lang,
            engine,
            token,
          },
        },
      }));

      let settled = false;
      let latestTitle = "";
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      const clearSettleTimer = () => {
        if (settleTimer != null) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
      };
      const onEvent = (
        e: Parameters<typeof api.aiTranslate>[3] extends (e: infer E) => void
          ? E
          : never,
      ) => {
        if (e.type === "start") {
          patchIfCurrent(articleId, token, (j) => ({
            ...j,
            total: e.data.total,
          }));
        } else if (e.type === "title") {
          latestTitle = e.data.title;
          patchIfCurrent(articleId, token, (j) => ({
            ...j,
            title: e.data.title,
          }));
        } else if (e.type === "batch") {
          patchIfCurrent(articleId, token, (j) => ({
            ...j,
            done: e.data.done,
            html: j.html + e.data.html,
            blocks: mergeBlocks(j.blocks, e.data.blocks),
          }));
        } else if (e.type === "done") {
          settled = true;
          clearSettleTimer();
          patchIfCurrent(articleId, token, (j) => ({
            ...j,
            html: e.data.html,
            blocks: mergeBlocks(j.blocks, e.data.blocks),
            title: j.title || latestTitle,
            status: "done",
          }));
        } else if (e.type === "discarded") {
          settled = true;
          clearSettleTimer();
          patchIfCurrent(articleId, token, (j) => ({
            ...j,
            html: "",
            blocks: {},
            title: "",
            status: "error",
          }));
        }
      };
      // Only the LLM engine passes the budget gate, so only it may claim
      // the banner's one-shot bypass; google/bing/deepl would burn it
      // without ever needing it.
      const bypass =
        !["google", "bing", "deepl"].includes(engine) &&
        useUi.getState().takeBudgetBypass();
      const req = force
        ? api.aiTranslate(articleId, lang, engine, onEvent, bypass, true)
        : api.aiTranslate(articleId, lang, engine, onEvent, bypass);
      req
        .then(() => {
          // Only a `done` event marks the translation complete. In Tauri v2,
          // `invoke` can resolve before the final `Channel` `done` / `discarded`
          // callback drains on the webview event loop — give queued channel
          // events a brief grace window before treating an unsettled return as
          // an aborted error, so a normal completion never transiently flips to
          // `"error"` and bounces the reader back to original text.
          if (!settled) {
            settleTimer = setTimeout(() => {
              settleTimer = null;
              if (settled) return;
              // `invoke` resolving without a `done` event means the channel
              // hasn't drained *yet* — the run may still finish, so this is not
              // terminal. Mark the job "aborted" (the reader leaves the
              // translating state) while keeping the job record alive so a late
              // `done` can still land its html and flip it back to "done".
              patchIfCurrent(articleId, token, (j) =>
                j.status === "translating"
                  ? { ...j, html: "", blocks: {}, title: "", status: "aborted" }
                  : j,
              );
            }, 200);
          }
        })
        .catch((err) => {
          settled = true;
          clearSettleTimer();
          patchIfCurrent(articleId, token, (j) => ({ ...j, status: "error" }));
          reportError(err);
        });
    },

    clear: (articleId) =>
      set((s) => {
        if (!(articleId in s.jobs)) return s;
        const rest = { ...s.jobs };
        delete rest[articleId];
        return { jobs: rest };
      }),
  };
});

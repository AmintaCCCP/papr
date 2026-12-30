// Background article-translation jobs. A translation runs to completion
// independently of which article is on screen, so several can be in flight at
// once and switching articles never interrupts them. The reader subscribes to
// the job for the article it is showing; progress arrives per batch (not per
// token) so the webview's main thread stays responsive on a long article.

import { create } from "zustand";
import * as api from "./api";
import { useUi } from "./store";
import { reportError } from "./toast";
import type { ArticleDetail, TranslatedBlock } from "./types";

/** `"aborted"` is a non-terminal state: the IPC call returned without a `done`
 *  event yet, so the reader stops waiting — but a late `done` may still arrive
 *  and flip the job back to `"done"`. `"cancelling"` means the user requested
 *  inter-batch stop and we are waiting for the in-flight batch to finish;
 *  `"cancelled"` means the backend stopped cleanly while preserving all
 *  completed blocks in memory and SQLite. Only a rejected call or a
 *  `discarded` event is a terminal `"error"`. */
export type JobStatus =
  "translating" | "cancelling" | "cancelled" | "done" | "error" | "aborted";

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

const UNWRAP_TAGS = new Set(["div", "article", "section", "main"]);
const SKIP_TEXT_TAGS = new Set([
  "script",
  "style",
  "code",
  "pre",
  "kbd",
  "samp",
]);
const TRANSLATABLE_BLOCK_TAGS = new Set([
  "p",
  "li",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "figcaption",
]);

function hasNodeTranslatableText(node: Node): boolean {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      if ((child.textContent ?? "").trim().length > 0) return true;
    } else if (child.nodeType === 1) {
      const tag = (child as Element).tagName.toLowerCase();
      if (!SKIP_TEXT_TAGS.has(tag) && hasNodeTranslatableText(child)) {
        return true;
      }
    }
  }
  return false;
}

/** Count translatable source blocks in `sourceHtml` using the same traversal
 *  rules as `interleaveBilingualHtml` / `translate::extract_translatable_blocks`,
 *  used to compute remaining segments when reopening a partially-translated
 *  article from SQLite checkpoints. */
export function countTranslatableBlocks(sourceHtml: string): number {
  if (!sourceHtml.trim() || typeof DOMParser === "undefined") return 0;
  const doc = new DOMParser().parseFromString(sourceHtml, "text/html");
  const tweetBodies = doc.body.querySelectorAll(".x-tweet-body");
  if (tweetBodies.length > 0) return tweetBodies.length;

  let nodes: ChildNode[] = Array.from(doc.body.childNodes);
  while (true) {
    const elems = nodes.filter((n): n is HTMLElement => n.nodeType === 1);
    if (elems.length === 1 && UNWRAP_TAGS.has(elems[0].tagName.toLowerCase())) {
      nodes = Array.from(elems[0].childNodes);
    } else {
      break;
    }
  }

  let count = 0;
  const walk = (list: ChildNode[]) => {
    for (const node of list) {
      if (node.nodeType !== 1) continue;
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (SKIP_TEXT_TAGS.has(tag)) continue;
      if (TRANSLATABLE_BLOCK_TAGS.has(tag)) {
        if (hasNodeTranslatableText(el)) count += 1;
        continue;
      }
      if (el.childNodes.length > 0) {
        walk(Array.from(el.childNodes));
      }
    }
  };
  walk(nodes);
  return count;
}

/** Returns `true` when an article loaded from SQLite has checkpointed partial
 *  translation blocks for `targetLang` without a completed full-article
 *  `translatedHtml` cache (i.e. resumable after cancellation or restart). */
export function hasPartialTranslationCache(
  article:
    | Pick<
        ArticleDetail,
        "translatedHtml" | "translatedLang" | "translatedBlocks"
      >
    | null
    | undefined,
  targetLang: string,
): boolean {
  if (!article) return false;
  if (article.translatedHtml?.trim()) return false;
  return (
    article.translatedLang === targetLang &&
    (article.translatedBlocks?.length ?? 0) > 0
  );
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
  /** Request graceful inter-batch cancellation for an in-flight translation. */
  cancel: (articleId: number) => void;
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
      // An identical job already streaming (or stopping) — leave it alone unless forced.
      if (
        !force &&
        (cur?.status === "translating" || cur?.status === "cancelling") &&
        cur.lang === lang &&
        cur.engine === engine
      )
        return;
      const resumingCancelled =
        !force && cur?.status === "cancelled" && cur.lang === lang;
      const token = nextToken++;
      set((s) => ({
        jobs: {
          ...s.jobs,
          [articleId]: {
            status: "translating",
            done: resumingCancelled ? cur.done : 0,
            total: resumingCancelled ? cur.total : 0,
            html: "",
            blocks: resumingCancelled ? { ...cur.blocks } : {},
            title: resumingCancelled ? cur.title : "",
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
        } else if (e.type === "cancelled") {
          settled = true;
          clearSettleTimer();
          patchIfCurrent(articleId, token, (j) => ({
            ...j,
            done: e.data.done,
            total: e.data.total,
            title: j.title || latestTitle,
            status: "cancelled",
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
              patchIfCurrent(articleId, token, (j) => {
                if (j.status === "cancelling") {
                  return {
                    ...j,
                    title: j.title || latestTitle,
                    status: "cancelled",
                  };
                }
                return j.status === "translating"
                  ? { ...j, html: "", blocks: {}, title: "", status: "aborted" }
                  : j;
              });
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

    cancel: (articleId) => {
      const cur = get().jobs[articleId];
      if (!cur || cur.status !== "translating") return;
      patchIfCurrent(articleId, cur.token, (j) =>
        j.status === "translating" ? { ...j, status: "cancelling" } : j,
      );
      void api.aiCancelTranslation(articleId).catch(() => {});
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

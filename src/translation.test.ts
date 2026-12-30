// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranslateEvent } from "./types";

const h = vi.hoisted(() => {
  type Emit = (e: TranslateEvent) => void;
  return {
    calls: [] as Array<{
      articleId: number;
      lang: string;
      engine: string;
      emit: Emit;
      resolve: () => void;
      reject: (err: unknown) => void;
    }>,
    aiTranslate: vi.fn(
      (
        articleId: number,
        lang: string,
        engine: string,
        onEvent: Emit,
        _bypass?: boolean,
        _force?: boolean,
      ) =>
        new Promise<void>((resolve, reject) => {
          h.calls.push({
            articleId,
            lang,
            engine,
            emit: onEvent,
            resolve,
            reject,
          });
        }),
    ),
    aiCancelTranslation: vi.fn(async (_articleId: number) => true),
  };
});

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    aiTranslate: h.aiTranslate,
    aiCancelTranslation: h.aiCancelTranslation,
  };
});

import {
  countTranslatableBlocks,
  hasPartialTranslationCache,
  useTranslationJobs,
} from "./translation";

describe("useTranslationJobs completion ordering", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.calls.length = 0;
    h.aiTranslate.mockClear();
    h.aiCancelTranslation.mockClear();
    useTranslationJobs.setState({ jobs: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not transiently flip to error when invoke resolves before the Channel done event", async () => {
    const statuses: string[] = [];
    const unsub = useTranslationJobs.subscribe((s) => {
      const st = s.jobs[42]?.status;
      if (st && statuses[statuses.length - 1] !== st) {
        statuses.push(st);
      }
    });

    useTranslationJobs.getState().translate(42, "zh", "llm");
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0];

    call.emit({ type: "start", data: { total: 1 } });
    call.emit({ type: "title", data: { title: "翻译标题" } });
    call.emit({
      type: "batch",
      data: {
        done: 1,
        html: "<p>第一段译文</p>",
        blocks: [{ key: "b0", html: "<p>第一段译文</p>" }],
      },
    });

    // Simulate Tauri v2 IPC response resolving before the queued Channel `done`
    // callback executes on the webview event loop.
    call.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(useTranslationJobs.getState().jobs[42]?.status).toBe("translating");
    expect(useTranslationJobs.getState().jobs[42]?.title).toBe("翻译标题");

    vi.advanceTimersByTime(50);
    call.emit({
      type: "done",
      data: {
        html: "<p>第一段译文</p>",
        blocks: [{ key: "b0", html: "<p>第一段译文</p>" }],
      },
    });

    // Advancing past the grace window must not revert the settled job.
    vi.advanceTimersByTime(500);

    const finalJob = useTranslationJobs.getState().jobs[42];
    expect(finalJob?.status).toBe("done");
    expect(finalJob?.title).toBe("翻译标题");
    expect(finalJob?.html).toBe("<p>第一段译文</p>");
    expect(finalJob?.blocks).toEqual({ b0: "<p>第一段译文</p>" });
    expect(statuses).toEqual(["translating", "done"]);

    unsub();
  });

  it("leaves the job recoverable after the grace window if invoke resolves without done or discarded", async () => {
    useTranslationJobs.getState().translate(43, "zh", "llm");
    const call = h.calls[0];
    call.emit({
      type: "batch",
      data: { done: 1, html: "<p>partial</p>" },
    });

    call.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(useTranslationJobs.getState().jobs[43]?.status).toBe("translating");

    vi.advanceTimersByTime(250);
    const job = useTranslationJobs.getState().jobs[43];
    // Non-terminal: the reader stops waiting, but a late `done` can still land.
    expect(job?.status).toBe("aborted");
    expect(job?.html).toBe("");
    expect(job?.blocks).toEqual({});
    expect(job?.title).toBe("");

    call.emit({
      type: "title",
      data: { title: "迟到的标题" },
    });
    call.emit({
      type: "done",
      data: {
        html: "<p>迟到的译文</p>",
        blocks: [{ key: "b0", html: "<p>迟到的译文</p>" }],
      },
    });
    const recovered = useTranslationJobs.getState().jobs[43];
    expect(recovered?.status).toBe("done");
    expect(recovered?.title).toBe("迟到的标题");
    expect(recovered?.html).toBe("<p>迟到的译文</p>");
    expect(recovered?.blocks).toEqual({ b0: "<p>迟到的译文</p>" });
  });

  it("treats a rejected call or discarded run as terminal error", async () => {
    useTranslationJobs.getState().translate(45, "zh", "llm");
    const rejected = h.calls[0];
    rejected.reject(new Error("boom"));
    await Promise.resolve();
    await Promise.resolve();
    expect(useTranslationJobs.getState().jobs[45]?.status).toBe("error");

    useTranslationJobs.getState().translate(46, "zh", "llm");
    const discarded = h.calls[1];
    discarded.emit({ type: "discarded" });
    expect(useTranslationJobs.getState().jobs[46]?.status).toBe("error");
  });

  it("ignores a stale grace timer when a forced re-translation supersedes the run", async () => {
    useTranslationJobs.getState().translate(44, "zh", "llm");
    const first = h.calls[0];
    first.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Start a fresh forced run before the first run's grace timer expires.
    useTranslationJobs.getState().translate(44, "zh", "llm", true);
    expect(h.calls).toHaveLength(2);

    vi.advanceTimersByTime(300);
    expect(useTranslationJobs.getState().jobs[44]?.status).toBe("translating");
  });

  it("transitions translating -> cancelling -> cancelled while preserving completed blocks and html", async () => {
    useTranslationJobs.getState().translate(50, "zh", "llm");
    const call = h.calls[0];

    call.emit({ type: "start", data: { total: 6 } });
    call.emit({ type: "title", data: { title: "构建可靠的本地优先应用" } });
    call.emit({
      type: "batch",
      data: {
        done: 2,
        html: "<p>第一段。</p><p>第二段。</p>",
        blocks: [
          { key: "b0", html: "<p>第一段。</p>" },
          { key: "b1", html: "<p>第二段。</p>" },
        ],
      },
    });

    useTranslationJobs.getState().cancel(50);
    expect(h.aiCancelTranslation).toHaveBeenCalledWith(50);
    expect(useTranslationJobs.getState().jobs[50]?.status).toBe("cancelling");

    // In-flight batch finishes and lands before backend exits between batches.
    call.emit({
      type: "batch",
      data: {
        done: 3,
        html: "<p>第三段。</p>",
        blocks: [{ key: "b2", html: "<p>第三段。</p>" }],
      },
    });
    expect(useTranslationJobs.getState().jobs[50]?.status).toBe("cancelling");

    call.emit({ type: "cancelled", data: { done: 3, total: 6 } });
    call.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(300);

    const paused = useTranslationJobs.getState().jobs[50];
    expect(paused?.status).toBe("cancelled");
    expect(paused?.done).toBe(3);
    expect(paused?.total).toBe(6);
    expect(paused?.title).toBe("构建可靠的本地优先应用");
    expect(paused?.html).toBe("<p>第一段。</p><p>第二段。</p><p>第三段。</p>");
    expect(paused?.blocks).toEqual({
      b0: "<p>第一段。</p>",
      b1: "<p>第二段。</p>",
      b2: "<p>第三段。</p>",
    });

    // Resuming starts a new non-forced translation while keeping existing blocks visible.
    useTranslationJobs.getState().translate(50, "zh", "llm", false);
    expect(h.calls).toHaveLength(2);
    const resumed = useTranslationJobs.getState().jobs[50];
    expect(resumed?.status).toBe("translating");
    expect(resumed?.blocks).toEqual({
      b0: "<p>第一段。</p>",
      b1: "<p>第二段。</p>",
      b2: "<p>第三段。</p>",
    });
  });

  it("settles a cancelling job to cancelled after the grace window if invoke resolves first", async () => {
    useTranslationJobs.getState().translate(51, "zh", "llm");
    const call = h.calls[0];
    call.emit({ type: "start", data: { total: 4 } });
    call.emit({
      type: "batch",
      data: {
        done: 1,
        html: "<p>已翻段落</p>",
        blocks: [{ key: "b0", html: "<p>已翻段落</p>" }],
      },
    });

    useTranslationJobs.getState().cancel(51);
    call.resolve();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(250);

    const job = useTranslationJobs.getState().jobs[51];
    expect(job?.status).toBe("cancelled");
    expect(job?.done).toBe(1);
    expect(job?.total).toBe(4);
    expect(job?.blocks).toEqual({ b0: "<p>已翻段落</p>" });
  });

  it("detects resumable partial SQLite block caches and counts source blocks", () => {
    expect(
      hasPartialTranslationCache(
        {
          translatedHtml: null,
          translatedLang: "zh",
          translatedBlocks: [{ key: "b0", html: "<p>第一段</p>" }],
        },
        "zh",
      ),
    ).toBe(true);
    expect(
      hasPartialTranslationCache(
        {
          translatedHtml: "<p>全文</p>",
          translatedLang: "zh",
          translatedBlocks: [{ key: "b0", html: "<p>第一段</p>" }],
        },
        "zh",
      ),
    ).toBe(false);
    expect(
      hasPartialTranslationCache(
        {
          translatedHtml: null,
          translatedLang: "en",
          translatedBlocks: [{ key: "b0", html: "<p>First</p>" }],
        },
        "zh",
      ),
    ).toBe(false);

    expect(
      countTranslatableBlocks(
        "<article><h1>Title</h1><p>One</p><pre><code>skip</code></pre><p>Two</p></article>",
      ),
    ).toBe(3);
  });
});

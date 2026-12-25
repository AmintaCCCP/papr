// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import APP_JS from "../src-tauri/mobile-web/app.js?raw";
import INDEX_HTML from "../src-tauri/mobile-web/index.html?raw";

const STYLES_CSS = readFileSync(
  resolve(__dirname, "../src-tauri/mobile-web/styles.css"),
  "utf8",
);

const cleanups: Array<() => void> = [];

async function flushMicrotasks(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface MockHistoryController {
  entries: Array<unknown>;
  index: number;
  simulateBrowserBack: () => void;
}

function installMockHistory(): MockHistoryController {
  const entries: Array<unknown> = [null];
  let index = 0;

  const ctrl: MockHistoryController = {
    entries,
    get index() {
      return index;
    },
    set index(v: number) {
      index = v;
    },
    simulateBrowserBack() {
      if (index > 0) {
        index -= 1;
        window.dispatchEvent(
          new PopStateEvent("popstate", { state: entries[index] }),
        );
      }
    },
  };

  Object.defineProperty(window.history, "state", {
    configurable: true,
    get: () => entries[index],
  });

  vi.spyOn(window.history, "pushState").mockImplementation((state: unknown) => {
    entries.splice(index + 1);
    entries.push(state);
    index = entries.length - 1;
  });

  vi.spyOn(window.history, "replaceState").mockImplementation(
    (state: unknown) => {
      entries[index] = state;
    },
  );

  vi.spyOn(window.history, "back").mockImplementation(() => {
    if (index > 0) {
      index -= 1;
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: entries[index] }),
      );
    }
  });

  vi.spyOn(window.history, "go").mockImplementation((delta?: number) => {
    const step = delta ?? 0;
    const next = Math.max(0, Math.min(entries.length - 1, index + step));
    if (next !== index) {
      index = next;
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: entries[index] }),
      );
    }
  });

  return ctrl;
}

async function bootApp(options?: {
  pageSizeArticles?: number;
  starredArticles?: Array<Record<string, unknown>>;
}) {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  vi.clearAllTimers();
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("papr_mobile_token", "test-token-1234567890");

  const bodyMatch = INDEX_HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (!bodyMatch) throw new Error("Failed to extract mobile index body");
  document.body.innerHTML = bodyMatch[1];
  for (const s of document.body.querySelectorAll("script")) {
    s.remove();
  }

  const history = installMockHistory();

  const baseArticles = [
    {
      id: 101,
      feedId: 10,
      feedTitle: "Acquired",
      sourceType: "podcast",
      title: "TSMC Episode",
      author: "Host",
      url: "https://acquired.fm/episodes/tsmc",
      summary: "Podcast summary",
      imageUrl: "https://cdn.example.com/tsmc.jpg",
      isRead: false,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T12:00:00Z",
      fetchedAt: "2026-12-19T12:00:00Z",
      durationSecs: 3600,
    },
    {
      id: 102,
      feedId: 12,
      feedTitle: "Plain Blog",
      sourceType: "rss",
      title: "Second Article",
      url: "https://example.com/2",
      summary: "Second summary",
      isRead: false,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T11:00:00Z",
      fetchedAt: "2026-12-19T11:00:00Z",
      durationSecs: null,
    },
    {
      id: 103,
      feedId: 12,
      feedTitle: "Plain Blog",
      sourceType: "rss",
      title: "Third Article",
      url: "https://example.com/3",
      summary: "Third summary",
      isRead: false,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T10:00:00Z",
      fetchedAt: "2026-12-19T10:00:00Z",
      durationSecs: null,
    },
  ];

  const allArticles = [...baseArticles];
  const extraCount = options?.pageSizeArticles ?? 0;
  for (let i = 0; i < extraCount; i += 1) {
    allArticles.push({
      id: 200 + i,
      feedId: 12,
      feedTitle: "Plain Blog",
      sourceType: "rss",
      title: `Extra Article ${i + 1}`,
      url: `https://example.com/extra/${i + 1}`,
      summary: `Extra summary ${i + 1}`,
      isRead: false,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T09:00:00Z",
      fetchedAt: "2026-12-19T09:00:00Z",
      durationSecs: null,
    });
  }

  const details: Record<number, Record<string, unknown>> = {
    101: {
      ...baseArticles[0],
      contentHtml: "<p>Podcast show notes.</p>",
      extractedHtml: null,
      enclosures: [
        {
          url: "https://cdn.example.com/tsmc.mp3",
          mimeType: "audio/mpeg",
          length: 50000000,
        },
      ],
      podcastGuide: null,
      podcastDeepRead: null,
      tags: [],
      mergedSources: [],
    },
    102: {
      ...baseArticles[1],
      contentHtml: "<p>Second article body.</p>",
      extractedHtml: null,
      enclosures: [],
      tags: [],
      mergedSources: [],
    },
    103: {
      ...baseArticles[2],
      contentHtml: "<p>Third article body.</p>",
      extractedHtml: null,
      enclosures: [],
      tags: [],
      mergedSources: [],
    },
  };

  const briefings = [
    {
      id: 300,
      title: "Morning Briefing",
      scopeLabel: "All articles",
      articleCount: 3,
      content: "See [TSMC Episode](papr://article/101).",
      createdAt: "2026-12-19T08:00:00Z",
    },
  ];

  const highlights = [
    {
      id: 400,
      articleId: 102,
      articleTitle: "Second Article",
      feedTitle: "Plain Blog",
      quote: "A memorable quote from article 102.",
      note: "",
      color: "yellow",
      createdAt: "2026-12-19T08:30:00Z",
    },
  ];

  let failStarred = false;
  let deferStarred: (() => void) | null = null;
  const deferLoadMore: Array<() => void> = [];
  let failLoadMore = false;
  let holdStarred = false;
  let holdLoadMore = false;
  let bootstrapRequests = 0;
  const starredArticles = options?.starredArticles ?? [
    {
      ...baseArticles[2],
      id: 901,
      title: "Starred Gem",
      isStarred: true,
    },
  ];

  const mockFetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();

      if (url.includes("/api/auth")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/bootstrap")) {
        bootstrapRequests += 1;
        return new Response(
          JSON.stringify({
            revision: 1,
            folders: [],
            feeds: [
              { id: 10, title: "Acquired", folderId: null, unreadCount: 1 },
            ],
            counts: {
              unread: 3,
              starred: 1,
              readLater: 0,
              aiDedup: 0,
              highlights: 1,
            },
            language: "en",
            translateEngine: "google",
            mobileDedupEnabled: false,
            integrations: { useAiSummary: false, items: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/articles?")) {
        const parsed = new URL(url, "http://localhost");
        const category = parsed.searchParams.get("kind") || "all";
        const offset = Number(parsed.searchParams.get("offset") || "0");
        const limit = Number(parsed.searchParams.get("limit") || "40");

        if (category === "starred") {
          if (holdStarred) {
            await new Promise<void>((res) => {
              deferStarred = res;
            });
          }
          if (failStarred) {
            return new Response(JSON.stringify({ error: "Network failed" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify(starredArticles), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (offset > 0) {
          if (holdLoadMore) {
            await new Promise<void>((res) => {
              deferLoadMore.push(res);
            });
          }
          if (failLoadMore) {
            return new Response(JSON.stringify({ error: "Page failed" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify(allArticles.slice(offset, offset + limit)),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        return new Response(JSON.stringify(allArticles.slice(0, limit)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/briefings" && method === "GET") {
        return new Response(JSON.stringify(briefings), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.startsWith("/api/highlights") && method === "GET") {
        return new Response(JSON.stringify(highlights), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/playback-position")) {
        return new Response(JSON.stringify({ position: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/highlights")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/read") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const detailMatch = url.match(/\/api\/articles\/(\d+)$/);
      if (detailMatch) {
        const aid = Number(detailMatch[1]);
        return new Response(JSON.stringify(details[aid] || details[102]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  );

  vi.stubGlobal("fetch", mockFetch);

  const audio = document.getElementById("podcast-audio") as HTMLAudioElement;
  let audioTime = 0;
  let audioDuration = 3600;
  let audioReadyState = 4;
  Object.defineProperty(audio, "currentTime", {
    configurable: true,
    get: () => audioTime,
    set: (v: number) => {
      audioTime = v;
    },
  });
  Object.defineProperty(audio, "duration", {
    configurable: true,
    get: () => audioDuration,
    set: (v: number) => {
      audioDuration = v;
    },
  });
  Object.defineProperty(audio, "readyState", {
    configurable: true,
    get: () => audioReadyState,
  });
  audio.load = vi.fn();
  audio.play = vi.fn().mockImplementation(() => {
    audio.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  audio.pause = vi.fn().mockImplementation(() => {
    audio.dispatchEvent(new Event("pause"));
  });

  // Track window/document listeners added by app.js so each test cleans up.
  const winAdded: Array<[string, EventListenerOrEventListenerObject]> = [];
  const docAdded: Array<[string, EventListenerOrEventListenerObject]> = [];
  const origWinAdd = window.addEventListener.bind(window);
  const origDocAdd = document.addEventListener.bind(document);
  const winSpy = vi
    .spyOn(window, "addEventListener")
    .mockImplementation((type, listener, opts) => {
      winAdded.push([type, listener]);
      origWinAdd(type, listener, opts);
    });
  const docSpy = vi
    .spyOn(document, "addEventListener")
    .mockImplementation((type, listener, opts) => {
      docAdded.push([type, listener]);
      origDocAdd(type, listener, opts);
    });

  // Execute mobile app script
  new Function(APP_JS)();
  winSpy.mockRestore();
  docSpy.mockRestore();

  cleanups.push(() => {
    for (const [type, listener] of winAdded) {
      window.removeEventListener(type, listener);
    }
    for (const [type, listener] of docAdded) {
      document.removeEventListener(type, listener);
    }
  });

  await flushMicrotasks();

  return {
    history,
    audio,
    bootstrapRequests: () => bootstrapRequests,
    pendingLoadMore: () => deferLoadMore.length,
    setAudioReadyState(v: number) {
      audioReadyState = v;
    },
    setHoldStarred(v: boolean) {
      holdStarred = v;
    },
    setFailStarred(v: boolean) {
      failStarred = v;
    },
    releaseStarred() {
      const fn = deferStarred;
      deferStarred = null;
      fn?.();
    },
    setHoldLoadMore(v: boolean) {
      holdLoadMore = v;
    },
    setFailLoadMore(v: boolean) {
      failLoadMore = v;
    },
    releaseLoadMore() {
      const fn = deferLoadMore.shift();
      fn?.();
    },
  };
}

describe("mobile-web overlay navigation, list switching, and mini-player feedback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sets #reader-view z-index above overlays and defines load-more busy and mini-player error styles", () => {
    expect(STYLES_CSS).toMatch(/#reader-view\s*\{[^}]*z-index:\s*4;/);
    expect(STYLES_CSS).toMatch(/\.briefing-view\s*\{[^}]*z-index:\s*3;/);
    expect(STYLES_CSS).toMatch(/\.highlights-view\s*\{[^}]*z-index:\s*3;/);
    expect(STYLES_CSS).toMatch(/\.podcast-mini-player\s*\{[^}]*z-index:\s*15;/);
    expect(STYLES_CSS).toMatch(/\.load-more-btn:disabled/);
    expect(STYLES_CSS).toMatch(/\.podcast-mini-player\.is-error/);
  });

  it("closes briefing and highlights overlays when clicking #podcast-mini-open and restores scroll on back", async () => {
    await bootApp();

    // Start podcast episode 101, then close reader so mini-player shows.
    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks();
    (document.querySelector(".podcast-play-btn") as HTMLElement).click();
    await flushMicrotasks();
    document.getElementById("back-btn")!.click();
    await flushMicrotasks();

    const mini = document.getElementById("podcast-mini-player")!;
    const readerView = document.getElementById("reader-view")!;
    const briefingView = document.getElementById("briefing-view")!;
    const highlightsView = document.getElementById("highlights-view")!;
    const returnLabel = document.getElementById("reader-return-label")!;

    expect(mini.classList.contains("hidden")).toBe(false);

    // Open Briefing overlay, scroll it, then click #podcast-mini-open.
    (document.querySelector('[data-nav="briefing"]') as HTMLElement).click();
    await flushMicrotasks();
    expect(briefingView.classList.contains("active")).toBe(true);
    expect(mini.classList.contains("hidden")).toBe(false);
    document.getElementById("briefing-content")!.scrollTop = 180;

    document.getElementById("podcast-mini-open")!.click();
    await flushMicrotasks();

    expect(briefingView.classList.contains("active")).toBe(false);
    expect(readerView.classList.contains("active")).toBe(true);
    expect(mini.classList.contains("hidden")).toBe(true);
    expect(returnLabel.textContent).toContain("Morning Briefing");

    // Back returns to Briefing with preserved scrollTop and restores mini-player.
    document.getElementById("back-btn")!.click();
    await flushMicrotasks();
    expect(readerView.classList.contains("active")).toBe(false);
    expect(briefingView.classList.contains("active")).toBe(true);
    expect(document.getElementById("briefing-content")!.scrollTop).toBe(180);
    expect(mini.classList.contains("hidden")).toBe(false);

    // Open Highlights overlay, scroll it, then click #podcast-mini-open.
    (document.querySelector('[data-nav="highlights"]') as HTMLElement).click();
    await flushMicrotasks();
    expect(highlightsView.classList.contains("active")).toBe(true);
    document.getElementById("highlights-list")!.scrollTop = 95;

    document.getElementById("podcast-mini-open")!.click();
    await flushMicrotasks();

    expect(highlightsView.classList.contains("active")).toBe(false);
    expect(readerView.classList.contains("active")).toBe(true);
    expect(mini.classList.contains("hidden")).toBe(true);
    expect(returnLabel.textContent).toContain("Highlights");

    // Back returns to Highlights with preserved scrollTop.
    document.getElementById("back-btn")!.click();
    await flushMicrotasks();
    expect(readerView.classList.contains("active")).toBe(false);
    expect(highlightsView.classList.contains("active")).toBe(true);
    expect(document.getElementById("highlights-list")!.scrollTop).toBe(95);
    expect(mini.classList.contains("hidden")).toBe(false);
  });

  it("preserves overlay root frame across prev/next article navigation so system back is not swallowed", async () => {
    const { history } = await bootApp();

    // Open Briefing -> jump to Article 101 -> tap Next -> Article 102
    (document.querySelector('[data-nav="briefing"]') as HTMLElement).click();
    await flushMicrotasks();
    const briefingView = document.getElementById("briefing-view")!;
    const readerView = document.getElementById("reader-view")!;
    expect(briefingView.classList.contains("active")).toBe(true);

    (
      document.querySelector(
        '#briefing-content a[href="papr://article/101"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks();
    expect(readerView.classList.contains("active")).toBe(true);
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "TSMC Episode",
    );

    const nextBtn = document.getElementById(
      "reader-next-btn",
    ) as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(false);
    nextBtn.click();
    await flushMicrotasks();

    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Second Article",
    );
    expect(
      document
        .getElementById("reader-return-bar")!
        .classList.contains("hidden"),
    ).toBe(false);
    expect(
      document.getElementById("reader-return-label")!.textContent,
    ).toContain("Morning Briefing");

    // Single system back returns directly to Briefing (not swallowed).
    history.simulateBrowserBack();
    await flushMicrotasks();
    expect(readerView.classList.contains("active")).toBe(false);
    expect(briefingView.classList.contains("active")).toBe(true);

    // Second system back closes Briefing and returns to main list.
    history.simulateBrowserBack();
    await flushMicrotasks();
    expect(briefingView.classList.contains("active")).toBe(false);
  });

  it("shows skeleton on category switch, clears stale articles on failure, and recovers via #list-retry-btn", async () => {
    const app = await bootApp();
    const listEl = document.getElementById("article-list")!;
    expect(listEl.dataset.mode).toBe("list");
    expect(listEl.querySelectorAll(".article-card").length).toBe(3);

    // Hold and fail the Starred query switch.
    app.setHoldStarred(true);
    app.setFailStarred(true);
    (document.querySelector('[data-kind="starred"]') as HTMLElement).click();
    await flushMicrotasks(5);

    // Immediately switches to skeleton mode while loading.
    expect(listEl.dataset.mode).toBe("skeleton");
    expect(listEl.querySelectorAll(".article-card").length).toBe(0);

    // Let request fail -> enters error mode with #list-retry-btn and no stale cards.
    app.releaseStarred();
    await flushMicrotasks();
    expect(listEl.dataset.mode).toBe("error");
    expect(listEl.querySelectorAll(".article-card").length).toBe(0);
    const retryBtn = document.getElementById("list-retry-btn");
    expect(retryBtn).not.toBeNull();

    // Retry succeeds -> renders new Starred article.
    app.setHoldStarred(false);
    app.setFailStarred(false);
    retryBtn!.click();
    await flushMicrotasks();
    expect(listEl.dataset.mode).toBe("list");
    expect(listEl.textContent).toContain("Starred Gem");
  });

  it("clears stale cards when a bootstrap invalidation precedes a category switch", async () => {
    const app = await bootApp();
    const listEl = document.getElementById("article-list")!;
    expect(listEl.querySelectorAll(".article-card").length).toBe(3);

    // Reading an article refreshes bootstrap, invalidating the loaded list.
    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks();
    const bootstrapBefore = app.bootstrapRequests();
    document.getElementById("reader-read-btn")!.click();
    await flushMicrotasks();
    expect(app.bootstrapRequests()).toBeGreaterThan(bootstrapBefore);
    document.getElementById("back-btn")!.click();
    await flushMicrotasks();

    app.setHoldStarred(true);
    (document.querySelector('[data-kind="starred"]') as HTMLElement).click();
    await flushMicrotasks(5);

    // The query change must clear the old cards even though bootstrap just
    // refreshed and invalidated the list cache.
    expect(listEl.dataset.mode).toBe("skeleton");
    expect(listEl.querySelectorAll(".article-card").length).toBe(0);

    app.releaseStarred();
    await flushMicrotasks();
    expect(listEl.dataset.mode).toBe("list");
    expect(listEl.textContent).toContain("Starred Gem");
  });

  it("clears stale cards and shows retry when an invalidated category switch fails", async () => {
    const app = await bootApp();
    const listEl = document.getElementById("article-list")!;
    expect(listEl.querySelectorAll(".article-card").length).toBe(3);

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks();
    document.getElementById("reader-read-btn")!.click();
    await flushMicrotasks();
    document.getElementById("back-btn")!.click();
    await flushMicrotasks();

    app.setHoldStarred(true);
    app.setFailStarred(true);
    (document.querySelector('[data-kind="starred"]') as HTMLElement).click();
    await flushMicrotasks(5);
    expect(listEl.dataset.mode).toBe("skeleton");
    expect(listEl.querySelectorAll(".article-card").length).toBe(0);

    app.releaseStarred();
    await flushMicrotasks();
    expect(listEl.dataset.mode).toBe("error");
    expect(listEl.querySelectorAll(".article-card").length).toBe(0);
    expect(document.getElementById("list-retry-btn")).not.toBeNull();
  });

  it("keeps the new load-more busy when a stale load-more resolves late", async () => {
    const app = await bootApp({ pageSizeArticles: 80 });
    const listEl = document.getElementById("article-list")!;
    const firstMore = document.getElementById(
      "load-more-btn",
    ) as HTMLButtonElement;
    expect(firstMore.disabled).toBe(false);

    app.setHoldLoadMore(true);
    firstMore.click();
    await flushMicrotasks(5);
    expect(app.pendingLoadMore()).toBe(1);
    expect(firstMore.disabled).toBe(true);
    expect(firstMore.getAttribute("aria-busy")).toBe("true");

    // Switch categories while the old load-more is pending, then start a new
    // load-more for the new list.
    (document.querySelector('[data-kind="readLater"]') as HTMLElement).click();
    await flushMicrotasks();
    const secondMore = document.getElementById(
      "load-more-btn",
    ) as HTMLButtonElement;
    expect(secondMore.disabled).toBe(false);
    secondMore.click();
    await flushMicrotasks(5);
    expect(app.pendingLoadMore()).toBe(2);
    expect(secondMore.disabled).toBe(true);
    expect(secondMore.getAttribute("aria-busy")).toBe("true");

    // The old request resolves first; it must not clear the new request's
    // busy state or allow a duplicate load-more.
    app.releaseLoadMore();
    await flushMicrotasks();
    expect(app.pendingLoadMore()).toBe(1);
    expect(secondMore.disabled).toBe(true);
    expect(secondMore.getAttribute("aria-busy")).toBe("true");
    expect(listEl.querySelectorAll(".article-card").length).toBe(40);

    app.releaseLoadMore();
    await flushMicrotasks();
    const settledMore = document.getElementById(
      "load-more-btn",
    ) as HTMLButtonElement;
    expect(settledMore.disabled).toBe(false);
    expect(settledMore.getAttribute("aria-busy")).toBeNull();
    expect(listEl.querySelectorAll(".article-card").length).toBe(80);
  });

  it("marks #load-more-btn disabled and aria-busy while loading more and resets after completion", async () => {
    const app = await bootApp({ pageSizeArticles: 40 });
    const moreBtn = document.getElementById(
      "load-more-btn",
    ) as HTMLButtonElement;
    expect(moreBtn).not.toBeNull();
    expect(moreBtn.disabled).toBe(false);
    expect(moreBtn.getAttribute("aria-busy")).toBeNull();

    app.setHoldLoadMore(true);
    moreBtn.click();
    await flushMicrotasks(5);

    const busyBtn = document.getElementById(
      "load-more-btn",
    ) as HTMLButtonElement;
    expect(busyBtn.disabled).toBe(true);
    expect(busyBtn.getAttribute("aria-busy")).toBe("true");

    // Fail first load-more to verify error path also clears busy state.
    app.setFailLoadMore(true);
    app.releaseLoadMore();
    await flushMicrotasks();

    const recoveredBtn = document.getElementById(
      "load-more-btn",
    ) as HTMLButtonElement;
    expect(recoveredBtn.disabled).toBe(false);
    expect(recoveredBtn.getAttribute("aria-busy")).toBeNull();
  });

  it("surfaces audio error and stalled timeout in mini-player + toast, clears on playing, and falls back broken mini artwork", async () => {
    const app = await bootApp();

    // Start podcast episode 101 and close reader so mini-player is visible.
    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks();
    (document.querySelector(".podcast-play-btn") as HTMLElement).click();
    await flushMicrotasks();
    document.getElementById("back-btn")!.click();
    await flushMicrotasks();

    const mini = document.getElementById("podcast-mini-player")!;
    const toast = document.getElementById("toast")!;
    const art = document.getElementById("podcast-mini-art") as HTMLImageElement;
    const fallback = document.getElementById("podcast-mini-art-fallback")!;

    expect(mini.classList.contains("hidden")).toBe(false);
    expect(art.classList.contains("hidden")).toBe(false);
    expect(fallback.classList.contains("hidden")).toBe(true);

    // Broken artwork falls back to placeholder and stays hidden on timeupdate.
    art.dispatchEvent(new Event("error"));
    expect(art.classList.contains("hidden")).toBe(true);
    expect(fallback.classList.contains("hidden")).toBe(false);
    app.audio.dispatchEvent(new Event("timeupdate"));
    expect(art.classList.contains("hidden")).toBe(true);
    expect(fallback.classList.contains("hidden")).toBe(false);

    // Audio error adds .is-error + aria-live and shows toast.
    app.audio.dispatchEvent(new Event("error"));
    expect(mini.classList.contains("is-error")).toBe(true);
    expect(mini.getAttribute("aria-live")).toBe("polite");
    expect(toast.classList.contains("hidden")).toBe(false);
    expect(toast.textContent).toContain("Audio failed to load or stalled");

    // Playing clears .is-error.
    app.audio.dispatchEvent(new Event("play"));
    app.audio.dispatchEvent(new Event("playing"));
    expect(mini.classList.contains("is-error")).toBe(false);
    expect(mini.getAttribute("aria-live")).toBeNull();

    // Stalled timeout while readyState < 3 also triggers .is-error + toast.
    toast.classList.add("hidden");
    app.setAudioReadyState(2);
    app.audio.dispatchEvent(new Event("stalled"));
    vi.advanceTimersByTime(15000);
    expect(mini.classList.contains("is-error")).toBe(true);
    expect(toast.classList.contains("hidden")).toBe(false);
  });
});

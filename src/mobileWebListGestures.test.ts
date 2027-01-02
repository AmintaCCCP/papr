// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import APP_JS from "../src-tauri/mobile-web/app.js?raw";
import INDEX_HTML from "../src-tauri/mobile-web/index.html?raw";

interface MockArticle {
  id: number;
  feedId: number;
  feedTitle: string;
  title: string;
  url: string;
  summary: string;
  contentHtml: string;
  isRead: boolean;
  isStarred: boolean;
  readLater: boolean;
  publishedAt: string;
  fetchedAt: string;
}

interface MockServer {
  lang: "zh" | "en";
  articles: MockArticle[];
  requests: Array<{ url: string; method: string; body?: unknown }>;
  failEndpoints: Set<string>;
  holdBootstrapResolvers: Array<() => void>;
  holdBootstrap: boolean;
}

function makeArticle(
  id: number,
  overrides: Partial<MockArticle> = {},
): MockArticle {
  return {
    id,
    feedId: 10,
    feedTitle: `Feed ${id}`,
    title: `Article Title ${id}`,
    url: `https://example.com/articles/${id}`,
    summary: `Summary for article ${id}`,
    contentHtml: `<p>Body for article ${id}</p>`,
    isRead: false,
    isStarred: false,
    readLater: false,
    publishedAt: "2026-12-26T12:00:00Z",
    fetchedAt: "2026-12-26T12:00:00Z",
    ...overrides,
  };
}

function createServer(lang: "zh" | "en" = "zh"): MockServer {
  return {
    lang,
    articles: [
      makeArticle(1, { isRead: false, isStarred: false, readLater: false }),
      makeArticle(2, { isRead: true, isStarred: true, readLater: true }),
      makeArticle(3, { isRead: false, isStarred: false, readLater: false }),
    ],
    requests: [],
    failEndpoints: new Set(),
    holdBootstrapResolvers: [],
    holdBootstrap: false,
  };
}

function installMockFetch(server: MockServer) {
  const mockFetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      let parsedBody: unknown;
      if (typeof init?.body === "string" && init.body) {
        try {
          parsedBody = JSON.parse(init.body);
        } catch {
          parsedBody = init.body;
        }
      }
      server.requests.push({ url, method, body: parsedBody });

      if (server.failEndpoints.has(`${method} ${url}`)) {
        return new Response(JSON.stringify({ error: "Server error" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "/api/auth" && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "/api/bootstrap" && method === "GET") {
        if (server.holdBootstrap) {
          await new Promise<void>((resolve) => {
            server.holdBootstrapResolvers.push(resolve);
          });
        }
        const unread = server.articles.filter((a) => !a.isRead).length;
        const starred = server.articles.filter((a) => a.isStarred).length;
        const readLater = server.articles.filter((a) => a.readLater).length;
        return new Response(
          JSON.stringify({
            folders: [],
            feeds: [
              {
                id: 10,
                title: "Tech Feed",
                folderId: null,
                unreadCount: unread,
              },
            ],
            counts: {
              unread,
              starred,
              readLater,
              aiDedup: 0,
              highlights: 0,
            },
            language: server.lang,
            translateEngine: "llm",
            translateTargetLang: server.lang,
            integrations: { useAiSummary: false, items: [] },
            readerTypography: {},
            dedupEnabled: false,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      if (url.startsWith("/api/articles?") && method === "GET") {
        const parsed = new URL(url, "http://localhost");
        const unreadOnly =
          parsed.searchParams.get("unread") === "1" ||
          parsed.searchParams.get("unreadOnly") === "true";
        const items = unreadOnly
          ? server.articles.filter((a) => !a.isRead)
          : server.articles;
        return new Response(JSON.stringify(items), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const detailMatch = url.match(/^\/api\/articles\/(\d+)$/);
      if (detailMatch && method === "GET") {
        const id = Number(detailMatch[1]);
        const article = server.articles.find((a) => a.id === id);
        if (!article) {
          return new Response(JSON.stringify({ error: "Not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            ...article,
            author: "Editorial",
            extractedHtml: null,
            translatedHtml: null,
            translatedLang: null,
            translatedTitle: null,
            translatedBlocks: [],
            enclosures: [],
            tags: [],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      const readMatch = url.match(/^\/api\/articles\/(\d+)\/read$/);
      if (readMatch && method === "POST") {
        const id = Number(readMatch[1]);
        const article = server.articles.find((a) => a.id === id);
        if (
          article &&
          typeof (parsedBody as { read?: boolean })?.read === "boolean"
        ) {
          article.isRead = Boolean((parsedBody as { read: boolean }).read);
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const starMatch = url.match(/^\/api\/articles\/(\d+)\/starred$/);
      if (starMatch && method === "POST") {
        const id = Number(starMatch[1]);
        const article = server.articles.find((a) => a.id === id);
        if (
          article &&
          typeof (parsedBody as { starred?: boolean })?.starred === "boolean"
        ) {
          article.isStarred = Boolean(
            (parsedBody as { starred: boolean }).starred,
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const rlMatch = url.match(/^\/api\/articles\/(\d+)\/read-later$/);
      if (rlMatch && method === "POST") {
        const id = Number(rlMatch[1]);
        const article = server.articles.find((a) => a.id === id);
        if (
          article &&
          typeof (parsedBody as { value?: boolean })?.value === "boolean"
        ) {
          article.readLater = Boolean((parsedBody as { value: boolean }).value);
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    },
  );
  vi.stubGlobal("fetch", mockFetch);
  return mockFetch;
}

async function flushMicrotasks(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function dispatchTouch(
  target: Element,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  x: number,
  y: number,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const touchPoint = { clientX: x, clientY: y, identifier: 1 };
  const touches =
    type === "touchend" || type === "touchcancel" ? [] : [touchPoint];
  Object.defineProperty(event, "touches", { value: touches });
  Object.defineProperty(event, "changedTouches", { value: [touchPoint] });
  target.dispatchEvent(event);
  return event;
}

const cleanups: Array<() => void> = [];

function bootMobileApp(server: MockServer) {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  vi.clearAllTimers();

  const bodyMatch = INDEX_HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  document.body.innerHTML = bodyMatch ? bodyMatch[1] : INDEX_HTML;
  for (const s of document.body.querySelectorAll("script")) {
    s.remove();
  }
  localStorage.clear();
  localStorage.setItem("papr_mobile_token", "test-token-12345");
  // start each boot from a clean history so a prior test's open reader is not restored
  window.history.replaceState(null, "", window.location.pathname);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 390,
  });

  const origDocAdd = document.addEventListener.bind(document);
  const origWinAdd = window.addEventListener.bind(window);
  const docListeners: Array<[string, EventListenerOrEventListenerObject]> = [];
  const winListeners: Array<[string, EventListenerOrEventListenerObject]> = [];
  document.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    docListeners.push([type, listener]);
    return origDocAdd(type, listener, options);
  }) as typeof document.addEventListener;
  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    winListeners.push([type, listener]);
    return origWinAdd(type, listener, options);
  }) as typeof window.addEventListener;

  cleanups.push(() => {
    document.addEventListener = origDocAdd;
    window.addEventListener = origWinAdd;
    for (const [type, listener] of docListeners) {
      document.removeEventListener(type, listener);
    }
    for (const [type, listener] of winListeners) {
      window.removeEventListener(type, listener);
    }
  });

  installMockFetch(server);
  const runner = new Function(APP_JS);
  runner();
}

describe("mobile-web article list swipe gestures and pull-to-refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
  });

  afterEach(async () => {
    // Let in-flight async work from this app instance settle against its own
    // DOM before the next boot replaces document.body.
    await flushMicrotasks(100);
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("locks vertical scrolling vs horizontal swipe, guards screen edges, and suppresses click after swipe", async () => {
    const server = createServer("en");
    bootMobileApp(server);
    await flushMicrotasks();

    const card1 = document.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    const item1 = card1.closest(".article-swipe-item") as HTMLElement;
    const readerView = document.getElementById("reader-view") as HTMLElement;

    // 1. Vertical scroll gesture (|dy| >= |dx|) must not lock horizontal swipe
    dispatchTouch(card1, "touchstart", 180, 200);
    dispatchTouch(card1, "touchmove", 192, 260);
    expect(item1.classList.contains("is-swiping")).toBe(false);
    expect(card1.style.transform).toBe("");
    dispatchTouch(card1, "touchend", 192, 260);

    // 2. Diagonal drag below 1.5x horizontal ratio must not lock horizontal swipe
    dispatchTouch(card1, "touchstart", 180, 200);
    dispatchTouch(card1, "touchmove", 200, 218); // |dx|=20, |dy|=18 => 20 <= 18*1.5
    expect(item1.classList.contains("is-swiping")).toBe(false);
    dispatchTouch(card1, "touchend", 200, 218);

    // 3. Screen-edge touch (clientX < 20) must not hijack OS back gesture
    dispatchTouch(card1, "touchstart", 8, 200);
    dispatchTouch(card1, "touchmove", 120, 202);
    expect(item1.classList.contains("is-swiping")).toBe(false);
    dispatchTouch(card1, "touchend", 120, 202);

    // 4. Valid horizontal swipe below threshold snaps back and suppresses immediate synthetic click
    dispatchTouch(card1, "touchstart", 120, 200);
    const moveEvt = dispatchTouch(card1, "touchmove", 160, 202);
    expect(item1.classList.contains("is-swiping")).toBe(true);
    expect(moveEvt.defaultPrevented).toBe(true);
    expect(card1.style.transform).toMatch(
      /^translate3d\(40px,\s*0(?:px)?,\s*0(?:px)?\)$/,
    );
    dispatchTouch(card1, "touchend", 160, 202);
    expect(card1.style.transform).toBe("");

    // Immediate synthetic click after swipe must not open reader
    card1.click();
    await flushMicrotasks();
    expect(readerView.classList.contains("active")).toBe(false);

    // After click suppression window passes, normal desktop/tap click opens reader
    vi.advanceTimersByTime(450);
    card1.click();
    await flushMicrotasks();
    expect(readerView.classList.contains("active")).toBe(true);
  });

  it("toggles read/unread on right swipe past threshold, shows undo toast, and restores state on undo", async () => {
    const server = createServer("zh");
    bootMobileApp(server);
    await flushMicrotasks();

    const card1 = document.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    const item1 = card1.closest(".article-swipe-item") as HTMLElement;
    const readLabel = item1.querySelector(
      ".article-swipe-read-label",
    ) as HTMLElement;

    expect(card1.classList.contains("is-read")).toBe(false);
    expect(readLabel.textContent).toBe("标为已读");

    // Swipe right past 76px threshold
    dispatchTouch(card1, "touchstart", 80, 200);
    dispatchTouch(card1, "touchmove", 170, 204);
    expect(item1.classList.contains("is-threshold-met")).toBe(true);
    dispatchTouch(card1, "touchend", 170, 204);
    await flushMicrotasks();

    // Optimistically marked read + POST sent
    expect(card1.classList.contains("is-read")).toBe(true);
    expect(readLabel.textContent).toBe("标为未读");
    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "/api/articles/1/read" &&
          (r.body as { read?: boolean })?.read === true,
      ),
    ).toBe(true);

    // Undo toast visible with localized zh copy
    const toast = document.getElementById("toast") as HTMLElement;
    expect(toast.classList.contains("hidden")).toBe(false);
    expect(toast.textContent).toContain("已标为已读");
    const undoBtn = toast.querySelector(
      ".toast-action-btn",
    ) as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();
    expect(undoBtn.textContent).toBe("撤销");

    // Click Undo -> restores unread state
    undoBtn.click();
    await flushMicrotasks();

    expect(card1.classList.contains("is-read")).toBe(false);
    expect(readLabel.textContent).toBe("标为已读");
    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "/api/articles/1/read" &&
          (r.body as { read?: boolean })?.read === false,
      ),
    ).toBe(true);
  });

  it("reveals dynamic Star and Read Later actions on left swipe, enforces single open card, and executes optimistic mutations", async () => {
    const server = createServer("en");
    bootMobileApp(server);
    await flushMicrotasks();

    const card1 = document.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    const item1 = card1.closest(".article-swipe-item") as HTMLElement;
    const card2 = document.querySelector(
      '.article-card[data-id="2"]',
    ) as HTMLElement;
    const item2 = card2.closest(".article-swipe-item") as HTMLElement;

    // Article 1 starts unstarred & not readLater; Article 2 starts starred & readLater
    expect(item1.querySelector('[data-swipe-action="star"]')?.textContent).toBe(
      "Star",
    );
    expect(
      item1.querySelector('[data-swipe-action="read-later"]')?.textContent,
    ).toBe("Read later");
    expect(item2.querySelector('[data-swipe-action="star"]')?.textContent).toBe(
      "Starred",
    );
    expect(
      item2.querySelector('[data-swipe-action="read-later"]')?.textContent,
    ).toBe("In Read Later");

    // Swipe card 1 left past threshold (-56px)
    dispatchTouch(card1, "touchstart", 280, 200);
    dispatchTouch(card1, "touchmove", 180, 202);
    dispatchTouch(card1, "touchend", 180, 202);

    expect(item1.classList.contains("is-swiped-left")).toBe(true);
    expect(card1.style.transform).toMatch(
      /^translate3d\(-160px,\s*0(?:px)?,\s*0(?:px)?\)$/,
    );

    // Swiping card 2 left automatically collapses card 1
    dispatchTouch(card2, "touchstart", 280, 260);
    dispatchTouch(card2, "touchmove", 180, 262);
    dispatchTouch(card2, "touchend", 180, 262);

    expect(item1.classList.contains("is-swiped-left")).toBe(false);
    expect(card1.style.transform).toBe("");
    expect(item2.classList.contains("is-swiped-left")).toBe(true);
    expect(card2.style.transform).toMatch(
      /^translate3d\(-160px,\s*0(?:px)?,\s*0(?:px)?\)$/,
    );

    // Clicking Star right after the swipe must not be swallowed by the
    // synthetic-click guard (unstar card 2).
    const starBtn2 = item2.querySelector(
      '[data-swipe-action="star"]',
    ) as HTMLButtonElement;
    starBtn2.click();
    await flushMicrotasks();

    expect(item2.classList.contains("is-swiped-left")).toBe(false);
    expect(starBtn2.textContent).toBe("Star");
    expect(card2.querySelector(".article-star-badge")).toBeNull();
    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "/api/articles/2/starred" &&
          (r.body as { starred?: boolean })?.starred === false,
      ),
    ).toBe(true);

    // Swipe card 1 left and click Read Later -> adds to Read Later
    dispatchTouch(card1, "touchstart", 280, 200);
    dispatchTouch(card1, "touchmove", 180, 202);
    dispatchTouch(card1, "touchend", 180, 202);
    vi.advanceTimersByTime(450);
    const rlBtn1 = item1.querySelector(
      '[data-swipe-action="read-later"]',
    ) as HTMLButtonElement;
    rlBtn1.click();
    await flushMicrotasks();

    expect(item1.classList.contains("is-swiped-left")).toBe(false);
    expect(rlBtn1.textContent).toBe("In Read Later");
    expect(card1.querySelector(".article-bookmark-badge")).not.toBeNull();
    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "/api/articles/1/read-later" &&
          (r.body as { value?: boolean })?.value === true,
      ),
    ).toBe(true);
  });

  it("opens swipe actions from the keyboard and closes them with Escape", async () => {
    const server = createServer("en");
    bootMobileApp(server);
    await flushMicrotasks();

    const card1 = document.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    const card1Body = card1.querySelector(
      ":scope > .article-card-body",
    ) as HTMLElement;
    const item1 = card1.closest(".article-swipe-item") as HTMLElement;

    card1Body.focus();
    card1Body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );

    const starBtn = item1.querySelector(
      '[data-swipe-action="star"]',
    ) as HTMLButtonElement;
    expect(item1.classList.contains("is-swiped-left")).toBe(true);
    expect(item1.querySelector(".is-right")?.getAttribute("aria-hidden")).toBe(
      "false",
    );
    expect(starBtn.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(starBtn);

    starBtn.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(item1.classList.contains("is-swiped-left")).toBe(false);
    expect(card1.style.transform).toBe("");
    expect(starBtn.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(card1Body);
  });

  it("handles pull-to-refresh state transitions, respects scrollTop > 0 and syncInFlight guards, and renders bilingual copy", async () => {
    for (const lang of ["zh", "en"] as const) {
      const server = createServer(lang);
      bootMobileApp(server);
      await flushMicrotasks();

      const listEl = document.getElementById("article-list") as HTMLElement;
      const indicator = document.getElementById(
        "pull-refresh-indicator",
      ) as HTMLElement;
      const textEl = document.getElementById(
        "pull-refresh-text",
      ) as HTMLElement;

      const expectedCopy =
        lang === "zh"
          ? {
              pull: "下拉刷新",
              release: "松手刷新订阅流",
              refreshing: "正在同步…",
            }
          : {
              pull: "Pull to refresh",
              release: "Release to refresh",
              refreshing: "Syncing…",
            };

      // Guard 1: scrollTop > 0 must not trigger pull-to-refresh
      listEl.scrollTop = 120;
      dispatchTouch(listEl, "touchstart", 180, 100);
      dispatchTouch(listEl, "touchmove", 180, 280);
      expect(indicator.dataset.state).not.toBe("pulling");
      expect(indicator.dataset.state).not.toBe("ready");
      dispatchTouch(listEl, "touchend", 180, 280);

      // Guard 2: pull below threshold cancels cleanly back to idle without syncing
      listEl.scrollTop = 0;
      const bootstrapCountBefore = server.requests.filter(
        (r) => r.url === "/api/bootstrap",
      ).length;
      dispatchTouch(listEl, "touchstart", 180, 100);
      dispatchTouch(listEl, "touchmove", 180, 170); // dy=70 -> damped=35 < 64
      expect(indicator.dataset.state).toBe("pulling");
      expect(textEl.textContent).toBe(expectedCopy.pull);
      dispatchTouch(listEl, "touchend", 180, 170);
      expect(indicator.dataset.state).toBe("idle");
      expect(
        server.requests.filter((r) => r.url === "/api/bootstrap").length,
      ).toBe(bootstrapCountBefore);

      // Full flow: idle -> pulling -> ready -> refreshing -> idle
      server.holdBootstrap = true;
      dispatchTouch(listEl, "touchstart", 180, 100);
      dispatchTouch(listEl, "touchmove", 180, 170);
      expect(indicator.dataset.state).toBe("pulling");
      expect(textEl.textContent).toBe(expectedCopy.pull);

      dispatchTouch(listEl, "touchmove", 180, 260); // dy=160 -> damped=80 >= 64
      expect(indicator.dataset.state).toBe("ready");
      expect(textEl.textContent).toBe(expectedCopy.release);

      dispatchTouch(listEl, "touchend", 180, 260);
      expect(indicator.dataset.state).toBe("refreshing");
      expect(textEl.textContent).toBe(expectedCopy.refreshing);

      // Guard 3: pulling while syncInFlight must not reset state or trigger duplicate sync
      const inFlightBootCount = server.requests.filter(
        (r) => r.url === "/api/bootstrap",
      ).length;
      dispatchTouch(listEl, "touchstart", 180, 100);
      dispatchTouch(listEl, "touchmove", 180, 260);
      dispatchTouch(listEl, "touchend", 180, 260);
      expect(indicator.dataset.state).toBe("refreshing");
      expect(
        server.requests.filter((r) => r.url === "/api/bootstrap").length,
      ).toBe(inFlightBootCount);

      // Resolve in-flight sync -> indicator returns to idle
      server.holdBootstrap = false;
      for (const resolve of server.holdBootstrapResolvers.splice(0)) {
        resolve();
      }
      await flushMicrotasks();
      expect(indicator.dataset.state).toBe("idle");
      expect(indicator.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("collapses an open swipe card when tapping another card without opening the tapped article", async () => {
    const server = createServer("en");
    bootMobileApp(server);
    await flushMicrotasks();

    const card1 = document.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    const item1 = card1.closest(".article-swipe-item") as HTMLElement;
    const card2 = document.querySelector(
      '.article-card[data-id="2"]',
    ) as HTMLElement;
    const readerView = document.getElementById("reader-view") as HTMLElement;

    // Swipe card 1 left to open its action bar.
    dispatchTouch(card1, "touchstart", 280, 200);
    dispatchTouch(card1, "touchmove", 180, 202);
    dispatchTouch(card1, "touchend", 180, 202);
    expect(item1.classList.contains("is-swiped-left")).toBe(true);

    // Wait past the first swipe's click suppression window so only the tap on card 2 is tested.
    vi.advanceTimersByTime(450);

    // Tap card 2 (touchstart -> touchend -> synthetic click).
    dispatchTouch(card2, "touchstart", 180, 280);
    dispatchTouch(card2, "touchend", 180, 280);
    card2.click();
    await flushMicrotasks();

    expect(item1.classList.contains("is-swiped-left")).toBe(false);
    expect(readerView.classList.contains("active")).toBe(false);
    expect(server.requests.some((r) => r.url === "/api/articles/2")).toBe(
      false,
    );

    // A subsequent tap on card 2 after suppression clears opens the article normally.
    vi.advanceTimersByTime(450);
    card2.click();
    await flushMicrotasks();
    expect(readerView.classList.contains("active")).toBe(true);
  });

  it("restores unread state on undo even after the 15s background sync removes the article in unread view, and rolls back on failure", async () => {
    const server = createServer("zh");
    bootMobileApp(server);
    await flushMicrotasks();

    // Switch to unread filter so marked-read articles disappear on background sync.
    const unreadBtn = document.getElementById(
      "unread-filter-btn",
    ) as HTMLButtonElement;
    unreadBtn.click();
    await flushMicrotasks();

    const card1 = document.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    expect(card1).not.toBeNull();

    // Right swipe article 1 to mark read.
    dispatchTouch(card1, "touchstart", 80, 200);
    dispatchTouch(card1, "touchmove", 170, 204);
    dispatchTouch(card1, "touchend", 170, 204);
    await flushMicrotasks();

    const toast = document.getElementById("toast") as HTMLElement;
    const undoBtn = toast.querySelector(
      ".toast-action-btn",
    ) as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();

    // Keep the toast action reachable across a 15s periodic background sync that
    // removes article 1 from state.articles.
    // Note: in real usage the 15s timer can fire 1-2s after the swipe; here we
    // advance 15s (which triggers syncNow(true, true)) and invoke the toast button
    // handler directly as if clicked inside the 4.5s window right after sync.
    vi.advanceTimersByTime(15000);
    await flushMicrotasks();
    expect(document.querySelector('.article-card[data-id="1"]')).toBeNull();

    // Click undo -> should still POST { read: false } and restore article 1 & unread count.
    undoBtn.click();
    await flushMicrotasks();

    expect(
      server.requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "/api/articles/1/read" &&
          (r.body as { read?: boolean })?.read === false,
      ),
    ).toBe(true);
    expect(document.querySelector('.article-card[data-id="1"]')).not.toBeNull();
    expect(server.articles.find((a) => a.id === 1)?.isRead).toBe(false);

    // Now test rollback when undo POST fails after background sync removes article 1.
    const restoredCard1 = document.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    dispatchTouch(restoredCard1, "touchstart", 80, 200);
    dispatchTouch(restoredCard1, "touchmove", 170, 204);
    dispatchTouch(restoredCard1, "touchend", 170, 204);
    await flushMicrotasks();

    const undoBtn2 = toast.querySelector(
      ".toast-action-btn",
    ) as HTMLButtonElement;
    vi.advanceTimersByTime(15000);
    await flushMicrotasks();
    expect(document.querySelector('.article-card[data-id="1"]')).toBeNull();

    server.failEndpoints.add("POST /api/articles/1/read");
    undoBtn2.click();
    await flushMicrotasks();

    // Failed undo rolls back the optimistically re-inserted card.
    expect(document.querySelector('.article-card[data-id="1"]')).toBeNull();
  });

  it("guards reader horizontal swipe against screen edges, touchcancel, and active text selection", async () => {
    const server = createServer("en");
    bootMobileApp(server);
    await flushMicrotasks();

    // Open article 2 so both prev (1) and next (3) exist.
    const card2 = document.querySelector(
      '.article-card[data-id="2"]',
    ) as HTMLElement;
    card2.click();
    await flushMicrotasks();

    const readerScroll = document.getElementById(
      "reader-scroll",
    ) as HTMLElement;
    const readerArticle = document.getElementById(
      "reader-article",
    ) as HTMLElement;
    expect(readerArticle.textContent).toContain("Article Title 2");

    // 1. Left edge swipe (clientX < 20) must not navigate to previous article.
    dispatchTouch(readerScroll, "touchstart", 10, 200);
    dispatchTouch(readerScroll, "touchend", 150, 204);
    await flushMicrotasks();
    expect(readerArticle.textContent).toContain("Article Title 2");

    // 2. Right edge swipe (clientX > innerWidth - 20 = 370) must not navigate to next article.
    dispatchTouch(readerScroll, "touchstart", 380, 200);
    dispatchTouch(readerScroll, "touchend", 240, 204);
    await flushMicrotasks();
    expect(readerArticle.textContent).toContain("Article Title 2");

    // 3. touchcancel clears navTouch so a stray touchend does not navigate.
    dispatchTouch(readerScroll, "touchstart", 260, 200);
    dispatchTouch(readerScroll, "touchcancel", 220, 200);
    dispatchTouch(readerScroll, "touchend", 120, 202);
    await flushMicrotasks();
    expect(readerArticle.textContent).toContain("Article Title 2");

    // 4. Non-empty window.getSelection() on touchend cancels article navigation.
    const getSelSpy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "selected text" } as Selection);
    dispatchTouch(readerScroll, "touchstart", 260, 200);
    dispatchTouch(readerScroll, "touchend", 120, 202);
    await flushMicrotasks();
    expect(readerArticle.textContent).toContain("Article Title 2");
    getSelSpy.mockRestore();

    // 5. Normal mid-screen horizontal swipe with empty selection navigates to next article.
    dispatchTouch(readerScroll, "touchstart", 260, 200);
    dispatchTouch(readerScroll, "touchend", 120, 202);
    await flushMicrotasks();
    expect(readerArticle.textContent).toContain("Article Title 3");
  });
});

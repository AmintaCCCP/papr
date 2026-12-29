// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import APP_JS from "../src-tauri/mobile-web/app.js?raw";
import INDEX_HTML from "../src-tauri/mobile-web/index.html?raw";

interface AuthMockServer {
  validToken: string;
  lang: "zh" | "en";
  requests: Array<{ url: string; method: string; auth?: string }>;
}

function createAuthServer(
  validToken = "initial-token",
  lang: "zh" | "en" = "zh",
): AuthMockServer {
  return {
    validToken,
    lang,
    requests: [],
  };
}

function installAuthMockFetch(server: AuthMockServer) {
  const mockFetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      const headers = (init?.headers || {}) as Record<string, string>;
      const auth = headers.Authorization || headers.authorization || "";
      server.requests.push({ url, method, auth });

      const expectedAuth = `Bearer ${server.validToken}`;
      if (url === "/api/auth" && method === "POST") {
        if (auth === expectedAuth) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (auth !== expectedAuth) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "/api/bootstrap" && method === "GET") {
        return new Response(
          JSON.stringify({
            folders: [],
            feeds: [
              { id: 10, title: "Tech Feed", folderId: null, unreadCount: 1 },
            ],
            counts: {
              unread: 1,
              starred: 0,
              readLater: 0,
              aiDedup: 0,
              highlights: 1,
            },
            language: server.lang,
            translateEngine: "llm",
            translateTargetLang: server.lang,
            integrations: { useAiSummary: false, items: [] },
            readerTypography: {},
            dedupEnabled: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.startsWith("/api/articles?") && method === "GET") {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              feedId: 10,
              feedTitle: "Tech Feed",
              title: "Article One",
              url: "https://example.com/1",
              summary: "Summary 1",
              contentHtml: "<p>Full body of article one</p>",
              isRead: false,
              isStarred: false,
              readLater: false,
              publishedAt: "2026-12-26T12:00:00Z",
              fetchedAt: "2026-12-26T12:00:00Z",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/articles/1" && method === "GET") {
        return new Response(
          JSON.stringify({
            id: 1,
            feedId: 10,
            feedTitle: "Tech Feed",
            title: "Article One",
            url: "https://example.com/1",
            summary: "Summary 1",
            contentHtml: "<p>Full body of article one</p>",
            isRead: false,
            isStarred: false,
            readLater: false,
            publishedAt: "2026-12-26T12:00:00Z",
            fetchedAt: "2026-12-26T12:00:00Z",
            author: "Editorial",
            extractedHtml: null,
            translatedHtml: null,
            translatedLang: null,
            translatedTitle: null,
            translatedBlocks: [],
            enclosures: [],
            tags: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/articles/1/highlights" && method === "GET") {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "/api/articles/1/read" && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "/api/briefings" && method === "GET") {
        return new Response(
          JSON.stringify([
            {
              id: 7,
              title: "Morning Briefing",
              scopeLabel: "All",
              articleCount: 3,
              content: "Today's highlights",
              createdAt: "2026-12-26T12:00:00Z",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.startsWith("/api/highlights") && method === "GET") {
        return new Response(
          JSON.stringify([
            {
              id: 42,
              articleId: 1,
              articleTitle: "Article One",
              feedTitle: "Tech Feed",
              quote: "Important quote from article",
              note: "My note",
              color: "yellow",
              createdAt: "2026-12-26T12:00:00Z",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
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

async function flushMicrotasks(rounds = 40) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

const cleanups: Array<() => void> = [];

function bootMobileApp(server: AuthMockServer, initialToken = "initial-token") {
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
  localStorage.setItem("papr_mobile_token", initialToken);
  window.history.replaceState(null, "", window.location.pathname);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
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

  installAuthMockFetch(server);
  const runner = new Function(APP_JS);
  runner();
}

function submitPairToken(token: string) {
  const input = document.getElementById("pair-token-input") as HTMLInputElement;
  const form = document.getElementById("pair-form") as HTMLFormElement;
  input.value = token;
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

describe("mobile-web auth cancellation recovery across reader, briefing, and highlights", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
  });

  afterEach(async () => {
    await flushMicrotasks(100);
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("exits reader skeleton on 401 auth cancellation, renders pairing recovery card, keeps back action working, and retries article after re-pairing", async () => {
    const server = createAuthServer("initial-token", "zh");
    bootMobileApp(server, "initial-token");
    await flushMicrotasks();

    // Token rotates on desktop before user opens the article.
    server.validToken = "rotated-token";

    const card1 = document.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    card1.click();
    await flushMicrotasks();

    // Pairing sheet opened; user cancels it.
    const pairSheet = document.getElementById("pair-sheet") as HTMLElement;
    expect(pairSheet.classList.contains("hidden")).toBe(false);
    (document.getElementById("pair-cancel") as HTMLButtonElement).click();
    await flushMicrotasks();

    const readerView = document.getElementById("reader-view") as HTMLElement;
    const readerArticle = document.getElementById(
      "reader-article",
    ) as HTMLElement;
    expect(readerView.classList.contains("active")).toBe(true);
    expect(readerArticle.querySelector(".skeleton-card")).toBeNull();

    const pairBtn = document.getElementById(
      "reader-pair-btn",
    ) as HTMLButtonElement;
    expect(pairBtn).not.toBeNull();
    expect(readerArticle.textContent).toContain("尚未连接到电脑端");
    expect(pairBtn.textContent).toContain("输入 Token");

    // Back button remains functional from the auth recovery state.
    const backBtn = document.getElementById("back-btn") as HTMLButtonElement;
    expect(backBtn.disabled).toBe(false);

    // Clicking the recovery CTA opens pairing sheet and retries loading the article on success.
    pairBtn.click();
    await flushMicrotasks();
    expect(pairSheet.classList.contains("hidden")).toBe(false);
    submitPairToken("rotated-token");
    await flushMicrotasks();

    expect(pairSheet.classList.contains("hidden")).toBe(true);
    expect(document.getElementById("reader-pair-btn")).toBeNull();
    expect(readerArticle.textContent).toContain("Full body of article one");

    // Back button still closes the reader back to the list.
    backBtn.click();
    await flushMicrotasks();
    expect(readerView.classList.contains("active")).toBe(false);
  });

  it("renders pairing recovery card in briefing view on 401 cancellation instead of empty state and reloads after re-pairing", async () => {
    const server = createAuthServer("initial-token", "zh");
    bootMobileApp(server, "initial-token");
    await flushMicrotasks();

    server.validToken = "rotated-token";

    const briefingNav = document.querySelector(
      '[data-nav="briefing"]',
    ) as HTMLElement;
    briefingNav.click();
    await flushMicrotasks();

    const pairSheet = document.getElementById("pair-sheet") as HTMLElement;
    expect(pairSheet.classList.contains("hidden")).toBe(false);
    (document.getElementById("pair-cancel") as HTMLButtonElement).click();
    await flushMicrotasks();

    const briefingContent = document.getElementById(
      "briefing-content",
    ) as HTMLElement;
    expect(briefingContent.querySelector(".empty-state")).toBeNull();
    const pairBtn = document.getElementById(
      "briefing-pair-btn",
    ) as HTMLButtonElement;
    expect(pairBtn).not.toBeNull();
    expect(briefingContent.textContent).toContain("尚未连接到电脑端");
    expect(pairBtn.textContent).toContain("输入 Token");

    pairBtn.click();
    await flushMicrotasks();
    submitPairToken("rotated-token");
    await flushMicrotasks();

    expect(document.getElementById("briefing-pair-btn")).toBeNull();
    expect(briefingContent.textContent).toContain("Morning Briefing");
    expect(briefingContent.textContent).toContain("Today's highlights");
  });

  it("renders pairing recovery card in highlights view on 401 cancellation instead of empty state and reloads after re-pairing", async () => {
    const server = createAuthServer("initial-token", "zh");
    bootMobileApp(server, "initial-token");
    await flushMicrotasks();

    server.validToken = "rotated-token";

    const highlightsNav = document.querySelector(
      '[data-nav="highlights"]',
    ) as HTMLElement;
    highlightsNav.click();
    await flushMicrotasks();

    const pairSheet = document.getElementById("pair-sheet") as HTMLElement;
    expect(pairSheet.classList.contains("hidden")).toBe(false);
    (document.getElementById("pair-cancel") as HTMLButtonElement).click();
    await flushMicrotasks();

    const highlightsList = document.getElementById(
      "highlights-list",
    ) as HTMLElement;
    expect(highlightsList.querySelector(".empty-state")).toBeNull();
    const pairBtn = document.getElementById(
      "highlights-pair-btn",
    ) as HTMLButtonElement;
    expect(pairBtn).not.toBeNull();
    expect(highlightsList.textContent).toContain("尚未连接到电脑端");
    expect(pairBtn.textContent).toContain("输入 Token");

    pairBtn.click();
    await flushMicrotasks();
    submitPairToken("rotated-token");
    await flushMicrotasks();

    expect(document.getElementById("highlights-pair-btn")).toBeNull();
    expect(highlightsList.textContent).toContain(
      "Important quote from article",
    );
  });
});

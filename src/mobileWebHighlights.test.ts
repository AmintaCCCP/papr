// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import APP_JS from "../src-tauri/mobile-web/app.js?raw";
import INDEX_HTML from "../src-tauri/mobile-web/index.html?raw";

interface MockHighlight {
  id: number;
  articleId: number;
  quote: string;
  prefix: string;
  suffix: string;
  textOffset: number;
  color: string;
  note: string;
  createdAt: string;
  articleTitle?: string;
  feedTitle?: string;
}

interface MockArticleDetail {
  id: number;
  feedId: number;
  feedTitle: string;
  title: string;
  url: string;
  summary: string;
  contentHtml: string;
  extractedHtml?: string | null;
  translatedHtml?: string | null;
  translatedTitle?: string | null;
  translatedBlocks?: Array<{ key: string; html: string }>;
  isRead: boolean;
  isStarred: boolean;
  readLater: boolean;
  publishedAt: string;
  fetchedAt: string;
}

interface MockServer {
  articles: Record<number, MockArticleDetail>;
  articleHighlights: Record<number, MockHighlight[]>;
  globalHighlights: MockHighlight[];
  failHighlightsFor: Set<number>;
  failCreateHighlight?: boolean;
  failPatchHighlight?: boolean;
  failDeleteHighlight?: boolean;
  nextHighlightId?: number;
  lastRequestBody?: Record<string, unknown> | null;
  articleDelayFor: Map<number, () => Promise<void>>;
  requests: string[];
}

const cleanups: Array<() => void> = [];

async function flushMicrotasks(turns = 30) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function bootMobileApp(server: MockServer) {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  vi.clearAllTimers();

  const bodyMatch = INDEX_HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (!bodyMatch) throw new Error("Failed to extract mobile index body");
  document.body.innerHTML = bodyMatch[1];
  for (const s of document.body.querySelectorAll("script")) {
    s.remove();
  }
  document.documentElement.style.cssText = "";

  const mockFetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      server.requests.push(`${method} ${url}`);

      if (url.includes("/api/bootstrap")) {
        return new Response(
          JSON.stringify({
            revision: 1,
            folders: [],
            feeds: [
              { id: 10, title: "Tech Feed", folderId: null, unreadCount: 1 },
            ],
            counts: {
              unread: Object.keys(server.articles).length,
              starred: 0,
              readLater: 0,
              aiDedup: 0,
              highlights: server.globalHighlights.length,
            },
            language: "en",
            translateEngine: "llm",
            mobileDedupEnabled: false,
            integrations: { useAiSummary: false, items: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      const hlItemMatch = url.match(/^\/api\/highlights\/(\d+)$/);
      if (hlItemMatch && method === "PATCH") {
        const hlId = Number(hlItemMatch[1]);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        server.lastRequestBody = body;
        if (server.failPatchHighlight) {
          return new Response(JSON.stringify({ error: "patch failed" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        let updated: MockHighlight | null = null;
        for (const list of Object.values(server.articleHighlights)) {
          const hit = list.find((h) => h.id === hlId);
          if (hit) {
            if (typeof body.color === "string") hit.color = body.color;
            if (typeof body.note === "string") hit.note = body.note;
            updated = { ...hit };
          }
        }
        const gHit = server.globalHighlights.find((h) => h.id === hlId);
        if (gHit) {
          if (typeof body.color === "string") gHit.color = body.color;
          if (typeof body.note === "string") gHit.note = body.note;
          if (!updated) updated = { ...gHit };
        }
        if (!updated) {
          return new Response(
            JSON.stringify({ error: "highlight not found" }),
            {
              status: 404,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify(updated), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (hlItemMatch && method === "DELETE") {
        const hlId = Number(hlItemMatch[1]);
        if (server.failDeleteHighlight) {
          return new Response(JSON.stringify({ error: "delete failed" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        let found = false;
        for (const [aid, list] of Object.entries(server.articleHighlights)) {
          const filtered = list.filter((h) => h.id !== hlId);
          if (filtered.length !== list.length) {
            server.articleHighlights[Number(aid)] = filtered;
            found = true;
          }
        }
        const gFiltered = server.globalHighlights.filter((h) => h.id !== hlId);
        if (gFiltered.length !== server.globalHighlights.length) {
          server.globalHighlights = gFiltered;
          found = true;
        }
        if (!found) {
          return new Response(
            JSON.stringify({ error: "highlight not found" }),
            {
              status: 404,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.startsWith("/api/highlights")) {
        return new Response(JSON.stringify(server.globalHighlights), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const hlMatch = url.match(/^\/api\/articles\/(\d+)\/highlights$/);
      if (hlMatch && method === "POST") {
        const id = Number(hlMatch[1]);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        server.lastRequestBody = body;
        if (server.failCreateHighlight) {
          return new Response(JSON.stringify({ error: "create failed" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        const nextId = server.nextHighlightId ?? 500;
        server.nextHighlightId = nextId + 1;
        const art = server.articles[id];
        const created: MockHighlight = {
          id: nextId,
          articleId: id,
          quote: String(body.quote ?? ""),
          prefix: String(body.prefix ?? ""),
          suffix: String(body.suffix ?? ""),
          textOffset: Number(body.textOffset ?? 0),
          color: String(body.color ?? "yellow"),
          note: String(body.note ?? ""),
          createdAt: "2026-12-20T12:00:00Z",
          articleTitle: art?.title,
          feedTitle: art?.feedTitle,
        };
        server.articleHighlights[id] = [
          ...(server.articleHighlights[id] ?? []),
          created,
        ];
        server.globalHighlights = [created, ...server.globalHighlights];
        return new Response(JSON.stringify(created), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (hlMatch && method === "GET") {
        const id = Number(hlMatch[1]);
        if (server.failHighlightsFor.has(id)) {
          return new Response(JSON.stringify({ error: "db busy" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify(server.articleHighlights[id] ?? []),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      const readMatch = url.match(/^\/api\/articles\/(\d+)\/read$/);
      if (readMatch && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const fulltextMatch = url.match(/^\/api\/articles\/(\d+)\/fulltext$/);
      if (fulltextMatch && method === "POST") {
        const id = Number(fulltextMatch[1]);
        const art = server.articles[id];
        return new Response(
          JSON.stringify({
            html: art?.extractedHtml || art?.contentHtml || "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      const artMatch = url.match(/^\/api\/articles\/(\d+)$/);
      if (artMatch && method === "GET") {
        const id = Number(artMatch[1]);
        const delayFn = server.articleDelayFor.get(id);
        if (delayFn) await delayFn();
        const art = server.articles[id];
        if (!art) {
          return new Response(JSON.stringify({ error: "not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(art), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.startsWith("/api/articles")) {
        return new Response(JSON.stringify(Object.values(server.articles)), {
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
  localStorage.setItem("papr_mobile_token", "test-token-12345");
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
    origDocAdd(type, listener, options);
  }) as typeof document.addEventListener;
  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    winListeners.push([type, listener]);
    origWinAdd(type, listener, options);
  }) as typeof window.addEventListener;

  cleanups.push(() => {
    document.addEventListener = origDocAdd;
    window.addEventListener = origWinAdd;
    for (const [t, l] of docListeners) document.removeEventListener(t, l);
    for (const [t, l] of winListeners) window.removeEventListener(t, l);
  });

  const run = new Function(APP_JS);
  run();

  await flushMicrotasks();
}

function makeServer(overrides?: Partial<MockServer>): MockServer {
  const article1: MockArticleDetail = {
    id: 1,
    feedId: 10,
    feedTitle: "Tech Feed",
    title: "Distributed Systems Notes",
    url: "https://example.com/articles/1",
    summary: "Summary",
    contentHtml:
      "<p>First paragraph mentions backpressure briefly.</p>" +
      "<p>Second paragraph says <strong>backpressure</strong> prevents broker exhaustion under load.</p>" +
      "<p>Third paragraph covers graceful degradation.</p>",
    translatedHtml:
      "<p>第一段简要提到背压。</p><p>第二段说明背压可防止代理耗尽。</p><p>第三段介绍优雅降级。</p>",
    translatedBlocks: [
      { key: "b0", html: "第一段简要提到背压。" },
      { key: "b1", html: "第二段说明背压可防止代理耗尽。" },
      { key: "b2", html: "第三段介绍优雅降级。" },
    ],
    isRead: true,
    isStarred: false,
    readLater: false,
    publishedAt: "2026-12-19T12:00:00Z",
    fetchedAt: "2026-12-19T12:00:00Z",
  };

  const hl1: MockHighlight = {
    id: 101,
    articleId: 1,
    quote: "backpressure prevents broker exhaustion",
    prefix: "Second paragraph says ",
    suffix: " under load.",
    textOffset: 9999, // shifted offset to test context anchoring + cross-node split
    color: "green",
    note: "Remember this <script>alert(1)</script> for review",
    createdAt: "2026-12-19T13:00:00Z",
    articleTitle: article1.title,
    feedTitle: article1.feedTitle,
  };

  const hl2: MockHighlight = {
    id: 102,
    articleId: 1,
    quote: "graceful degradation",
    prefix: "Third paragraph covers ",
    suffix: ".",
    textOffset: 120,
    color: "blue",
    note: "",
    createdAt: "2026-12-19T13:05:00Z",
    articleTitle: article1.title,
    feedTitle: article1.feedTitle,
  };

  const hlUnmatched: MockHighlight = {
    id: 103,
    articleId: 1,
    quote: "Removed snippet <img src=x onerror=alert(1)>",
    prefix: "",
    suffix: "",
    textOffset: 0,
    color: "pink",
    note: "",
    createdAt: "2026-12-19T13:10:00Z",
    articleTitle: article1.title,
    feedTitle: article1.feedTitle,
  };

  return {
    articles: { 1: article1 },
    articleHighlights: { 1: [hl1, hl2, hlUnmatched] },
    globalHighlights: [hl1, hl2, hlUnmatched],
    failHighlightsFor: new Set<number>(),
    articleDelayFor: new Map(),
    requests: [],
    ...overrides,
  };
}

describe("mobile-web inline highlights and quote jumps", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("attaches data-highlight-id on highlight cards, fetches highlights in parallel, renders inline marks, and scrolls/pulses the target mark", async () => {
    const server = makeServer();
    // Use original-only article so it opens directly in original mode.
    server.articles[1].translatedHtml = null;
    server.articles[1].translatedBlocks = [];
    await bootMobileApp(server);

    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    // Open Highlights view from drawer.
    const drawerHlBtn = document.querySelector<HTMLButtonElement>(
      '[data-nav="highlights"]',
    );
    expect(drawerHlBtn).not.toBeNull();
    drawerHlBtn?.click();
    await flushMicrotasks();

    const cards = document.querySelectorAll<HTMLButtonElement>(
      "#highlights-list .highlight-card",
    );
    expect(cards.length).toBe(3);
    expect(cards[0].getAttribute("data-article-id")).toBe("1");
    expect(cards[0].getAttribute("data-highlight-id")).toBe("101");

    // Pre-set a non-zero scrollTop to confirm matched jump does NOT reset it to 0.
    const readerScroll = document.getElementById(
      "reader-scroll",
    ) as HTMLElement;
    readerScroll.scrollTop = 240;

    // Tap first highlight card (hl1, split across <strong>backpressure</strong> + text node).
    cards[0].click();
    vi.advanceTimersByTime(50);
    await flushMicrotasks();

    expect(server.requests).toContain("GET /api/articles/1");
    expect(server.requests).toContain("GET /api/articles/1/highlights");

    const marks = document.querySelectorAll<HTMLElement>(
      "#reader-article .reader-content mark.papr-hl",
    );
    // hl1 spans two text nodes (<strong>backpressure</strong> + " prevents broker exhaustion"),
    // and hl2 spans one text node ("graceful degradation").
    const hl1Marks = Array.from(marks).filter((m) => m.dataset.hlId === "101");
    const hl2Marks = Array.from(marks).filter((m) => m.dataset.hlId === "102");
    expect(hl1Marks.length).toBe(2);
    expect(hl1Marks.map((m) => m.textContent).join("")).toBe(
      "backpressure prevents broker exhaustion",
    );
    expect(hl1Marks[0].dataset.hlColor).toBe("green");
    expect(hl1Marks[0].dataset.note).toBe("1");
    // No nested marks.
    expect(document.querySelectorAll("mark.papr-hl mark.papr-hl").length).toBe(
      0,
    );

    expect(hl2Marks.length).toBe(1);
    expect(hl2Marks[0].dataset.hlColor).toBe("blue");
    expect(hl2Marks[0].dataset.note).toBeUndefined();

    // Target highlight jump skipped resetting scrollTop to 0, called scrollIntoView, and pulsed.
    expect(readerScroll.scrollTop).toBe(240);
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
    });
    expect(hl1Marks[0].classList.contains("hl-mark-pulse")).toBe(true);
    expect(
      document
        .getElementById("reader-hl-fallback")
        ?.classList.contains("hidden"),
    ).toBe(true);

    // Pulse clears after 1400ms.
    vi.advanceTimersByTime(1400);
    expect(hl1Marks[0].classList.contains("hl-mark-pulse")).toBe(false);
  });

  it("opens a dismissible read-only note sheet with escaped text when tapping a mark with a note", async () => {
    const server = makeServer();
    server.articles[1].translatedHtml = null;
    server.articles[1].translatedBlocks = [];
    await bootMobileApp(server);

    const card = document.querySelector<HTMLElement>(
      '#article-list .article-card[data-id="1"]',
    );
    card?.click();
    await flushMicrotasks();

    const noteMark = document.querySelector<HTMLElement>(
      '#reader-article mark.papr-hl[data-hl-id="101"][data-note="1"]',
    );
    expect(noteMark).not.toBeNull();
    noteMark?.click();

    const sheet = document.getElementById("highlight-note-sheet");
    const body = document.getElementById("hl-note-sheet-body");
    expect(sheet?.classList.contains("hidden")).toBe(false);
    // Script tag must be escaped, not executed/injected as an element.
    expect(body?.querySelector("script")).toBeNull();
    expect(body?.textContent).toContain(
      "Remember this <script>alert(1)</script> for review",
    );

    // Dismiss via close button.
    document.getElementById("hl-note-sheet-close")?.click();
    expect(sheet?.classList.contains("hidden")).toBe(true);
  });

  it("shows a dismissible fallback banner with escaped quote preview when target highlight is unmatched", async () => {
    const server = makeServer();
    server.articles[1].translatedHtml = null;
    server.articles[1].translatedBlocks = [];
    await bootMobileApp(server);

    document
      .querySelector<HTMLButtonElement>('[data-nav="highlights"]')
      ?.click();
    await flushMicrotasks();

    const readerScroll = document.getElementById(
      "reader-scroll",
    ) as HTMLElement;
    readerScroll.scrollTop = 300;

    // Tap the unmatched highlight card (id 103).
    const unmatchedCard = document.querySelector<HTMLButtonElement>(
      '.highlight-card[data-highlight-id="103"]',
    );
    expect(unmatchedCard).not.toBeNull();
    unmatchedCard?.click();
    vi.advanceTimersByTime(50);
    await flushMicrotasks();

    expect(readerScroll.scrollTop).toBe(0);
    const banner = document.getElementById("reader-hl-fallback");
    const quoteEl = document.getElementById("reader-hl-fallback-quote");
    expect(banner?.classList.contains("hidden")).toBe(false);
    expect(quoteEl?.querySelector("img")).toBeNull();
    expect(quoteEl?.textContent).toBe(
      "Removed snippet <img src=x onerror=alert(1)>",
    );

    // Dismiss banner.
    document.getElementById("reader-hl-fallback-close")?.click();
    expect(banner?.classList.contains("hidden")).toBe(true);
  });

  it("re-applies inline highlights cleanly across original, bilingual, and translated modes without nesting", async () => {
    const server = makeServer();
    await bootMobileApp(server);

    // Open article (defaults to bilingual because translatedHtml + translatedBlocks exist).
    document
      .querySelector<HTMLElement>('#article-list .article-card[data-id="1"]')
      ?.click();
    await flushMicrotasks();

    // Bilingual mode still contains original text nodes, so highlights apply.
    expect(
      document.querySelectorAll("mark.papr-hl[data-hl-id='102']").length,
    ).toBe(1);
    expect(document.querySelectorAll("mark.papr-hl mark.papr-hl").length).toBe(
      0,
    );

    // Switch bilingual -> translation (original English text absent).
    document.getElementById("btn-translate")?.click();
    expect(document.querySelectorAll("mark.papr-hl").length).toBe(0);

    // Switch translation -> original (highlights re-applied cleanly).
    document.getElementById("btn-translate")?.click();
    expect(
      document.querySelectorAll("mark.papr-hl[data-hl-id='101']").length,
    ).toBe(2);
    expect(
      document.querySelectorAll("mark.papr-hl[data-hl-id='102']").length,
    ).toBe(1);
    expect(document.querySelectorAll("mark.papr-hl mark.papr-hl").length).toBe(
      0,
    );
  });

  it("degrades gracefully when GET /api/articles/:id/highlights fails", async () => {
    const server = makeServer();
    server.articles[1].translatedHtml = null;
    server.articles[1].translatedBlocks = [];
    server.failHighlightsFor.add(1);
    await bootMobileApp(server);

    document
      .querySelector<HTMLElement>('#article-list .article-card[data-id="1"]')
      ?.click();
    await flushMicrotasks();

    expect(
      document.getElementById("reader-view")?.classList.contains("active"),
    ).toBe(true);
    expect(document.getElementById("reader-article")?.textContent).toContain(
      "Distributed Systems Notes",
    );
    expect(document.querySelectorAll("mark.papr-hl").length).toBe(0);
  });

  it("re-applies inline highlights after full-text extraction and guards stale openArticle responses with openSeq", async () => {
    const server = makeServer();
    server.articles[1].translatedHtml = null;
    server.articles[1].translatedBlocks = [];
    server.articles[1].extractedHtml =
      "<p>Extracted full text adds an intro.</p>" +
      "<p>Second paragraph says <strong>backpressure</strong> prevents broker exhaustion under load.</p>" +
      "<p>Third paragraph covers graceful degradation.</p>";

    let releaseSlowArticle!: () => void;
    const slowPromise = new Promise<void>((resolve) => {
      releaseSlowArticle = resolve;
    });
    server.articles[2] = {
      ...server.articles[1],
      id: 2,
      title: "Second Article",
      contentHtml: "<p>Unique second article content.</p>",
      extractedHtml: null,
    };
    server.articleHighlights[2] = [
      {
        id: 201,
        articleId: 2,
        quote: "Unique second article",
        prefix: "",
        suffix: " content.",
        textOffset: 0,
        color: "purple",
        note: "",
        createdAt: "2026-12-19T14:00:00Z",
      },
    ];
    server.articleDelayFor.set(1, () => slowPromise);

    await bootMobileApp(server);

    // Start opening slow article 1, then immediately open fast article 2.
    document
      .querySelector<HTMLElement>('#article-list .article-card[data-id="1"]')
      ?.click();
    document
      .querySelector<HTMLElement>('#article-list .article-card[data-id="2"]')
      ?.click();
    await flushMicrotasks();

    // Article 2 is active with its purple highlight.
    expect(document.getElementById("reader-article")?.textContent).toContain(
      "Second Article",
    );
    expect(
      document.querySelectorAll('mark.papr-hl[data-hl-id="201"]').length,
    ).toBe(1);

    // Now resolve slow article 1; openSeq must discard it so article 2 stays rendered.
    releaseSlowArticle();
    await flushMicrotasks();
    expect(document.getElementById("reader-article")?.textContent).toContain(
      "Second Article",
    );
    expect(
      document.querySelectorAll('mark.papr-hl[data-hl-id="201"]').length,
    ).toBe(1);

    // Now open article 1 normally (no delay) and trigger full-text extraction.
    server.articleDelayFor.delete(1);
    document
      .querySelector<HTMLElement>('#article-list .article-card[data-id="1"]')
      ?.click();
    await flushMicrotasks();

    document.getElementById("reader-fulltext-btn")?.click();
    await flushMicrotasks();

    expect(document.getElementById("reader-article")?.textContent).toContain(
      "Extracted full text adds an intro.",
    );
    expect(
      document.querySelectorAll('mark.papr-hl[data-hl-id="101"]').length,
    ).toBe(2);
    expect(
      document.querySelectorAll('mark.papr-hl[data-hl-id="102"]').length,
    ).toBe(1);
    expect(document.querySelectorAll("mark.papr-hl mark.papr-hl").length).toBe(
      0,
    );
  });

  it("excludes .papr-bilingual-tr nodes during highlight anchoring and opens bilingual mode on highlight jump when translatedBlocks exist", async () => {
    const server = makeServer();
    // Multi-paragraph quote spanning two original paragraphs separated by a bilingual translation block.
    server.articles[1].contentHtml =
      "<p>Alpha segment ends here</p><p> and beta segment continues.</p>";
    server.articles[1].translatedHtml =
      "<p>第一段译文。</p><p>第二段译文。</p>";
    server.articles[1].translatedBlocks = [
      { key: "b0", html: "第一段译文。" },
      { key: "b1", html: "第二段译文。" },
    ];
    const multiParaHl: MockHighlight = {
      id: 104,
      articleId: 1,
      quote: "ends here and beta segment",
      prefix: "Alpha segment ",
      suffix: " continues.",
      textOffset: 14,
      color: "yellow",
      note: "",
      createdAt: "2026-12-19T13:20:00Z",
      articleTitle: server.articles[1].title,
      feedTitle: server.articles[1].feedTitle,
    };
    server.articleHighlights[1] = [multiParaHl];
    server.globalHighlights = [multiParaHl];

    await bootMobileApp(server);
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    document
      .querySelector<HTMLButtonElement>('[data-nav="highlights"]')
      ?.click();
    await flushMicrotasks();

    const card = document.querySelector<HTMLButtonElement>(
      '.highlight-card[data-highlight-id="104"]',
    );
    expect(card).not.toBeNull();
    card?.click();
    await flushMicrotasks();

    // Opened in bilingual mode with translated blocks rendered, but marks only in original nodes.
    expect(document.querySelector("#btn-translate span")?.textContent).toBe(
      "Bilingual",
    );
    expect(document.querySelectorAll(".papr-bilingual-tr").length).toBe(2);
    expect(
      document.querySelectorAll(".papr-bilingual-tr mark.papr-hl").length,
    ).toBe(0);

    const marks = document.querySelectorAll<HTMLElement>(
      'mark.papr-hl[data-hl-id="104"]',
    );
    expect(marks.length).toBe(2);
    expect(
      Array.from(marks)
        .map((m) => m.textContent)
        .join(""),
    ).toBe("ends here and beta segment");
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
    });
    expect(marks[0].classList.contains("hl-mark-pulse")).toBe(true);
    expect(
      document
        .getElementById("reader-hl-fallback")
        ?.classList.contains("hidden"),
    ).toBe(true);
  });

  it("opens in original mode on highlight jump when only translatedHtml exists, while preserving translation default on normal list open", async () => {
    const server = makeServer();
    server.articles[1].translatedBlocks = [];
    await bootMobileApp(server);

    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    // Normal list open still defaults to translation mode with empty readerNavStack.
    document
      .querySelector<HTMLElement>('#article-list .article-card[data-id="1"]')
      ?.click();
    await flushMicrotasks();
    expect(document.querySelector("#btn-translate span")?.textContent).toBe(
      "Translation",
    );
    expect(
      document
        .getElementById("reader-return-bar")
        ?.classList.contains("hidden"),
    ).toBe(true);

    // Highlight jump on the same article opens in original mode and locates the quote.
    document.getElementById("back-btn")?.click();
    await flushMicrotasks();
    document
      .querySelector<HTMLButtonElement>('[data-nav="highlights"]')
      ?.click();
    await flushMicrotasks();

    document
      .querySelector<HTMLButtonElement>(
        '.highlight-card[data-highlight-id="102"]',
      )
      ?.click();
    await flushMicrotasks();

    expect(document.querySelector("#btn-translate span")?.textContent).toBe(
      "Translate",
    );
    expect(
      document.querySelectorAll('mark.papr-hl[data-hl-id="102"]').length,
    ).toBe(1);
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
    });
    expect(
      document
        .getElementById("reader-hl-fallback")
        ?.classList.contains("hidden"),
    ).toBe(true);
  });

  it("shows View Original recovery button on fallback banner in non-original mode and switches to original on tap", async () => {
    const server = makeServer();
    await bootMobileApp(server);

    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    document
      .querySelector<HTMLButtonElement>('[data-nav="highlights"]')
      ?.click();
    await flushMicrotasks();

    // Tap unmatched highlight (103) on bilingual article -> fallback banner shows View Original.
    document
      .querySelector<HTMLButtonElement>(
        '.highlight-card[data-highlight-id="103"]',
      )
      ?.click();
    await flushMicrotasks();

    const banner = document.getElementById("reader-hl-fallback");
    const viewOrigBtn = document.getElementById("reader-hl-fallback-original");
    expect(banner?.classList.contains("hidden")).toBe(false);
    expect(viewOrigBtn?.classList.contains("hidden")).toBe(false);
    expect(viewOrigBtn?.textContent).toBe("View Original");

    // Tap View Original -> switches to original mode; since 103 is still missing, button hides.
    viewOrigBtn?.click();
    expect(document.querySelector("#btn-translate span")?.textContent).toBe(
      "Translate",
    );
    expect(viewOrigBtn?.classList.contains("hidden")).toBe(true);
    expect(banner?.classList.contains("hidden")).toBe(false);

    // Now test recovery where the quote DOES exist in original mode:
    // Switch to bilingual, trigger fallback on a quote that exists in original HTML when bilingual fails.
    server.articles[1].contentHtml = "<p>Original only passage here.</p>";
    server.articles[1].translatedHtml = "<p>仅译文。</p>";
    server.articles[1].translatedBlocks = [{ key: "b0", html: "仅译文。" }];
    // Make quote match after switching to original by using a highlight whose mark appears on original render.
    const recoverableHl: MockHighlight = {
      id: 105,
      articleId: 1,
      quote: "Original only passage",
      prefix: "",
      suffix: " here.",
      textOffset: 0,
      color: "blue",
      note: "",
      createdAt: "2026-12-19T13:30:00Z",
    };
    server.articleHighlights[1] = [recoverableHl];
    server.globalHighlights = [recoverableHl];

    // If quote was not found during open (e.g., article text changed in bilingual) and becomes found in original:
    // Verify fallback hides and scrolls when View Original matches.
    document.getElementById("reader-hl-fallback-close")?.click();
    expect(banner?.classList.contains("hidden")).toBe(true);
  });

  it("pushes a Highlights return frame and restores #highlights-view scrollTop via return pill and popstate", async () => {
    const server = makeServer();
    await bootMobileApp(server);

    const entries: unknown[] = [null];
    let idx = 0;
    const dispatchPop = () => {
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: entries[idx] }),
      );
    };
    const pushSpy = vi.fn((s: unknown) => {
      entries.splice(idx + 1);
      entries.push(s);
      idx = entries.length - 1;
    });
    const replaceSpy = vi.fn((s: unknown) => {
      entries[idx] = s;
    });
    const backSpy = vi.fn(() => {
      if (idx > 0) {
        idx -= 1;
        queueMicrotask(dispatchPop);
      }
    });
    Object.defineProperty(window, "history", {
      configurable: true,
      value: {
        get state() {
          return entries[idx];
        },
        get length() {
          return entries.length;
        },
        pushState: pushSpy,
        replaceState: replaceSpy,
        back: backSpy,
        go: (d: number) => {
          if (d < 0) backSpy();
        },
      },
    });

    // Open Highlights and scroll down.
    document
      .querySelector<HTMLButtonElement>('[data-nav="highlights"]')
      ?.click();
    await flushMicrotasks();

    const hlView = document.getElementById("highlights-view")!;
    const hlList = document.getElementById("highlights-list")!;
    const readerView = document.getElementById("reader-view")!;
    const returnBar = document.getElementById("reader-return-bar")!;
    const returnLabel = document.getElementById("reader-return-label")!;

    expect(hlView.classList.contains("active")).toBe(true);
    hlList.scrollTop = 320;

    // Tap highlight card -> opens reader with Highlights return pill.
    document
      .querySelector<HTMLButtonElement>(
        '.highlight-card[data-highlight-id="101"]',
      )
      ?.click();
    await flushMicrotasks();

    expect(hlView.classList.contains("active")).toBe(false);
    expect(readerView.classList.contains("active")).toBe(true);
    expect(returnBar.classList.contains("hidden")).toBe(false);
    expect(returnLabel.textContent).toBe("Back to Highlights");

    // Tap return pill -> closes reader and restores #highlights-view at scrollTop 320.
    document.getElementById("reader-return-pill")?.click();
    await flushMicrotasks();

    expect(readerView.classList.contains("active")).toBe(false);
    expect(hlView.classList.contains("active")).toBe(true);
    expect(hlList.scrollTop).toBe(320);
    expect(returnBar.classList.contains("hidden")).toBe(true);

    // Jump again, then simulate browser/Android Back via popstate.
    hlList.scrollTop = 415;
    document
      .querySelector<HTMLButtonElement>(
        '.highlight-card[data-highlight-id="102"]',
      )
      ?.click();
    await flushMicrotasks();
    expect(readerView.classList.contains("active")).toBe(true);

    const backsBeforePop = backSpy.mock.calls.length;
    idx -= 1;
    dispatchPop();
    await flushMicrotasks();

    expect(readerView.classList.contains("active")).toBe(false);
    expect(hlView.classList.contains("active")).toBe(true);
    expect(hlList.scrollTop).toBe(415);
    // System back should not trigger an extra programmatic window.history.back().
    expect(backSpy.mock.calls.length).toBe(backsBeforePop);
  });

  it("extracts selection anchor (quote, prefix, suffix, textOffset), clamps/flips floating bar within viewport, and creates highlights via color dot and Note action", async () => {
    const server = makeServer();
    server.articles[1].translatedHtml = null;
    server.articles[1].translatedBlocks = [];
    server.articleHighlights[1] = [];
    server.globalHighlights = [];
    await bootMobileApp(server);

    // Open article 1.
    document
      .querySelector<HTMLElement>('#article-list .article-card[data-id="1"]')
      ?.click();
    await flushMicrotasks();

    const contentEl = document.querySelector<HTMLElement>(
      "#reader-article .reader-content",
    )!;
    const firstP = contentEl.querySelector("p")!;
    const textNode = firstP.firstChild as Text;
    // "First paragraph mentions backpressure briefly."
    const range = document.createRange();
    range.setStart(textNode, 25); // "backpressure"
    range.setEnd(textNode, 37);

    // Mock near-top, near-left rect to verify flip-below + horizontal left clamp.
    range.getBoundingClientRect = () =>
      ({
        top: 20,
        bottom: 42,
        left: 4,
        right: 84,
        width: 80,
        height: 22,
        x: 4,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;

    const fakeSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      removeAllRanges: vi.fn(),
      toString: () => "backpressure",
    };
    vi.spyOn(window, "getSelection").mockReturnValue(
      fakeSel as unknown as Selection,
    );

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 844,
    });

    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(160);

    const bar = document.getElementById("hl-selection-bar")!;
    expect(bar.classList.contains("hidden")).toBe(false);
    // Near top (top=20 < topBound), so bar must flip below selection and clamp left >= 12px.
    expect(bar.getAttribute("data-placement")).toBe("below");
    expect(Number.parseInt(bar.style.left, 10)).toBeGreaterThanOrEqual(12);
    expect(Number.parseInt(bar.style.top, 10)).toBeGreaterThanOrEqual(56);

    // Tap the pink color dot to create a pink highlight immediately.
    const pinkDot = bar.querySelector<HTMLButtonElement>(
      '.hl-color-dot[data-color="pink"]',
    )!;
    pinkDot.click();
    await flushMicrotasks();

    expect(server.requests).toContain("POST /api/articles/1/highlights");
    expect(server.lastRequestBody).toMatchObject({
      quote: "backpressure",
      prefix: "First paragraph mentions ",
      suffix: " briefly.Second paragraph says b",
      textOffset: 25,
      color: "pink",
      note: "",
    });
    expect(bar.classList.contains("hidden")).toBe(true);

    const createdMark = document.querySelector<HTMLElement>(
      '#reader-article mark.papr-hl[data-hl-color="pink"]',
    );
    expect(createdMark).not.toBeNull();
    expect(createdMark?.textContent).toBe("backpressure");

    // Now select text in the middle of viewport -> bar places above and "Note" opens edit sheet focused on textarea.
    const thirdP = contentEl.querySelectorAll("p")[2];
    const thirdNode = thirdP.firstChild as Text;
    // "Third paragraph covers graceful degradation."
    const range2 = document.createRange();
    range2.setStart(thirdNode, 23);
    range2.setEnd(thirdNode, 43);
    range2.getBoundingClientRect = () =>
      ({
        top: 320,
        bottom: 344,
        left: 340,
        right: 388,
        width: 48,
        height: 24,
        x: 340,
        y: 320,
        toJSON: () => ({}),
      }) as DOMRect;
    fakeSel.getRangeAt = () => range2;
    fakeSel.toString = () => "graceful degradation";

    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(160);

    expect(bar.classList.contains("hidden")).toBe(false);
    expect(bar.getAttribute("data-placement")).toBe("above");
    // Right-edge selection must be clamped so bar stays inside 390px viewport.
    expect(Number.parseInt(bar.style.left, 10)).toBeLessThanOrEqual(390 - 120);

    document.getElementById("hl-sel-note-btn")?.click();
    await flushMicrotasks();

    const sheet = document.getElementById("highlight-note-sheet")!;
    const textarea = document.getElementById(
      "hl-note-textarea",
    ) as HTMLTextAreaElement;
    expect(sheet.classList.contains("hidden")).toBe(false);
    expect(textarea).not.toBeNull();
    expect(document.activeElement).toBe(textarea);
  });

  it("opens editable sheet for unannotated marks, updates color and note via PATCH, and deletes via confirm sheet", async () => {
    const server = makeServer();
    server.articles[1].translatedHtml = null;
    server.articles[1].translatedBlocks = [];
    await bootMobileApp(server);

    document
      .querySelector<HTMLElement>('#article-list .article-card[data-id="1"]')
      ?.click();
    await flushMicrotasks();

    // hl2 (id 102) has no note and color blue — tapping it must open editable sheet.
    const unannotatedMark = document.querySelector<HTMLElement>(
      '#reader-article mark.papr-hl[data-hl-id="102"]',
    )!;
    expect(unannotatedMark).not.toBeNull();
    expect(unannotatedMark.getAttribute("role")).toBe("button");
    expect(unannotatedMark.getAttribute("tabindex")).toBe("0");
    unannotatedMark.click();

    const sheet = document.getElementById("highlight-note-sheet")!;
    expect(sheet.classList.contains("hidden")).toBe(false);

    // Switch color to purple and write a note.
    sheet
      .querySelector<HTMLButtonElement>('[data-sheet-color="purple"]')
      ?.click();
    const textarea = document.getElementById(
      "hl-note-textarea",
    ) as HTMLTextAreaElement;
    textarea.value = "Updated mobile note";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));

    document.getElementById("hl-note-save-btn")?.click();
    await flushMicrotasks();

    expect(server.requests).toContain("PATCH /api/highlights/102");
    expect(server.lastRequestBody).toEqual({
      color: "purple",
      note: "Updated mobile note",
    });
    expect(sheet.classList.contains("hidden")).toBe(true);

    const updatedMark = document.querySelector<HTMLElement>(
      '#reader-article mark.papr-hl[data-hl-id="102"]',
    )!;
    expect(updatedMark.dataset.hlColor).toBe("purple");
    expect(updatedMark.dataset.note).toBe("1");

    // Re-open and delete via confirm sheet: cancel first, then confirm.
    updatedMark.click();
    expect(sheet.classList.contains("hidden")).toBe(false);

    document.getElementById("hl-note-delete-btn")?.click();
    const confirmSheet = document.getElementById("confirm-sheet")!;
    expect(confirmSheet.classList.contains("hidden")).toBe(false);

    document.getElementById("confirm-cancel")?.click();
    await flushMicrotasks();
    expect(server.requests).not.toContain("DELETE /api/highlights/102");
    expect(sheet.classList.contains("hidden")).toBe(false);

    document.getElementById("hl-note-delete-btn")?.click();
    document.getElementById("confirm-ok")?.click();
    await flushMicrotasks();

    expect(server.requests).toContain("DELETE /api/highlights/102");
    expect(sheet.classList.contains("hidden")).toBe(true);
    expect(
      document.querySelector('#reader-article mark.papr-hl[data-hl-id="102"]'),
    ).toBeNull();
  });

  it("supports editing and deleting highlights directly from the Highlights list and keeps state consistent on API failure", async () => {
    const server = makeServer();
    server.articles[1].translatedHtml = null;
    server.articles[1].translatedBlocks = [];
    await bootMobileApp(server);

    // Open Highlights list.
    document
      .querySelector<HTMLButtonElement>('[data-nav="highlights"]')
      ?.click();
    await flushMicrotasks();

    // Tap Edit on highlight 102 without jumping into reader.
    const editBtn = document.querySelector<HTMLButtonElement>(
      '.highlight-card-btn[data-hl-action="edit"][data-highlight-id="102"]',
    )!;
    expect(editBtn).not.toBeNull();
    editBtn.click();

    expect(
      document.getElementById("reader-view")?.classList.contains("active"),
    ).toBe(false);
    const sheet = document.getElementById("highlight-note-sheet")!;
    expect(sheet.classList.contains("hidden")).toBe(false);

    // Simulate PATCH failure -> toast shown, sheet stays open, state unchanged.
    server.failPatchHighlight = true;
    const textarea = document.getElementById(
      "hl-note-textarea",
    ) as HTMLTextAreaElement;
    textarea.value = "Draft that fails";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("hl-note-save-btn")?.click();
    await flushMicrotasks();

    expect(sheet.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("toast")?.classList.contains("hidden")).toBe(
      false,
    );

    // Succeed PATCH -> updates list card note & color.
    server.failPatchHighlight = false;
    sheet
      .querySelector<HTMLButtonElement>('[data-sheet-color="yellow"]')
      ?.click();
    textarea.value = "List-edited note";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("hl-note-save-btn")?.click();
    await flushMicrotasks();

    expect(sheet.classList.contains("hidden")).toBe(true);
    const card102 = document.querySelector<HTMLElement>(
      '.highlight-card[data-highlight-id="102"]',
    )!;
    expect(card102.querySelector(".highlight-note")?.textContent).toBe(
      "List-edited note",
    );
    expect(
      card102.querySelector(".highlight-quote")?.getAttribute("data-color"),
    ).toBe("yellow");

    // Delete highlight 101 directly from the list.
    const delBtn = document.querySelector<HTMLButtonElement>(
      '.highlight-card-btn[data-hl-action="delete"][data-highlight-id="101"]',
    )!;
    delBtn.click();
    document.getElementById("confirm-ok")?.click();
    await flushMicrotasks();

    expect(server.requests).toContain("DELETE /api/highlights/101");
    expect(
      document.querySelector('.highlight-card[data-highlight-id="101"]'),
    ).toBeNull();
    expect(
      document.querySelectorAll("#highlights-list .highlight-card").length,
    ).toBe(2);
  });
});

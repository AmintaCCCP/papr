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

async function bootMobileApp(options?: {
  language?: "en" | "zh" | "ja";
  withAuth?: boolean;
}) {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  vi.clearAllTimers();
  localStorage.clear();
  sessionStorage.clear();
  if (options?.withAuth !== false) {
    localStorage.setItem("papr_mobile_token", "test-token-1234567890");
  }

  const bodyMatch = INDEX_HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (!bodyMatch) throw new Error("Failed to extract mobile index body");
  document.body.innerHTML = bodyMatch[1];
  for (const s of document.body.querySelectorAll("script")) {
    s.remove();
  }

  const lang = options?.language ?? "en";
  const articles = [
    {
      id: 101,
      feedId: 10,
      feedTitle: "Acquired",
      sourceType: "podcast",
      title: "TSMC: The Foundry That Built the Modern World",
      author: "Ben Gilbert",
      url: "https://acquired.fm/episodes/tsmc",
      summary: "The story of Morris Chang and TSMC.",
      isRead: false,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T12:00:00Z",
      fetchedAt: "2026-12-19T12:00:00Z",
      durationSecs: 3600,
    },
    {
      id: 102,
      feedId: 11,
      feedTitle: "Tech Essay",
      sourceType: "rss",
      title: "Accessibility Matters",
      author: "Ada",
      url: "https://example.com/a11y",
      summary: "Keyboard and screen reader support.",
      isRead: true,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T11:00:00Z",
      fetchedAt: "2026-12-19T11:00:00Z",
      durationSecs: null,
    },
  ];

  const details: Record<number, Record<string, unknown>> = {
    101: {
      ...articles[0],
      contentHtml:
        "<p>Show notes intro covering foundry history and supply chains.</p>",
      extractedHtml: null,
      enclosures: [
        {
          url: "https://cdn.example.com/tsmc.mp3",
          mimeType: "audio/mpeg",
          length: 120000000,
        },
      ],
      podcastGuide: "- [14:20] **Pure-Play Insight**: Fabless revolution.",
      podcastDeepRead: "## Deep Read\n\n- [32:00] **Yield Learning**.",
      tags: [],
      mergedSources: [],
    },
    102: {
      ...articles[1],
      contentHtml:
        "<p>Keyboard navigation enables everyone to read comfortably.</p>",
      extractedHtml: null,
      translatedTitle: "无障碍至关重要",
      translatedLang: "zh",
      translatedHtml: "<p>键盘导航让每个人都能舒适阅读。</p>",
      translatedBlocks: [
        {
          key: "b0",
          html: "<p>键盘导航让每个人都能舒适阅读。</p>",
        },
      ],
      enclosures: [],
      podcastGuide: null,
      podcastDeepRead: null,
      tags: [],
      mergedSources: [],
    },
  };

  const highlightsByArticle: Record<number, Array<Record<string, unknown>>> = {
    101: [
      {
        id: 501,
        articleId: 101,
        quote: "foundry history",
        prefix: "covering ",
        suffix: " and",
        textOffset: 0,
        color: "yellow",
        note: "Key turning point in semiconductors.",
        createdAt: "2026-12-19T12:00:00Z",
      },
    ],
    102: [],
  };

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
        return new Response(
          JSON.stringify({
            revision: 1,
            folders: [],
            feeds: [
              { id: 10, title: "Acquired", folderId: null, unreadCount: 1 },
            ],
            counts: {
              unread: 1,
              starred: 0,
              readLater: 0,
              aiDedup: 0,
              highlights: 1,
            },
            language: lang,
            translateEngine: "google",
            translateTargetLang: "zh",
            mobileDedupEnabled: false,
            integrations: {
              useAiSummary: false,
              items: [{ id: "readwise", name: "Readwise", enabled: true }],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/articles?")) {
        return new Response(JSON.stringify(articles), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const hlMatch = url.match(/\/api\/articles\/(\d+)\/highlights$/);
      if (hlMatch) {
        const aid = Number(hlMatch[1]);
        return new Response(JSON.stringify(highlightsByArticle[aid] || []), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const posMatch = url.match(/\/api\/articles\/(\d+)\/playback-position$/);
      if (posMatch) {
        return new Response(JSON.stringify({ position: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const readMatch = url.match(/\/api\/articles\/(\d+)\/read$/);
      if (readMatch && method === "POST") {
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
  vi.spyOn(audio, "load").mockImplementation(() => {});
  vi.spyOn(audio, "play").mockImplementation(() => {
    audio.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(audio, "pause").mockImplementation(() => {
    audio.dispatchEvent(new Event("pause"));
  });

  const origDocAdd = document.addEventListener.bind(document);
  const origWinAdd = window.addEventListener.bind(window);
  const docListeners: Array<[string, EventListenerOrEventListenerObject]> = [];
  const winListeners: Array<[string, EventListenerOrEventListenerObject]> = [];
  document.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    opts?: boolean | AddEventListenerOptions,
  ) => {
    docListeners.push([type, listener]);
    return origDocAdd(type, listener, opts);
  }) as typeof document.addEventListener;
  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    opts?: boolean | AddEventListenerOptions,
  ) => {
    winListeners.push([type, listener]);
    return origWinAdd(type, listener, opts);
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

  const run = new Function(APP_JS);
  run();
  await flushMicrotasks(30);

  return { audio };
}

describe("Mobile PWA accessibility primitives", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps closed drawer inert and visually hidden, traps focus while open, sets background inert, and restores focus on Escape", async () => {
    await bootMobileApp();

    const drawer = document.getElementById("drawer") as HTMLElement;
    const menuBtn = document.getElementById("menu-btn") as HTMLButtonElement;
    const bgIds = [
      "list-view",
      "briefing-view",
      "highlights-view",
      "reader-view",
      "podcast-mini-player",
    ];

    expect(drawer.getAttribute("role")).toBe("dialog");
    expect(drawer.getAttribute("aria-modal")).toBe("true");
    expect(drawer.getAttribute("aria-hidden")).toBe("true");
    expect(drawer.hasAttribute("inert")).toBe(true);
    expect(STYLES_CSS).toMatch(/\.drawer\s*\{[^}]*visibility:\s*hidden;/);
    expect(STYLES_CSS).toMatch(
      /\.drawer\.open\s*\{[^}]*visibility:\s*visible;/,
    );

    menuBtn.focus();
    menuBtn.click();

    expect(drawer.classList.contains("open")).toBe(true);
    expect(drawer.getAttribute("aria-hidden")).toBe("false");
    expect(drawer.hasAttribute("inert")).toBe(false);
    for (const id of bgIds) {
      expect(document.getElementById(id)?.hasAttribute("inert")).toBe(true);
    }
    expect(drawer.contains(document.activeElement)).toBe(true);

    // Shift+Tab on first focusable wraps to last focusable inside drawer.
    const drawerFocusables = Array.from(
      drawer.querySelectorAll<HTMLElement>("button:not([disabled])"),
    );
    expect(drawerFocusables.length).toBeGreaterThan(1);
    drawerFocusables[0].focus();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(
      drawerFocusables[drawerFocusables.length - 1],
    );

    // Tab on last focusable wraps back to first.
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(drawerFocusables[0]);

    // Escape closes drawer, clears background inert, and restores focus to trigger.
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(drawer.classList.contains("open")).toBe(false);
    expect(drawer.getAttribute("aria-hidden")).toBe("true");
    expect(drawer.hasAttribute("inert")).toBe(true);
    for (const id of bgIds) {
      expect(document.getElementById(id)?.hasAttribute("inert")).toBe(false);
    }
    expect(document.activeElement).toBe(menuBtn);
  });

  it("manages focus trap, inert background, Escape dismissal, and focus restoration across all modal sheets", async () => {
    await bootMobileApp();

    // 1. Confirm sheet (from #mark-all-btn).
    const markAllBtn = document.getElementById(
      "mark-all-btn",
    ) as HTMLButtonElement;
    markAllBtn.focus();
    markAllBtn.click();
    const confirmSheet = document.getElementById(
      "confirm-sheet",
    ) as HTMLElement;
    expect(confirmSheet.classList.contains("hidden")).toBe(false);
    expect(confirmSheet.getAttribute("role")).toBe("dialog");
    expect(confirmSheet.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById("list-view")?.hasAttribute("inert")).toBe(
      true,
    );
    expect(document.activeElement).toBe(
      document.getElementById("confirm-cancel"),
    );

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(confirmSheet.classList.contains("hidden")).toBe(true);
    expect(document.getElementById("list-view")?.hasAttribute("inert")).toBe(
      false,
    );
    expect(document.activeElement).toBe(markAllBtn);

    // Open article 101 to test reader sheets.
    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    // 2. Typography sheet (from #reader-typo-btn).
    const typoBtn = document.getElementById(
      "reader-typo-btn",
    ) as HTMLButtonElement;
    typoBtn.focus();
    typoBtn.click();
    const typoSheet = document.getElementById(
      "typography-sheet",
    ) as HTMLElement;
    expect(typoSheet.classList.contains("hidden")).toBe(false);
    expect(typoSheet.contains(document.activeElement)).toBe(true);
    expect(document.getElementById("reader-view")?.hasAttribute("inert")).toBe(
      true,
    );
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(typoSheet.classList.contains("hidden")).toBe(true);
    expect(document.activeElement).toBe(typoBtn);

    // 3. More sheet -> 4. Integration sheet (from #btn-more).
    const moreBtn = document.getElementById("btn-more") as HTMLButtonElement;
    moreBtn.focus();
    moreBtn.click();
    const moreSheet = document.getElementById("more-sheet") as HTMLElement;
    expect(moreSheet.classList.contains("hidden")).toBe(false);
    expect(moreSheet.contains(document.activeElement)).toBe(true);

    const shareActionBtn = moreSheet.querySelector(
      '[data-action="share"]',
    ) as HTMLButtonElement;
    shareActionBtn.click();
    const integrationSheet = document.getElementById(
      "integration-sheet",
    ) as HTMLElement;
    expect(integrationSheet.classList.contains("hidden")).toBe(false);
    expect(integrationSheet.contains(document.activeElement)).toBe(true);
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(integrationSheet.classList.contains("hidden")).toBe(true);
    expect(document.activeElement).toBe(moreBtn);

    // 5. Highlight note sheet (from keyboard activation on mark.papr-hl[data-note]).
    const noteMark = document.querySelector(
      "mark.papr-hl[data-note]",
    ) as HTMLElement;
    expect(noteMark).not.toBeNull();
    expect(noteMark.getAttribute("role")).toBe("button");
    expect(noteMark.getAttribute("tabindex")).toBe("0");
    expect(noteMark.textContent).toBe("foundry history");
    expect(noteMark.getAttribute("aria-label")).toBe(
      "foundry history (View highlight note)",
    );

    noteMark.focus();
    const spaceEv = new KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    noteMark.dispatchEvent(spaceEv);
    expect(spaceEv.defaultPrevented).toBe(true);

    const hlSheet = document.getElementById(
      "highlight-note-sheet",
    ) as HTMLElement;
    expect(hlSheet.classList.contains("hidden")).toBe(false);
    expect(hlSheet.contains(document.activeElement)).toBe(true);

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(hlSheet.classList.contains("hidden")).toBe(true);
    expect(document.activeElement).toBe(noteMark);

    // 6. Pair sheet (verify role/aria-modal and focus management).
    const pairSheet = document.getElementById("pair-sheet") as HTMLElement;
    expect(pairSheet.getAttribute("role")).toBe("dialog");
    expect(pairSheet.getAttribute("aria-modal")).toBe("true");
  });

  it("provides polite live regions on #dedup-bar, #toast, and .podcast-sync-status", async () => {
    await bootMobileApp();

    const dedupBar = document.getElementById("dedup-bar") as HTMLElement;
    const toast = document.getElementById("toast") as HTMLElement;
    expect(dedupBar.getAttribute("role")).toBe("status");
    expect(dedupBar.getAttribute("aria-live")).toBe("polite");
    expect(toast.getAttribute("role")).toBe("status");
    expect(toast.getAttribute("aria-live")).toBe("polite");

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    const syncStatus = document.querySelector(
      ".podcast-sync-status",
    ) as HTMLElement;
    expect(syncStatus).not.toBeNull();
    expect(syncStatus.getAttribute("role")).toBe("status");
    expect(syncStatus.getAttribute("aria-live")).toBe("polite");
  });

  it("syncs aria-pressed on toggle buttons and hides decorative button SVGs", async () => {
    const { audio } = await bootMobileApp();

    const unreadBtn = document.getElementById(
      "unread-filter-btn",
    ) as HTMLButtonElement;
    expect(unreadBtn.getAttribute("aria-pressed")).toBe("false");
    unreadBtn.click();
    await flushMicrotasks(20);
    expect(unreadBtn.getAttribute("aria-pressed")).toBe("true");

    // Open podcast episode 101 (unread -> is-active true -> aria-pressed true).
    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    const readBtn = document.getElementById(
      "reader-read-btn",
    ) as HTMLButtonElement;
    // Opening marks it read -> isRead true -> isUnreadActive false.
    expect(readBtn.getAttribute("aria-pressed")).toBe("false");
    expect(readBtn.querySelector("svg")?.getAttribute("aria-hidden")).toBe(
      "true",
    );

    // Start podcast playback and navigate back to inspect mini-player play toggle.
    (document.querySelector(".podcast-play-btn") as HTMLButtonElement).click();
    await flushMicrotasks(30);
    (document.getElementById("back-btn") as HTMLButtonElement).click();

    const miniPlay = document.getElementById(
      "podcast-mini-play",
    ) as HTMLButtonElement;
    expect(miniPlay.getAttribute("aria-pressed")).toBe("true");
    audio.pause();
    expect(miniPlay.getAttribute("aria-pressed")).toBe("false");

    // Every inline SVG inside a button must have aria-hidden="true".
    const buttonSvgs = Array.from(document.querySelectorAll("button svg"));
    expect(buttonSvgs.length).toBeGreaterThan(10);
    for (const svg of buttonSvgs) {
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("wires typography radiogroups with aria-labelledby, role=radio, roving tabindex, and arrow-key selection", async () => {
    await bootMobileApp();

    const fontGroup = document.getElementById("typo-font-pills") as HTMLElement;
    const alignGroup = document.getElementById(
      "typo-align-pills",
    ) as HTMLElement;
    expect(fontGroup.getAttribute("role")).toBe("radiogroup");
    expect(fontGroup.getAttribute("aria-labelledby")).toBe("typo-font-label");
    expect(alignGroup.getAttribute("role")).toBe("radiogroup");
    expect(alignGroup.getAttribute("aria-labelledby")).toBe("typo-align-label");

    const fontPills = Array.from(
      fontGroup.querySelectorAll<HTMLButtonElement>(".typo-pill"),
    );
    expect(fontPills.every((p) => p.getAttribute("role") === "radio")).toBe(
      true,
    );
    expect(fontPills[0].getAttribute("aria-checked")).toBe("true");
    expect(fontPills[0].getAttribute("tabindex")).toBe("0");
    expect(fontPills[1].getAttribute("tabindex")).toBe("-1");

    fontPills[0].focus();
    fontPills[0].dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(fontPills[1]);
    expect(fontPills[1].getAttribute("aria-checked")).toBe("true");
    expect(fontPills[1].getAttribute("tabindex")).toBe("0");
    expect(fontPills[0].getAttribute("aria-checked")).toBe("false");
    expect(fontPills[0].getAttribute("tabindex")).toBe("-1");

    const alignPills = Array.from(
      alignGroup.querySelectorAll<HTMLButtonElement>(".typo-pill"),
    );
    alignPills[0].focus();
    alignPills[0].dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(alignPills[1]);
    expect(alignPills[1].getAttribute("aria-checked")).toBe("true");
    expect(alignPills[1].getAttribute("tabindex")).toBe("0");
  });

  it("skips tabindex=-1 radio pills for initial focus and traps Shift+Tab on the selected font", async () => {
    await bootMobileApp();

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    const typoBtn = document.getElementById(
      "reader-typo-btn",
    ) as HTMLButtonElement;
    typoBtn.focus();
    typoBtn.click();
    const typoSheet = document.getElementById(
      "typography-sheet",
    ) as HTMLElement;
    const fontPills = Array.from(
      typoSheet.querySelectorAll<HTMLButtonElement>(
        "#typo-font-pills .typo-pill",
      ),
    );
    expect(document.activeElement).toBe(fontPills[0]);

    fontPills[1].focus();
    fontPills[1].click();
    expect(fontPills[0].getAttribute("tabindex")).toBe("-1");
    expect(fontPills[1].getAttribute("tabindex")).toBe("0");

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(typoSheet.classList.contains("hidden")).toBe(true);
    expect(document.activeElement).toBe(typoBtn);

    typoBtn.click();
    expect(typoSheet.classList.contains("hidden")).toBe(false);
    expect(document.activeElement).toBe(fontPills[1]);

    const closeBtn = document.getElementById(
      "typo-close-btn",
    ) as HTMLButtonElement;
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(closeBtn);

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(fontPills[1]);
  });

  it("wires podcast study tabs with aria-controls, role=tabpanel, roving tabindex, arrow/Home/End nav, and preserves focus", async () => {
    await bootMobileApp();

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    const tabs = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".podcast-study-tab"),
    );
    expect(tabs).toHaveLength(3);
    expect(tabs[0].id).toBe("podcast-study-tab-show-notes");
    expect(tabs[0].getAttribute("aria-controls")).toBe(
      "podcast-study-panel-show-notes",
    );
    expect(tabs[1].getAttribute("aria-controls")).toBeNull();
    expect(tabs[2].getAttribute("aria-controls")).toBeNull();
    expect(tabs[0].getAttribute("tabindex")).toBe("0");
    expect(tabs[1].getAttribute("tabindex")).toBe("-1");

    let panel = document.querySelector('[role="tabpanel"]') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.id).toBe("podcast-study-panel-show-notes");
    expect(panel.getAttribute("aria-labelledby")).toBe(
      "podcast-study-tab-show-notes",
    );

    // ArrowRight moves focus and switches to Episode Guide without dropping focus.
    tabs[0].focus();
    tabs[0].dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].getAttribute("aria-controls")).toBe(
      "podcast-study-panel-episode-guide",
    );
    expect(tabs[0].getAttribute("aria-controls")).toBeNull();
    expect(tabs[2].getAttribute("aria-controls")).toBeNull();
    expect(tabs[1].getAttribute("tabindex")).toBe("0");
    expect(tabs[0].getAttribute("tabindex")).toBe("-1");

    panel = document.querySelector('[role="tabpanel"]') as HTMLElement;
    expect(panel.id).toBe("podcast-study-panel-episode-guide");
    expect(panel.getAttribute("aria-labelledby")).toBe(
      "podcast-study-tab-episode-guide",
    );

    // End jumps to Deep Read; Home returns to Show Notes with highlights intact.
    tabs[1].dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "End",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(tabs[2]);
    expect(tabs[2].getAttribute("aria-controls")).toBe(
      "podcast-study-panel-deep-read",
    );
    expect(tabs[0].getAttribute("aria-controls")).toBeNull();
    expect(tabs[1].getAttribute("aria-controls")).toBeNull();
    expect(document.querySelector('[role="tabpanel"]')?.id).toBe(
      "podcast-study-panel-deep-read",
    );

    tabs[2].dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Home",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(tabs[0]);
    expect(document.querySelector('[role="tabpanel"]')?.id).toBe(
      "podcast-study-panel-show-notes",
    );
    expect(document.querySelector("mark.papr-hl[data-note]")).not.toBeNull();
  });

  it("supports keyboard activation on .article-card, exposes accessible names on form controls, propagates BCP 47 lang in translation view, and sets scroll-padding-bottom", async () => {
    await bootMobileApp();

    // Form control accessible names.
    expect(
      document.getElementById("search-input")?.getAttribute("aria-label"),
    ).toBe("Search articles");
    expect(
      document.getElementById("briefing-scope")?.getAttribute("aria-label"),
    ).toBe("Briefing scope");
    expect(
      document.getElementById("briefing-days")?.getAttribute("aria-label"),
    ).toBe("Time range");
    expect(
      document
        .getElementById("typo-size-range")
        ?.getAttribute("aria-labelledby"),
    ).toBe("typo-size-label");

    // Keyboard activation on article card 102 (has translation).
    const card102 = document.querySelector(
      '.article-card[data-id="102"]',
    ) as HTMLElement;
    const card102Body = card102.querySelector(
      ":scope > .article-card-body",
    ) as HTMLElement;
    const card102ActionsBtn = card102.querySelector(
      ":scope > .article-card-actions-btn",
    ) as HTMLButtonElement;
    expect(card102.getAttribute("role")).toBeNull();
    expect(card102.getAttribute("tabindex")).toBeNull();
    expect(card102Body.getAttribute("role")).toBe("button");
    expect(card102Body.getAttribute("tabindex")).toBe("0");
    expect(card102Body.contains(card102ActionsBtn)).toBe(false);
    card102Body.focus();
    card102Body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushMicrotasks(40);

    expect(
      document.getElementById("reader-view")?.classList.contains("active"),
    ).toBe(true);

    // Article 102 opens in bilingual mode when translatedBlocks exist; verify BCP 47 lang.
    const trTitle = document.querySelector(".reader-title-tr") as HTMLElement;
    expect(trTitle?.getAttribute("lang")).toBe("zh-CN");
    const trBlock = document.querySelector(".papr-bilingual-tr") as HTMLElement;
    expect(trBlock?.getAttribute("lang")).toBe("zh-CN");

    // Switch to translation-only mode -> .reader-title and .reader-content carry lang="zh-CN".
    (document.getElementById("btn-translate") as HTMLButtonElement).click();
    await flushMicrotasks(20);
    expect(document.querySelector(".reader-title")?.getAttribute("lang")).toBe(
      "zh-CN",
    );
    expect(
      document.querySelector(".reader-content")?.getAttribute("lang"),
    ).toBe("zh-CN");

    // CSS scroll-padding-bottom guards against floating bar focus obscuration.
    expect(STYLES_CSS).toMatch(
      /\.reader-scroll\s*\{[^}]*scroll-padding-bottom:/,
    );
    expect(STYLES_CSS).toMatch(
      /\.app-shell\.has-mini-player\.is-reader-active\s+\.reader-scroll\s*\{[^}]*scroll-padding-bottom:/,
    );
    expect(STYLES_CSS).toMatch(
      /\.article-list\s*\{[^}]*scroll-padding-bottom:/,
    );
  });

  it("meets WCAG AA (>= 4.5:1) contrast for light and dark --text-faint tokens on elevated surfaces", () => {
    const parseHex = (hex: string): [number, number, number] => {
      const normalized = hex.trim().replace(/^#/, "");
      return [
        Number.parseInt(normalized.slice(0, 2), 16),
        Number.parseInt(normalized.slice(2, 4), 16),
        Number.parseInt(normalized.slice(4, 6), 16),
      ];
    };
    const luminance = (hex: string): number => {
      const [r, g, b] = parseHex(hex).map((c) => {
        const s = c / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrastRatio = (fg: string, bg: string): number => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const lightBlock = STYLES_CSS.match(/:root\s*\{([^}]*)\}/)?.[1] ?? "";
    const darkBlock =
      STYLES_CSS.match(
        /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/,
      )?.[1] ?? "";
    const readVar = (block: string, name: string): string => {
      const m = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
      if (!m) throw new Error(`Missing token ${name}`);
      return m[1];
    };

    const lightTextFaint = readVar(lightBlock, "--text-faint");
    const lightBgElevated = readVar(lightBlock, "--bg-elevated");
    const lightBgSurface = readVar(lightBlock, "--bg-surface");
    const lightBg = readVar(lightBlock, "--bg");
    expect(
      contrastRatio(lightTextFaint, lightBgElevated),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(lightTextFaint, lightBgSurface),
    ).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightTextFaint, lightBg)).toBeGreaterThanOrEqual(4.5);

    const darkTextFaint = readVar(darkBlock, "--text-faint");
    const darkBgElevated = readVar(darkBlock, "--bg-elevated");
    const darkBgSurface = readVar(darkBlock, "--bg-surface");
    const darkBg = readVar(darkBlock, "--bg");
    expect(contrastRatio(darkTextFaint, darkBgElevated)).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrastRatio(darkTextFaint, darkBgSurface)).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrastRatio(darkTextFaint, darkBg)).toBeGreaterThanOrEqual(4.5);
  });

  it("provides <main> landmarks across all four views, hides inactive views, and maintains continuous h1 -> h2 -> h3 heading hierarchy", async () => {
    await bootMobileApp();

    // Every primary view exposes a <main> landmark.
    for (const viewId of [
      "list-view",
      "briefing-view",
      "highlights-view",
      "reader-view",
    ]) {
      const view = document.getElementById(viewId);
      expect(view).not.toBeNull();
      expect(view?.querySelectorAll("main")).toHaveLength(1);
    }

    // Inactive off-screen views are hidden via CSS visibility so they don't expose conflicting <main> landmarks.
    expect(STYLES_CSS).toMatch(/#reader-view\s*\{[^}]*visibility:\s*hidden;/);
    expect(STYLES_CSS).toMatch(
      /#reader-view\.active\s*\{[^}]*visibility:\s*visible;/,
    );
    expect(STYLES_CSS).toMatch(
      /\.briefing-view\s*\{[^}]*visibility:\s*hidden;/,
    );
    expect(STYLES_CSS).toMatch(
      /\.briefing-view\.active\s*\{[^}]*visibility:\s*visible;/,
    );
    expect(STYLES_CSS).toMatch(
      /\.highlights-view\s*\{[^}]*visibility:\s*hidden;/,
    );
    expect(STYLES_CSS).toMatch(
      /\.highlights-view\.active\s*\{[^}]*visibility:\s*visible;/,
    );
    expect(STYLES_CSS).toMatch(
      /\.app-shell:has\(>\s*\.view:not\(#list-view\)\.active\)\s*>\s*#list-view\s*\{[^}]*visibility:\s*hidden;/,
    );

    // Semantic heading hierarchy in #list-view: h1 -> h2 -> h3 (no skipped levels).
    const listView = document.getElementById("list-view") as HTMLElement;
    const listHeadings = Array.from(
      listView.querySelectorAll("h1, h2, h3, h4, h5, h6"),
    ).map((el) => Number(el.tagName.slice(1)));
    expect(listHeadings[0]).toBe(1);
    expect(listHeadings[1]).toBe(2);
    expect(listHeadings.slice(2)).toContain(3);
    for (let i = 1; i < listHeadings.length; i += 1) {
      expect(listHeadings[i] - listHeadings[i - 1]).toBeLessThanOrEqual(1);
    }

    // Top-bar semantic <h1> in #briefing-view and #highlights-view.
    expect(document.getElementById("briefing-head-title")?.tagName).toBe("H1");
    expect(document.getElementById("highlights-head-title")?.tagName).toBe(
      "H1",
    );
    expect(STYLES_CSS).toMatch(/\.reader-feed-name\s*\{[^}]*margin:\s*0;/);
  });

  it("supports ArrowRight read toggle and single-pointer inline triage action sheet on article cards", async () => {
    window.history.replaceState(null, "", "/");
    localStorage.clear();
    await bootMobileApp();

    const card = document.querySelector(
      '.article-card[data-id="101"]',
    ) as HTMLElement;
    const cardBody = card.querySelector(
      ":scope > .article-card-body",
    ) as HTMLElement;
    expect(card).toBeTruthy();
    expect(cardBody).toBeTruthy();
    expect(card.classList.contains("is-read")).toBe(false);

    // ArrowRight on .article-card-body toggles read state and keeps focus on the body button.
    cardBody.focus();
    cardBody.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushMicrotasks(20);
    expect(card.classList.contains("is-read")).toBe(true);
    expect(document.activeElement).toBe(cardBody);

    // Inline single-pointer action button is a sibling of .article-card-body (not nested in role="button")
    // and ignores card-level ArrowLeft/ArrowRight shortcuts.
    const actionsBtn = card.querySelector(
      ".article-card-actions-btn",
    ) as HTMLButtonElement;
    expect(actionsBtn).toBeTruthy();
    expect(cardBody.contains(actionsBtn)).toBe(false);
    expect(actionsBtn.getAttribute("aria-haspopup")).toBe("dialog");
    expect(actionsBtn.getAttribute("aria-expanded")).toBe("false");

    actionsBtn.focus();
    actionsBtn.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushMicrotasks(20);
    expect(card.classList.contains("is-read")).toBe(true);
    expect(document.activeElement).toBe(actionsBtn);

    actionsBtn.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(
      card.closest(".article-swipe-item")?.classList.contains("is-swiped-left"),
    ).toBe(false);
    expect(document.activeElement).toBe(actionsBtn);

    actionsBtn.click();

    const triageSheet = document.getElementById("triage-sheet") as HTMLElement;
    expect(triageSheet.classList.contains("hidden")).toBe(false);
    expect(triageSheet.getAttribute("role")).toBe("dialog");
    expect(triageSheet.getAttribute("aria-modal")).toBe("true");
    expect(actionsBtn.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById("list-view")?.hasAttribute("inert")).toBe(
      true,
    );
    expect(triageSheet.contains(document.activeElement)).toBe(true);
    expect(
      document.getElementById("reader-view")?.classList.contains("active"),
    ).toBe(false);
    expect(triageSheet.querySelectorAll("[data-triage-action]")).toHaveLength(
      3,
    );

    // Pressing Escape closes #triage-sheet, clears inert, resets aria-expanded, and restores focus to trigger.
    const escEv = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(escEv);
    expect(escEv.defaultPrevented).toBe(true);
    expect(triageSheet.classList.contains("hidden")).toBe(true);
    expect(actionsBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById("list-view")?.hasAttribute("inert")).toBe(
      false,
    );
    expect(document.activeElement).toBe(actionsBtn);

    // Reopen #triage-sheet and verify clicking Read/Unread action closes sheet and restores focus.
    actionsBtn.click();
    expect(triageSheet.classList.contains("hidden")).toBe(false);
    expect(actionsBtn.getAttribute("aria-expanded")).toBe("true");
    (
      triageSheet.querySelector(
        '[data-triage-action="read"]',
      ) as HTMLButtonElement
    ).click();
    await flushMicrotasks(20);
    expect(triageSheet.classList.contains("hidden")).toBe(true);
    expect(actionsBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById("list-view")?.hasAttribute("inert")).toBe(
      false,
    );
    expect(card.classList.contains("is-read")).toBe(false);
  });

  it("syncs drawer aria-expanded/aria-controls, nav aria-current, and roving tabindex on highlight selection colors", async () => {
    await bootMobileApp();

    const menuBtn = document.getElementById("menu-btn") as HTMLButtonElement;
    const titleCatBtn = document.getElementById(
      "title-cat-btn",
    ) as HTMLButtonElement;
    expect(menuBtn.getAttribute("aria-controls")).toBe("drawer");
    expect(menuBtn.getAttribute("aria-expanded")).toBe("false");
    expect(titleCatBtn.getAttribute("aria-controls")).toBe("drawer");
    expect(titleCatBtn.getAttribute("aria-expanded")).toBe("false");

    menuBtn.click();
    expect(menuBtn.getAttribute("aria-expanded")).toBe("true");
    expect(titleCatBtn.getAttribute("aria-expanded")).toBe("true");

    const activeNav = document.querySelector(
      '#drawer-content .nav-item[aria-current="page"]',
    );
    expect(activeNav).toBeTruthy();

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(menuBtn.getAttribute("aria-expanded")).toBe("false");
    expect(titleCatBtn.getAttribute("aria-expanded")).toBe("false");

    // Highlight selection bar radio group has roving tabindex and arrow key switching.
    const colorDots = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        "#hl-selection-colors .hl-color-dot",
      ),
    );
    expect(
      colorDots.filter((d) => d.getAttribute("tabindex") === "0"),
    ).toHaveLength(1);
    colorDots[0].focus();
    colorDots[0].dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(colorDots[1].getAttribute("aria-checked")).toBe("true");
    expect(colorDots[1].getAttribute("tabindex")).toBe("0");
    expect(colorDots[0].getAttribute("tabindex")).toBe("-1");
  });

  it("enforces WCAG 2.2 AA contrast tokens and --control-border on interactive controls in mobile styles.css", () => {
    expect(STYLES_CSS).toContain("--accent: #963d20;");
    expect(STYLES_CSS).toContain("--accent: #e69878;");
    expect(STYLES_CSS).toContain("--star: #8a5600;");
    expect(STYLES_CSS).toContain("--hl-yellow: #94680a;");
    expect(STYLES_CSS).not.toMatch(
      /\.article-card\.is-read\s+\.article-card-body[\s\S]{0,60}opacity:\s*0\.65/,
    );
    expect(STYLES_CSS).not.toMatch(
      /\.nav-tag-pill-count\s*\{[^}]*opacity:\s*0\.75/,
    );
    expect(STYLES_CSS).toMatch(
      /\.reader-hl-fallback-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
    );
    expect(STYLES_CSS).toMatch(
      /\.hl-note-tab\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
    );
    expect(STYLES_CSS).toMatch(
      /\.hl-note-textarea\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
    );
    expect(STYLES_CSS).toMatch(
      /\.podcast-speed-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\)/,
    );
    expect(STYLES_CSS).toMatch(
      /\.podcast-scrubber::-moz-range-track\s*\{[^}]*background:\s*var\(--control-border\)/,
    );
    expect(STYLES_CSS).toMatch(
      /\.article-card-actions-btn\s*\{[^}]*min-width:\s*36px;[^}]*min-height:\s*36px;/,
    );
  });
});

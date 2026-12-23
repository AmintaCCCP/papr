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

interface SavedPos {
  articleId: number;
  positionSecs: number;
  durationSecs: number | null;
  updatedAt: number;
}

const cleanups: Array<() => void> = [];

async function flushMicrotasks(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function bootMobilePodcastApp(initialServerPos: SavedPos | null = null) {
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

  let serverPos: SavedPos | null = initialServerPos;
  let failPutPosition = false;
  const failArticleIds = new Set<number>();
  const briefings = [
    {
      id: 200,
      title: "Daily Briefing",
      scopeLabel: "All articles",
      articleCount: 2,
      content: "Read [Written Essay](papr://article/103).",
      createdAt: "2026-12-19T08:00:00Z",
    },
  ];
  const putCalls: Array<{
    url: string;
    body: Record<string, unknown>;
    keepalive?: boolean;
  }> = [];

  const articles = [
    {
      id: 101,
      feedId: 10,
      feedTitle: "Acquired",
      sourceType: "podcast",
      title: "TSMC: The Foundry That Built the Modern World",
      author: "Ben Gilbert & David Rosenthal",
      url: "https://acquired.fm/episodes/tsmc",
      summary: "The story of Morris Chang and TSMC.",
      imageUrl: "https://cdn.example.com/acquired.jpg",
      isRead: false,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T12:00:00Z",
      fetchedAt: "2026-12-19T12:00:00Z",
      durationSecs: 8045,
    },
    {
      id: 102,
      feedId: 11,
      feedTitle: "Short Pod",
      sourceType: "podcast",
      title: "Quick Episode",
      url: "https://example.com/short",
      summary: "Quick chat",
      isRead: false,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T11:00:00Z",
      fetchedAt: "2026-12-19T11:00:00Z",
      durationSecs: 2520,
    },
    {
      id: 103,
      feedId: 12,
      feedTitle: "Plain Blog",
      sourceType: "rss",
      title: "Written Essay",
      url: "https://example.com/essay",
      summary: "No audio here",
      isRead: false,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T10:00:00Z",
      fetchedAt: "2026-12-19T10:00:00Z",
      durationSecs: null,
    },
  ];

  const details: Record<number, Record<string, unknown>> = {
    101: {
      ...articles[0],
      contentHtml:
        "<p>Show notes intro at [02:30] covering foundry history.</p>",
      extractedHtml: null,
      enclosures: [
        {
          url: "https://cdn.example.com/tsmc.mp3",
          mimeType: "audio/mpeg",
          length: 120000000,
        },
      ],
      podcastGuide:
        "Morris Chang separated design from manufacturing.\n\n- [14:20] **The Pure-Play Insight**: Fabless startups unlocked.\n- [38:12] **Compounding Yield Advantage**: Learning faster on every node.",
      podcastDeepRead:
        "## Deep Analysis\n\n- [1:05:10] **Capital Intensity**: Why leading-edge fabs cost $20B+.",
      tags: [],
      mergedSources: [],
    },
    103: {
      ...articles[2],
      contentHtml: "<p>Just a text essay.</p>",
      extractedHtml: null,
      enclosures: [],
      podcastGuide: null,
      podcastDeepRead: null,
      tags: [],
      mergedSources: [],
    },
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
              unread: 3,
              starred: 0,
              readLater: 0,
              aiDedup: 0,
              highlights: 0,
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
        return new Response(JSON.stringify(articles), {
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
      const posMatch = url.match(/\/api\/articles\/(\d+)\/playback-position$/);
      if (posMatch) {
        const aid = Number(posMatch[1]);
        if (method === "GET") {
          const pos =
            serverPos && serverPos.articleId === aid ? serverPos : null;
          return new Response(JSON.stringify({ position: pos }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "PUT") {
          if (failPutPosition) {
            throw new TypeError("Failed to fetch");
          }
          const parsed = JSON.parse(String(init?.body || "{}"));
          putCalls.push({
            url,
            body: parsed,
            keepalive: init?.keepalive,
          });
          const posSecs = Number(parsed.positionSecs);
          const durSecs =
            parsed.durationSecs != null ? Number(parsed.durationSecs) : null;
          const ts = Number(parsed.updatedAt) || Date.now();
          if (
            posSecs < 1 ||
            (durSecs != null && durSecs > 0 && posSecs >= durSecs - 15)
          ) {
            serverPos = null;
          } else if (!serverPos || ts >= serverPos.updatedAt) {
            serverPos = {
              articleId: aid,
              positionSecs: posSecs,
              durationSecs: durSecs,
              updatedAt: ts,
            };
          }
          return new Response(JSON.stringify({ position: serverPos }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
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
        if (failArticleIds.has(aid)) {
          return new Response(JSON.stringify({ error: "Not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(details[aid] || details[103]), {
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

  // Stub HTMLMediaElement playback methods in jsdom.
  const audio = document.getElementById("podcast-audio") as HTMLAudioElement;
  let audioTime = 0;
  let audioDuration = 8045;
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
  vi.spyOn(audio, "load").mockImplementation(() => {});
  vi.spyOn(audio, "play").mockImplementation(() => {
    audio.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(audio, "pause").mockImplementation(() => {
    audio.dispatchEvent(new Event("pause"));
  });

  // Stub Media Session API.
  const mediaSessionActions = new Map<
    string,
    MediaSessionActionHandler | null
  >();
  const mediaSessionMock = {
    metadata: null as MediaMetadata | null,
    playbackState: "none" as MediaSessionPlaybackState,
    setActionHandler: vi.fn(
      (action: string, handler: MediaSessionActionHandler | null) => {
        mediaSessionActions.set(action, handler);
      },
    ),
    setPositionState: vi.fn(),
  };
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: mediaSessionMock,
  });
  class FakeMediaMetadata {
    title: string;
    artist: string;
    artwork: ReadonlyArray<MediaImage>;
    constructor(init: MediaMetadataInit) {
      this.title = init.title || "";
      this.artist = init.artist || "";
      this.artwork = init.artwork || [];
    }
  }
  vi.stubGlobal("MediaMetadata", FakeMediaMetadata);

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

  // Boot the IIFE script.
  const run = new Function(APP_JS);
  run();
  await flushMicrotasks(30);

  return {
    audio,
    putCalls,
    mediaSessionMock,
    mediaSessionActions,
    setAudioTime: (t: number) => {
      audioTime = t;
    },
    setAudioDuration: (d: number) => {
      audioDuration = d;
    },
    setReadyState: (r: number) => {
      audioReadyState = r;
    },
    setFailPutPosition: (fail: boolean) => {
      failPutPosition = fail;
    },
    failArticleIds,
  };
}

describe("Mobile PWA podcast playback, study tabs, and synced positions", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders formatted duration badges on podcast cards and omits them on plain RSS articles", async () => {
    await bootMobilePodcastApp();
    const cards = Array.from(document.querySelectorAll(".article-card"));
    expect(cards).toHaveLength(3);

    const badge1 = cards[0].querySelector(".article-podcast-badge");
    expect(badge1?.textContent).toBe("2h 14m");

    const badge2 = cards[1].querySelector(".article-podcast-badge");
    expect(badge2?.textContent).toBe("42m");

    const badge3 = cards[2].querySelector(".article-podcast-badge");
    expect(badge3).toBeNull();
  });

  it("renders inline player, cycles all 5 speeds, seeks -15s/+30s, registers Media Session, and shows mini-player on navigation", async () => {
    const { audio, mediaSessionMock, mediaSessionActions } =
      await bootMobilePodcastApp();

    // Open podcast episode 101.
    const firstCard = document.querySelector(
      '.article-card[data-id="101"]',
    ) as HTMLElement;
    firstCard.click();
    await flushMicrotasks(40);

    const inlinePlayer = document.getElementById("podcast-inline-player");
    expect(inlinePlayer).toBeTruthy();

    // Start playback.
    const playBtn = inlinePlayer?.querySelector(
      ".podcast-play-btn",
    ) as HTMLButtonElement;
    playBtn.click();
    await flushMicrotasks(40);

    expect(audio.src).toContain("tsmc.mp3");
    expect(playBtn.getAttribute("aria-pressed")).toBe("true");

    // Media Session metadata & action handlers registered.
    expect(mediaSessionMock.metadata?.title).toContain("TSMC");
    expect(mediaSessionMock.metadata?.artist).toBe("Acquired");
    expect(mediaSessionMock.playbackState).toBe("playing");
    expect(mediaSessionActions.has("play")).toBe(true);
    expect(mediaSessionActions.has("pause")).toBe(true);
    expect(mediaSessionActions.has("seekbackward")).toBe(true);
    expect(mediaSessionActions.has("seekforward")).toBe(true);
    expect(mediaSessionActions.has("seekto")).toBe(true);

    // Cycle through all 5 speeds: 1x -> 1.25x -> 1.5x -> 2x -> 0.75x -> 1x.
    const speedBtn = inlinePlayer?.querySelector(
      ".podcast-speed-btn",
    ) as HTMLButtonElement;
    expect(speedBtn.textContent).toBe("1x");
    const expectedSpeeds = ["1.25x", "1.5x", "2x", "0.75x", "1x"];
    for (const label of expectedSpeeds) {
      speedBtn.click();
      expect(speedBtn.textContent).toBe(label);
    }

    // +30s and -15s seek buttons.
    const fwdBtn = inlinePlayer?.querySelector(
      '.podcast-seek-btn[data-seek-delta="30"]',
    ) as HTMLButtonElement;
    const backBtn = inlinePlayer?.querySelector(
      '.podcast-seek-btn[data-seek-delta="-15"]',
    ) as HTMLButtonElement;
    fwdBtn.click();
    expect(audio.currentTime).toBe(30);
    backBtn.click();
    expect(audio.currentTime).toBe(15);

    // Mini-player is hidden while viewing the active episode.
    const miniPlayer = document.getElementById("podcast-mini-player")!;
    expect(miniPlayer.classList.contains("hidden")).toBe(true);

    // Navigate back to list view -> mini-player appears and keeps playing.
    (document.getElementById("back-btn") as HTMLButtonElement).click();
    expect(miniPlayer.classList.contains("hidden")).toBe(false);
    expect(
      document.getElementById("app")?.classList.contains("has-mini-player"),
    ).toBe(true);
    expect(
      document.getElementById("podcast-mini-title")?.textContent,
    ).toContain("TSMC");

    // Closing mini-player pauses and hides it.
    (
      document.getElementById("podcast-mini-close") as HTMLButtonElement
    ).click();
    expect(miniPlayer.classList.contains("hidden")).toBe(true);
    expect(
      document.getElementById("app")?.classList.contains("has-mini-player"),
    ).toBe(false);
  });

  it("switches between Show Notes, Episode Guide, and Deep Read tabs and seeks on timestamp pill tap", async () => {
    const { audio } = await bootMobilePodcastApp();

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    const tabs = Array.from(document.querySelectorAll(".podcast-study-tab"));
    expect(tabs.map((t) => t.textContent)).toEqual([
      "Show Notes",
      "Episode Guide",
      "Deep Read",
    ]);

    // Switch to Episode Guide.
    (tabs[1] as HTMLButtonElement).click();
    const guidePills = Array.from(
      document.querySelectorAll(".podcast-ts-pill"),
    );
    expect(guidePills.map((p) => p.textContent)).toEqual(["14:20", "38:12"]);

    // Tap 14:20 -> seeks to 860s.
    (guidePills[0] as HTMLButtonElement).click();
    await flushMicrotasks(40);
    expect(audio.currentTime).toBe(860);

    // Switch to Deep Read and tap 1:05:10 -> seeks to 3910s.
    const deepTab = document.querySelector(
      '.podcast-study-tab[data-podcast-tab="deep-read"]',
    ) as HTMLButtonElement;
    deepTab.click();
    const deepPill = document.querySelector(
      ".podcast-ts-pill",
    ) as HTMLButtonElement;
    expect(deepPill?.textContent).toBe("1:05:10");
    deepPill.click();
    await flushMicrotasks(40);
    expect(audio.currentTime).toBe(3910);
  });

  it("resumes from synced server position, throttles timeupdate PUTs to 10s, and flushes on pause and pagehide", async () => {
    const { audio, putCalls, setAudioTime } = await bootMobilePodcastApp({
      articleId: 101,
      positionSecs: 2292,
      durationSecs: 8045,
      updatedAt: Date.now() + 5000,
    });

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(30);

    // Elapsed display reflects synced server position 38:12 (2292s).
    const elapsed = document.querySelector(".podcast-time-elapsed");
    expect(elapsed?.textContent).toBe("38:12");

    // Start playback and simulate rapid timeupdates within 10s -> at most 1 PUT.
    (document.querySelector(".podcast-play-btn") as HTMLButtonElement).click();
    await flushMicrotasks(40);
    const initialPuts = putCalls.length;

    setAudioTime(2295);
    audio.dispatchEvent(new Event("timeupdate"));
    setAudioTime(2298);
    audio.dispatchEvent(new Event("timeupdate"));
    setAudioTime(2300);
    audio.dispatchEvent(new Event("timeupdate"));
    expect(putCalls.length - initialPuts).toBe(1);

    // Pause triggers immediate flush.
    const beforePausePuts = putCalls.length;
    setAudioTime(2305);
    audio.pause();
    expect(putCalls.length).toBe(beforePausePuts + 1);
    expect(putCalls[putCalls.length - 1].body.positionSecs).toBe(2305);

    // pagehide triggers immediate keepalive flush.
    const beforeHidePuts = putCalls.length;
    setAudioTime(2310);
    audio.dispatchEvent(new Event("timeupdate"));
    window.dispatchEvent(new Event("pagehide"));
    expect(putCalls.length).toBe(beforeHidePuts + 1);
    expect(putCalls[putCalls.length - 1].keepalive).toBe(true);
  });

  it("shows an inline error bar with Retry when audio fails to load", async () => {
    const { audio } = await bootMobilePodcastApp();

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    (document.querySelector(".podcast-play-btn") as HTMLButtonElement).click();
    await flushMicrotasks(40);

    audio.dispatchEvent(new Event("error"));
    const errBar = document.querySelector(".podcast-error-bar") as HTMLElement;
    expect(errBar.classList.contains("hidden")).toBe(false);

    // Clicking Retry reloads and clears the error.
    (document.querySelector(".podcast-retry-btn") as HTMLButtonElement).click();
    await flushMicrotasks(40);
    expect(errBar.classList.contains("hidden")).toBe(true);
  });

  it("ignores horizontal swipes starting on .podcast-scrubber so scrubbing never triggers adjacent article navigation", async () => {
    await bootMobilePodcastApp();

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    const scrubber = document.querySelector(
      ".podcast-scrubber",
    ) as HTMLInputElement;
    expect(scrubber).not.toBeNull();

    const startEv = new Event("touchstart", { bubbles: true });
    Object.defineProperty(startEv, "touches", {
      value: [{ clientX: 260, clientY: 120 }],
    });
    const endEv = new Event("touchend", { bubbles: true });
    Object.defineProperty(endEv, "changedTouches", {
      value: [{ clientX: 120, clientY: 120 }],
    });

    scrubber.dispatchEvent(startEv);
    scrubber.dispatchEvent(endEv);
    await flushMicrotasks(30);

    // Still on episode 101, not navigated to episode 102.
    expect(document.querySelector(".reader-title")?.textContent).toContain(
      "TSMC",
    );
  });

  it("prevents timeupdate from overwriting scrubber DOM while actively dragging and resumes on release", async () => {
    const { audio, setAudioTime } = await bootMobilePodcastApp();

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    (document.querySelector(".podcast-play-btn") as HTMLButtonElement).click();
    await flushMicrotasks(40);

    const scrubber = document.querySelector(
      ".podcast-scrubber",
    ) as HTMLInputElement;
    const elapsedEl = document.querySelector(
      ".podcast-time-elapsed",
    ) as HTMLElement;

    // Begin dragging scrubber to 1200s (20:00).
    scrubber.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    scrubber.value = "1200";
    scrubber.dispatchEvent(new Event("input", { bubbles: true }));
    expect(elapsedEl.textContent).toBe("20:00");

    // Incoming timeupdate at 45s must NOT overwrite scrubber value or elapsed clock.
    setAudioTime(45);
    audio.dispatchEvent(new Event("timeupdate"));
    expect(scrubber.value).toBe("1200");
    expect(elapsedEl.textContent).toBe("20:00");

    // Release via change commits seek and resumes normal timeupdate updates.
    scrubber.dispatchEvent(new Event("change", { bubbles: true }));
    expect(audio.currentTime).toBe(1200);

    setAudioTime(1210);
    audio.dispatchEvent(new Event("timeupdate"));
    expect(scrubber.value).toBe("1210");
    expect(elapsedEl.textContent).toBe("20:10");
  });

  it("layers .podcast-mini-player below .drawer-backdrop and .drawer in styles.css", () => {
    const miniMatch = STYLES_CSS.match(
      /(?:^|\n)\.podcast-mini-player\s*\{[^}]*z-index:\s*(\d+)/,
    );
    const backdropMatch = STYLES_CSS.match(
      /(?:^|\n)\.drawer-backdrop\s*\{[^}]*z-index:\s*(\d+)/,
    );
    const drawerMatch = STYLES_CSS.match(
      /(?:^|\n)\.drawer\s*\{[^}]*z-index:\s*(\d+)/,
    );

    expect(miniMatch).not.toBeNull();
    expect(backdropMatch).not.toBeNull();
    expect(drawerMatch).not.toBeNull();

    const miniZ = Number(miniMatch?.[1]);
    const backdropZ = Number(backdropMatch?.[1]);
    const drawerZ = Number(drawerMatch?.[1]);
    expect(miniZ).toBe(15);
    expect(miniZ).toBeLessThan(backdropZ);
    expect(backdropZ).toBeLessThan(drawerZ);
  });

  it("updates mini-player visibility and .is-reader-active on Briefing return and reader load error while paused", async () => {
    const { audio, failArticleIds } = await bootMobilePodcastApp();

    // Play episode 101 then pause so podcastState.track remains loaded while paused.
    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);
    (document.querySelector(".podcast-play-btn") as HTMLButtonElement).click();
    await flushMicrotasks(40);
    audio.pause();
    await flushMicrotasks(20);

    const appShell = document.getElementById("app")!;
    const miniPlayer = document.getElementById("podcast-mini-player")!;

    // Open Briefing and jump to article 103 -> mini-player shows above reader bottom bar.
    (document.querySelector('[data-nav="briefing"]') as HTMLElement).click();
    await flushMicrotasks(40);
    (
      document.querySelector(
        '#briefing-content a[href="papr://article/103"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks(40);
    expect(appShell.classList.contains("is-reader-active")).toBe(true);
    expect(miniPlayer.classList.contains("hidden")).toBe(false);

    // Step back to Briefing via return pill -> .is-reader-active clears immediately.
    document.getElementById("reader-return-pill")?.click();
    await flushMicrotasks(30);
    expect(appShell.classList.contains("is-reader-active")).toBe(false);
    expect(miniPlayer.classList.contains("hidden")).toBe(false);

    // Return to article list, then open a failing article -> error view updates .is-reader-active.
    document.getElementById("briefing-back-btn")?.click();
    await flushMicrotasks(20);
    failArticleIds.add(103);
    (
      document.querySelector('.article-card[data-id="103"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);
    expect(
      document.getElementById("reader-view")?.classList.contains("active"),
    ).toBe(true);
    expect(appShell.classList.contains("is-reader-active")).toBe(true);
    expect(miniPlayer.classList.contains("hidden")).toBe(false);
  });

  it("marks playback sync status offline on failed PUT and flushes pending position on reconnectNow", async () => {
    const { audio, putCalls, setAudioTime, setFailPutPosition } =
      await bootMobilePodcastApp();

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);
    (document.querySelector(".podcast-play-btn") as HTMLButtonElement).click();
    await flushMicrotasks(40);

    // Simulate LAN disconnect during playback position sync.
    setFailPutPosition(true);
    setAudioTime(640);
    audio.pause();
    await flushMicrotasks(40);

    const syncEl = document.querySelector(
      ".podcast-sync-status",
    ) as HTMLElement;
    expect(syncEl.classList.contains("hidden")).toBe(false);
    expect(syncEl.textContent).toBe("Offline · Pending");

    // Recover LAN and trigger reconnectNow via browser online event.
    setFailPutPosition(false);
    const putsBeforeReconnect = putCalls.length;
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks(50);

    expect(putCalls.length).toBe(putsBeforeReconnect + 1);
    expect(putCalls[putCalls.length - 1].body.positionSecs).toBe(640);
    expect(syncEl.textContent).toBe("Synced");
  });

  it("preserves inline player, title, and cached show-notes DOM across study tab switches", async () => {
    await bootMobilePodcastApp();

    // Inject an inline highlight for episode 101 so we can verify <mark class="papr-hl"> survives tab round-trips.
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/articles/101/highlights") {
          return new Response(
            JSON.stringify([
              {
                id: 901,
                articleId: 101,
                quote: "foundry history",
                prefix: "covering ",
                suffix: ".",
                textOffset: 0,
                color: "yellow",
                note: "",
                createdAt: "2026-12-19T12:00:00Z",
              },
            ]),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return origFetch(input, init);
      }),
    );

    (
      document.querySelector('.article-card[data-id="101"]') as HTMLElement
    ).click();
    await flushMicrotasks(40);

    const initialPlayer = document.getElementById("podcast-inline-player");
    const initialTitle = document.querySelector(".reader-title");
    const initialContent = document.querySelector(".reader-content");
    const initialMark = document.querySelector("mark.papr-hl");
    expect(initialPlayer).toBeTruthy();
    expect(initialTitle).toBeTruthy();
    expect(initialContent).toBeTruthy();
    expect(initialMark).toBeTruthy();

    // Switch to Episode Guide -> player and title stay identical; only Episode Guide pills mounted.
    const guideTab = document.querySelector(
      '.podcast-study-tab[data-podcast-tab="episode-guide"]',
    ) as HTMLButtonElement;
    guideTab.click();
    expect(document.getElementById("podcast-inline-player")).toBe(
      initialPlayer,
    );
    expect(document.querySelector(".reader-title")).toBe(initialTitle);
    expect(document.querySelector(".reader-content")).toBeNull();
    expect(guideTab.classList.contains("is-active")).toBe(true);
    expect(guideTab.getAttribute("aria-selected")).toBe("true");
    const guidePanel = document.querySelector(
      '.podcast-study-body[data-study-panel="episode-guide"]',
    );
    expect(guidePanel).toBeTruthy();
    expect(
      Array.from(document.querySelectorAll(".podcast-ts-pill")).map(
        (p) => p.textContent,
      ),
    ).toEqual(["14:20", "38:12"]);

    // Switch to Deep Read -> player and title stay identical; only Deep Read pills mounted.
    const deepTab = document.querySelector(
      '.podcast-study-tab[data-podcast-tab="deep-read"]',
    ) as HTMLButtonElement;
    deepTab.click();
    expect(document.getElementById("podcast-inline-player")).toBe(
      initialPlayer,
    );
    expect(document.querySelector(".reader-title")).toBe(initialTitle);
    expect(
      document.querySelector(
        '.podcast-study-body[data-study-panel="episode-guide"]',
      ),
    ).toBeNull();
    expect(
      Array.from(document.querySelectorAll(".podcast-ts-pill")).map(
        (p) => p.textContent,
      ),
    ).toEqual(["1:05:10"]);

    // Switch back to Show Notes -> cached .reader-content and mark.papr-hl nodes are restored verbatim.
    const notesTab = document.querySelector(
      '.podcast-study-tab[data-podcast-tab="show-notes"]',
    ) as HTMLButtonElement;
    notesTab.click();
    expect(document.getElementById("podcast-inline-player")).toBe(
      initialPlayer,
    );
    expect(document.querySelector(".reader-title")).toBe(initialTitle);
    expect(document.querySelector(".reader-content")).toBe(initialContent);
    expect(document.querySelector("mark.papr-hl")).toBe(initialMark);

    // Switch back to Episode Guide -> cached guide panel node is reused.
    guideTab.click();
    expect(
      document.querySelector(
        '.podcast-study-body[data-study-panel="episode-guide"]',
      ),
    ).toBe(guidePanel);
  });
});

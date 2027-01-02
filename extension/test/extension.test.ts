// @vitest-environment jsdom
/**
 * Integration tests for the Papr MV3 browser extension:
 * - manifest zero-permission guardrail & default_locale
 * - _locales/{en,zh_CN,ja}/messages.json key parity
 * - background.js unconditional badge clearing on loading & localized tooltips
 * - content.js SPA route invalidation & Mastodon signal forwarding
 * - popup.js hidden-iframe protocol handoff, 2.5s button reset, Copy URL, i18n
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const EXT_DIR = path.resolve(import.meta.dirname, "..");

type LocaleEntry = {
  message: string;
  placeholders?: Record<string, { content: string }>;
};

function loadLocale(locale: string): Record<string, LocaleEntry> {
  const file = path.join(EXT_DIR, "_locales", locale, "messages.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function makeI18nMock(locale: string) {
  const messages = loadLocale(locale);
  return {
    getMessage: vi.fn((key: string, substitutions?: string | string[]) => {
      const entry = messages[key];
      if (!entry) return "";
      let text = entry.message;
      const subs = Array.isArray(substitutions)
        ? substitutions
        : substitutions !== undefined
          ? [substitutions]
          : [];
      if (entry.placeholders) {
        for (const [name, def] of Object.entries(entry.placeholders)) {
          const match = /^\$(\d+)$/.exec(def.content);
          if (match) {
            const idx = Number(match[1]) - 1;
            const replacement = subs[idx] ?? "";
            text = text.replace(
              new RegExp(`\\$${name.toUpperCase()}\\$`, "g"),
              replacement,
            );
          }
        }
      }
      return text;
    }),
  };
}

describe("manifest.json & MV3 locales", () => {
  it("keeps permissions and host_permissions empty and sets default_locale to en", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"),
    );
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.default_locale).toBe("en");
    expect(manifest.permissions ?? []).toEqual([]);
    expect(manifest.host_permissions ?? []).toEqual([]);
    expect(manifest.browser_specific_settings?.gecko?.id).toBeTruthy();
  });

  it("ships matching message keys across en, zh_CN, and ja locales", () => {
    const en = loadLocale("en");
    const zh = loadLocale("zh_CN");
    const ja = loadLocale("ja");
    const enKeys = Object.keys(en).sort();
    expect(Object.keys(zh).sort()).toEqual(enKeys);
    expect(Object.keys(ja).sort()).toEqual(enKeys);
    for (const key of enKeys) {
      expect(en[key].message.trim().length).toBeGreaterThan(0);
      expect(zh[key].message.trim().length).toBeGreaterThan(0);
      expect(ja[key].message.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("background.js", () => {
  it("clears the badge unconditionally on status === 'loading' without changeInfo.url", () => {
    let onUpdatedCb:
      | ((tabId: number, changeInfo: { status?: string; url?: string }) => void)
      | undefined;
    let onMessageCb:
      | ((
          msg: { type: string; count?: number },
          sender: { tab?: { id: number } },
        ) => void)
      | undefined;

    const chromeMock = {
      i18n: makeI18nMock("en"),
      action: {
        setBadgeText: vi.fn(),
        setBadgeBackgroundColor: vi.fn(),
        setBadgeTextColor: vi.fn(),
        setTitle: vi.fn(),
      },
      runtime: {
        onMessage: {
          addListener: vi.fn((cb) => {
            onMessageCb = cb;
          }),
        },
      },
      tabs: {
        onUpdated: {
          addListener: vi.fn((cb) => {
            onUpdatedCb = cb;
          }),
        },
      },
    };

    const code = fs.readFileSync(
      path.join(EXT_DIR, "src/background.js"),
      "utf8",
    );
    vm.runInNewContext(code, { chrome: chromeMock });

    expect(onMessageCb).toBeTypeOf("function");
    expect(onUpdatedCb).toBeTypeOf("function");

    // Content script reports 2 feeds.
    onMessageCb?.({ type: "feeds-detected", count: 2 }, { tab: { id: 7 } });
    expect(chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({
      tabId: 7,
      text: "2",
    });
    expect(chromeMock.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({
      tabId: 7,
      color: "#A94A2B",
    });
    expect(chromeMock.action.setTitle).toHaveBeenLastCalledWith({
      tabId: 7,
      title: "2 feeds found — open Papr",
    });

    // Cross-document navigation in zero-permission MV3 omits changeInfo.url.
    onUpdatedCb?.(7, { status: "loading" });
    expect(chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({
      tabId: 7,
      text: "",
    });
    expect(chromeMock.action.setTitle).toHaveBeenLastCalledWith({
      tabId: 7,
      title: "Papr — no feeds on this page",
    });
  });

  it("localizes toolbar tooltips for ja locale", () => {
    let onMessageCb:
      | ((
          msg: { type: string; count?: number },
          sender: { tab?: { id: number } },
        ) => void)
      | undefined;

    const chromeMock = {
      i18n: makeI18nMock("ja"),
      action: {
        setBadgeText: vi.fn(),
        setBadgeBackgroundColor: vi.fn(),
        setBadgeTextColor: vi.fn(),
        setTitle: vi.fn(),
      },
      runtime: {
        onMessage: {
          addListener: vi.fn((cb) => {
            onMessageCb = cb;
          }),
        },
      },
      tabs: {
        onUpdated: { addListener: vi.fn() },
      },
    };

    const code = fs.readFileSync(
      path.join(EXT_DIR, "src/background.js"),
      "utf8",
    );
    vm.runInNewContext(code, { chrome: chromeMock });

    onMessageCb?.({ type: "feeds-detected", count: 1 }, { tab: { id: 3 } });
    expect(chromeMock.action.setTitle).toHaveBeenLastCalledWith({
      tabId: 3,
      title: "1 件のフィードを検出 — Papr を開く",
    });
  });
});

describe("content.js", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("invalidates memoized cache on SPA route events and re-reports", () => {
    const sendMessage = vi.fn();
    let onMessageCb:
      | ((
          msg: { type: string },
          sender: unknown,
          sendResponse: (resp: unknown) => void,
        ) => void)
      | undefined;

    const navTarget = new EventTarget();
    const detectCode = fs.readFileSync(
      path.join(EXT_DIR, "src/detect.js"),
      "utf8",
    );
    const contentCode = fs.readFileSync(
      path.join(EXT_DIR, "src/content.js"),
      "utf8",
    );

    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;
    const prevNavigation = (window as unknown as Record<string, unknown>)
      .navigation;

    try {
      window.history.replaceState({}, "", "/");
      document.head.innerHTML =
        '<link rel="alternate" type="application/rss+xml" href="/feed.xml" title="Blog">';

      g.chrome = {
        runtime: {
          sendMessage,
          onMessage: {
            addListener: (cb: typeof onMessageCb) => {
              onMessageCb = cb;
            },
          },
        },
      };
      (window as unknown as Record<string, unknown>).navigation = navTarget;

      // Load detect.js and content.js into the jsdom window
      vm.runInThisContext(detectCode);
      vm.runInThisContext(contentCode);

      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenLastCalledWith({
        type: "feeds-detected",
        count: 1,
      });

      // Simulate SPA navigation clearing the feed link via popstate
      document.head.innerHTML = "";
      window.history.pushState({}, "", "/about");
      window.dispatchEvent(new PopStateEvent("popstate"));
      vi.advanceTimersByTime(350);

      expect(sendMessage).toHaveBeenLastCalledWith({
        type: "feeds-detected",
        count: 0,
      });

      // Simulate YouTube SPA transition (`yt-navigate-finish`)
      document.head.innerHTML =
        '<link rel="alternate" type="application/atom+xml" href="/atom.xml" title="Atom">';
      window.dispatchEvent(new Event("yt-navigate-finish"));
      vi.advanceTimersByTime(350);

      expect(sendMessage).toHaveBeenLastCalledWith({
        type: "feeds-detected",
        count: 1,
      });

      // Simulate Navigation API `navigatesuccess`
      document.head.innerHTML = "";
      navTarget.dispatchEvent(new Event("navigatesuccess"));
      vi.advanceTimersByTime(350);

      expect(sendMessage).toHaveBeenLastCalledWith({
        type: "feeds-detected",
        count: 0,
      });

      // Verify popup `get-feeds` returns current state
      const respond = vi.fn();
      onMessageCb?.({ type: "get-feeds" }, {}, respond);
      expect(respond).toHaveBeenCalledWith({
        feeds: [],
        pageUrl: window.location.href,
      });

      // Cleanup listeners on pagehide
      window.dispatchEvent(new Event("pagehide"));
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
      (window as unknown as Record<string, unknown>).navigation =
        prevNavigation;
    }
  });

  it("resolves live YouTube channel after yt-navigate-finish instead of stale SSR outerHTML", () => {
    const sendMessage = vi.fn();
    let onMessageCb:
      | ((
          msg: { type: string },
          sender: unknown,
          sendResponse: (resp: unknown) => void,
        ) => void)
      | undefined;

    const detectCode = fs.readFileSync(
      path.join(EXT_DIR, "src/detect.js"),
      "utf8",
    );
    const contentCode = fs.readFileSync(
      path.join(EXT_DIR, "src/content.js"),
      "utf8",
    );

    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;
    const prevUrl = window.location.href;
    const oldId = "UCXuqSBlHAE6Xw-yeJA0Tunw";
    const newId = "UCHnyfMqiRRG1u-2MsSQLbXA";

    try {
      // Simulate YouTube host via jsdom URL rewrite (same origin workaround via location mock on PaprDetect)
      document.head.innerHTML = `<script>var ytInitialData={"channelId":"${oldId}"};</script>`;
      document.body.innerHTML = "";

      g.chrome = {
        runtime: {
          sendMessage,
          onMessage: {
            addListener: (cb: typeof onMessageCb) => {
              onMessageCb = cb;
            },
          },
        },
      };

      vm.runInThisContext(detectCode);
      const api = g.PaprDetect as {
        isYoutubeHost: (host: string) => boolean;
        detectFeeds: (input: Record<string, unknown>) => unknown[];
      };
      // Force YouTube host & URL matching in jsdom (which defaults to https://example.com)
      const origDetectFeeds = api.detectFeeds;
      let virtualUrl = "https://www.youtube.com/@oldchannel";
      api.isYoutubeHost = () => true;
      api.detectFeeds = (input: Record<string, unknown>) =>
        origDetectFeeds({ ...input, pageUrl: virtualUrl });

      vm.runInThisContext(contentCode);

      // Cold load falls back to SSR script when no live DOM channel exists.
      const resp1 = vi.fn();
      onMessageCb?.({ type: "get-feeds" }, {}, resp1);
      expect(resp1).toHaveBeenCalledWith(
        expect.objectContaining({
          feeds: [
            expect.objectContaining({
              feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${oldId}`,
            }),
          ],
        }),
      );

      // SPA navigation via yt-navigate-finish: stale SSR script stays in <head>,
      // while live DOM now points to the new channel.
      virtualUrl = "https://www.youtube.com/watch?v=newVideo123";
      document.body.innerHTML = `<ytd-watch-flexy><ytd-video-owner-renderer><a href="/channel/${newId}">Veritasium</a></ytd-video-owner-renderer></ytd-watch-flexy>`;
      window.dispatchEvent(new Event("yt-navigate-finish"));
      vi.advanceTimersByTime(350);

      const resp2 = vi.fn();
      onMessageCb?.({ type: "get-feeds" }, {}, resp2);
      expect(resp2).toHaveBeenCalledWith(
        expect.objectContaining({
          feeds: [
            expect.objectContaining({
              feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${newId}`,
            }),
          ],
        }),
      );

      // Subsequent SPA navigation to a route with no live DOM channel must NOT
      // fall back to stale SSR outerHTML.
      virtualUrl = "https://www.youtube.com/@unknownchannel";
      document.body.innerHTML = "";
      window.dispatchEvent(new Event("yt-navigate-finish"));
      vi.advanceTimersByTime(350);

      const resp3 = vi.fn();
      onMessageCb?.({ type: "get-feeds" }, {}, resp3);
      expect(resp3).toHaveBeenCalledWith(
        expect.objectContaining({
          feeds: [],
        }),
      );

      window.dispatchEvent(new Event("pagehide"));
    } finally {
      window.history.replaceState({}, "", prevUrl);
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });
});

describe("popup.js", () => {
  let domReadyListeners: EventListenerOrEventListenerObject[] = [];
  let origDocAddEventListener: typeof document.addEventListener;

  beforeEach(() => {
    vi.useFakeTimers();
    const html = fs.readFileSync(path.join(EXT_DIR, "popup.html"), "utf8");
    document.documentElement.innerHTML = html;
    domReadyListeners = [];
    origDocAddEventListener = document.addEventListener.bind(document);
    vi.spyOn(document, "addEventListener").mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (type === "DOMContentLoaded") {
          domReadyListeners.push(listener);
        }
        origDocAddEventListener(type, listener, options);
      },
    );
  });

  afterEach(() => {
    for (const listener of domReadyListeners) {
      document.removeEventListener("DOMContentLoaded", listener);
    }
    domReadyListeners = [];
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hands off via hidden iframe (no chrome.tabs.create), resets after 2.5s, copies URL, and localizes", async () => {
    const tabsCreate = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const feeds = [
      {
        title: "Veritasium",
        feedUrl:
          "https://www.youtube.com/feeds/videos.xml?channel_id=UCHnyfMqiRRG1u-2MsSQLbXA",
        kind: "youtube",
      },
      {
        title: "Stratechery",
        feedUrl: "https://stratechery.com/feed/",
        kind: "declared",
      },
    ];

    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
      g.chrome = {
        i18n: makeI18nMock("zh_CN"),
        runtime: {},
        tabs: {
          create: tabsCreate,
          query: (_q: unknown, cb: (tabs: Array<{ id: number }>) => void) =>
            cb([{ id: 1 }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp: { feeds: typeof feeds }) => void,
          ) => cb({ feeds }),
        },
      };

      const detectCode = fs.readFileSync(
        path.join(EXT_DIR, "src/detect.js"),
        "utf8",
      );
      const popupCode = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8");
      vm.runInThisContext(detectCode);
      vm.runInThisContext(popupCode);
      document.dispatchEvent(new Event("DOMContentLoaded"));

      // Localized zh_CN header subtitle
      expect(document.getElementById("subtitle")?.textContent).toBe(
        "此页面有 2 个订阅源",
      );

      const subBtns =
        document.querySelectorAll<HTMLButtonElement>("button.sub");
      const copyBtns =
        document.querySelectorAll<HTMLButtonElement>("button.copy");
      expect(subBtns).toHaveLength(2);
      expect(copyBtns).toHaveLength(2);
      expect(subBtns[0].textContent).toBe("在 Papr 中订阅");
      expect(copyBtns[0].textContent).toBe("复制链接");

      // Click Subscribe — uses hidden iframe, NOT chrome.tabs.create
      subBtns[0].focus();
      subBtns[0].click();
      expect(tabsCreate).not.toHaveBeenCalled();
      const iframe = document.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("src")).toBe(
        `papr://subscribe?url=${encodeURIComponent(feeds[0].feedUrl)}`,
      );
      expect(subBtns[0].disabled).toBe(false);
      expect(subBtns[0].getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(subBtns[0]);
      expect(subBtns[0].classList.contains("is-sent")).toBe(true);
      expect(subBtns[0].textContent).toContain("已发送");

      // Hidden iframe cleans up after 1s; button resets after 2.5s
      vi.advanceTimersByTime(1000);
      expect(document.querySelector("iframe")).toBeNull();
      expect(subBtns[0].getAttribute("aria-disabled")).toBe("true");

      vi.advanceTimersByTime(1500);
      expect(subBtns[0].hasAttribute("aria-disabled")).toBe(false);
      expect(subBtns[0].classList.contains("is-sent")).toBe(false);
      expect(subBtns[0].textContent).toBe("在 Papr 中订阅");

      // Click Copy URL — writes exact feedUrl and shows temporary Copied label
      const copyStatus = document.getElementById("copy-status");
      copyBtns[1].click();
      await vi.advanceTimersByTimeAsync(0);
      expect(writeText).toHaveBeenCalledWith("https://stratechery.com/feed/");
      expect(copyBtns[1].textContent).toBe("已复制");
      expect(copyStatus?.textContent).toBe("已复制: Stratechery");

      vi.advanceTimersByTime(1500);
      expect(copyBtns[1].textContent).toBe("复制链接");
      expect(copyStatus?.textContent).toBe("");

      // Protocol handoff displays accessible localized guidance
      const handoffHint = document.getElementById("handoff-hint");
      expect(handoffHint?.hidden).toBe(false);
      expect(handoffHint?.getAttribute("aria-live")).toBe("polite");
      expect(handoffHint?.textContent).toBe(
        loadLocale("zh_CN").subscribeHandoffHint.message,
      );
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it("shows reload prompt and invokes chrome.tabs.reload on normal http/https tabs when sendMessage fails", () => {
    const reload = vi.fn();
    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    try {
      g.chrome = {
        i18n: makeI18nMock("en"),
        runtime: { lastError: { message: "Receiving end does not exist." } },
        tabs: {
          reload,
          query: (
            _q: unknown,
            cb: (tabs: Array<{ id: number; url?: string }>) => void,
          ) => cb([{ id: 42, url: "https://blog.example.com/posts/1" }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp?: unknown) => void,
          ) => cb(undefined),
        },
      };

      const detectCode = fs.readFileSync(
        path.join(EXT_DIR, "src/detect.js"),
        "utf8",
      );
      const popupCode = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8");
      vm.runInThisContext(detectCode);
      vm.runInThisContext(popupCode);
      document.dispatchEvent(new Event("DOMContentLoaded"));

      const empty = document.getElementById("empty") as HTMLElement;
      const reloadBtn = document.getElementById(
        "reload-btn",
      ) as HTMLButtonElement;
      expect(empty.hidden).toBe(false);
      expect(empty.dataset.state).toBe("reload");
      expect(document.getElementById("subtitle")?.textContent).toBe(
        loadLocale("en").popupReloadSubtitle.message,
      );
      expect(document.getElementById("empty-text")?.textContent).toBe(
        loadLocale("en").popupReload.message,
      );
      expect(reloadBtn.hidden).toBe(false);

      reloadBtn.click();
      expect(reload).toHaveBeenCalledWith(42, {}, expect.any(Function));
      expect(reloadBtn.disabled).toBe(true);
      expect(reloadBtn.textContent).toBe(
        loadLocale("en").popupReloading.message,
      );
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it.each([
    "chrome://extensions",
    "about:blank",
    "https://chromewebstore.google.com/detail/papr/abc",
  ])(
    "shows restricted state without reload button when sendMessage fails on %s",
    (tabUrl) => {
      const g = globalThis as Record<string, unknown>;
      const prevChrome = g.chrome;
      const prevDetect = g.PaprDetect;

      try {
        g.chrome = {
          i18n: makeI18nMock("en"),
          runtime: { lastError: { message: "Cannot access contents of url" } },
          tabs: {
            query: (
              _q: unknown,
              cb: (tabs: Array<{ id: number; url?: string }>) => void,
            ) => cb([{ id: 7, url: tabUrl }]),
            sendMessage: (
              _id: number,
              _msg: unknown,
              cb: (resp?: unknown) => void,
            ) => cb(undefined),
          },
        };

        const detectCode = fs.readFileSync(
          path.join(EXT_DIR, "src/detect.js"),
          "utf8",
        );
        const popupCode = fs.readFileSync(
          path.join(EXT_DIR, "popup.js"),
          "utf8",
        );
        vm.runInThisContext(detectCode);
        vm.runInThisContext(popupCode);
        document.dispatchEvent(new Event("DOMContentLoaded"));

        const empty = document.getElementById("empty") as HTMLElement;
        const reloadBtn = document.getElementById(
          "reload-btn",
        ) as HTMLButtonElement;
        expect(empty.hidden).toBe(false);
        expect(empty.dataset.state).toBe("restricted");
        expect(document.getElementById("subtitle")?.textContent).toBe(
          loadLocale("en").popupRestrictedSubtitle.message,
        );
        expect(document.getElementById("empty-text")?.textContent).toBe(
          loadLocale("en").popupRestricted.message,
        );
        expect(reloadBtn.hidden).toBe(true);
      } finally {
        g.chrome = prevChrome;
        g.PaprDetect = prevDetect;
      }
    },
  );

  it("shows honest unknown state with reload button when tab.url is omitted under zero-permission MV3", () => {
    const reload = vi.fn();
    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    try {
      g.chrome = {
        i18n: makeI18nMock("en"),
        runtime: { lastError: { message: "Receiving end does not exist." } },
        tabs: {
          reload,
          query: (
            _q: unknown,
            cb: (tabs: Array<{ id: number; url?: string }>) => void,
          ) => cb([{ id: 17 }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp?: unknown) => void,
          ) => cb(undefined),
        },
      };

      const detectCode = fs.readFileSync(
        path.join(EXT_DIR, "src/detect.js"),
        "utf8",
      );
      const popupCode = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8");
      vm.runInThisContext(detectCode);
      vm.runInThisContext(popupCode);
      document.dispatchEvent(new Event("DOMContentLoaded"));

      const empty = document.getElementById("empty") as HTMLElement;
      const reloadBtn = document.getElementById(
        "reload-btn",
      ) as HTMLButtonElement;
      expect(empty.hidden).toBe(false);
      expect(empty.dataset.state).toBe("unknown");
      expect(document.getElementById("subtitle")?.textContent).toBe(
        loadLocale("en").popupUnavailableSubtitle.message,
      );
      expect(document.getElementById("empty-text")?.textContent).toBe(
        loadLocale("en").popupUnavailable.message,
      );
      expect(reloadBtn.hidden).toBe(false);

      reloadBtn.click();
      expect(reload).toHaveBeenCalledWith(17, {}, expect.any(Function));
      expect(reloadBtn.disabled).toBe(true);
      expect(reloadBtn.textContent).toBe(
        loadLocale("en").popupReloading.message,
      );
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it("shows real empty state when content script returns an empty feed list", () => {
    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    try {
      g.chrome = {
        i18n: makeI18nMock("en"),
        runtime: {},
        tabs: {
          query: (
            _q: unknown,
            cb: (tabs: Array<{ id: number; url?: string }>) => void,
          ) => cb([{ id: 9, url: "https://example.com/" }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp: { feeds: unknown[] }) => void,
          ) => cb({ feeds: [] }),
        },
      };

      const detectCode = fs.readFileSync(
        path.join(EXT_DIR, "src/detect.js"),
        "utf8",
      );
      const popupCode = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8");
      vm.runInThisContext(detectCode);
      vm.runInThisContext(popupCode);
      document.dispatchEvent(new Event("DOMContentLoaded"));

      const empty = document.getElementById("empty") as HTMLElement;
      const reloadBtn = document.getElementById(
        "reload-btn",
      ) as HTMLButtonElement;
      expect(empty.hidden).toBe(false);
      expect(empty.dataset.state).toBe("empty");
      expect(document.getElementById("subtitle")?.textContent).toBe(
        loadLocale("en").popupNoFeeds.message,
      );
      expect(document.getElementById("empty-text")?.textContent).toBe(
        loadLocale("en").popupEmpty.message,
      );
      expect(reloadBtn.hidden).toBe(true);
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it("shows transient error feedback and resets when copying URL fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard denied"));
    const prevExecCommand = (
      document as unknown as { execCommand?: (cmd: string) => boolean }
    ).execCommand;
    (
      document as unknown as { execCommand?: (cmd: string) => boolean }
    ).execCommand = vi.fn().mockReturnValue(false);

    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
      g.chrome = {
        i18n: makeI18nMock("ja"),
        runtime: {},
        tabs: {
          query: (_q: unknown, cb: (tabs: Array<{ id: number }>) => void) =>
            cb([{ id: 3 }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp: {
              feeds: Array<{ title: string; feedUrl: string; kind: string }>;
            }) => void,
          ) =>
            cb({
              feeds: [
                {
                  title: "Example Feed",
                  feedUrl: "https://example.com/rss.xml",
                  kind: "declared",
                },
              ],
            }),
        },
      };

      const detectCode = fs.readFileSync(
        path.join(EXT_DIR, "src/detect.js"),
        "utf8",
      );
      const popupCode = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8");
      vm.runInThisContext(detectCode);
      vm.runInThisContext(popupCode);
      document.dispatchEvent(new Event("DOMContentLoaded"));

      const copyBtn = document.querySelector<HTMLButtonElement>("button.copy");
      const copyStatus = document.getElementById("copy-status");
      expect(copyBtn).not.toBeNull();
      copyBtn?.click();
      await vi.advanceTimersByTimeAsync(0);

      expect(copyBtn?.textContent).toBe(loadLocale("ja").copyUrlFailed.message);
      expect(copyBtn?.classList.contains("is-error")).toBe(true);
      expect(copyStatus?.textContent).toBe(
        `${loadLocale("ja").copyUrlFailed.message}: Example Feed`,
      );

      vi.advanceTimersByTime(1500);
      expect(copyBtn?.textContent).toBe(loadLocale("ja").copyUrlButton.message);
      expect(copyBtn?.classList.contains("is-error")).toBe(false);
      expect(copyStatus?.textContent).toBe("");
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
      (
        document as unknown as { execCommand?: (cmd: string) => boolean }
      ).execCommand = prevExecCommand;
    }
  });

  it("auto-rescans and renders feeds after reload completes (including brief document_idle retry)", () => {
    const listeners = new Set<
      (
        tabId: number,
        changeInfo: { status?: string },
        tab?: { id: number; url?: string },
      ) => void
    >();
    const addListener = vi.fn((fn) => listeners.add(fn));
    const removeListener = vi.fn((fn) => listeners.delete(fn));
    let sendCount = 0;

    const runtime: { lastError?: { message: string } } = {
      lastError: { message: "Receiving end does not exist." },
    };
    const reload = vi.fn((_tabId: number, _opts: unknown, cb?: () => void) => {
      runtime.lastError = undefined;
      cb?.();
    });

    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    try {
      g.chrome = {
        i18n: makeI18nMock("en"),
        runtime,
        tabs: {
          reload,
          onUpdated: { addListener, removeListener },
          query: (
            _q: unknown,
            cb: (tabs: Array<{ id: number; url?: string }>) => void,
          ) => cb([{ id: 42, url: "https://blog.example.com/" }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp?: {
              feeds: Array<{ title: string; feedUrl: string; kind: string }>;
            }) => void,
          ) => {
            sendCount += 1;
            // First call (initial open) and second call (immediate post-complete) fail;
            // third call (retry) succeeds once content script attaches at document_idle.
            if (sendCount < 3) {
              runtime.lastError = { message: "Receiving end does not exist." };
              cb(undefined);
              return;
            }
            runtime.lastError = undefined;
            cb({
              feeds: [
                {
                  title: "Blog RSS",
                  feedUrl: "https://blog.example.com/feed.xml",
                  kind: "declared",
                },
              ],
            });
          },
        },
      };

      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "src/detect.js"), "utf8"),
      );
      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8"),
      );
      document.dispatchEvent(new Event("DOMContentLoaded"));

      const reloadBtn = document.getElementById(
        "reload-btn",
      ) as HTMLButtonElement;
      reloadBtn.click();
      expect(addListener).toHaveBeenCalledTimes(1);

      // Ignore loading status and other tabs.
      for (const fn of [...listeners]) {
        fn(99, { status: "complete" }, { id: 99 });
        fn(42, { status: "loading" }, { id: 42 });
      }
      expect(removeListener).not.toHaveBeenCalled();

      // Target tab completes -> listener removed and rescan triggered.
      for (const fn of [...listeners]) {
        fn(
          42,
          { status: "complete" },
          { id: 42, url: "https://blog.example.com/" },
        );
      }
      expect(removeListener).toHaveBeenCalledTimes(1);

      // Advance retry timer for document_idle readiness.
      vi.advanceTimersByTime(250);
      expect(document.getElementById("empty")?.hidden).toBe(true);
      expect(document.querySelectorAll("#feeds li")).toHaveLength(1);
      expect(document.querySelector("#feeds .title")?.textContent).toBe(
        "Blog RSS",
      );
    } finally {
      window.dispatchEvent(new Event("unload"));
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it("recovers reload button when chrome.tabs.reload reports lastError or times out", () => {
    const removeListener = vi.fn();
    const addListener = vi.fn();
    const runtime: { lastError?: { message: string } } = {
      lastError: { message: "Receiving end does not exist." },
    };
    let shouldFailCallback = true;
    const reload = vi.fn((_tabId: number, _opts: unknown, cb?: () => void) => {
      if (shouldFailCallback) {
        runtime.lastError = { message: "Cannot reload restricted tab" };
        cb?.();
      }
    });

    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    try {
      g.chrome = {
        i18n: makeI18nMock("en"),
        runtime,
        tabs: {
          reload,
          onUpdated: { addListener, removeListener },
          query: (_q: unknown, cb: (tabs: Array<{ id: number }>) => void) =>
            cb([{ id: 17 }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp?: unknown) => void,
          ) => cb(undefined),
        },
      };

      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "src/detect.js"), "utf8"),
      );
      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8"),
      );
      document.dispatchEvent(new Event("DOMContentLoaded"));

      const reloadBtn = document.getElementById(
        "reload-btn",
      ) as HTMLButtonElement;

      // Case 1: chrome.runtime.lastError in reload callback -> recovers immediately.
      reloadBtn.click();
      expect(removeListener).toHaveBeenCalledTimes(1);
      expect(reloadBtn.disabled).toBe(false);
      expect(reloadBtn.textContent).toBe(
        loadLocale("en").popupReloadButton.message,
      );

      // Case 2: reload never completes -> 8000ms timeout cleans up and restores button.
      shouldFailCallback = false;
      runtime.lastError = undefined;
      reloadBtn.click();
      expect(reloadBtn.disabled).toBe(true);
      expect(reloadBtn.textContent).toBe(
        loadLocale("en").popupReloading.message,
      );

      vi.advanceTimersByTime(8000);
      expect(removeListener).toHaveBeenCalledTimes(2);
      expect(reloadBtn.disabled).toBe(false);
      expect(reloadBtn.textContent).toBe(
        loadLocale("en").popupReloadButton.message,
      );
    } finally {
      window.dispatchEvent(new Event("unload"));
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it("marks #subtitle as a polite live region and propagates BCP 47 lang to documentElement", () => {
    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    try {
      const detectCode = fs.readFileSync(
        path.join(EXT_DIR, "src/detect.js"),
        "utf8",
      );
      const popupCode = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8");

      const subtitle = document.getElementById("subtitle");
      expect(subtitle?.getAttribute("role")).toBe("status");
      expect(subtitle?.getAttribute("aria-live")).toBe("polite");

      g.chrome = {
        i18n: {
          ...makeI18nMock("zh_CN"),
          getUILanguage: () => "zh_CN",
        },
        runtime: {},
        tabs: {
          query: (_q: unknown, cb: (tabs: Array<{ id: number }>) => void) =>
            cb([{ id: 1 }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp: { feeds: unknown[] }) => void,
          ) => cb({ feeds: [] }),
        },
      };

      vm.runInThisContext(detectCode);
      vm.runInThisContext(popupCode);
      document.dispatchEvent(new Event("DOMContentLoaded"));

      expect(document.documentElement.lang).toBe("zh-CN");
      expect(subtitle?.textContent).toBe(
        loadLocale("zh_CN").popupNoFeeds.message,
      );
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it("wraps main content in <main>, mounts a persistent polite copy status region, retains focus with aria-disabled cooldown, and distinguishes multi-feed button labels", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const feeds = [
      {
        title: "Blog A",
        feedUrl: "https://a.example.com/feed.xml",
        kind: "declared",
      },
      {
        title: "",
        feedUrl: "https://b.example.com/atom.xml",
        kind: "declared",
      },
    ];

    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
      // Landmark & persistent live region exist before DOMContentLoaded / user interaction.
      const main = document.querySelector("main");
      expect(main).not.toBeNull();
      expect(main?.contains(document.getElementById("feeds"))).toBe(true);
      expect(main?.contains(document.getElementById("handoff-hint"))).toBe(
        true,
      );
      expect(main?.contains(document.getElementById("empty"))).toBe(true);

      const copyStatus = document.getElementById("copy-status");
      expect(copyStatus).not.toBeNull();
      expect(copyStatus?.getAttribute("role")).toBe("status");
      expect(copyStatus?.getAttribute("aria-live")).toBe("polite");

      g.chrome = {
        i18n: makeI18nMock("en"),
        runtime: {},
        tabs: {
          query: (_q: unknown, cb: (tabs: Array<{ id: number }>) => void) =>
            cb([{ id: 5 }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp: { feeds: typeof feeds }) => void,
          ) => cb({ feeds }),
        },
      };

      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "src/detect.js"), "utf8"),
      );
      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8"),
      );
      document.dispatchEvent(new Event("DOMContentLoaded"));

      const subBtns =
        document.querySelectorAll<HTMLButtonElement>("button.sub");
      const copyBtns =
        document.querySelectorAll<HTMLButtonElement>("button.copy");
      expect(subBtns).toHaveLength(2);
      expect(copyBtns).toHaveLength(2);

      // Unique aria-labels including feed title or feedUrl fallback.
      expect(subBtns[0].getAttribute("aria-label")).toBe(
        "Subscribe in Papr: Blog A",
      );
      expect(subBtns[1].getAttribute("aria-label")).toBe(
        "Subscribe in Papr: https://b.example.com/atom.xml",
      );
      expect(copyBtns[0].getAttribute("aria-label")).toBe("Copy URL: Blog A");
      expect(copyBtns[1].getAttribute("aria-label")).toBe(
        "Copy URL: https://b.example.com/atom.xml",
      );
      expect(
        new Set(Array.from(subBtns).map((b) => b.getAttribute("aria-label")))
          .size,
      ).toBe(2);
      expect(
        new Set(Array.from(copyBtns).map((b) => b.getAttribute("aria-label")))
          .size,
      ).toBe(2);

      // Clicking subBtn retains focus, syncs aria-label with visible state, and blocks duplicate protocol handoffs during cooldown.
      subBtns[0].focus();
      expect(document.activeElement).toBe(subBtns[0]);
      subBtns[0].click();
      expect(document.activeElement).toBe(subBtns[0]);
      expect(subBtns[0].disabled).toBe(false);
      expect(subBtns[0].getAttribute("aria-disabled")).toBe("true");
      expect(subBtns[0].getAttribute("aria-label")).toBe("Sent: Blog A");
      expect(document.querySelectorAll("iframe")).toHaveLength(1);

      // Second click during cooldown is ignored (no second iframe launched).
      subBtns[0].click();
      expect(document.querySelectorAll("iframe")).toHaveLength(1);
      expect(document.activeElement).toBe(subBtns[0]);

      // After cooldown, aria-disabled is removed, aria-label restores, and clicking works again.
      vi.advanceTimersByTime(2500);
      expect(subBtns[0].hasAttribute("aria-disabled")).toBe(false);
      expect(subBtns[0].getAttribute("aria-label")).toBe(
        "Subscribe in Papr: Blog A",
      );
      subBtns[0].click();
      expect(subBtns[0].getAttribute("aria-label")).toBe("Sent: Blog A");
      expect(document.querySelectorAll("iframe")).toHaveLength(1);

      // Copy status announces success on the persistent live region without moving focus,
      // and keeps aria-label in sync with visible text before and after cooldown.
      copyBtns[0].focus();
      copyBtns[0].click();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(copyBtns[0]);
      expect(copyStatus?.textContent).toBe("Copied: Blog A");
      expect(copyBtns[0].getAttribute("aria-label")).toBe("Copied: Blog A");
      vi.advanceTimersByTime(1500);
      expect(copyBtns[0].getAttribute("aria-label")).toBe("Copy URL: Blog A");

      // Copy failure updates aria-label to match visible error label and restores after cooldown.
      const prevClipboard = navigator.clipboard;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () => Promise.reject(new Error("denied")),
        },
      });
      const prevExecCommand = document.execCommand;
      document.execCommand = () => false;
      try {
        copyBtns[0].click();
        await vi.advanceTimersByTimeAsync(0);
        expect(copyStatus?.textContent).toBe("Copy failed: Blog A");
        expect(copyBtns[0].getAttribute("aria-label")).toBe(
          "Copy failed: Blog A",
        );
        vi.advanceTimersByTime(1500);
        expect(copyBtns[0].getAttribute("aria-label")).toBe("Copy URL: Blog A");
      } finally {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: prevClipboard,
        });
        document.execCommand = prevExecCommand;
      }

      // Light & dark --accent-border tokens meet WCAG 2.2 SC 1.4.11 (>= 3:1).
      const popupHtml = fs.readFileSync(
        path.join(EXT_DIR, "popup.html"),
        "utf8",
      );
      expect(popupHtml).toContain(
        "--accent-border: oklch(0.53 0.13 38 / 0.80);",
      );
      expect(popupHtml).toContain(
        "--accent-border: oklch(0.74 0.13 45 / 0.70);",
      );
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it("renders clip-bar inside <main>, clips http(s) pages via papr://clip, and retains focus with aria-disabled cooldown", () => {
    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    try {
      const main = document.querySelector("main");
      const clipBar = document.getElementById("clip-bar") as HTMLElement;
      const clipBtn = document.getElementById("clip-btn") as HTMLButtonElement;
      expect(main?.contains(clipBar)).toBe(true);

      g.chrome = {
        i18n: makeI18nMock("en"),
        runtime: {},
        tabs: {
          query: (
            _q: unknown,
            cb: (tabs: Array<{ id: number; url: string }>) => void,
          ) => cb([{ id: 12, url: "https://example.com/article?id=7" }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp: { feeds: unknown[] }) => void,
          ) => cb({ feeds: [] }),
        },
      };

      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "src/detect.js"), "utf8"),
      );
      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8"),
      );
      document.dispatchEvent(new Event("DOMContentLoaded"));

      expect(clipBar.hidden).toBe(false);
      clipBtn.focus();
      clipBtn.click();
      expect(document.activeElement).toBe(clipBtn);
      expect(clipBtn.disabled).toBe(false);
      expect(clipBtn.getAttribute("aria-disabled")).toBe("true");
      expect(clipBtn.classList.contains("is-sent")).toBe(true);
      const iframes = document.querySelectorAll("iframe");
      expect(iframes).toHaveLength(1);
      expect(iframes[0].getAttribute("src")).toBe(
        `papr://clip?url=${encodeURIComponent("https://example.com/article?id=7")}`,
      );

      // Second click during cooldown is ignored.
      clipBtn.click();
      expect(document.querySelectorAll("iframe")).toHaveLength(1);

      // Resets after 2.5s.
      vi.advanceTimersByTime(2500);
      expect(clipBtn.hasAttribute("aria-disabled")).toBe(false);
      expect(clipBtn.classList.contains("is-sent")).toBe(false);
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it("shows clip-bar under zero-permission MV3 using resp.pageUrl when tab.url is omitted and displays clipHandoffHint", () => {
    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    try {
      for (const locale of ["en", "zh_CN", "ja"] as const) {
        document.documentElement.innerHTML = fs.readFileSync(
          path.join(EXT_DIR, "popup.html"),
          "utf8",
        );
        const clipBar = document.getElementById("clip-bar") as HTMLElement;
        const clipBtn = document.getElementById(
          "clip-btn",
        ) as HTMLButtonElement;
        const handoffHint = document.getElementById(
          "handoff-hint",
        ) as HTMLElement;

        g.chrome = {
          i18n: makeI18nMock(locale),
          runtime: {},
          tabs: {
            query: (_q: unknown, cb: (tabs: Array<{ id: number }>) => void) =>
              cb([{ id: 12 }]),
            sendMessage: (
              _id: number,
              _msg: unknown,
              cb: (resp: { feeds: unknown[]; pageUrl: string }) => void,
            ) =>
              cb({
                feeds: [],
                pageUrl: "https://example.com/zero-perm-article",
              }),
          },
        };

        vm.runInThisContext(
          fs.readFileSync(path.join(EXT_DIR, "src/detect.js"), "utf8"),
        );
        vm.runInThisContext(
          fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8"),
        );
        document.dispatchEvent(new Event("DOMContentLoaded"));

        expect(clipBar.hidden).toBe(false);
        clipBtn.click();

        const iframes = document.querySelectorAll("iframe");
        expect(iframes).toHaveLength(1);
        expect(iframes[0].getAttribute("src")).toBe(
          `papr://clip?url=${encodeURIComponent("https://example.com/zero-perm-article")}`,
        );
        expect(handoffHint.hidden).toBe(false);
        const expectedHint = (
          JSON.parse(
            fs.readFileSync(
              path.join(EXT_DIR, `_locales/${locale}/messages.json`),
              "utf8",
            ),
          ) as Record<string, { message: string }>
        ).clipHandoffHint.message;
        expect(handoffHint.textContent).toBe(expectedHint);
        expect(handoffHint.textContent).not.toMatch(
          /Copy URL|复制链接|URL をコピー|订阅请求/,
        );

        vi.advanceTimersByTime(2500);
        for (const frame of document.querySelectorAll("iframe")) {
          frame.remove();
        }
      }
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });

  it("keeps clip-bar hidden on unavailable/restricted tabs without tab.url and reveals it after reload rescan without duplicate handlers", () => {
    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const prevDetect = g.PaprDetect;

    try {
      const clipBar = document.getElementById("clip-bar") as HTMLElement;
      const clipBtn = document.getElementById("clip-btn") as HTMLButtonElement;
      const reloadBtn = document.getElementById(
        "reload-btn",
      ) as HTMLButtonElement;

      let respondWithPage = false;
      const onUpdatedListeners: Array<
        (
          tabId: number,
          changeInfo: { status?: string },
          tab?: { id: number },
        ) => void
      > = [];

      g.chrome = {
        i18n: makeI18nMock("en"),
        runtime: {},
        tabs: {
          query: (_q: unknown, cb: (tabs: Array<{ id: number }>) => void) =>
            cb([{ id: 33 }]),
          sendMessage: (
            _id: number,
            _msg: unknown,
            cb: (resp?: { feeds: unknown[]; pageUrl: string }) => void,
          ) => {
            if (!respondWithPage) {
              (
                g.chrome as { runtime: { lastError?: { message: string } } }
              ).runtime.lastError = {
                message: "Could not establish connection",
              };
              cb(undefined);
              delete (
                g.chrome as { runtime: { lastError?: { message: string } } }
              ).runtime.lastError;
              return;
            }
            cb({
              feeds: [],
              pageUrl: "https://example.com/after-reload",
            });
          },
          reload: (_tabId: number, _opts: unknown, cb?: () => void) => {
            cb?.();
          },
          onUpdated: {
            addListener: (
              fn: (
                tabId: number,
                changeInfo: { status?: string },
                tab?: { id: number },
              ) => void,
            ) => {
              onUpdatedListeners.push(fn);
            },
            removeListener: (
              fn: (
                tabId: number,
                changeInfo: { status?: string },
                tab?: { id: number },
              ) => void,
            ) => {
              const idx = onUpdatedListeners.indexOf(fn);
              if (idx >= 0) onUpdatedListeners.splice(idx, 1);
            },
          },
        },
      };

      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "src/detect.js"), "utf8"),
      );
      vm.runInThisContext(
        fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8"),
      );
      document.dispatchEvent(new Event("DOMContentLoaded"));

      // Unavailable tab with no tab.url keeps #clip-bar hidden.
      expect(clipBar.hidden).toBe(true);

      // Reload tab -> content script responds with pageUrl -> #clip-bar becomes visible.
      respondWithPage = true;
      reloadBtn.click();
      expect(onUpdatedListeners).toHaveLength(1);
      onUpdatedListeners[0](33, { status: "complete" }, { id: 33 });

      expect(clipBar.hidden).toBe(false);
      clipBtn.click();
      const iframes = document.querySelectorAll("iframe");
      expect(iframes).toHaveLength(1);
      expect(iframes[0].getAttribute("src")).toBe(
        `papr://clip?url=${encodeURIComponent("https://example.com/after-reload")}`,
      );
    } finally {
      g.chrome = prevChrome;
      g.PaprDetect = prevDetect;
    }
  });
});

describe("detect.js YouTube synthetic title localization", () => {
  const detectCode = fs.readFileSync(
    path.join(EXT_DIR, "src/detect.js"),
    "utf8",
  );
  const channelUrl = "https://www.youtube.com/channel/UCHnyfMqiRRG1u-2MsSQLbXA";
  const playlistUrl =
    "https://www.youtube.com/playlist?list=PLZHQObOWTQDPD3MizzM2xVFitgF8hE_ab";

  it("localizes YouTube channel and playlist titles in zh_CN and ja", () => {
    for (const locale of ["zh_CN", "ja"] as const) {
      const ctx: {
        URL: typeof URL;
        chrome: { i18n: ReturnType<typeof makeI18nMock> };
        globalThis?: Record<string, unknown>;
      } = {
        URL,
        chrome: { i18n: makeI18nMock(locale) },
      };
      ctx.globalThis = ctx as unknown as Record<string, unknown>;
      vm.runInNewContext(detectCode, ctx);
      const api = (
        ctx as unknown as {
          PaprDetect: {
            detectWellKnown: (url: string) => { title: string } | null;
          };
        }
      ).PaprDetect;

      const messages = loadLocale(locale);
      expect(api.detectWellKnown(channelUrl)?.title).toBe(
        messages.youtubeChannelTitle.message,
      );
      expect(api.detectWellKnown(playlistUrl)?.title).toBe(
        messages.youtubePlaylistTitle.message,
      );
    }
  });

  it("falls back to English titles when chrome.i18n is unavailable", () => {
    const ctx: { URL: typeof URL; globalThis?: Record<string, unknown> } = {
      URL,
    };
    ctx.globalThis = ctx as unknown as Record<string, unknown>;
    vm.runInNewContext(detectCode, ctx);
    const api = (
      ctx as unknown as {
        PaprDetect: {
          detectWellKnown: (url: string) => { title: string } | null;
        };
      }
    ).PaprDetect;

    expect(api.detectWellKnown(channelUrl)?.title).toBe("YouTube channel");
    expect(api.detectWellKnown(playlistUrl)?.title).toBe("YouTube playlist");
  });
});

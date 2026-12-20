// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import APP_JS from "../src-tauri/mobile-web/app.js?raw";
import INDEX_HTML from "../src-tauri/mobile-web/index.html?raw";

interface TypographyPayload {
  readerFont: string;
  readerCustomFont: string;
  readerSize?: number;
  readerLeading?: number;
  readerParagraphGap?: number;
  readerAlign?: string;
}

function mockCanvasFontProbe(installedFonts: ReadonlySet<string> | null) {
  const spy = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation((kind: string) => {
      if (kind !== "2d" || installedFonts === null) return null;
      let currentFont = "";
      return {
        get font() {
          return currentFont;
        },
        set font(value: string) {
          currentFont = value;
        },
        measureText: () => {
          // Baseline generic fonts have distinct deterministic widths.
          const baseWidth = currentFont.endsWith("monospace")
            ? 200
            : currentFont.endsWith("serif")
              ? 180
              : 170;
          const match = currentFont.match(/"([^"]+)"/);
          if (match && installedFonts.has(match[1].toLowerCase())) {
            return { width: baseWidth + 24 } as TextMetrics;
          }
          return { width: baseWidth } as TextMetrics;
        },
      } as unknown as CanvasRenderingContext2D;
    });
  return spy;
}

const cleanups: Array<() => void> = [];

async function bootMobileApp(typography: TypographyPayload) {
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

  const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/bootstrap")) {
      return new Response(
        JSON.stringify({
          revision: 1,
          folders: [],
          feeds: [],
          counts: {
            unread: 0,
            starred: 0,
            readLater: 0,
            aiDedup: 0,
            highlights: 0,
          },
          language: "en",
          translateEngine: "google",
          mobileDedupEnabled: false,
          readerTypography: {
            readerSize: 17,
            readerLeading: 165,
            readerParagraphGap: 105,
            readerAlign: "left",
            ...typography,
          },
          integrations: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/api/articles")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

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

  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

describe("mobile-web custom font fallback", () => {
  let canvasSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    canvasSpy?.mockRestore();
    canvasSpy = null;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.body.innerHTML = "";
    document.documentElement.style.cssText = "";
  });

  it("falls back cleanly to mobile system serif stack when PC custom font is unavailable", async () => {
    canvasSpy = mockCanvasFontProbe(new Set(["georgia", "pingfang sc"]));

    await bootMobileApp({
      readerFont: "custom",
      readerCustomFont: "LXGW WenKai",
    });

    expect(
      document.documentElement.style.getPropertyValue("--reader-font"),
    ).toBe("var(--serif)");
    const serifPill = document.querySelector(
      '#typo-font-pills .typo-pill[data-font="serif"]',
    );
    expect(serifPill?.classList.contains("active")).toBe(true);
  });

  it("respects generic sans-serif hint when PC custom font is unavailable on mobile", async () => {
    canvasSpy = mockCanvasFontProbe(new Set(["georgia"]));

    await bootMobileApp({
      readerFont: "custom",
      readerCustomFont: "Microsoft YaHei, sans-serif",
    });

    expect(
      document.documentElement.style.getPropertyValue("--reader-font"),
    ).toBe("var(--ui)");
    const sansPill = document.querySelector(
      '#typo-font-pills .typo-pill[data-font="sans"]',
    );
    expect(sansPill?.classList.contains("active")).toBe(true);
  });

  it("filters out unavailable PC fonts and keeps only available mobile fonts with safe fallback", async () => {
    canvasSpy = mockCanvasFontProbe(new Set(["pingfang sc"]));

    await bootMobileApp({
      readerFont: "custom",
      readerCustomFont: "LXGW WenKai, PingFang SC",
    });

    expect(
      document.documentElement.style.getPropertyValue("--reader-font"),
    ).toBe(`"PingFang SC", var(--serif)`);
  });

  it("conservatively falls back to var(--serif) when canvas font probing is unavailable", async () => {
    canvasSpy = mockCanvasFontProbe(null);

    await bootMobileApp({
      readerFont: "custom",
      readerCustomFont: "SomePCFont",
    });

    expect(
      document.documentElement.style.getPropertyValue("--reader-font"),
    ).toBe("var(--serif)");
  });

  it("allows per-device mobile font override over PC custom font and resets cleanly", async () => {
    canvasSpy = mockCanvasFontProbe(new Set(["georgia"]));

    await bootMobileApp({
      readerFont: "custom",
      readerCustomFont: "Georgia",
    });

    expect(
      document.documentElement.style.getPropertyValue("--reader-font"),
    ).toBe(`"Georgia", var(--serif)`);

    // User switches to mono on mobile
    const monoPill = document.querySelector(
      '#typo-font-pills .typo-pill[data-font="mono"]',
    ) as HTMLButtonElement;
    monoPill.click();
    expect(
      document.documentElement.style.getPropertyValue("--reader-font"),
    ).toBe("var(--mono)");

    // Reset restores desktop synced custom font (available on this device)
    const resetBtn = document.getElementById(
      "typo-reset-btn",
    ) as HTMLButtonElement;
    resetBtn.click();
    expect(
      document.documentElement.style.getPropertyValue("--reader-font"),
    ).toBe(`"Georgia", var(--serif)`);
  });
});

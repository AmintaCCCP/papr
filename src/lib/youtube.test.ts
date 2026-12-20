// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  buildYoutubeEmbedConfig,
  computeYoutubeViewBounds,
  extractYoutubeId,
  shouldUseNativeYoutubeView,
  shouldUseYoutubeEmbedBridge,
  YOUTUBE_EMBED_ORIGIN,
} from "./youtube";

describe("youtube embed helpers", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("extracts video IDs from watch, short, shorts, embed, and live URLs", () => {
    expect(
      extractYoutubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    ).toBe("dQw4w9WgXcQ");
    expect(extractYoutubeId("https://youtu.be/dQw4w9WgXcQ?t=42")).toBe(
      "dQw4w9WgXcQ",
    );
    expect(extractYoutubeId("https://www.youtube.com/shorts/dQw4w9WgXcQ")).toBe(
      "dQw4w9WgXcQ",
    );
    expect(
      extractYoutubeId("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"),
    ).toBe("dQw4w9WgXcQ");
    expect(extractYoutubeId("https://www.youtube.com/live/dQw4w9WgXcQ")).toBe(
      "dQw4w9WgXcQ",
    );
    expect(
      extractYoutubeId("https://example.com/watch?v=dQw4w9WgXcQ"),
    ).toBeNull();
    expect(
      extractYoutubeId("https://www.youtube.com/watch?v=short"),
    ).toBeNull();
    expect(extractYoutubeId(null)).toBeNull();
  });

  it("uses the loopback HTTP bridge origin when valid and falls back safely otherwise", () => {
    expect(
      buildYoutubeEmbedConfig("dQw4w9WgXcQ", "http://127.0.0.1:43210"),
    ).toEqual({
      src: "http://127.0.0.1:43210/embed/dQw4w9WgXcQ",
      targetOrigin: "http://127.0.0.1:43210",
    });

    expect(
      buildYoutubeEmbedConfig("dQw4w9WgXcQ", "http://127.0.0.1:43210/"),
    ).toEqual({
      src: "http://127.0.0.1:43210/embed/dQw4w9WgXcQ",
      targetOrigin: "http://127.0.0.1:43210",
    });

    // Rejects non-loopback or non-HTTP origins.
    expect(
      buildYoutubeEmbedConfig("dQw4w9WgXcQ", "https://evil.example"),
    ).toEqual({
      src: `${YOUTUBE_EMBED_ORIGIN}/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0`,
      targetOrigin: YOUTUBE_EMBED_ORIGIN,
    });

    expect(buildYoutubeEmbedConfig("dQw4w9WgXcQ", null)).toEqual({
      src: `${YOUTUBE_EMBED_ORIGIN}/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0`,
      targetOrigin: YOUTUBE_EMBED_ORIGIN,
    });
  });

  it("detects when the Tauri loopback embed bridge or native child webview should be used", () => {
    expect(shouldUseYoutubeEmbedBridge()).toBe(false);
    expect(shouldUseNativeYoutubeView()).toBe(false);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(shouldUseYoutubeEmbedBridge()).toBe(true);
    expect(shouldUseNativeYoutubeView()).toBe(true);
  });

  it("computes clipped bounds and visibility for inline, scrolled, docked, and overlay states", () => {
    const viewport = { width: 1280, height: 800 };
    const scroller = { left: 260, top: 52, right: 1200, bottom: 780 };

    // Fully visible inside reader scroll area.
    expect(
      computeYoutubeViewBounds(
        { left: 320, top: 120, right: 960, bottom: 480 },
        scroller,
        viewport,
        false,
        false,
      ),
    ).toEqual({ x: 320, y: 120, width: 640, height: 360, visible: true });

    // Partially scrolled under reader topbar -> clipped to scroller.top (never overlaps topbar).
    expect(
      computeYoutubeViewBounds(
        { left: 320, top: -40, right: 960, bottom: 320 },
        scroller,
        viewport,
        false,
        false,
      ),
    ).toEqual({ x: 320, y: 52, width: 640, height: 268, visible: true });

    // Scrolled almost completely past topbar (< 48px visible) -> hidden.
    expect(
      computeYoutubeViewBounds(
        { left: 320, top: -300, right: 960, bottom: 70 },
        scroller,
        viewport,
        false,
        false,
      ),
    ).toEqual({ x: 320, y: 52, width: 640, height: 18, visible: false });

    // Docked mini-player uses viewport bounds (ignores scroller clip).
    expect(
      computeYoutubeViewBounds(
        { left: 940, top: 580, right: 1260, bottom: 760 },
        scroller,
        viewport,
        true,
        false,
      ),
    ).toEqual({ x: 940, y: 580, width: 320, height: 180, visible: true });

    // Any covering overlay hides the native child webview immediately.
    expect(
      computeYoutubeViewBounds(
        { left: 320, top: 120, right: 960, bottom: 480 },
        scroller,
        viewport,
        false,
        true,
      ),
    ).toEqual({ x: 0, y: 0, width: 0, height: 0, visible: false });
  });
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  buildYoutubeEmbedConfig,
  extractYoutubeId,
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

  it("detects when the Tauri loopback embed bridge should be used", () => {
    expect(shouldUseYoutubeEmbedBridge()).toBe(false);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(shouldUseYoutubeEmbedBridge()).toBe(true);
  });
});

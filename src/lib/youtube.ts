/** Privacy-enhanced YouTube embed origin. */
export const YOUTUBE_EMBED_ORIGIN = "https://www.youtube-nocookie.com";

const YOUTUBE_VIDEO_ID_RE = /^[\w-]{11}$/;
const LOOPBACK_HTTP_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

/**
 * Extract an 11-character YouTube video ID from standard watch, short, shorts,
 * embed, or live URLs.
 */
export function extractYoutubeId(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const isYoutube =
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "youtube-nocookie.com" ||
      host.endsWith(".youtube-nocookie.com");
    const isShort = host === "youtu.be" || host.endsWith(".youtu.be");

    if (isShort) {
      const seg = parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
      return YOUTUBE_VIDEO_ID_RE.test(seg) ? seg : null;
    }

    if (isYoutube) {
      const v = parsed.searchParams.get("v");
      if (v && YOUTUBE_VIDEO_ID_RE.test(v)) return v;
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (
        parts.length >= 2 &&
        (parts[0] === "shorts" || parts[0] === "embed" || parts[0] === "live")
      ) {
        return YOUTUBE_VIDEO_ID_RE.test(parts[1]) ? parts[1] : null;
      }
    }
    return null;
  } catch {
    const m =
      url.match(/[?&]v=([\w-]{11})(?:$|[&#])/) ||
      url.match(/youtu\.be\/([\w-]{11})(?:$|[?&#/])/);
    return m ? m[1] : null;
  }
}

/**
 * Whether the reader should load YouTube embeds via the Tauri backend's
 * loopback HTTP bridge (`http://127.0.0.1:<port>/embed/<id>`).
 *
 * Production Tauri builds on macOS/Linux run under `tauri://localhost`, where
 * WebKit omits the HTTP `Referer` header on cross-origin requests to YouTube
 * and triggers Error 153 ("Video player configuration error"). Routing desktop
 * embeds through the loopback HTTP bridge guarantees a valid HTTP `Referer`
 * and matching `origin` parameter across all Tauri platforms.
 */
export function shouldUseYoutubeEmbedBridge(): boolean {
  if (typeof window === "undefined") return false;
  if ("__TAURI_INTERNALS__" in window) return true;
  const protocol = window.location?.protocol;
  return Boolean(protocol && protocol !== "http:" && protocol !== "https:");
}

/**
 * Whether the reader should host the YouTube player in a native Tauri child
 * `Webview` (`WebviewUrl::External("http://localhost:<port>/embed/<id>")`)
 * rather than an `<iframe>` inside the `tauri://localhost` main document.
 *
 * On macOS `WKWebView`, nesting `http://localhost` -> `https://www.youtube.com`
 * inside a `tauri://localhost` top-level document still triggers YouTube Error
 * 153 because `ancestorOrigins` contains `tauri://localhost` and WebKit applies
 * custom-scheme top-frame policies. Loading the loopback bridge page in a
 * native child webview gives it `http://localhost:<port>` as its true top-level
 * origin.
 */
export function shouldUseNativeYoutubeView(): boolean {
  if (typeof window === "undefined") return false;
  return "__TAURI_INTERNALS__" in window;
}

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface YoutubeViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

const MIN_VISIBLE_YT_DIM = 48;

/**
 * Compute the logical window coordinates and visibility for the native YouTube
 * child webview from the player slot rect, the reader scroll-container clip
 * rect, viewport dimensions, docking state, and whether any DOM overlay covers
 * the reader.
 */
export function computeYoutubeViewBounds(
  frameRect: RectLike,
  clipRect: RectLike | null,
  viewport: { width: number; height: number },
  docked: boolean,
  overlayOpen: boolean,
): YoutubeViewBounds {
  if (overlayOpen) {
    return { x: 0, y: 0, width: 0, height: 0, visible: false };
  }
  const vpRight = Math.max(0, viewport.width);
  const vpBottom = Math.max(0, viewport.height);
  const clipLeft = !docked && clipRect ? Math.max(0, clipRect.left) : 0;
  const clipTop = !docked && clipRect ? Math.max(0, clipRect.top) : 0;
  const clipRight =
    !docked && clipRect ? Math.min(vpRight, clipRect.right) : vpRight;
  const clipBottom =
    !docked && clipRect ? Math.min(vpBottom, clipRect.bottom) : vpBottom;

  const left = Math.max(frameRect.left, clipLeft);
  const top = Math.max(frameRect.top, clipTop);
  const right = Math.min(frameRect.right, clipRight);
  const bottom = Math.min(frameRect.bottom, clipBottom);
  const width = Math.max(0, Math.round(right - left));
  const height = Math.max(0, Math.round(bottom - top));
  const visible = width >= MIN_VISIBLE_YT_DIM && height >= MIN_VISIBLE_YT_DIM;
  return {
    x: Math.round(left),
    y: Math.round(top),
    width,
    height,
    visible,
  };
}

export interface YoutubeEmbedConfig {
  src: string;
  targetOrigin: string;
}

/**
 * Build the iframe `src` and `postMessage` target origin for a YouTube video.
 * Only accepts a validated loopback HTTP origin (`http://127.0.0.1:<port>` or
 * `http://localhost:<port>`) as the bridge origin; anything else safely falls
 * back to the direct privacy-enhanced YouTube embed URL.
 */
export function buildYoutubeEmbedConfig(
  videoId: string,
  bridgeOrigin: string | null,
): YoutubeEmbedConfig {
  const normalizedBridge = bridgeOrigin?.trim().replace(/\/+$/, "") ?? "";
  if (normalizedBridge && LOOPBACK_HTTP_ORIGIN_RE.test(normalizedBridge)) {
    return {
      src: `${normalizedBridge}/embed/${videoId}`,
      targetOrigin: normalizedBridge,
    };
  }
  return {
    src: `${YOUTUBE_EMBED_ORIGIN}/embed/${videoId}?enablejsapi=1&rel=0`,
    targetOrigin: YOUTUBE_EMBED_ORIGIN,
  };
}

import * as api from "../api";
import { errorCode } from "./errors";
import {
  isActionableImageUrl,
  isHttpImageUrl,
  resolveArticleImageUrl,
} from "./imageUrl";

export { isActionableImageUrl, isHttpImageUrl, resolveArticleImageUrl };

export interface ArticleImageActionTarget {
  /** Best resolved source URL (prefers unproxied `data-papr-src` over inline `data:` / `src`). */
  url: string;
  /** Currently rendered `img.currentSrc || img.src`, useful as a web fallback when `url` is hotlink-protected or `blob:`. */
  displaySrc?: string;
  /** Explicit Referer (e.g. merged-digest `data-source-url`), falling back to `articleUrl`. */
  referer?: string | null;
  /** Parent article URL used to resolve relative URLs and as Referer fallback. */
  articleUrl?: string | null;
  /** Image alt text, used to derive a friendly filename when the URL lacks one. */
  alt?: string | null;
}

const KNOWN_IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "avif",
  "bmp",
  "ico",
]);

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/x-ms-bmp": "bmp",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
};

/** Whether the app is currently running inside the Tauri desktop shell. */
function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function sanitizeSegment(raw: string, maxChars: number): string {
  const cleaned = raw
    .trim()
    .replace(/[/\\:*?"<>|\p{Cc}]+/gu, "-")
    .replace(/\s+/g, " ")
    .slice(0, maxChars)
    .replace(/^[\s.-]+|[\s.-]+$/g, "");
  return cleaned;
}

function extensionFromMime(mime?: string | null): string | null {
  if (!mime) return null;
  const base = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_TO_EXT[base] ?? null;
}

/** Derive a clean, filesystem-safe filename + extension for web downloads. */
export function deriveImageFilename(
  url: string,
  contentType?: string | null,
  alt?: string | null,
): string {
  const extFromMime = extensionFromMime(contentType);
  let urlSegment = "";
  if (isHttpImageUrl(url)) {
    try {
      const parsed = new URL(url);
      const last = parsed.pathname.split("/").filter(Boolean).pop() ?? "";
      if (last) {
        let decoded = last;
        try {
          decoded = decodeURIComponent(last);
        } catch {
          // Keep raw segment when percent-encoding is malformed.
        }
        urlSegment = sanitizeSegment(decoded, 80);
      }
    } catch {
      // Ignore malformed URLs.
    }
  }

  if (urlSegment) {
    const dotIdx = urlSegment.lastIndexOf(".");
    if (dotIdx > 0) {
      const stem = urlSegment.slice(0, dotIdx);
      const ext = urlSegment.slice(dotIdx + 1).toLowerCase();
      if (stem && KNOWN_IMAGE_EXTENSIONS.has(ext)) {
        return `${stem}.${ext}`;
      }
    }
    return extFromMime ? `${urlSegment}.${extFromMime}` : urlSegment;
  }

  const altStem = alt ? sanitizeSegment(alt, 60) : "";
  const stem = altStem || "image";
  return extFromMime ? `${stem}.${extFromMime}` : stem;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read image data"));
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error("Could not read image data"));
    reader.readAsDataURL(blob);
  });
}

async function resolveBlobUrlForTauri(url: string): Promise<string> {
  if (!/^blob:/i.test(url)) return url;
  const resp = await fetch(url);
  if (!resp.ok) throw { code: "badImageUrl" };
  const blob = await resp.blob();
  if (!blob.type.toLowerCase().startsWith("image/")) {
    throw { code: "badImageUrl" };
  }
  return blobToDataUrl(blob);
}

/** Upper bound on web fallback image downloads (25 MiB), matching Rust `MAX_IMAGE_BYTES`. */
const MAX_WEB_IMAGE_BYTES = 25 * 1024 * 1024;

function isAllowedImageMime(mime: string | null | undefined): boolean {
  if (!mime) return true;
  const base = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base) return true;
  return base.startsWith("image/");
}

function parseContentLength(
  headerValue: string | null | undefined,
): number | null {
  if (!headerValue) return null;
  const n = Number(headerValue.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

async function fetchImageBlobWeb(
  url: string,
  displaySrc?: string,
): Promise<Blob> {
  const candidates = Array.from(
    new Set(
      [displaySrc, url].filter(
        (u): u is string =>
          typeof u === "string" &&
          u.trim().length > 0 &&
          isActionableImageUrl(u),
      ),
    ),
  );
  if (candidates.length === 0) {
    throw { code: "badImageUrl" };
  }
  let lastErr: unknown = null;
  for (const candidate of candidates) {
    try {
      const resp = await fetch(candidate, { credentials: "omit" });
      if (!resp.ok) {
        lastErr = new Error(`HTTP ${resp.status}`);
        continue;
      }
      const contentLength = parseContentLength(
        resp.headers?.get("content-length"),
      );
      if (contentLength !== null && contentLength > MAX_WEB_IMAGE_BYTES) {
        lastErr = { code: "imageTooLarge" };
        continue;
      }
      const contentType = resp.headers?.get("content-type");
      if (!isAllowedImageMime(contentType)) {
        lastErr = { code: "badImageUrl" };
        continue;
      }
      const blob = await resp.blob();
      if (blob.size > MAX_WEB_IMAGE_BYTES) {
        lastErr = { code: "imageTooLarge" };
        continue;
      }
      if (!isAllowedImageMime(blob.type)) {
        lastErr = { code: "badImageUrl" };
        continue;
      }
      if (blob.size > 0) return blob;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? { code: "imageCopyFailed", detail: "fetch failed" };
}

async function convertBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type.toLowerCase() === "image/png") return blob;
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode failed"));
      el.src = objectUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      throw { code: "imageDecodeFailed" };
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw { code: "imageDecodeFailed" };
    ctx.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    if (!pngBlob) throw { code: "imageDecodeFailed" };
    return pngBlob;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function rasterizeImageUrlToPngDataUrl(
  url: string,
  displaySrc?: string,
): Promise<string> {
  if (typeof document === "undefined") {
    throw { code: "imageDecodeFailed" };
  }
  const probeCanvas = document.createElement("canvas");
  const probeCtx =
    typeof probeCanvas.getContext === "function"
      ? probeCanvas.getContext("2d")
      : null;
  if (!probeCtx) {
    throw { code: "imageDecodeFailed" };
  }
  const candidates = Array.from(
    new Set(
      [displaySrc, url].filter(
        (u): u is string =>
          typeof u === "string" &&
          u.trim().length > 0 &&
          isActionableImageUrl(u),
      ),
    ),
  );
  let lastErr: unknown = null;
  for (const src of candidates) {
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        const timer = window.setTimeout(
          () => reject(new Error("decode timeout")),
          5000,
        );
        if (!/^data:/i.test(src) && !/^blob:/i.test(src)) {
          el.crossOrigin = "anonymous";
        }
        el.onload = () => {
          window.clearTimeout(timer);
          resolve(el);
        };
        el.onerror = () => {
          window.clearTimeout(timer);
          reject(new Error("decode failed"));
        };
        el.src = src;
      });
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (!width || !height) {
        lastErr = { code: "imageDecodeFailed" };
        continue;
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        lastErr = { code: "imageDecodeFailed" };
        continue;
      }
      ctx.drawImage(img, 0, 0);
      const dataUrl = canvas.toDataURL("image/png");
      if (dataUrl.startsWith("data:image/png")) {
        return dataUrl;
      }
    } catch (e) {
      lastErr = e;
    }
  }
  // If direct <img> crossOrigin load failed, try fetching a Blob and converting.
  try {
    const blob = await fetchImageBlobWeb(url, displaySrc);
    const pngBlob = await convertBlobToPng(blob);
    return await blobToDataUrl(pngBlob);
  } catch (e) {
    throw lastErr ?? e ?? { code: "imageDecodeFailed" };
  }
}

const FALLBACK_COPY_ERROR_CODES = new Set(["imageDecodeFailed", "network"]);

/** Copy an article image bitmap to the clipboard.
 *  - Desktop (Tauri): delegates to Rust `copy_image` (disk cache + Referer walk + native clipboard).
 *    When Rust cannot decode AVIF/SVG (`imageDecodeFailed`) or hits a non-SSRF `network` failure
 *    for an image already rendered in the WebView, falls back to WebView `<canvas>` PNG rasterization
 *    while preserving the original error if fallback fails. SSRF rejections (`badImageUrl`), size
 *    limits, clipboard failures, `"other"`, and unknown non-`AppError` rejections never fall back.
 *  - Web fallback: uses `navigator.clipboard.write` with `ClipboardItem` (converting to PNG if needed). */
export async function copyArticleImage(
  target: ArticleImageActionTarget,
): Promise<void> {
  const resolved = resolveArticleImageUrl(target.url, target.articleUrl);
  if (!isActionableImageUrl(resolved)) {
    throw { code: "badImageUrl" };
  }
  const safeDisplaySrc =
    target.displaySrc && isActionableImageUrl(target.displaySrc)
      ? target.displaySrc
      : undefined;

  if (isTauriRuntime()) {
    const effectiveUrl = await resolveBlobUrlForTauri(resolved);
    const referer = target.referer || target.articleUrl;
    try {
      await api.copyImage(effectiveUrl, referer);
      return;
    } catch (e) {
      const code = errorCode(e);
      if (code === null || !FALLBACK_COPY_ERROR_CODES.has(code)) {
        throw e;
      }
      let pngDataUrl: string;
      try {
        pngDataUrl = await rasterizeImageUrlToPngDataUrl(
          effectiveUrl,
          safeDisplaySrc,
        );
      } catch {
        // Preserve the original Rust error (e.g. detailed network failure) instead
        // of masking it with a secondary CORS/canvas fallback failure.
        throw e;
      }
      await api.copyImage(pngDataUrl, referer);
      return;
    }
  }

  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    throw { code: "imageCopyUnsupported" };
  }

  const blob = await fetchImageBlobWeb(resolved, safeDisplaySrc);
  const pngBlob = await convertBlobToPng(blob);
  try {
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": pngBlob }),
    ]);
  } catch (e) {
    if (e instanceof DOMException && e.name === "NotAllowedError") {
      throw { code: "imageCopyPermissionDenied" };
    }
    throw e;
  }
}

/** Save an article image to a local file.
 *  - Desktop (Tauri): delegates to Rust `save_image` (returns `false` on dialog cancel).
 *  - Web fallback: triggers a browser `<a download>` file download (returns `true`). */
export async function saveArticleImage(
  target: ArticleImageActionTarget,
): Promise<boolean> {
  const resolved = resolveArticleImageUrl(target.url, target.articleUrl);
  if (!isActionableImageUrl(resolved)) {
    throw { code: "badImageUrl" };
  }

  if (isTauriRuntime()) {
    const effectiveUrl = await resolveBlobUrlForTauri(resolved);
    return api.saveImage(
      effectiveUrl,
      target.referer || target.articleUrl,
      target.alt ?? null,
    );
  }

  let href = resolved;
  let revokeAfter = false;
  let contentType: string | null = null;

  try {
    const blob = await fetchImageBlobWeb(resolved, target.displaySrc);
    contentType = blob.type || null;
    href = URL.createObjectURL(blob);
    revokeAfter = true;
  } catch {
    // If CORS blocks fetch on web, fall back to a direct anchor download using
    // the best available URL.
    href = target.displaySrc || resolved;
    if (/^data:([^;,]+)/i.test(href)) {
      contentType = href.match(/^data:([^;,]+)/i)?.[1] ?? null;
    }
  }

  const filename = deriveImageFilename(resolved, contentType, target.alt);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    if (revokeAfter) {
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
    }
  }
  return true;
}

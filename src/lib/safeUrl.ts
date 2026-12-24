/**
 * Shared URL scheme allowlist helpers for frontend navigation boundaries.
 *
 * - `isSafeWebUrl`: strictly `http:` or `https:` (used for `openPageView` and
 *   article web URLs).
 * - `isSafeExternalUrl`: `http:`, `https:`, or `mailto:` (used for links inside
 *   article prose, AI briefings, AI chat replies, and context menus).
 */

function parseUrlProtocol(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).protocol;
  } catch {
    return null;
  }
}

/** Returns true only when `url` is a valid `http:` or `https:` URL. */
export function isSafeWebUrl(url: string | null | undefined): url is string {
  const protocol = parseUrlProtocol(url);
  return protocol === "http:" || protocol === "https:";
}

/** Returns true only when `url` is a valid `http:`, `https:`, or `mailto:` URL. */
export function isSafeExternalUrl(
  url: string | null | undefined,
): url is string {
  const protocol = parseUrlProtocol(url);
  return (
    protocol === "http:" || protocol === "https:" || protocol === "mailto:"
  );
}

/** Lightweight synchronous URL helpers for article images (kept separate from
 *  heavy copy/save actions so Reader's hover/context-menu checks don't pull
 *  canvas/clipboard/download code into the startup entry chunk). */

/** Resolve a raw image `src` (possibly relative) against the article URL while
 *  leaving `data:` and `blob:` URLs intact. */
export function resolveArticleImageUrl(
  raw: string,
  articleUrl?: string | null,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^(data:|blob:)/i.test(trimmed)) return trimmed;
  try {
    return articleUrl
      ? new URL(trimmed, articleUrl).href
      : new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

/** Whether a resolved URL is an http(s) image URL (required by Eagle). */
export function isHttpImageUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

/** Whether a resolved URL can be copied or saved locally (`http(s)`, `data:image/`, or `blob:`). */
export function isActionableImageUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    /^https?:\/\//i.test(trimmed) ||
    /^data:image\/[a-z0-9.+-]+/i.test(trimmed) ||
    /^blob:/i.test(trimmed)
  );
}

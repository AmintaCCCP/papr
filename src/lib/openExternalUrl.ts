import { openUrl } from "@tauri-apps/plugin-opener";

/** Returns true when `url` is an absolute `http://` or `https://` URL. */
export function isSafeExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Opens an external URL in the system default browser via Tauri's opener
 * plugin, falling back to `window.open` when running outside the Tauri
 * WebView (e.g. browser preview or jsdom unit tests).
 */
export async function openExternalUrl(url: string): Promise<void> {
  if (!isSafeExternalUrl(url)) return;
  try {
    await openUrl(url);
  } catch {
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }
}

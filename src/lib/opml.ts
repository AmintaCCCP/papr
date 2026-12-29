import type { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import * as api from "../api";
import { reportError } from "../toast";
import type {
  Feed,
  Folder,
  OpmlImportSelection,
  OpmlPreview,
  OpmlPreviewGroup,
  OpmlPreviewItem,
} from "../types";

const MAX_OPML_FOLDER_DEPTH = 16;

/** Source types excluded from OPML export, mirroring `db::NON_HTTP_SOURCE_TYPES`. */
const NON_EXPORTABLE_SOURCE_TYPES = new Set<Feed["sourceType"]>([
  "newsletter",
  "x",
  "xiaohongshu",
  "kuaishou",
  "rsshub",
  "html_selector",
  "custom_script",
  "ai_dedup",
  "local_document",
  "web_clip",
]);

/** True when a feed is a plain HTTP(S) subscription that OPML export includes. */
export function isExportableFeed(
  feed: Pick<Feed, "sourceType" | "feedUrl">,
): boolean {
  return (
    !NON_EXPORTABLE_SOURCE_TYPES.has(feed.sourceType) &&
    feed.feedUrl.trim().length > 0
  );
}

/** Mirrors `net_guard::validate_public_url` for the Web preview fallback. */
export function isPublicFeedUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".")) return false;
  if (
    host === "localhost" ||
    host === "localhost6" ||
    host === "ip6-localhost" ||
    host === "ip6-loopback" ||
    host === "metadata" ||
    host === "metadata.goog" ||
    host === "instance-data" ||
    [
      ".localhost",
      ".localhost6",
      ".local",
      ".internal",
      ".localdomain",
      ".home.arpa",
      ".metadata",
      ".metadata.goog",
      ".instance-data",
      ".svc",
    ].some((suffix) => host.endsWith(suffix))
  ) {
    return false;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((o) => o > 255)) return false;
    const [a, b] = octets;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    ) {
      return false;
    }
  }
  if (host.startsWith("[")) {
    if (
      host === "[::1]" ||
      host === "[::]" ||
      host.startsWith("[fc") ||
      host.startsWith("[fd") ||
      host.startsWith("[fe80")
    ) {
      return false;
    }
  }
  return true;
}

function hasTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

/**
 * Normalize a feed URL consistently with `papr_core::opml::normalize_feed_url`:
 * trims whitespace, lowercases scheme/host, strips default `:80`/`:443` ports,
 * strips `#fragment`, and trims trailing slashes.
 */
export function normalizeFeedUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    const host = parsed.hostname.toLowerCase();
    if (host) {
      const portPart =
        !parsed.port ||
        (scheme === "http" && parsed.port === "80") ||
        (scheme === "https" && parsed.port === "443")
          ? ""
          : `:${parsed.port}`;
      const path = parsed.pathname.replace(/\/+$/, "");
      const query = parsed.search || "";
      return `${scheme}://${host}${portPart}${path}${query}`;
    }
    return parsed.href.replace(/#.*$/, "").replace(/\/+$/, "");
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

/** Escape bare `&` not opening a valid XML entity so `DOMParser` tolerates real-world OPML exports. */
function tidyOpmlXml(content: string): string {
  return content.replace(
    /&(?!amp;|lt;|gt;|quot;|apos;|#[0-9]+;|#x[0-9a-fA-F]+;)/g,
    "&amp;",
  );
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function outlineLabel(el: Element): string | null {
  const text = el.getAttribute("text")?.trim();
  if (text) return text;
  const title = el.getAttribute("title")?.trim();
  if (title) return title;
  return null;
}

/**
 * Pure Web (`DOMParser`) OPML preview parser mirroring Rust `parse_opml_preview`.
 * Used in Web previews, tests, or as a resilient fallback when Tauri IPC is unavailable.
 */
export function parseOpmlPreviewClient(
  content: string,
  existingUrls: string[] = [],
): OpmlPreview {
  const parser = new DOMParser();
  const doc = parser.parseFromString(tidyOpmlXml(content), "text/xml");
  const parserError = doc.querySelector("parsererror");
  const root = doc.documentElement;
  if (parserError || !root || root.tagName.toLowerCase() !== "opml") {
    throw new Error("Invalid OPML document");
  }

  const existingSet = new Set(
    existingUrls.map(normalizeFeedUrl).filter((u) => u.length > 0),
  );
  const seen = new Set<string>();
  const groupOrder: Array<string | null> = [];
  const grouped = new Map<string | null, OpmlPreviewItem[]>();

  let totalFeeds = 0;
  let alreadySubscribedCount = 0;

  const walk = (parent: Element, folderPath: string[]) => {
    for (const child of Array.from(parent.children)) {
      if (child.tagName.toLowerCase() !== "outline") continue;
      const rawXmlUrl = child.getAttribute("xmlUrl")?.trim() ?? "";
      const rawHtmlUrl = child.getAttribute("htmlUrl")?.trim() || null;
      const label = outlineLabel(child);

      if (rawXmlUrl) {
        const normalizedUrl = normalizeFeedUrl(rawXmlUrl);
        if (!isPublicFeedUrl(rawXmlUrl)) {
          // Feed outlines never extend the folder path: keep walking children.
          if (child.children.length > 0) walk(child, folderPath);
          continue;
        }
        if (normalizedUrl && !seen.has(normalizedUrl)) {
          seen.add(normalizedUrl);
          const alreadySubscribed = existingSet.has(normalizedUrl);
          if (alreadySubscribed) alreadySubscribedCount += 1;
          totalFeeds += 1;

          const groupName =
            folderPath.length > 0 ? folderPath.join(" / ") : null;
          if (!grouped.has(groupName)) {
            groupOrder.push(groupName);
            grouped.set(groupName, []);
          }
          grouped.get(groupName)?.push({
            title: label ?? rawXmlUrl,
            xmlUrl: rawXmlUrl,
            htmlUrl: rawHtmlUrl,
            groupName,
            folderPath: [...folderPath],
            normalizedUrl,
            alreadySubscribed,
          });
        }
      }

      if (child.children.length > 0) {
        const nextPath =
          !rawXmlUrl && label && folderPath.length < MAX_OPML_FOLDER_DEPTH
            ? [...folderPath, label]
            : folderPath;
        walk(child, nextPath);
      }
    }
  };

  const body = doc.querySelector("body");
  if (body) {
    walk(body, []);
  }

  const groups: OpmlPreviewGroup[] = [];
  let ungrouped: OpmlPreviewGroup | null = null;
  for (const name of groupOrder) {
    const items = grouped.get(name) ?? [];
    if (name === null) {
      ungrouped = { name: null, items };
    } else {
      groups.push({ name, items });
    }
  }
  if (ungrouped) {
    groups.push(ungrouped);
  }

  return {
    groups,
    totalFeeds,
    alreadySubscribedCount,
    newFeedsCount: Math.max(0, totalFeeds - alreadySubscribedCount),
    groupCount: groups.length,
  };
}

/**
 * Pure Web OPML 2.0 XML builder for selected `feedIds`, preserving nested
 * folder `<outline>` hierarchy and omitting empty folders.
 */
export function buildOpmlClient(
  folders: Folder[],
  feeds: Feed[],
  selectedFeedIds: number[],
): string {
  const selected = new Set(selectedFeedIds);
  const folderById = new Map(folders.map((f) => [f.id, f]));
  const childrenByParent = new Map<number | null, Folder[]>();
  for (const folder of folders) {
    const parentKey =
      folder.parentId != null &&
      folder.parentId !== folder.id &&
      folderById.has(folder.parentId)
        ? folder.parentId
        : null;
    const list = childrenByParent.get(parentKey) ?? [];
    list.push(folder);
    childrenByParent.set(parentKey, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort(
      (a, b) => a.position - b.position || a.name.localeCompare(b.name),
    );
  }

  const feedsByFolder = new Map<number | null, Feed[]>();
  for (const feed of feeds) {
    if (!selected.has(feed.id) || !isExportableFeed(feed)) continue;
    const url = feed.feedUrl.trim();
    if (!url) continue;
    const folderKey =
      feed.folderId != null && folderById.has(feed.folderId)
        ? feed.folderId
        : null;
    const list = feedsByFolder.get(folderKey) ?? [];
    list.push(feed);
    feedsByFolder.set(folderKey, list);
  }

  const renderFeedOutline = (feed: Feed, indent: string): string => {
    const title = escapeXmlAttr(feed.title || feed.feedUrl);
    const xmlUrl = escapeXmlAttr(feed.feedUrl.trim());
    const htmlAttr = feed.siteUrl?.trim()
      ? ` htmlUrl="${escapeXmlAttr(feed.siteUrl.trim())}"`
      : "";
    return `${indent}<outline text="${title}" type="rss" xmlUrl="${xmlUrl}"${htmlAttr}/>`;
  };

  const visited = new Set<number>();
  const renderFolder = (
    folder: Folder,
    depth: number,
    indent: string,
  ): string | null => {
    if (visited.has(folder.id) || depth > MAX_OPML_FOLDER_DEPTH) return null;
    visited.add(folder.id);

    const innerLines: string[] = [];
    const kids = childrenByParent.get(folder.id) ?? [];
    for (const kid of kids) {
      const rendered = renderFolder(kid, depth + 1, `${indent}  `);
      if (rendered) innerLines.push(rendered);
    }
    const direct = feedsByFolder.get(folder.id) ?? [];
    for (const feed of direct) {
      innerLines.push(renderFeedOutline(feed, `${indent}  `));
    }

    const name = folder.name.trim();
    if (innerLines.length === 0 || !name) return null;
    return `${indent}<outline text="${escapeXmlAttr(name)}">\n${innerLines.join("\n")}\n${indent}</outline>`;
  };

  const bodyLines: string[] = [];
  for (const root of childrenByParent.get(null) ?? []) {
    const rendered = renderFolder(root, 1, "    ");
    if (rendered) bodyLines.push(rendered);
  }
  for (const feed of feedsByFolder.get(null) ?? []) {
    bodyLines.push(renderFeedOutline(feed, "    "));
  }

  const bodyContent =
    bodyLines.length > 0 ? `\n${bodyLines.join("\n")}\n  ` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head>\n    <title>Papr Subscriptions</title>\n  </head>\n  <body>${bodyContent}</body>\n</opml>\n`;
}

/**
 * Preview an OPML string using Tauri IPC when available, with automatic
 * client-side `DOMParser` fallback for Web mode and tests.
 */
export async function previewOpmlContent(
  content: string,
  existingFeeds: Pick<Feed, "feedUrl">[] = [],
): Promise<OpmlPreview> {
  if (hasTauriRuntime()) {
    try {
      return await api.previewOpml(content);
    } catch {
      // Fall back to client-side DOMParser if preview command is unavailable.
    }
  }
  return parseOpmlPreviewClient(
    content,
    existingFeeds.map((f) => f.feedUrl),
  );
}

/**
 * Read an OPML/XML `File` and parse its folder/feed preview for `OpmlTransferModal`.
 */
export async function previewOpmlFile(
  file: File,
  existingFeeds: Pick<Feed, "feedUrl">[] = [],
): Promise<OpmlPreview> {
  return previewOpmlContent(await file.text(), existingFeeds);
}

/**
 * Import only the user-selected OPML feeds, invalidate queries, and display a toast.
 */
export async function importSelectedOpmlFeeds(
  items: OpmlImportSelection[],
  qc: QueryClient,
  t: TFunction,
  onToast: (msg: string) => void,
): Promise<number | null> {
  try {
    const count = await api.importOpmlSelected(items);
    await qc.invalidateQueries();
    onToast(t("settings.subscriptions.opmlImported", { count }));
    return count;
  } catch (e) {
    reportError(e);
    return null;
  }
}

/**
 * Export only the selected `feedIds` as an OPML 2.0 XML string via Tauri IPC,
 * falling back to the client-side OPML 2.0 serializer in Web mode.
 */
export async function exportSelectedOpmlXml(
  folders: Folder[],
  feeds: Feed[],
  selectedFeedIds: number[],
): Promise<string> {
  if (hasTauriRuntime()) {
    try {
      return await api.exportOpmlSelected(selectedFeedIds);
    } catch {
      // Fall back to client-side OPML serializer if command is unavailable.
    }
  }
  return buildOpmlClient(folders, feeds, selectedFeedIds);
}

/**
 * Read an OPML/XML file selected by the user, import its feeds via the
 * backend, invalidate cached queries so newly imported feeds/folders appear
 * immediately, and surface a localized confirmation toast.
 */
export async function importOpmlFile(
  file: File,
  qc: QueryClient,
  t: TFunction,
  onToast: (msg: string) => void,
): Promise<number | null> {
  try {
    const count = await api.importOpml(await file.text());
    await qc.invalidateQueries();
    onToast(t("settings.subscriptions.opmlImported", { count }));
    return count;
  } catch (e) {
    reportError(e);
    return null;
  }
}

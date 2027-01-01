import { isSafeWebUrl } from "./safeUrl";

export interface CommentsEntryCopy {
  label: string;
  toolbarTooltip: (host: string | null) => string;
  toolbarAriaLabel: (host: string | null) => string;
  metaLabel: (host: string | null) => string;
}

type Lang = "zh" | "en" | "ja";

function resolveLang(language?: string): Lang {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

const DICT: Record<Lang, CommentsEntryCopy> = {
  zh: {
    label: "社区讨论",
    toolbarTooltip: (host) =>
      host ? `查看社区讨论（${host}） · Shift+C` : "查看社区讨论 · Shift+C",
    toolbarAriaLabel: (host) =>
      host ? `查看社区讨论（${host}）` : "查看社区讨论",
    metaLabel: (host) => (host ? `社区讨论 · ${host}` : "社区讨论"),
  },
  en: {
    label: "Discussion",
    toolbarTooltip: (host) =>
      host
        ? `View discussion (${host}) · Shift+C`
        : "View discussion · Shift+C",
    toolbarAriaLabel: (host) =>
      host ? `View discussion (${host})` : "View discussion",
    metaLabel: (host) => (host ? `Discussion · ${host}` : "Discussion"),
  },
  ja: {
    label: "コミュニティ議論",
    toolbarTooltip: (host) =>
      host
        ? `コミュニティ議論を見る（${host}） · Shift+C`
        : "コミュニティ議論を見る · Shift+C",
    toolbarAriaLabel: (host) =>
      host ? `コミュニティ議論を見る（${host}）` : "コミュニティ議論を見る",
    metaLabel: (host) =>
      host ? `コミュニティ議論 · ${host}` : "コミュニティ議論",
  },
};

export function getCommentsEntryCopy(language?: string): CommentsEntryCopy {
  return DICT[resolveLang(language)];
}

function normalizeUrlForComparison(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return null;
    }
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ""}${path}${u.search}${u.hash}`;
  } catch {
    return null;
  }
}

/**
 * Validate and normalize a native comments/discussion URL.
 *
 * Strictly allows `http:` and `https:` via `isSafeWebUrl` (no SSRF/host
 * blocking), trims whitespace, and returns `null` when the normalized URL is
 * equivalent to `articleUrl` (ignoring host/scheme case, default port, and
 * trailing slash differences).
 */
export function resolveCommentsUrl(
  commentsUrl: string | null | undefined,
  articleUrl?: string | null,
): string | null {
  if (!commentsUrl) return null;
  const trimmed = commentsUrl.trim();
  if (!isSafeWebUrl(trimmed)) return null;

  const normComments = normalizeUrlForComparison(trimmed);
  if (!normComments) return null;

  if (articleUrl && isSafeWebUrl(articleUrl)) {
    const normArticle = normalizeUrlForComparison(articleUrl);
    if (normArticle && normComments === normArticle) {
      return null;
    }
  }

  return trimmed;
}

/**
 * Extract a concise lowercase community hostname for display (stripping a
 * leading `www.` prefix when present).
 */
export function extractCommentsHost(
  commentsUrl: string | null | undefined,
): string | null {
  if (!commentsUrl) return null;
  const trimmed = commentsUrl.trim();
  if (!isSafeWebUrl(trimmed)) return null;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    if (!host) return null;
    const stripped =
      host.startsWith("www.") && host.length > 4 ? host.slice(4) : host;
    return stripped;
  } catch {
    return null;
  }
}

// Helpers for filtering, grouping, and exporting reading highlights
// to clean Markdown (clipboard, local .md file, Obsidian vault, Notion, SiYuan).

import { openUrl } from "@tauri-apps/plugin-opener";
import * as api from "../api";
import { useToasts } from "../toast";
import type { HighlightWithArticle } from "../types";
import type { BuiltinConfig } from "./integrations";
import { isSafeWebUrl } from "./safeUrl";

export interface HighlightFilters {
  query: string;
  color: string | null;
  feedId: number | null;
  notesOnly: boolean;
}

export interface HighlightArticleGroup {
  articleId: number;
  articleTitle: string;
  articleUrl: string | null;
  feedId: number;
  feedTitle: string;
  publishedAt: string | null;
  highlights: HighlightWithArticle[];
}

export interface MarkdownExportOptions {
  /** Heading / frontmatter title (defaults to "Papr Highlights" or single article title). */
  title?: string;
  /** Override export timestamp for deterministic tests. */
  exportedAt?: string;
  /** Single-article mode puts article metadata directly into YAML frontmatter. */
  singleArticle?: boolean;
}

/** Filter highlights by text query, colour key, feed id, and note presence. */
export function filterHighlights(
  items: readonly HighlightWithArticle[],
  filters: HighlightFilters,
): HighlightWithArticle[] {
  const q = filters.query.trim().toLowerCase();
  return items.filter((item) => {
    if (filters.color && item.color !== filters.color) return false;
    if (filters.feedId !== null && item.feedId !== filters.feedId) return false;
    if (filters.notesOnly && item.note.trim().length === 0) return false;
    if (q) {
      const hay =
        `${item.quote}\n${item.note}\n${item.articleTitle}\n${item.feedTitle}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** Group highlights by article, preserving first-seen article order and
 *  sorting highlights within each article in reading order (`textOffset`). */
export function groupHighlightsByArticle(
  items: readonly HighlightWithArticle[],
): HighlightArticleGroup[] {
  const map = new Map<number, HighlightArticleGroup>();
  for (const item of items) {
    let group = map.get(item.articleId);
    if (!group) {
      group = {
        articleId: item.articleId,
        articleTitle: item.articleTitle,
        articleUrl: item.articleUrl,
        feedId: item.feedId,
        feedTitle: item.feedTitle,
        publishedAt: item.publishedAt,
        highlights: [],
      };
      map.set(item.articleId, group);
    }
    group.highlights.push(item);
  }
  for (const group of map.values()) {
    group.highlights.sort((a, b) => a.textOffset - b.textOffset || a.id - b.id);
  }
  return Array.from(map.values());
}

/** Format a quote as a Markdown blockquote, prefixing every line with `> `. */
function formatBlockquote(quote: string): string {
  return quote
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function shortDate(iso: string | null): string | null {
  if (!iso) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  return m ? m[1] : null;
}

/** Format one or more highlights into clean Markdown with YAML frontmatter,
 *  blockquoted passages, personal notes, and source links. */
export function formatHighlightsMarkdown(
  items: readonly HighlightWithArticle[],
  options: MarkdownExportOptions = {},
): string {
  const exportedAt = (options.exportedAt ?? new Date().toISOString()).replace(
    /\.\d+Z$/,
    "Z",
  );
  const groups = groupHighlightsByArticle(items);
  const isSingle =
    options.singleArticle ?? (groups.length === 1 && Boolean(options.title));
  const first = groups[0];
  const docTitle =
    options.title?.trim() ||
    (isSingle && first?.articleTitle ? first.articleTitle : "Papr Highlights");

  const fmLines = ["---", `title: ${JSON.stringify(docTitle)}`];
  if (isSingle && first) {
    if (first.articleUrl) fmLines.push(`url: ${first.articleUrl}`);
    if (first.feedTitle)
      fmLines.push(`feedTitle: ${JSON.stringify(first.feedTitle)}`);
    if (first.publishedAt) {
      const d = shortDate(first.publishedAt);
      if (d) fmLines.push(`publishedAt: ${d}`);
    }
  }
  fmLines.push(
    `exportedAt: ${exportedAt}`,
    `count: ${items.length}`,
    "tags:",
    "  - papr",
    "  - highlights",
    "---",
  );

  const sections: string[] = [fmLines.join("\n"), `# ${docTitle}`];

  if (isSingle && first) {
    const metaParts = [first.feedTitle, shortDate(first.publishedAt)].filter(
      Boolean,
    );
    if (metaParts.length > 0) {
      sections.push(`*${metaParts.join(" · ")}*`);
    }
    if (first.articleUrl) {
      sections.push(
        `[${first.articleTitle || first.articleUrl}](${first.articleUrl})`,
      );
    }
    for (const hl of first.highlights) {
      const block = [formatBlockquote(hl.quote)];
      const note = hl.note.trim();
      if (note) block.push(note);
      sections.push(block.join("\n\n"));
    }
  } else {
    for (const group of groups) {
      const headingTitle = group.articleTitle.trim() || "Untitled";
      const heading = group.articleUrl
        ? `## [${headingTitle}](${group.articleUrl})`
        : `## ${headingTitle}`;
      const parts: string[] = [heading];
      const metaParts = [group.feedTitle, shortDate(group.publishedAt)].filter(
        Boolean,
      );
      if (metaParts.length > 0) {
        parts.push(`*${metaParts.join(" · ")}*`);
      }
      for (const hl of group.highlights) {
        parts.push(formatBlockquote(hl.quote));
        const note = hl.note.trim();
        if (note) parts.push(note);
      }
      sections.push(parts.join("\n\n"));
    }
  }

  return `${sections.join("\n\n")}\n`;
}

/** Build a clean default `.md` filename for highlight exports. */
export function defaultHighlightsFilename(options?: {
  articleTitle?: string;
  date?: string;
}): string {
  const date = (options?.date ?? new Date().toISOString().slice(0, 10)).slice(
    0,
    10,
  );
  if (options?.articleTitle?.trim()) {
    const stem = options.articleTitle
      .trim()
      .replace(/[\\/:*?"<>|]/g, "_")
      .slice(0, 64)
      .trim();
    if (stem) return `${stem} - Highlights.md`;
  }
  return `Papr Highlights ${date}.md`;
}

export type HighlightExportTranslator = (
  key: string,
  options?: Record<string, unknown>,
) => string;

export interface NotionHighlightExportOptions {
  config: BuiltinConfig | null | undefined;
  title: string;
  content: string;
  count: number;
  url?: string | null;
  t: HighlightExportTranslator;
  onToast?: (msg: string) => void;
  onError: (err: unknown) => void;
}

export interface SiYuanHighlightExportOptions {
  config: BuiltinConfig | null | undefined;
  title: string;
  content: string;
  count: number;
  t: HighlightExportTranslator;
  onToast?: (msg: string) => void;
  onError: (err: unknown) => void;
}

/** Check whether Notion is enabled and credentials required for highlight export are present. */
export function isNotionExportReady(
  config:
    | Pick<BuiltinConfig, "enabled" | "token" | "databaseId">
    | null
    | undefined,
): boolean {
  return Boolean(
    config?.enabled && config.token?.trim() && config.databaseId?.trim(),
  );
}

/** Check whether SiYuan is enabled and credentials required for highlight export are present. */
export function isSiyuanExportReady(
  config:
    | Pick<BuiltinConfig, "enabled" | "token" | "notebookId">
    | null
    | undefined,
): boolean {
  return Boolean(
    config?.enabled && config.token?.trim() && config.notebookId?.trim(),
  );
}

/** Export formatted highlights to Notion, emitting a localized toast or forwarding errors. */
export async function exportHighlightsToNotion({
  config,
  title,
  content,
  count,
  url,
  t,
  onToast,
  onError,
}: NotionHighlightExportOptions): Promise<void> {
  if (!isNotionExportReady(config) || !config?.token || !config?.databaseId) {
    onToast?.(t("highlights.notionNotConfigured"));
    return;
  }
  try {
    const payload: Parameters<typeof api.exportHighlightsNotion>[0] = {
      token: config.token,
      databaseId: config.databaseId,
      title,
      content,
      fieldMapping: config.fieldMapping as
        | Record<string, string | undefined>
        | undefined,
    };
    if (url !== undefined) {
      payload.url = url;
    }
    const outcome = await api.exportHighlightsNotion(payload);
    if (outcome.url) {
      const pageUrl = outcome.url;
      useToasts.getState().push({
        text: t("highlights.exportNotionDone", { count }),
        tone: "default",
        priority: "info",
        duration: 6000,
        ...(isSafeWebUrl(pageUrl)
          ? {
              action: {
                label: t("common.open"),
                run: () => void openUrl(pageUrl).catch(() => {}),
              },
            }
          : {}),
      });
    } else {
      onToast?.(t("highlights.exportNotionDone", { count }));
    }
  } catch (e) {
    onError(e);
  }
}

/** Export formatted highlights to SiYuan, emitting a localized toast or forwarding errors. */
export async function exportHighlightsToSiYuan({
  config,
  title,
  content,
  count,
  t,
  onToast,
  onError,
}: SiYuanHighlightExportOptions): Promise<void> {
  if (!isSiyuanExportReady(config) || !config?.token || !config?.notebookId) {
    onToast?.(t("highlights.siyuanNotConfigured"));
    return;
  }
  try {
    const docPath = await api.exportHighlightsSiyuan({
      endpoint: config.endpoint ?? null,
      token: config.token,
      notebookId: config.notebookId,
      folderPath: config.folderPath ?? null,
      title,
      content,
    });
    onToast?.(
      t("highlights.exportSiyuanDone", {
        count,
        path: docPath,
      }),
    );
  } catch (e) {
    onError(e);
  }
}

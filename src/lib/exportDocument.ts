// Shared A4 print document formatter and Markdown export helpers for
// Articles, Episode Guide, Deep Read, Podcast Transcripts, and AI Chat.

import i18n from "../i18n";
import type { ReaderTranslationMode } from "../store";
import type { ArticleDetail, PodcastTranscriptCue } from "../types";
import { renderMarkdown } from "./markdown";
import { formatTimestamp, stripInlineTimestampsInHtml } from "./podcast";
import { exportA4Pdf } from "./save";

export type PrintDocumentKind =
  "article" | "guide" | "deepread" | "transcript" | "ai-chat";

export interface PrintDocument {
  kind: PrintDocumentKind;
  title: string;
  subtitle?: string;
  meta: string[];
  url?: string | null;
  bodyHtml: string;
  defaultFilename: string;
}

export interface PrintableChatMessage {
  role: "user" | "assistant";
  content: string;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return "";
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  if (m) return m[1];
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.trim();
  return d.toISOString().slice(0, 10);
}

export function safeFileStem(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return cleaned || fallback;
}

/** Build an A4 print document for a desktop reader article. */
export function buildArticlePrintDocument(
  article: Pick<
    ArticleDetail,
    "title" | "feedTitle" | "author" | "publishedAt" | "url"
  >,
  bodyHtml: string,
): PrintDocument {
  const title =
    article.title?.trim() ||
    i18n.t("export.untitledArticle", { defaultValue: "Untitled Article" });
  const meta = [
    article.feedTitle?.trim(),
    article.author?.trim(),
    formatDateShort(article.publishedAt),
  ].filter((v): v is string => Boolean(v));
  return {
    kind: "article",
    title,
    meta,
    url: article.url,
    bodyHtml,
    defaultFilename: `${safeFileStem(title, "article")}.pdf`,
  };
}

/** Build an A4 print document for Podcast Episode Guide or Deep Read. */
export function buildStudyPrintDocument(
  kind: "guide" | "deepread",
  article: Pick<ArticleDetail, "title" | "feedTitle" | "publishedAt" | "url">,
  markdown: string,
  sectionLabel: string,
): PrintDocument {
  const title =
    article.title?.trim() ||
    i18n.t("export.untitledEpisode", { defaultValue: "Episode" });
  const suffix = kind === "guide" ? "guide" : "deep-read";
  const meta = [
    sectionLabel,
    article.feedTitle?.trim(),
    formatDateShort(article.publishedAt),
  ].filter((v): v is string => Boolean(v));
  const rendered = stripInlineTimestampsInHtml(renderMarkdown(markdown));
  return {
    kind,
    title,
    subtitle: sectionLabel,
    meta,
    url: article.url,
    bodyHtml: rendered,
    defaultFilename: `${safeFileStem(title, "episode")}-${suffix}.pdf`,
  };
}

/** Build an A4 print document for a Podcast Transcript. */
export function buildTranscriptPrintDocument(
  articleTitle: string,
  cues: readonly PodcastTranscriptCue[],
  translatedTexts: readonly string[],
  translationMode: ReaderTranslationMode,
  sectionLabel = i18n.t("reader.podcastTabTranscript", {
    defaultValue: "Transcript",
  }),
): PrintDocument {
  const title =
    articleTitle.trim() ||
    i18n.t("export.untitledTranscript", { defaultValue: "Podcast Transcript" });
  const rows = cues.map((cue, idx) => {
    const ts = formatTimestamp(cue.startSec);
    const speaker = cue.speaker?.trim()
      ? `<span class="print-cue-speaker">${escapeHtml(cue.speaker.trim())}</span>`
      : "";
    const tr = translatedTexts[idx]?.trim() ?? "";
    let textHtml = "";
    if (translationMode === "translation" && tr) {
      textHtml = `<p class="print-cue-text">${escapeHtml(tr)}</p>`;
    } else if (translationMode === "bilingual" && tr) {
      textHtml = `<p class="print-cue-text">${escapeHtml(cue.text)}</p><p class="print-cue-tr">${escapeHtml(tr)}</p>`;
    } else {
      textHtml = `<p class="print-cue-text">${escapeHtml(cue.text)}</p>`;
    }
    return `<div class="print-cue-row"><div class="print-cue-meta"><span class="print-cue-ts">${escapeHtml(ts)}</span>${speaker}</div><div class="print-cue-body">${textHtml}</div></div>`;
  });

  return {
    kind: "transcript",
    title,
    subtitle: sectionLabel,
    meta: [
      sectionLabel,
      i18n.t("export.cueCount", {
        count: cues.length,
        defaultValue: `${cues.length} cues`,
      }),
    ],
    bodyHtml: `<div class="print-transcript">${rows.join("")}</div>`,
    defaultFilename: `${safeFileStem(title, "transcript")}-transcript.pdf`,
  };
}

/** Format a Podcast Transcript as clean Markdown for `.md` export. */
export function formatTranscriptMarkdown(
  articleTitle: string,
  cues: readonly PodcastTranscriptCue[],
  translatedTexts: readonly string[],
  translationMode: ReaderTranslationMode,
): string {
  const title =
    articleTitle.trim() ||
    i18n.t("export.untitledTranscript", { defaultValue: "Podcast Transcript" });
  const lines = [`# ${title}`, ""];
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const ts = formatTimestamp(cue.startSec);
    const speaker = cue.speaker?.trim() ? ` **${cue.speaker.trim()}**:` : "";
    const tr = translatedTexts[i]?.trim() ?? "";
    if (translationMode === "translation" && tr) {
      lines.push(`- [${ts}]${speaker} ${tr}`);
    } else if (translationMode === "bilingual" && tr) {
      lines.push(`- [${ts}]${speaker} ${cue.text}`);
      lines.push(`  > ${tr}`);
    } else {
      lines.push(`- [${ts}]${speaker} ${cue.text}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** Build an A4 print document for an AI Chat thread. */
export function buildAiChatPrintDocument(
  sessionTitle: string,
  messages: readonly PrintableChatMessage[],
  labels?: { user: string; assistant: string; section?: string },
): PrintDocument {
  const resolvedLabels = {
    user:
      labels?.user ?? i18n.t("export.chatRoleUser", { defaultValue: "You" }),
    assistant:
      labels?.assistant ??
      i18n.t("export.chatRoleAssistant", { defaultValue: "AI Assistant" }),
    section: labels?.section ?? i18n.t("ai.title", { defaultValue: "AI Chat" }),
  };
  const title = sessionTitle.trim() || resolvedLabels.section;
  const turns = messages.map((msg) => {
    const roleLabel =
      msg.role === "user" ? resolvedLabels.user : resolvedLabels.assistant;
    const contentHtml =
      msg.role === "user"
        ? `<p>${escapeHtml(msg.content).replace(/\n/g, "<br/>")}</p>`
        : renderMarkdown(msg.content);
    return `<section class="print-chat-turn print-chat-${msg.role}"><div class="print-chat-role">${escapeHtml(roleLabel)}</div><div class="print-chat-content">${contentHtml}</div></section>`;
  });

  return {
    kind: "ai-chat",
    title,
    subtitle: resolvedLabels.section,
    meta: [
      resolvedLabels.section,
      i18n.t("export.messageCount", {
        count: messages.length,
        defaultValue: `${messages.length} messages`,
      }),
    ],
    bodyHtml: `<div class="print-chat">${turns.join("")}</div>`,
    defaultFilename: `${safeFileStem(title, "ai-chat")}.pdf`,
  };
}

/** Format an AI Chat thread as clean Markdown for `.md` export. */
export function formatAiChatMarkdown(
  sessionTitle: string,
  messages: readonly PrintableChatMessage[],
  labels?: { user: string; assistant: string },
): string {
  const resolvedLabels = {
    user:
      labels?.user ?? i18n.t("export.chatRoleUser", { defaultValue: "You" }),
    assistant:
      labels?.assistant ??
      i18n.t("export.chatRoleAssistant", { defaultValue: "AI Assistant" }),
  };
  const title =
    sessionTitle.trim() || i18n.t("ai.title", { defaultValue: "AI Chat" });
  const lines = [`# ${title}`, ""];
  for (const msg of messages) {
    const heading =
      msg.role === "user" ? resolvedLabels.user : resolvedLabels.assistant;
    lines.push(`## ${heading}`, "", msg.content.trim(), "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Build the inner HTML of the dedicated A4 print container. */
export function renderPrintDocumentHtml(doc: PrintDocument): string {
  const metaHtml =
    doc.meta.length > 0
      ? `<div class="print-doc-meta">${doc.meta.map((m) => `<span>${escapeHtml(m)}</span>`).join('<span class="print-doc-sep">·</span>')}</div>`
      : "";
  const urlHtml = doc.url
    ? `<div class="print-doc-url">${escapeHtml(doc.url)}</div>`
    : "";
  return `
    <article class="print-doc print-doc--${escapeHtml(doc.kind)}">
      <header class="print-doc-header">
        <h1 class="print-doc-title">${escapeHtml(doc.title)}</h1>
        ${metaHtml}
        ${urlHtml}
      </header>
      <div class="print-doc-body">${doc.bodyHtml}</div>
    </article>
  `.trim();
}

const PRINT_ROOT_ID = "papr-print-root";

function mountPrintRoot(doc: PrintDocument): HTMLDivElement {
  let root = document.getElementById(PRINT_ROOT_ID) as HTMLDivElement | null;
  if (!root) {
    root = document.createElement("div");
    root.id = PRINT_ROOT_ID;
    document.body.appendChild(root);
  }
  root.innerHTML = renderPrintDocumentHtml(doc);
  document.documentElement.classList.add("papr-printing");
  return root;
}

function unmountPrintRoot(): void {
  document.documentElement.classList.remove("papr-printing");
  const root = document.getElementById(PRINT_ROOT_ID);
  if (root) root.remove();
}

/**
 * Export a formatted document as an A4 PDF.
 * - Mounts `#papr-print-root` so `@media print` renders only the clean A4 page
 *   with the user's active reading typography and intact monospace code blocks.
 * - Calls Rust `export_a4_pdf`: on macOS this saves a paginated A4 PDF directly
 *   via `WKWebView` (`objc2-web-kit`); on Windows/Linux (or browser preview) it
 *   returns `{ status: "print", suggestedTitle }` and triggers `window.print()`.
 */
export async function exportDocumentAsPdf(
  doc: PrintDocument,
): Promise<"saved" | "cancelled" | "print"> {
  mountPrintRoot(doc);
  const previousTitle = document.title;

  let result: {
    status: "saved" | "cancelled" | "print";
    suggestedTitle: string;
  };
  try {
    result = await exportA4Pdf(doc.defaultFilename);
  } catch {
    // Non-Tauri browser preview or mocked test environment without invoke.
    result = {
      status: "print",
      suggestedTitle: doc.defaultFilename.replace(/\.pdf$/i, ""),
    };
  }

  if (result.status !== "print") {
    unmountPrintRoot();
    return result.status;
  }

  // Trigger native print-to-PDF sheet with auto-numbered suggested title.
  document.title = result.suggestedTitle || previousTitle;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    document.title = previousTitle;
    unmountPrintRoot();
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);
  try {
    window.print();
  } finally {
    // Some environments (e.g. jsdom / synchronous print dialogs) finish
    // synchronously without firing `afterprint`.
    window.setTimeout(cleanup, 300);
  }
  return "print";
}

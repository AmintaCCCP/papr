import * as api from "../api";
import type { AiContextRef, AiEvent } from "../types";
import { getSelectionLookupCopy } from "./selectionLookupI18n";

export const MAX_LOOKUP_CHARS = 1500;

export type LookupMode = "translate" | "explain";

export type LookupTargetLang = "zh" | "en" | "ja" | "ko" | "fr" | "de" | "es";

export interface TargetLangOption {
  code: LookupTargetLang;
  label: string;
  promptName: string;
}

export const LOOKUP_TARGET_LANGS: readonly TargetLangOption[] = [
  { code: "zh", label: "中文", promptName: "Simplified Chinese" },
  { code: "en", label: "English", promptName: "English" },
  { code: "ja", label: "日本語", promptName: "Japanese" },
  { code: "ko", label: "한국어", promptName: "Korean" },
  { code: "fr", label: "Français", promptName: "French" },
  { code: "de", label: "Deutsch", promptName: "German" },
  { code: "es", label: "Español", promptName: "Spanish" },
] as const;

export function defaultTargetLang(uiLang?: string): LookupTargetLang {
  const norm = (uiLang ?? "en").toLowerCase();
  if (norm.startsWith("zh")) return "zh";
  if (norm.startsWith("ja")) return "ja";
  return "en";
}

export interface TruncatedQuote {
  text: string;
  truncated: boolean;
  originalLength: number;
}

export function truncateSelectionQuote(
  quote: string,
  maxChars = MAX_LOOKUP_CHARS,
): TruncatedQuote {
  const trimmed = quote.trim();
  if (trimmed.length <= maxChars) {
    return {
      text: trimmed,
      truncated: false,
      originalLength: trimmed.length,
    };
  }
  return {
    text: trimmed.slice(0, maxChars),
    truncated: true,
    originalLength: trimmed.length,
  };
}

function resolveResponseLanguageName(uiLang?: string): string {
  const norm = (uiLang ?? "en").toLowerCase();
  if (norm.startsWith("zh")) return "Simplified Chinese";
  if (norm.startsWith("ja")) return "Japanese";
  return "English";
}

export function buildLookupPrompt(
  mode: LookupMode,
  quote: string,
  articleTitle: string,
  targetLang: LookupTargetLang,
  uiLang?: string,
): string {
  const titleLine = articleTitle.trim()
    ? `Article title: ${articleTitle.trim()}\n`
    : "";

  if (mode === "translate") {
    const langOption =
      LOOKUP_TARGET_LANGS.find((item) => item.code === targetLang) ??
      LOOKUP_TARGET_LANGS[0];
    return [
      `Translate the following selected passage accurately and naturally into ${langOption.promptName}.`,
      "Return only the translation without extra commentary, preamble, or quotation marks.",
      titleLine ? `\n${titleLine}` : "",
      `\nSelected passage:\n${quote}`,
    ]
      .join("")
      .trim();
  }

  const responseLang = resolveResponseLanguageName(uiLang);
  return [
    `Explain the following selected phrase or passage concisely in the context of the article, replying in ${responseLang}.`,
    "Clarify its meaning, any domain-specific terminology or nuance, and why it matters in this context. Keep the explanation brief and easy to scan.",
    titleLine ? `\n${titleLine}` : "",
    `\nSelected passage:\n${quote}`,
  ]
    .join("")
    .trim();
}

export function formatLookupNote(
  mode: LookupMode,
  result: string,
  uiLang?: string,
): string {
  const copy = getSelectionLookupCopy(uiLang);
  const prefix =
    mode === "translate" ? copy.notePrefixTranslate : copy.notePrefixExplain;
  return `${prefix} ${result.trim()}`.trim();
}

const sessionLookupCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 120;

export function makeLookupCacheKey(params: {
  articleId: number;
  mode: LookupMode;
  targetLang: LookupTargetLang;
  uiLang: string;
  quote: string;
}): string {
  const langKey =
    params.mode === "translate"
      ? params.targetLang
      : (params.uiLang || "en").toLowerCase();
  return `${params.articleId}::${params.mode}::${langKey}::${params.quote}`;
}

export function getCachedLookup(key: string): string | undefined {
  return sessionLookupCache.get(key);
}

export function setCachedLookup(key: string, value: string): void {
  if (!value.trim()) return;
  if (sessionLookupCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = sessionLookupCache.keys().next().value;
    if (oldest !== undefined) sessionLookupCache.delete(oldest);
  }
  sessionLookupCache.set(key, value);
}

export function clearLookupCacheForArticle(articleId: number): void {
  const prefix = `${articleId}::`;
  for (const key of Array.from(sessionLookupCache.keys())) {
    if (key.startsWith(prefix)) {
      sessionLookupCache.delete(key);
    }
  }
}

export function clearAllLookupCache(): void {
  sessionLookupCache.clear();
}

let runSeq = 0;

export function createLookupRunId(): string {
  runSeq += 1;
  return `sel-lookup-${Date.now()}-${runSeq}`;
}

export interface RunSelectionLookupParams {
  runId: string;
  articleId: number;
  articleTitle: string;
  quote: string;
  mode: LookupMode;
  targetLang: LookupTargetLang;
  uiLang?: string;
  onEvent: (ev: AiEvent) => void;
}

export function runSelectionLookup({
  runId,
  articleId,
  articleTitle,
  quote,
  mode,
  targetLang,
  uiLang,
  onEvent,
}: RunSelectionLookupParams): Promise<void> {
  const contexts: AiContextRef[] = [
    {
      kind: "selection",
      articleId,
      title: articleTitle,
      quote,
    },
  ];
  const prompt = buildLookupPrompt(
    mode,
    quote,
    articleTitle,
    targetLang,
    uiLang,
  );
  return api.aiGlobalChat(runId, null, contexts, [], prompt, onEvent);
}

export function abortSelectionLookup(runId: string): Promise<void> {
  return api.aiChatAbort(runId);
}

// Pure podcast helpers: timestamp formatting/parsing, show-notes chapter
// extraction, transcript cue lookup/parsing, and safe timestamp linkification.

import type {
  PodcastTranscriptCue,
  PodcastChapter as StructuredPodcastChapter,
} from "../types";

export interface PodcastChapter {
  startSec: number;
  title: string;
  url?: string | null;
  img?: string | null;
}

/**
 * Parse a cached `chaptersJson` string (either a JSON array of
 * `{ startSec, title, url?, img? }` or a Podcasting 2.0 `{ chapters: [...] }`
 * object) into normalized, chronologically sorted `PodcastChapter[]`.
 */
export function parseStructuredChapters(
  rawJson: string | null | undefined,
): PodcastChapter[] {
  if (!rawJson?.trim()) return [];
  try {
    const parsed = JSON.parse(rawJson);
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.chapters)
        ? parsed.chapters
        : [];
    const seen = new Set<number>();
    const out: PodcastChapter[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (obj.toc === false) continue;
      const rawStart =
        typeof obj.startSec === "number"
          ? obj.startSec
          : typeof obj.startTime === "number"
            ? obj.startTime
            : Number.NaN;
      if (!Number.isFinite(rawStart) || rawStart < 0) continue;
      const title = typeof obj.title === "string" ? obj.title.trim() : "";
      if (!title) continue;
      const rounded = Math.floor(rawStart);
      if (seen.has(rounded)) continue;
      seen.add(rounded);
      out.push({
        startSec: rounded,
        title,
        url:
          typeof obj.url === "string" && obj.url.trim() ? obj.url.trim() : null,
        img:
          typeof obj.img === "string" && obj.img.trim() ? obj.img.trim() : null,
      });
    }
    out.sort((a, b) => a.startSec - b.startSec);
    return out;
  } catch {
    return [];
  }
}

/**
 * Resolve chapters for a podcast episode: prefers structured RSS chapters
 * (`<podcast:chapters>` / `<psc:chapters>`) over heuristic show-notes parsing,
 * falling back to `parseChaptersFromShowNotes` when structured chapters are absent.
 */
export function resolvePodcastChapters(options: {
  fetchedChapters?: readonly StructuredPodcastChapter[] | null;
  chaptersJson?: string | null;
  showNotesHtml?: string | null;
}): {
  chapters: PodcastChapter[];
  source: "structured" | "shownotes" | "none";
} {
  const seenFetched = new Set<number>();
  const fetched: PodcastChapter[] = [];
  for (const c of options.fetchedChapters ?? []) {
    if (
      !Number.isFinite(c.startSec) ||
      c.startSec < 0 ||
      typeof c.title !== "string" ||
      c.title.trim().length === 0
    ) {
      continue;
    }
    const rounded = Math.floor(c.startSec);
    if (seenFetched.has(rounded)) continue;
    seenFetched.add(rounded);
    fetched.push({
      startSec: rounded,
      title: c.title.trim(),
      url: c.url ?? null,
      img: c.img ?? null,
    });
  }
  fetched.sort((a, b) => a.startSec - b.startSec);

  if (fetched.length > 0) {
    return { chapters: fetched, source: "structured" };
  }

  const fromJson = parseStructuredChapters(options.chaptersJson);
  if (fromJson.length > 0) {
    return { chapters: fromJson, source: "structured" };
  }

  const fromNotes = parseChaptersFromShowNotes(options.showNotesHtml);
  if (fromNotes.length > 0) {
    return { chapters: fromNotes, source: "shownotes" };
  }

  return { chapters: [], source: "none" };
}

/** Format seconds as `m:ss` or `h:mm:ss`. Negative / non-finite returns `0:00`. */
export function formatTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const sec = String(total % 60).padStart(2, "0");
  const min = Math.floor(total / 60) % 60;
  const hr = Math.floor(total / 3600);
  return hr > 0
    ? `${hr}:${String(min).padStart(2, "0")}:${sec}`
    : `${min}:${sec}`;
}

/** Format episode duration concisely for badges (e.g. `1h 12m`, `42m`, `3:15`). */
export function formatDurationBadge(
  seconds: number | null | undefined,
): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.floor(seconds);
  const hr = Math.floor(total / 3600);
  const min = Math.floor((total % 3600) / 60);
  if (hr > 0) {
    return min > 0 ? `${hr}h ${min}m` : `${hr}h`;
  }
  if (min > 0) {
    return `${min}m`;
  }
  return formatTimestamp(total);
}

/**
 * Parse a timestamp token (`mm:ss` or `h:mm:ss` / `hh:mm:ss`, optionally with
 * fractional seconds) into whole/fractional seconds. Returns `null` if invalid.
 */
export function parseTimestampSeconds(token: string): number | null {
  const trimmed = token.trim();
  const match = trimmed.match(
    /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/,
  );
  if (!match) return null;
  const hasHours = match[1] !== undefined;
  const hours = hasHours ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = match[4] ? Number(match[4].padEnd(3, "0")) : 0;
  if (seconds >= 60) return null;
  if (hasHours && minutes >= 60) return null;
  if (!hasHours && minutes > 99) return null;
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

/** Convert HTML show notes to clean lines preserving paragraph/list/br breaks. */
function htmlToLines(htmlOrText: string): string[] {
  if (!htmlOrText.trim()) return [];
  if (!/[<>]/.test(htmlOrText)) {
    return htmlOrText.split(/\r?\n/);
  }
  try {
    const doc = new DOMParser().parseFromString(htmlOrText, "text/html");
    const lines: string[] = [];
    const blockTags = new Set([
      "P",
      "DIV",
      "LI",
      "H1",
      "H2",
      "H3",
      "H4",
      "H5",
      "H6",
      "TR",
      "BLOCKQUOTE",
      "SECTION",
      "ARTICLE",
    ]);
    let buf = "";
    const flush = () => {
      const cleaned = buf.replace(/\s+/g, " ").trim();
      if (cleaned) lines.push(cleaned);
      buf = "";
    };
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? "";
        const parts = text.split(/\r?\n/);
        for (let i = 0; i < parts.length; i++) {
          if (i > 0) flush();
          buf += parts[i];
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as Element;
      const tag = el.tagName.toUpperCase();
      if (tag === "BR") {
        flush();
        return;
      }
      if (tag === "SCRIPT" || tag === "STYLE") return;
      const isBlock = blockTags.has(tag);
      if (isBlock) flush();
      for (const child of Array.from(el.childNodes)) {
        walk(child);
      }
      if (isBlock) flush();
    };
    walk(doc.body);
    flush();
    return lines;
  } catch {
    return htmlOrText
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .split(/\r?\n/);
  }
}

// Matches a leading timestamp with optional brackets/parens or bullet prefix:
// e.g. `[01:23] Topic`, `(1:02:03) Topic`, `01:23 - Topic`, `- 01:23 Topic`, `01:23：Topic`
const CHAPTER_LINE_RE =
  /^(?:[-•*·]\s*)?[[(（]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])）]?\s*(?:[-–—:|：]\s*)?(.+)$/;

/**
 * Extract structured chapters from podcast show notes HTML or plain text.
 * Returns chapters only when at least 2 valid timestamps with titles are found,
 * deduplicated by timestamp and sorted chronologically.
 */
export function parseChaptersFromShowNotes(
  htmlOrText: string | null | undefined,
): PodcastChapter[] {
  if (!htmlOrText) return [];
  const lines = htmlToLines(htmlOrText);
  const seen = new Set<number>();
  const chapters: PodcastChapter[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(CHAPTER_LINE_RE);
    if (!m) continue;
    const secs = parseTimestampSeconds(m[1]);
    if (secs === null) continue;
    const rounded = Math.floor(secs);
    // Strip trailing timestamp ranges like "(01:23 - 05:00)" or pure punctuation
    const title = m[2].replace(/^[\s\-–—:|：]+/, "").trim();
    if (!title || title.length < 2) continue;
    if (seen.has(rounded)) continue;
    seen.add(rounded);
    chapters.push({ startSec: rounded, title });
  }

  if (chapters.length < 2) return [];
  chapters.sort((a, b) => a.startSec - b.startSec);
  return chapters;
}

/**
 * Binary-search the active cue index for `currentTime` (in seconds).
 * Returns `-1` when `cues` is empty or `currentTime` precedes the first cue.
 */
export function findActiveCueIndex(
  cues: readonly PodcastTranscriptCue[],
  currentTime: number,
): number {
  if (cues.length === 0 || !Number.isFinite(currentTime) || currentTime < 0) {
    return -1;
  }
  if (currentTime < cues[0].startSec) return -1;

  let lo = 0;
  let hi = cues.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].startSec <= currentTime) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Binary-search the active chapter index for `currentTime` (in seconds).
 * Returns `-1` when `chapters` is empty, `currentTime` is non-finite/negative,
 * or `currentTime` precedes the first chapter.
 */
export function findActiveChapterIndex(
  chapters: readonly PodcastChapter[],
  currentTime: number,
): number {
  if (
    chapters.length === 0 ||
    !Number.isFinite(currentTime) ||
    currentTime < 0
  ) {
    return -1;
  }
  if (currentTime < chapters[0].startSec) return -1;

  let lo = 0;
  let hi = chapters.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (chapters[mid].startSec <= currentTime) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Parse cached `.podcast-transcript` HTML (produced by Rust `render_transcript_html`)
 * back into structured `PodcastTranscriptCue[]`. Returns `[]` if `html` is not a
 * podcast transcript.
 */
export function parseTranscriptCuesFromHtml(
  html: string | null | undefined,
): PodcastTranscriptCue[] {
  if (!html?.includes("podcast-transcript")) return [];
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const root = doc.querySelector("section.podcast-transcript");
    if (!root) return [];
    const nodes = root.querySelectorAll("p.podcast-cue");
    const cues: PodcastTranscriptCue[] = [];
    for (const p of Array.from(nodes)) {
      const rawStart =
        p.getAttribute("data-start") ??
        p
          .querySelector("button[data-podcast-start]")
          ?.getAttribute("data-podcast-start");
      const startSec = rawStart !== null ? Number(rawStart) : Number.NaN;
      if (!Number.isFinite(startSec)) continue;
      const rawEnd = p.getAttribute("data-end");
      const endParsed = rawEnd !== null ? Number(rawEnd) : Number.NaN;
      const endSec = Number.isFinite(endParsed) ? endParsed : null;

      const speakerEl = p.querySelector(".podcast-speaker");
      const speaker = speakerEl?.textContent?.trim() || null;

      const textEl = p.querySelector(".podcast-text");
      let text = textEl?.textContent?.trim() ?? "";
      if (!text) {
        // Fallback: clone paragraph and strip timestamp + speaker elements.
        const clone = p.cloneNode(true) as Element;
        for (const rm of Array.from(
          clone.querySelectorAll(".podcast-ts, .podcast-speaker"),
        )) {
          rm.remove();
        }
        text = clone.textContent?.replace(/\s+/g, " ").trim() ?? "";
      }
      if (!text) continue;
      cues.push({ startSec, endSec, speaker, text });
    }
    return cues;
  } catch {
    return [];
  }
}

const SKIP_LINKIFY_TAGS = new Set([
  "A",
  "BUTTON",
  "CODE",
  "PRE",
  "SCRIPT",
  "STYLE",
  "TEXTAREA",
  "INPUT",
]);

// Matches standalone timestamps like `01:23`, `1:02:03`, `[01:23]`, `(12:34)`
// without matching dates or URLs (requires non-digit/non-colon/non-slash before & after).
const INLINE_TS_RE =
  /(^|[^\d:/\w])(\[|\()?((?:\d{1,2}:)?\d{1,2}:\d{2})(\]|\))?(?=$|[^\d:/\w])/g;

/**
 * Wrap inline `mm:ss` / `hh:mm:ss` timestamps in show-notes HTML with clickable
 * `<button type="button" class="podcast-inline-ts" data-podcast-start="...">`
 * elements, skipping links, buttons, code blocks, and preformatted text.
 */
export function linkifyTimestampsInHtml(html: string): string {
  if (!html || !/\d:\d{2}/.test(html)) return html;
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    let changed = false;

    const walk = (node: Node) => {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as Element;
        if (SKIP_LINKIFY_TAGS.has(el.tagName.toUpperCase())) return;
        // Snapshot children because replacing text nodes mutates childNodes.
        for (const child of Array.from(el.childNodes)) {
          walk(child);
        }
        return;
      }
      if (node.nodeType !== Node.TEXT_NODE) return;
      const text = node.textContent ?? "";
      if (!/\d:\d{2}/.test(text)) return;

      let lastIndex = 0;
      const frag = doc.createDocumentFragment();
      let localChanged = false;

      for (const match of text.matchAll(INLINE_TS_RE)) {
        const [full, prefix, openBracket = "", token, closeBracket = ""] =
          match;
        const secs = parseTimestampSeconds(token);
        if (secs === null) continue;
        // Require matching brackets if an opening or closing bracket is present.
        const balanced =
          (!openBracket && !closeBracket) ||
          (openBracket === "[" && closeBracket === "]") ||
          (openBracket === "(" && closeBracket === ")");
        const displayOpen = balanced ? openBracket : "";
        const displayClose = balanced ? closeBracket : "";
        const matchStart = match.index ?? 0;
        const prefixEnd =
          matchStart + prefix.length + (balanced ? 0 : openBracket.length);

        if (prefixEnd > lastIndex) {
          frag.appendChild(
            doc.createTextNode(text.slice(lastIndex, prefixEnd)),
          );
        }

        const btn = doc.createElement("button");
        btn.setAttribute("type", "button");
        btn.setAttribute("class", "podcast-inline-ts");
        btn.setAttribute("data-podcast-start", String(Math.floor(secs)));
        btn.textContent = `${displayOpen}${token}${displayClose}`;
        frag.appendChild(btn);

        const consumedEnd =
          matchStart + full.length - (balanced ? 0 : closeBracket.length);
        lastIndex = consumedEnd;
        localChanged = true;
      }

      if (localChanged) {
        if (lastIndex < text.length) {
          frag.appendChild(doc.createTextNode(text.slice(lastIndex)));
        }
        node.parentNode?.replaceChild(frag, node);
        changed = true;
      }
    };

    walk(doc.body);
    return changed ? doc.body.innerHTML : html;
  } catch {
    return html;
  }
}

/**
 * Extract clean plain text from a cached translated block HTML fragment for a
 * podcast cue, stripping any duplicated `.podcast-ts` timestamp button or
 * `.podcast-speaker` badge that the translation engine preserved from the
 * original `<p class="podcast-cue">` markup.
 */
export function extractTranslatedCueText(
  translatedHtml: string | null | undefined,
): string {
  if (!translatedHtml?.trim()) return "";
  if (!/[<>]/.test(translatedHtml)) {
    return translatedHtml.replace(/\s+/g, " ").trim();
  }
  try {
    const doc = new DOMParser().parseFromString(translatedHtml, "text/html");
    for (const rm of Array.from(
      doc.body.querySelectorAll(".podcast-ts, .podcast-speaker, button"),
    )) {
      rm.remove();
    }
    const textEl = doc.body.querySelector(".podcast-cue-text, .podcast-text");
    const raw = textEl ? textEl.textContent : doc.body.textContent;
    return (raw ?? "").replace(/\s+/g, " ").trim();
  } catch {
    return translatedHtml
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
}

const BRACKETED_TS_RE = /\s*[[(（](?:\d{1,2}:)?\d{1,2}:\d{2}[\])）]\s*/g;

/**
 * Remove inline bracketed `[mm:ss]` / `(hh:mm:ss)` timestamps from rendered
 * Guided Reading / Deep Read HTML when the user disables inline timestamps.
 */
export function stripInlineTimestampsInHtml(html: string): string {
  if (!html || !/\d:\d{2}/.test(html)) return html;
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    let changed = false;
    const walk = (node: Node) => {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as Element;
        if (SKIP_LINKIFY_TAGS.has(el.tagName.toUpperCase())) return;
        for (const child of Array.from(el.childNodes)) walk(child);
        return;
      }
      if (node.nodeType !== Node.TEXT_NODE) return;
      const text = node.textContent ?? "";
      if (!/\d:\d{2}/.test(text)) return;
      const replaced = text.replace(BRACKETED_TS_RE, (m) => {
        const leadingSpace = /^\s/.test(m);
        const trailingSpace = /\s$/.test(m);
        return leadingSpace && trailingSpace ? " " : "";
      });
      if (replaced !== text) {
        node.textContent = replaced;
        changed = true;
      }
    };
    walk(doc.body);
    return changed ? doc.body.innerHTML : html;
  } catch {
    return html;
  }
}

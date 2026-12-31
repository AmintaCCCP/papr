export interface ClozeSegment {
  key: string;
  kind: "text" | "cloze";
  text: string;
  blankIndex?: number;
}

export interface ClozeResult {
  segments: ClozeSegment[];
  blankCount: number;
  hasExplicitMarkers: boolean;
}

const EXPLICIT_MARKER_RE = /\{\{([^{}\n]+?)\}\}|==([^=\n]+?)==/g;

const EN_STOPWORDS = new Set([
  "about",
  "above",
  "after",
  "again",
  "against",
  "almost",
  "already",
  "always",
  "among",
  "another",
  "around",
  "because",
  "become",
  "before",
  "behind",
  "being",
  "below",
  "between",
  "beyond",
  "cannot",
  "could",
  "during",
  "either",
  "enough",
  "every",
  "first",
  "found",
  "further",
  "having",
  "however",
  "instead",
  "itself",
  "large",
  "later",
  "least",
  "likely",
  "little",
  "makes",
  "making",
  "maybe",
  "might",
  "never",
  "often",
  "other",
  "others",
  "ought",
  "people",
  "perhaps",
  "place",
  "point",
  "quite",
  "rather",
  "really",
  "right",
  "second",
  "several",
  "should",
  "since",
  "small",
  "something",
  "sometimes",
  "still",
  "taking",
  "their",
  "there",
  "these",
  "thing",
  "things",
  "think",
  "those",
  "though",
  "three",
  "through",
  "today",
  "together",
  "under",
  "until",
  "using",
  "various",
  "where",
  "which",
  "while",
  "whose",
  "within",
  "without",
  "would",
  "years",
  "young",
]);

const CJK_STOPWORDS = new Set([
  "我们",
  "你们",
  "他们",
  "她们",
  "它们",
  "自己",
  "这个",
  "那个",
  "这些",
  "那些",
  "这种",
  "那种",
  "一个",
  "一种",
  "一些",
  "可以",
  "能够",
  "应该",
  "必须",
  "需要",
  "进行",
  "通过",
  "以及",
  "因为",
  "所以",
  "如果",
  "但是",
  "然而",
  "而且",
  "并且",
  "或者",
  "已经",
  "正在",
  "非常",
  "更加",
  "还是",
  "就是",
  "不是",
  "没有",
  "什么",
  "怎么",
  "为什么",
  "其中",
  "之后",
  "之前",
  "时候",
  "同时",
  "另外",
  "其实",
  "不仅",
  "不仅如此",
  "因此",
  "于是",
  "虽然",
  "尽管",
]);

const CJK_PARTICLES = new Set([
  "的",
  "了",
  "在",
  "是",
  "和",
  "与",
  "或",
  "也",
  "都",
  "就",
  "而",
  "但",
  "把",
  "被",
  "对",
  "为",
  "从",
  "到",
  "中",
  "上",
  "下",
  "不",
  "这",
  "那",
  "一",
  "个",
  "着",
  "过",
  "之",
  "于",
  "以",
  "及",
  "并",
  "将",
  "向",
  "由",
  "让",
  "给",
  "很",
  "更",
  "最",
  "都",
  "只",
  "才",
  "又",
  "再",
  "却",
  "还",
]);

/** Remove explicit `{{...}}` and `==...==` cloze markers from text. */
export function stripClozeMarkers(text: string): string {
  if (!text) return "";
  return text.replace(EXPLICIT_MARKER_RE, (full, curly, equals) => {
    const inner = (curly ?? equals ?? "") as string;
    return inner.trim().length > 0 ? inner : full;
  });
}

/** Format a progressive first-character hint for a cloze answer (e.g. `测███`). */
export function formatClozeHint(answer: string): string {
  const chars = Array.from(answer.trim());
  if (chars.length === 0) return "██";
  if (chars.length === 1) return chars[0];
  const maskLen = Math.min(Math.max(chars.length - 1, 2), 6);
  return `${chars[0]}${"█".repeat(maskLen)}`;
}

interface Candidate {
  start: number;
  end: number;
  text: string;
  score: number;
}

function collectHeuristicCandidates(quote: string): Candidate[] {
  const candidates: Candidate[] = [];

  // 1. Quoted terms: 「...」, 『...』, “...”, "..."
  const quotedRe =
    /(?:「([^」\n]{2,16})」|『([^』\n]{2,16})』|“([^”\n]{2,20})”|"([^"\n]{2,20})")/g;
  for (const m of quote.matchAll(quotedRe)) {
    const inner = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (!inner || !inner.trim()) continue;
    const innerStart = (m.index ?? 0) + 1;
    candidates.push({
      start: innerStart,
      end: innerStart + inner.length,
      text: inner,
      score: 96,
    });
  }

  // 2. Numbers, percentages, versions, years, units
  const numberRe =
    /\b\d+(?:[.,:/-]\d+)*(?:\s?(?:%|％|倍|年|月|天|小时|分钟|ms|s|GB|MB|KB|TB|Hz|px|x|X))?\b/g;
  for (const m of quote.matchAll(numberRe)) {
    const text = m[0];
    if (!text || m.index == null) continue;
    // Skip isolated single-digit numbers unless paired with a unit/symbol.
    if (text.length === 1 && /^\d$/.test(text)) continue;
    candidates.push({
      start: m.index,
      end: m.index + text.length,
      text,
      score: 92,
    });
  }

  // 3. English words: acronyms, CamelCase, proper nouns, or long content words
  const enRe = /\b[A-Za-z][A-Za-z0-9'-]{2,}\b/g;
  for (const m of quote.matchAll(enRe)) {
    const text = m[0];
    if (m.index == null) continue;
    const lower = text.toLowerCase();
    if (EN_STOPWORDS.has(lower)) continue;

    const isAcronym = /^[A-Z]{2,}[0-9]*$/.test(text);
    const isCamel = /[a-z][A-Z]/.test(text);
    const isProper =
      /^[A-Z][a-z]{2,}$/.test(text) &&
      m.index > 0 &&
      !/[.!?]\s*$/.test(quote.slice(0, m.index));

    if (isAcronym || isCamel) {
      candidates.push({
        start: m.index,
        end: m.index + text.length,
        text,
        score: 86,
      });
    } else if (isProper && text.length >= 4) {
      candidates.push({
        start: m.index,
        end: m.index + text.length,
        text,
        score: 82,
      });
    } else if (text.length >= 6) {
      candidates.push({
        start: m.index,
        end: m.index + text.length,
        text,
        score: 68 + Math.min(text.length - 6, 8),
      });
    }
  }

  // 4. CJK high-information phrases (split continuous Han runs at particles)
  const cjkRunRe = /[\u4e00-\u9fff]+/g;
  for (const m of quote.matchAll(cjkRunRe)) {
    if (m.index == null) continue;
    const run = m[0];
    const runStart = m.index;
    // Split the run at single-char particles into content chunks.
    let chunkStart = 0;
    const flushChunk = (endIdx: number) => {
      const chunk = run.slice(chunkStart, endIdx);
      if (chunk.length < 2) return;
      if (CJK_STOPWORDS.has(chunk)) return;

      // For long CJK chunks (> 5 chars), extract a concise 3-4 char window
      // avoiding leading/trailing stopwords.
      if (chunk.length <= 5) {
        candidates.push({
          start: runStart + chunkStart,
          end: runStart + endIdx,
          text: chunk,
          score: chunk.length >= 3 ? 76 : 66,
        });
      } else {
        const subLen = 4;
        const sub = chunk.slice(0, subLen);
        if (!CJK_STOPWORDS.has(sub)) {
          candidates.push({
            start: runStart + chunkStart,
            end: runStart + chunkStart + subLen,
            text: sub,
            score: 72,
          });
        }
        const tailStart = chunk.length - 3;
        const tail = chunk.slice(tailStart);
        if (tailStart >= subLen && !CJK_STOPWORDS.has(tail)) {
          candidates.push({
            start: runStart + chunkStart + tailStart,
            end: runStart + endIdx,
            text: tail,
            score: 70,
          });
        }
      }
    };

    for (let i = 0; i < run.length; i++) {
      if (CJK_PARTICLES.has(run[i])) {
        flushChunk(i);
        chunkStart = i + 1;
      }
    }
    flushChunk(run.length);
  }

  return candidates;
}

/** Build cloze segments for a highlight quote.
 *  1. Explicit `{{...}}` / `==...==` markers take priority and are stripped on reveal.
 *  2. Otherwise, heuristics pick 1–3 high-information spans with <= 45% masked ratio. */
export function buildClozeSegments(quote: string): ClozeResult {
  if (!quote) {
    return { segments: [], blankCount: 0, hasExplicitMarkers: false };
  }

  // 1. Check explicit manual markers first.
  const explicitMatches: Array<{
    fullStart: number;
    fullEnd: number;
    answer: string;
  }> = [];
  for (const m of quote.matchAll(EXPLICIT_MARKER_RE)) {
    const answer = (m[1] ?? m[2] ?? "") as string;
    if (m.index != null && answer.trim().length > 0) {
      explicitMatches.push({
        fullStart: m.index,
        fullEnd: m.index + m[0].length,
        answer,
      });
    }
  }

  if (explicitMatches.length > 0) {
    const segments: ClozeSegment[] = [];
    let cursor = 0;
    let blankIndex = 0;
    for (const match of explicitMatches) {
      if (match.fullStart > cursor) {
        segments.push({
          key: `t-${cursor}`,
          kind: "text",
          text: quote.slice(cursor, match.fullStart),
        });
      }
      segments.push({
        key: `c-${blankIndex}`,
        kind: "cloze",
        text: match.answer,
        blankIndex,
      });
      blankIndex += 1;
      cursor = match.fullEnd;
    }
    if (cursor < quote.length) {
      segments.push({
        key: `t-${cursor}`,
        kind: "text",
        text: quote.slice(cursor),
      });
    }
    return { segments, blankCount: blankIndex, hasExplicitMarkers: true };
  }

  // 2. Skip auto-cloze on very short quotes so they remain readable.
  const trimmed = quote.trim();
  const nonSpaceLen = trimmed.replace(/\s+/g, "").length;
  if (trimmed.length < 20 || nonSpaceLen < 12) {
    return {
      segments: [{ key: "t-0", kind: "text", text: quote }],
      blankCount: 0,
      hasExplicitMarkers: false,
    };
  }

  const maxMaskedChars = Math.floor(nonSpaceLen * 0.45);
  const maxBlanks = nonSpaceLen >= 45 ? 3 : nonSpaceLen >= 25 ? 2 : 1;

  const candidates = collectHeuristicCandidates(quote).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.start - b.start;
  });

  const selected: Candidate[] = [];
  let maskedChars = 0;

  for (const cand of candidates) {
    if (selected.length >= maxBlanks) break;
    const candLen = cand.text.replace(/\s+/g, "").length;
    if (candLen === 0 || maskedChars + candLen > maxMaskedChars) continue;

    // Require at least 2 characters of visible gap between adjacent blanks.
    const overlapsOrTooClose = selected.some(
      (s) => cand.start < s.end + 2 && cand.end + 2 > s.start,
    );
    if (overlapsOrTooClose) continue;

    selected.push(cand);
    maskedChars += candLen;
  }

  if (selected.length === 0) {
    return {
      segments: [{ key: "t-0", kind: "text", text: quote }],
      blankCount: 0,
      hasExplicitMarkers: false,
    };
  }

  selected.sort((a, b) => a.start - b.start);

  const segments: ClozeSegment[] = [];
  let cursor = 0;
  selected.forEach((span, idx) => {
    if (span.start > cursor) {
      segments.push({
        key: `t-${cursor}`,
        kind: "text",
        text: quote.slice(cursor, span.start),
      });
    }
    segments.push({
      key: `c-${idx}`,
      kind: "cloze",
      text: span.text,
      blankIndex: idx,
    });
    cursor = span.end;
  });
  if (cursor < quote.length) {
    segments.push({
      key: `t-${cursor}`,
      kind: "text",
      text: quote.slice(cursor),
    });
  }

  return {
    segments,
    blankCount: selected.length,
    hasExplicitMarkers: false,
  };
}
